import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, desc, eq, gt, gte, isNotNull } from "drizzle-orm";
import {
  ApiErrorCode,
  type DiscoveryProjectCard,
  type InteractionEventType,
  type RecommendationItem,
  type RecommendationResponse,
  type TasteProfileResponse,
} from "@forkplay/shared";
import {
  computeEffectiveInteractionWeight,
  computeLocalEmbedding,
  EMBEDDING_DIM,
  rankRecommendations,
  summarizeTasteProfile,
  type CollaborativeInteractionRow,
  type RecommendationProjectCandidate,
  type UserInteractionSignal,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  curationEntries,
  curationLists,
  db,
  donations,
  forkEdges,
  playtimeSessions,
  projectEmbeddings,
  projects,
  subscriptions,
  userInteractions,
  users,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";

export const REC_SESSION_COOKIE_NAME = "forkplay_rec_session";
const REC_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const INTERACTION_LOOKBACK_DAYS = 90;
const INTERACTION_ROW_CAP = 5_000;
const VIEW_DEDUP_WINDOW_MS = 60_000;

export function getOrCreateRecSessionKey(request: FastifyRequest, reply?: FastifyReply): string {
  const existing = request.cookies?.[REC_SESSION_COOKIE_NAME]?.trim();
  if (existing && existing.length >= 16 && existing.length <= 128) {
    return existing;
  }
  const created = randomBytes(16).toString("hex");
  if (reply) {
    reply.setCookie(REC_SESSION_COOKIE_NAME, created, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: env.NODE_ENV === "production",
      maxAge: REC_SESSION_TTL_SECONDS,
    });
  }
  return created;
}

export async function recordUserInteraction(params: {
  userId?: string | null;
  sessionKey?: string | null;
  projectSlug?: string;
  projectId?: string;
  eventType: InteractionEventType;
  active?: boolean;
  durationSeconds?: number;
  context?: Record<string, unknown>;
  requirePublic?: boolean;
}): Promise<{
  recorded: boolean;
  active?: boolean;
  eventType: InteractionEventType;
  projectSlug: string;
}> {
  const actorUserId = params.userId ?? null;
  const actorSessionKey = !actorUserId ? (params.sessionKey ?? null) : (params.sessionKey ?? null);

  if (!actorUserId && !actorSessionKey) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Either an authenticated user or a recommendation session key is required",
    );
  }

  let project: typeof projects.$inferSelect | undefined;
  if (params.projectId) {
    const [found] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, params.projectId))
      .limit(1);
    project = found;
  } else if (params.projectSlug) {
    const [found] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, params.projectSlug))
      .limit(1);
    project = found;
  }

  if (!project) {
    throw new AppError(
      404,
      ApiErrorCode.NOT_FOUND,
      `Project "${params.projectSlug ?? params.projectId}" not found`,
    );
  }

  if (params.requirePublic && project.discoveryStatus !== "PUBLIC") {
    throw new AppError(
      404,
      ApiErrorCode.NOT_FOUND,
      `Project "${project.slug}" is not publicly discoverable`,
    );
  }

  const isToggleable =
    params.eventType === "LIKE" ||
    params.eventType === "BOOKMARK" ||
    params.eventType === "DISMISS";

  if (isToggleable) {
    const actorFilter = actorUserId
      ? eq(userInteractions.userId, actorUserId)
      : eq(userInteractions.sessionKey, actorSessionKey!);

    const [existing] = await db
      .select()
      .from(userInteractions)
      .where(
        and(
          actorFilter,
          eq(userInteractions.projectId, project.id),
          eq(userInteractions.eventType, params.eventType),
        ),
      )
      .limit(1);

    if (params.active === false || (params.active === undefined && existing)) {
      if (existing) {
        await db.delete(userInteractions).where(eq(userInteractions.id, existing.id));
      }
      return {
        recorded: true,
        active: false,
        eventType: params.eventType,
        projectSlug: project.slug,
      };
    }

    if (existing) {
      return {
        recorded: true,
        active: true,
        eventType: params.eventType,
        projectSlug: project.slug,
      };
    }

    // Clear conflicting DISMISS on LIKE, or LIKE on DISMISS
    if (params.eventType === "LIKE") {
      await db
        .delete(userInteractions)
        .where(
          and(
            actorFilter,
            eq(userInteractions.projectId, project.id),
            eq(userInteractions.eventType, "DISMISS"),
          ),
        );
    } else if (params.eventType === "DISMISS") {
      await db
        .delete(userInteractions)
        .where(
          and(
            actorFilter,
            eq(userInteractions.projectId, project.id),
            eq(userInteractions.eventType, "LIKE"),
          ),
        );
    }

    const weight = computeEffectiveInteractionWeight(params.eventType, params.durationSeconds ?? 0);
    await db
      .insert(userInteractions)
      .values({
        userId: actorUserId,
        sessionKey: actorUserId ? null : actorSessionKey,
        projectId: project.id,
        eventType: params.eventType,
        weight,
        durationSeconds: params.durationSeconds ?? 0,
        contextJson: params.context ?? {},
      })
      .onConflictDoNothing();

    return {
      recorded: true,
      active: true,
      eventType: params.eventType,
      projectSlug: project.slug,
    };
  }

  if (params.eventType === "VIEW") {
    const actorFilter = actorUserId
      ? eq(userInteractions.userId, actorUserId)
      : eq(userInteractions.sessionKey, actorSessionKey!);
    const cutoff = new Date(Date.now() - VIEW_DEDUP_WINDOW_MS);

    const [recentView] = await db
      .select({ id: userInteractions.id })
      .from(userInteractions)
      .where(
        and(
          actorFilter,
          eq(userInteractions.projectId, project.id),
          eq(userInteractions.eventType, "VIEW"),
          gt(userInteractions.createdAt, cutoff),
        ),
      )
      .limit(1);

    if (recentView) {
      return {
        recorded: false,
        eventType: params.eventType,
        projectSlug: project.slug,
      };
    }
  }

  const durationSeconds = params.durationSeconds ?? 0;
  const weight = computeEffectiveInteractionWeight(params.eventType, durationSeconds);

  await db.insert(userInteractions).values({
    userId: actorUserId,
    sessionKey: actorUserId ? null : actorSessionKey,
    projectId: project.id,
    eventType: params.eventType,
    weight,
    durationSeconds,
    contextJson: params.context ?? {},
  });

  return {
    recorded: true,
    eventType: params.eventType,
    projectSlug: project.slug,
  };
}

export async function recordServerInteractionBestEffort(params: {
  userId?: string | null;
  projectId: string;
  eventType: InteractionEventType;
  durationSeconds?: number;
  context?: Record<string, unknown>;
}): Promise<void> {
  if (!params.userId) return;
  try {
    await recordUserInteraction({
      userId: params.userId,
      projectId: params.projectId,
      eventType: params.eventType,
      durationSeconds: params.durationSeconds,
      context: params.context,
      requirePublic: false,
    });
  } catch {
    // Non-fatal: interaction telemetry must never block core business flows
  }
}

async function loadRecommendationWorldData() {
  const lookbackCutoff = new Date(Date.now() - INTERACTION_LOOKBACK_DAYS * 86_400_000);

  const [
    projectRows,
    allForkEdges,
    curationRows,
    interactionRows,
    subRows,
    donationRows,
    playtimeRows,
  ] = await Promise.all([
    db
      .select({
        project: projects,
        creator: users,
        embedding: projectEmbeddings,
      })
      .from(projects)
      .innerJoin(users, eq(projects.creatorId, users.id))
      .leftJoin(projectEmbeddings, eq(projects.id, projectEmbeddings.projectId))
      .where(eq(projects.discoveryStatus, "PUBLIC"))
      .limit(500),
    db
      .select({
        parentProjectId: forkEdges.parentProjectId,
        childProjectId: forkEdges.childProjectId,
        forkType: forkEdges.forkType,
      })
      .from(forkEdges),
    db
      .select({
        projectId: curationEntries.projectId,
        listTitle: curationLists.title,
      })
      .from(curationEntries)
      .innerJoin(curationLists, eq(curationEntries.listId, curationLists.id))
      .where(and(eq(curationEntries.status, "ACTIVE"), eq(curationLists.isPublic, true))),
    db
      .select()
      .from(userInteractions)
      .where(gte(userInteractions.createdAt, lookbackCutoff))
      .orderBy(desc(userInteractions.createdAt))
      .limit(INTERACTION_ROW_CAP),
    db
      .select({
        subscriberId: subscriptions.subscriberId,
        projectId: subscriptions.projectId,
        createdAt: subscriptions.createdAt,
      })
      .from(subscriptions)
      .where(gte(subscriptions.createdAt, lookbackCutoff))
      .limit(2_000),
    db
      .select({
        donorId: donations.donorId,
        projectId: donations.projectId,
        createdAt: donations.createdAt,
      })
      .from(donations)
      .where(
        and(
          eq(donations.status, "CONFIRMED"),
          isNotNull(donations.donorId),
          gte(donations.createdAt, lookbackCutoff),
        ),
      )
      .limit(2_000),
    db
      .select({
        userId: playtimeSessions.userId,
        projectId: playtimeSessions.projectId,
        durationSeconds: playtimeSessions.durationSeconds,
        lastHeartbeatAt: playtimeSessions.lastHeartbeatAt,
      })
      .from(playtimeSessions)
      .where(
        and(
          eq(playtimeSessions.verified, true),
          isNotNull(playtimeSessions.userId),
          gte(playtimeSessions.lastHeartbeatAt, lookbackCutoff),
        ),
      )
      .limit(2_000),
  ]);

  const curatorListsByProject = new Map<string, string[]>();
  for (const c of curationRows) {
    const arr = curatorListsByProject.get(c.projectId) ?? [];
    if (!arr.includes(c.listTitle)) arr.push(c.listTitle);
    curatorListsByProject.set(c.projectId, arr);
  }

  const totalInteractionsByProject = new Map<string, number>();
  for (const row of interactionRows) {
    if (row.eventType !== "DISMISS") {
      totalInteractionsByProject.set(
        row.projectId,
        (totalInteractionsByProject.get(row.projectId) ?? 0) + 1,
      );
    }
  }

  const cardById = new Map<string, DiscoveryProjectCard>();
  const candidates: RecommendationProjectCandidate[] = [];

  for (const row of projectRows) {
    const p = row.project;
    const u = row.creator;
    const local = computeLocalEmbedding({
      title: p.title,
      description: p.description,
      engine: p.engine,
      language: p.language,
      genre: p.genre,
      architectureNotes: p.forkplayJson?.agentContext?.architectureNotes,
      moddingHooks: p.forkplayJson?.agentContext?.moddingHooks,
      extraText: p.slug.replace(/-/g, " "),
    });

    // Use local 256-dim concept-hash vector if stored vector uses a different external dimension
    const vec =
      row.embedding && row.embedding.embeddingVector.length === EMBEDDING_DIM
        ? row.embedding.embeddingVector
        : local.vector;
    const facets = row.embedding?.facetsJson ?? local.facets;

    cardById.set(p.id, {
      id: p.id,
      slug: p.slug,
      title: p.title,
      description: p.description,
      engine: p.engine,
      language: p.language,
      genre: p.genre,
      discoveryStatus: p.discoveryStatus,
      listingBondStatus: p.listingBondStatus,
      discoveryScore: p.discoveryScore,
      verifiedPlaytimeSeconds: p.verifiedPlaytimeSeconds,
      activePatronsCount: p.activePatronsCount,
      totalRaisedUsdc: p.totalRaisedUsdc,
      githubCommits30d: p.githubCommits30d,
      creator: {
        id: u.id,
        displayName: u.displayName,
        githubLogin: u.githubLogin,
        avatarUrl: u.avatarUrl,
      },
    });

    candidates.push({
      id: p.id,
      slug: p.slug,
      title: p.title,
      creatorId: p.creatorId,
      creatorName: u.displayName,
      engine: p.engine,
      language: p.language,
      genre: p.genre,
      discoveryStatus: p.discoveryStatus,
      discoveryScore: p.discoveryScore,
      createdAt: p.createdAt,
      totalInteractions: totalInteractionsByProject.get(p.id) ?? 0,
      curatorLists: curatorListsByProject.get(p.id) ?? [],
      vector: vec,
      facets,
    });
  }

  return {
    candidates,
    cardById,
    allForkEdges,
    interactionRows,
    subRows,
    donationRows,
    playtimeRows,
  };
}

function buildActorAndCollaborativeSignals(params: {
  userId?: string | null;
  sessionKey?: string | null;
  interactionRows: Array<typeof userInteractions.$inferSelect>;
  subRows: Array<{ subscriberId: string; projectId: string; createdAt: Date }>;
  donationRows: Array<{ donorId: string | null; projectId: string; createdAt: Date }>;
  playtimeRows: Array<{
    userId: string | null;
    projectId: string;
    durationSeconds: number;
    lastHeartbeatAt: Date;
  }>;
}) {
  const actorSignals: UserInteractionSignal[] = [];
  const collaborativeRows: CollaborativeInteractionRow[] = [];
  const likedProjectIds = new Set<string>();
  const bookmarkedProjectIds = new Set<string>();

  const matchesActor = (rowUserId: string | null, rowSessionKey: string | null): boolean => {
    if (params.userId && rowUserId === params.userId) return true;
    if (params.sessionKey && rowSessionKey === params.sessionKey) return true;
    return false;
  };

  const seenServerEventKeys = new Set<string>();

  for (const row of params.interactionRows) {
    const actorKey = row.userId ? `u:${row.userId}` : row.sessionKey ? `s:${row.sessionKey}` : null;

    if (
      row.userId &&
      (row.eventType === "SUBSCRIBE" ||
        row.eventType === "DONATE" ||
        row.eventType === "PLAY_HEARTBEAT")
    ) {
      seenServerEventKeys.add(`${row.userId}:${row.projectId}:${row.eventType}`);
    }

    if (actorKey && row.weight > 0) {
      collaborativeRows.push({
        actorKey,
        projectId: row.projectId,
        weight: row.weight,
      });
    }

    if (matchesActor(row.userId, row.sessionKey)) {
      actorSignals.push({
        projectId: row.projectId,
        eventType: row.eventType,
        weight: row.weight,
        durationSeconds: row.durationSeconds,
        createdAt: row.createdAt,
      });
      if (row.eventType === "LIKE") likedProjectIds.add(row.projectId);
      if (row.eventType === "BOOKMARK") bookmarkedProjectIds.add(row.projectId);
    }
  }

  for (const sub of params.subRows) {
    if (seenServerEventKeys.has(`${sub.subscriberId}:${sub.projectId}:SUBSCRIBE`)) continue;
    collaborativeRows.push({
      actorKey: `u:${sub.subscriberId}`,
      projectId: sub.projectId,
      weight: 6.0,
    });
    if (params.userId && sub.subscriberId === params.userId) {
      actorSignals.push({
        projectId: sub.projectId,
        eventType: "SUBSCRIBE",
        weight: 6.0,
        createdAt: sub.createdAt,
      });
    }
  }

  for (const don of params.donationRows) {
    if (!don.donorId) continue;
    if (seenServerEventKeys.has(`${don.donorId}:${don.projectId}:DONATE`)) continue;
    collaborativeRows.push({
      actorKey: `u:${don.donorId}`,
      projectId: don.projectId,
      weight: 4.5,
    });
    if (params.userId && don.donorId === params.userId) {
      actorSignals.push({
        projectId: don.projectId,
        eventType: "DONATE",
        weight: 4.5,
        createdAt: don.createdAt,
      });
    }
  }

  for (const play of params.playtimeRows) {
    if (!play.userId || play.durationSeconds < 30) continue;
    if (seenServerEventKeys.has(`${play.userId}:${play.projectId}:PLAY_HEARTBEAT`)) continue;
    const w = computeEffectiveInteractionWeight("PLAY_HEARTBEAT", play.durationSeconds);
    collaborativeRows.push({
      actorKey: `u:${play.userId}`,
      projectId: play.projectId,
      weight: w,
    });
    if (params.userId && play.userId === params.userId) {
      actorSignals.push({
        projectId: play.projectId,
        eventType: "PLAY_HEARTBEAT",
        weight: w,
        durationSeconds: play.durationSeconds,
        createdAt: play.lastHeartbeatAt,
      });
    }
  }

  return { actorSignals, collaborativeRows, likedProjectIds, bookmarkedProjectIds };
}

export async function getPersonalizedRecommendations(params: {
  userId?: string | null;
  sessionKey?: string | null;
  limit: number;
  mood?: string;
  seedSlug?: string;
  diversity: number;
  context: "home" | "play_next" | "similar";
}): Promise<RecommendationResponse> {
  const world = await loadRecommendationWorldData();
  const { actorSignals, collaborativeRows, likedProjectIds, bookmarkedProjectIds } =
    buildActorAndCollaborativeSignals({
      userId: params.userId,
      sessionKey: params.sessionKey,
      interactionRows: world.interactionRows,
      subRows: world.subRows,
      donationRows: world.donationRows,
      playtimeRows: world.playtimeRows,
    });

  let seedProjectId: string | null = null;
  if (params.seedSlug) {
    const seedCand = world.candidates.find((c) => c.slug === params.seedSlug);
    if (seedCand) {
      seedProjectId = seedCand.id;
    } else {
      const [dbSeed] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.slug, params.seedSlug))
        .limit(1);
      seedProjectId = dbSeed?.id ?? null;
    }
  }

  const moodLocal = params.mood?.trim() ? computeLocalEmbedding(params.mood.trim()) : null;

  const ranked = rankRecommendations({
    candidates: world.candidates,
    userInteractions: actorSignals,
    forkEdges: world.allForkEdges,
    collaborativeRows,
    limit: params.limit,
    diversity: params.diversity,
    context: params.context,
    moodVector: moodLocal?.vector ?? null,
    moodFacets: moodLocal?.facets,
    seedProjectId,
  });

  const items: RecommendationItem[] = ranked.items.map((item) => {
    const card = world.cardById.get(item.project.id)!;
    return {
      project: card,
      score: item.score,
      channels: item.channels,
      matchedConcepts: item.matchedConcepts,
      reasons: item.reasons,
      userSignals: {
        liked: likedProjectIds.has(item.project.id),
        bookmarked: bookmarkedProjectIds.has(item.project.id),
      },
    };
  });

  const mode =
    ranked.profileSummary.interactionCount > 0
      ? params.userId
        ? "personalized"
        : "session"
      : "cold_start";

  return {
    items,
    profileSummary: {
      ...ranked.profileSummary,
      mode,
    },
  };
}

export async function getUserTasteProfile(userId: string): Promise<TasteProfileResponse> {
  const world = await loadRecommendationWorldData();
  const { actorSignals } = buildActorAndCollaborativeSignals({
    userId,
    interactionRows: world.interactionRows,
    subRows: world.subRows,
    donationRows: world.donationRows,
    playtimeRows: world.playtimeRows,
  });

  const projectsById = new Map(world.candidates.map((c) => [c.id, c]));
  const summary = summarizeTasteProfile({
    interactions: actorSignals,
    projectsById,
  });

  const recentRows = await db
    .select({
      eventType: userInteractions.eventType,
      weight: userInteractions.weight,
      createdAt: userInteractions.createdAt,
      projectSlug: projects.slug,
      projectTitle: projects.title,
    })
    .from(userInteractions)
    .innerJoin(projects, eq(userInteractions.projectId, projects.id))
    .where(eq(userInteractions.userId, userId))
    .orderBy(desc(userInteractions.createdAt))
    .limit(20);

  return {
    profileSummary: {
      mode: summary.interactionCount > 0 ? "personalized" : "cold_start",
      interactionCount: summary.interactionCount,
      topConcepts: summary.topConcepts.map((c) => c.concept),
      topEngines: summary.topEngines.map((e) => e.name),
      topGenres: summary.topGenres.map((g) => g.name),
    },
    topEngines: summary.topEngines,
    topGenres: summary.topGenres,
    topConcepts: summary.topConcepts,
    positiveAnchors: summary.positiveAnchors,
    dismissedSlugs: summary.dismissedSlugs,
    recentInteractions: recentRows.map((r) => ({
      projectSlug: r.projectSlug,
      projectTitle: r.projectTitle,
      eventType: r.eventType,
      weight: r.weight,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}
