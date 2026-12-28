import type { FastifyInstance } from "fastify";
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  CreateAchievementRequestSchema,
  CreateDevlogRequestSchema,
  CreateLeaderboardRequestSchema,
  CreateReviewRequestSchema,
  SubmitLeaderboardScoreRequestSchema,
  UpdateDevlogRequestSchema,
  type AchievementItem,
  type DevlogItem,
  type LeaderboardEntry,
  type LeaderboardWithEntries,
  type ReviewItem,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  db,
  forkEdges,
  leaderboardEntries,
  playtimeSessions,
  projectAchievements,
  projectDevlogs,
  projectLeaderboards,
  projectReviews,
  projects,
  subscriptions,
  userAchievements,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";
import {
  assertProjectVisibleToCaller,
  getProjectBySlugOrThrow,
  isProjectVisibleToCaller,
} from "./helpers.js";

const MAX_INHERITANCE_DEPTH = 8;

const UuidParamSchema = z.string().uuid("Expected valid UUID");

const LeaderboardQuerySchema = z.object({
  scope: z.enum(["local", "lineage"]).default("lineage"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const LeaderboardScoresQuerySchema = z.object({
  scope: z.enum(["local", "lineage"]).default("lineage"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

type ProjectRow = typeof projects.$inferSelect;
type UserRow = typeof users.$inferSelect;

interface AncestorProjectNode {
  project: ProjectRow;
  depth: number;
}

interface ResolvedBoard {
  row: typeof projectLeaderboards.$inferSelect;
  scope: "LOCAL" | "INHERITED";
  originProjectSlug: string;
  originProjectTitle: string;
}

interface ResolvedAchievement {
  row: typeof projectAchievements.$inferSelect;
  scope: "LOCAL" | "INHERITED";
  originProjectSlug: string;
}

function isCreatorOrModerator(user: UserRow | null, project: ProjectRow): boolean {
  return Boolean(user && (user.id === project.creatorId || user.isModerator));
}

function ensureReadableProject(project: ProjectRow, caller: UserRow | null): void {
  assertProjectVisibleToCaller(project, caller);
}

function ensureMutablePlayerTarget(project: ProjectRow): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Project "${project.slug}" is currently ${project.discoveryStatus.toLowerCase()}`,
    );
  }
}

async function hasActivePatronSubscription(projectId: string, userId: string): Promise<boolean> {
  const now = new Date();
  const [activeSub] = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(
      and(
        eq(subscriptions.projectId, projectId),
        eq(subscriptions.subscriberId, userId),
        eq(subscriptions.status, "ACTIVE"),
        gt(subscriptions.expiresAt, now),
      ),
    )
    .limit(1);
  return Boolean(activeSub);
}

async function walkProjectAncestors(
  projectId: string,
  maxDepth = MAX_INHERITANCE_DEPTH,
  caller: UserRow | null = null,
): Promise<AncestorProjectNode[]> {
  const ancestors: AncestorProjectNode[] = [];
  const visited = new Set<string>([projectId]);
  let currentId = projectId;

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const [edge] = await db
      .select({ parentProjectId: forkEdges.parentProjectId })
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, currentId))
      .limit(1);

    if (!edge || visited.has(edge.parentProjectId)) {
      break;
    }
    visited.add(edge.parentProjectId);

    const [parent] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, edge.parentProjectId))
      .limit(1);

    if (!parent || !isProjectVisibleToCaller(parent, caller)) {
      break;
    }

    ancestors.push({ project: parent, depth });
    currentId = parent.id;
  }

  return ancestors;
}

async function getVerifiedPlaytimeSeconds(projectId: string, userId: string): Promise<number> {
  const [row] = await db
    .select({
      total: sql<number>`COALESCE(SUM(${playtimeSessions.durationSeconds}), 0)::int`,
    })
    .from(playtimeSessions)
    .where(
      and(
        eq(playtimeSessions.projectId, projectId),
        eq(playtimeSessions.userId, userId),
        eq(playtimeSessions.verified, true),
      ),
    );
  return Math.max(0, row?.total ?? 0);
}

function formatDevlogItem(
  row: typeof projectDevlogs.$inferSelect,
  author: Pick<UserRow, "displayName" | "avatarUrl"> | null,
  canViewPatronOnly: boolean,
): DevlogItem {
  const locked = row.visibility === "PATRON_ONLY" && !canViewPatronOnly;
  return {
    id: row.id,
    projectId: row.projectId,
    authorId: row.authorId,
    authorName: author?.displayName ?? "Creator",
    authorAvatarUrl: author?.avatarUrl ?? null,
    title: row.title,
    bodyMarkdown: locked ? null : row.bodyMarkdown,
    visibility: row.visibility,
    locked,
    releaseTag: row.releaseTag ?? null,
    coverMediaUrl: locked ? null : (row.coverMediaUrl ?? null),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function formatReviewItem(
  row: typeof projectReviews.$inferSelect,
  author: Pick<UserRow, "id" | "displayName" | "githubLogin" | "avatarUrl">,
): ReviewItem {
  return {
    id: row.id,
    projectId: row.projectId,
    author: {
      id: author.id,
      displayName: author.displayName,
      githubLogin: author.githubLogin ?? null,
      avatarUrl: author.avatarUrl ?? null,
    },
    rating: row.rating,
    title: row.title,
    body: row.body,
    verifiedPlaytimeSecondsAtPost: row.verifiedPlaytimeSecondsAtPost,
    helpfulCount: row.helpfulCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function resolveBoardsForProject(
  project: ProjectRow,
  caller: UserRow | null = null,
): Promise<ResolvedBoard[]> {
  const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, caller);
  const allProjectIds = [project.id, ...ancestors.map((a) => a.project.id)];
  const projectMap = new Map<string, ProjectRow>([
    [project.id, project],
    ...ancestors.map((a): [string, ProjectRow] => [a.project.id, a.project]),
  ]);

  const rows = await db
    .select()
    .from(projectLeaderboards)
    .where(inArray(projectLeaderboards.projectId, allProjectIds))
    .orderBy(asc(projectLeaderboards.createdAt));

  const boardsByProjectId = new Map<string, Array<typeof projectLeaderboards.$inferSelect>>();
  for (const row of rows) {
    const list = boardsByProjectId.get(row.projectId) ?? [];
    list.push(row);
    boardsByProjectId.set(row.projectId, list);
  }

  const resolved: ResolvedBoard[] = [];
  const seenKeys = new Set<string>();

  // Local boards take precedence over inherited ancestor boards with the same boardKey
  for (const pid of allProjectIds) {
    const ownerProject = projectMap.get(pid)!;
    const isLocal = pid === project.id;
    const projectBoards = boardsByProjectId.get(pid) ?? [];
    for (const board of projectBoards) {
      if (seenKeys.has(board.boardKey)) continue;
      seenKeys.add(board.boardKey);
      resolved.push({
        row: board,
        scope: isLocal ? "LOCAL" : "INHERITED",
        originProjectSlug: ownerProject.slug,
        originProjectTitle: ownerProject.title,
      });
    }
  }

  return resolved;
}

async function resolveSingleBoardForProject(
  project: ProjectRow,
  boardKey: string,
  caller: UserRow | null = null,
): Promise<ResolvedBoard | null> {
  const [local] = await db
    .select()
    .from(projectLeaderboards)
    .where(
      and(
        eq(projectLeaderboards.projectId, project.id),
        eq(projectLeaderboards.boardKey, boardKey),
      ),
    )
    .limit(1);

  if (local) {
    return {
      row: local,
      scope: "LOCAL",
      originProjectSlug: project.slug,
      originProjectTitle: project.title,
    };
  }

  const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, caller);
  for (const anc of ancestors) {
    const [ancBoard] = await db
      .select()
      .from(projectLeaderboards)
      .where(
        and(
          eq(projectLeaderboards.projectId, anc.project.id),
          eq(projectLeaderboards.boardKey, boardKey),
        ),
      )
      .limit(1);
    if (ancBoard) {
      return {
        row: ancBoard,
        scope: "INHERITED",
        originProjectSlug: anc.project.slug,
        originProjectTitle: anc.project.title,
      };
    }
  }

  return null;
}

async function queryBoardScores(params: {
  board: typeof projectLeaderboards.$inferSelect;
  projectId: string;
  scope: "local" | "lineage";
  limit: number;
  offset?: number;
}): Promise<{ total: number; entries: LeaderboardEntry[] }> {
  const { board, projectId, scope, limit, offset = 0 } = params;

  const whereCondition =
    scope === "local"
      ? and(
          eq(leaderboardEntries.leaderboardId, board.id),
          eq(leaderboardEntries.projectId, projectId),
        )
      : and(
          eq(leaderboardEntries.leaderboardId, board.id),
          eq(projects.discoveryStatus, "PUBLIC"),
          or(isNull(forkEdges.id), eq(forkEdges.verifiedLineage, true)),
        );

  const [countRow] =
    scope === "local"
      ? await db
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(leaderboardEntries)
          .where(whereCondition)
      : await db
          .select({ total: sql<number>`COUNT(*)::int` })
          .from(leaderboardEntries)
          .innerJoin(projects, eq(leaderboardEntries.projectId, projects.id))
          .leftJoin(forkEdges, eq(forkEdges.childProjectId, projects.id))
          .where(whereCondition);

  const orderPrimary =
    board.sortDirection === "ASC" ? asc(leaderboardEntries.score) : desc(leaderboardEntries.score);

  const rows =
    scope === "local"
      ? await db
          .select({
            entry: leaderboardEntries,
            user: {
              id: users.id,
              displayName: users.displayName,
              githubLogin: users.githubLogin,
              avatarUrl: users.avatarUrl,
            },
            proj: {
              id: projects.id,
              slug: projects.slug,
              title: projects.title,
            },
          })
          .from(leaderboardEntries)
          .innerJoin(users, eq(leaderboardEntries.userId, users.id))
          .innerJoin(projects, eq(leaderboardEntries.projectId, projects.id))
          .where(whereCondition)
          .orderBy(orderPrimary, asc(leaderboardEntries.achievedAt))
          .limit(limit)
          .offset(offset)
      : await db
          .select({
            entry: leaderboardEntries,
            user: {
              id: users.id,
              displayName: users.displayName,
              githubLogin: users.githubLogin,
              avatarUrl: users.avatarUrl,
            },
            proj: {
              id: projects.id,
              slug: projects.slug,
              title: projects.title,
            },
          })
          .from(leaderboardEntries)
          .innerJoin(users, eq(leaderboardEntries.userId, users.id))
          .innerJoin(projects, eq(leaderboardEntries.projectId, projects.id))
          .leftJoin(forkEdges, eq(forkEdges.childProjectId, projects.id))
          .where(whereCondition)
          .orderBy(orderPrimary, asc(leaderboardEntries.achievedAt))
          .limit(limit)
          .offset(offset);

  return {
    total: countRow?.total ?? 0,
    entries: rows.map((r, idx) => ({
      id: r.entry.id,
      rank: offset + idx + 1,
      userId: r.user.id,
      displayName: r.user.displayName,
      githubLogin: r.user.githubLogin ?? null,
      avatarUrl: r.user.avatarUrl ?? null,
      projectId: r.proj.id,
      projectSlug: r.proj.slug,
      projectTitle: r.proj.title,
      score: r.entry.score,
      metadataJson: r.entry.metadataJson ?? {},
      achievedAt: r.entry.achievedAt.toISOString(),
    })),
  };
}

async function resolveAchievementsForProject(
  project: ProjectRow,
  caller: UserRow | null = null,
): Promise<ResolvedAchievement[]> {
  const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, caller);
  const allProjectIds = [project.id, ...ancestors.map((a) => a.project.id)];
  const projectMap = new Map<string, ProjectRow>([
    [project.id, project],
    ...ancestors.map((a): [string, ProjectRow] => [a.project.id, a.project]),
  ]);

  const rows = await db
    .select()
    .from(projectAchievements)
    .where(inArray(projectAchievements.projectId, allProjectIds))
    .orderBy(asc(projectAchievements.createdAt));

  const byProjectId = new Map<string, Array<typeof projectAchievements.$inferSelect>>();
  for (const row of rows) {
    const list = byProjectId.get(row.projectId) ?? [];
    list.push(row);
    byProjectId.set(row.projectId, list);
  }

  const resolved: ResolvedAchievement[] = [];
  const seenCodes = new Set<string>();

  for (const pid of allProjectIds) {
    const ownerProject = projectMap.get(pid)!;
    const isLocal = pid === project.id;
    const list = byProjectId.get(pid) ?? [];
    for (const ach of list) {
      if (seenCodes.has(ach.code)) continue;
      seenCodes.add(ach.code);
      resolved.push({
        row: ach,
        scope: isLocal ? "LOCAL" : "INHERITED",
        originProjectSlug: ownerProject.slug,
      });
    }
  }

  return resolved;
}

async function resolveSingleAchievementForProject(
  project: ProjectRow,
  code: string,
  caller: UserRow | null = null,
): Promise<ResolvedAchievement | null> {
  const [local] = await db
    .select()
    .from(projectAchievements)
    .where(and(eq(projectAchievements.projectId, project.id), eq(projectAchievements.code, code)))
    .limit(1);

  if (local) {
    return {
      row: local,
      scope: "LOCAL",
      originProjectSlug: project.slug,
    };
  }

  const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, caller);
  for (const anc of ancestors) {
    const [ancAch] = await db
      .select()
      .from(projectAchievements)
      .where(
        and(eq(projectAchievements.projectId, anc.project.id), eq(projectAchievements.code, code)),
      )
      .limit(1);
    if (ancAch) {
      return {
        row: ancAch,
        scope: "INHERITED",
        originProjectSlug: anc.project.slug,
      };
    }
  }

  return null;
}

export async function socialRoutes(app: FastifyInstance): Promise<void> {
  // ============================================================================
  // 1. Creator Devlogs (PUBLIC + PATRON_ONLY gated)
  // ============================================================================

  app.get("/api/projects/:slug/devlogs", async (request) => {
    const { slug } = request.params as { slug: string };
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, caller);

    const isCreatorOrMod = isCreatorOrModerator(caller, project);
    const canViewPatronOnly =
      isCreatorOrMod || (caller ? await hasActivePatronSubscription(project.id, caller.id) : false);

    const rows = await db
      .select({
        devlog: projectDevlogs,
        author: {
          displayName: users.displayName,
          avatarUrl: users.avatarUrl,
        },
      })
      .from(projectDevlogs)
      .innerJoin(users, eq(projectDevlogs.authorId, users.id))
      .where(eq(projectDevlogs.projectId, project.id))
      .orderBy(desc(projectDevlogs.createdAt));

    return {
      devlogs: rows.map((r) => formatDevlogItem(r.devlog, r.author, canViewPatronOnly)),
    };
  });

  app.post("/api/projects/:slug/devlogs", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (!isCreatorOrModerator(user, project)) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can post devlogs",
      );
    }

    const body = CreateDevlogRequestSchema.parse(request.body);
    const [inserted] = await db
      .insert(projectDevlogs)
      .values({
        projectId: project.id,
        authorId: user.id,
        title: body.title,
        bodyMarkdown: body.bodyMarkdown,
        visibility: body.visibility,
        releaseTag: body.releaseTag ?? null,
        coverMediaUrl: body.coverMediaUrl ?? null,
      })
      .returning();

    return reply.status(201).send({
      devlog: formatDevlogItem(inserted!, user, true),
    });
  });

  app.patch("/api/projects/:slug/devlogs/:devlogId", async (request) => {
    const user = await requireAuth(request);
    const { slug, devlogId } = request.params as { slug: string; devlogId: string };
    const validDevlogId = UuidParamSchema.parse(devlogId);
    const project = await getProjectBySlugOrThrow(slug);

    if (!isCreatorOrModerator(user, project)) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can edit devlogs",
      );
    }

    const [existing] = await db
      .select()
      .from(projectDevlogs)
      .where(and(eq(projectDevlogs.id, validDevlogId), eq(projectDevlogs.projectId, project.id)))
      .limit(1);

    if (!existing) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Devlog not found");
    }

    const body = UpdateDevlogRequestSchema.parse(request.body);
    const [updated] = await db
      .update(projectDevlogs)
      .set({
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.bodyMarkdown !== undefined ? { bodyMarkdown: body.bodyMarkdown } : {}),
        ...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
        ...(body.releaseTag !== undefined ? { releaseTag: body.releaseTag } : {}),
        ...(body.coverMediaUrl !== undefined ? { coverMediaUrl: body.coverMediaUrl } : {}),
        updatedAt: new Date(),
      })
      .where(eq(projectDevlogs.id, existing.id))
      .returning();

    const [author] = await db
      .select({ displayName: users.displayName, avatarUrl: users.avatarUrl })
      .from(users)
      .where(eq(users.id, updated!.authorId))
      .limit(1);

    return {
      devlog: formatDevlogItem(updated!, author ?? user, true),
    };
  });

  app.delete("/api/projects/:slug/devlogs/:devlogId", async (request) => {
    const user = await requireAuth(request);
    const { slug, devlogId } = request.params as { slug: string; devlogId: string };
    const validDevlogId = UuidParamSchema.parse(devlogId);
    const project = await getProjectBySlugOrThrow(slug);

    if (!isCreatorOrModerator(user, project)) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can delete devlogs",
      );
    }

    const deleted = await db
      .delete(projectDevlogs)
      .where(and(eq(projectDevlogs.id, validDevlogId), eq(projectDevlogs.projectId, project.id)))
      .returning({ id: projectDevlogs.id });

    if (deleted.length === 0) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Devlog not found");
    }

    return { deleted: true, id: validDevlogId };
  });

  // ============================================================================
  // 2. Playtime-Gated Reviews
  // ============================================================================

  app.get("/api/projects/:slug/reviews", async (request) => {
    const { slug } = request.params as { slug: string };
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, caller);

    const rows = await db
      .select({
        review: projectReviews,
        author: {
          id: users.id,
          displayName: users.displayName,
          githubLogin: users.githubLogin,
          avatarUrl: users.avatarUrl,
        },
      })
      .from(projectReviews)
      .innerJoin(users, eq(projectReviews.authorId, users.id))
      .where(eq(projectReviews.projectId, project.id))
      .orderBy(desc(projectReviews.createdAt));

    const totalReviews = rows.length;
    const averageRating =
      totalReviews > 0
        ? Number((rows.reduce((sum, r) => sum + r.review.rating, 0) / totalReviews).toFixed(2))
        : 0;

    const minPlaytimeSeconds = env.REVIEW_MIN_PLAYTIME_SECONDS;
    const viewerVerifiedPlaytimeSeconds = caller
      ? await getVerifiedPlaytimeSeconds(project.id, caller.id)
      : 0;
    const viewerCanReview = Boolean(
      caller &&
      caller.id !== project.creatorId &&
      viewerVerifiedPlaytimeSeconds >= minPlaytimeSeconds,
    );

    return {
      averageRating,
      totalReviews,
      minPlaytimeSeconds,
      viewerVerifiedPlaytimeSeconds,
      viewerCanReview,
      reviews: rows.map((r) => formatReviewItem(r.review, r.author)),
    };
  });

  app.post("/api/projects/:slug/reviews", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, user);
    ensureMutablePlayerTarget(project);

    if (user.id === project.creatorId) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Project creators cannot review their own project",
      );
    }

    const body = CreateReviewRequestSchema.parse(request.body);
    const requiredSeconds = env.REVIEW_MIN_PLAYTIME_SECONDS;
    const actualSeconds = await getVerifiedPlaytimeSeconds(project.id, user.id);

    if (actualSeconds < requiredSeconds) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `At least ${requiredSeconds}s of verified playtime is required before posting a review`,
        {
          requiredSeconds,
          actualSeconds,
        },
      );
    }

    const [existing] = await db
      .select()
      .from(projectReviews)
      .where(and(eq(projectReviews.projectId, project.id), eq(projectReviews.authorId, user.id)))
      .limit(1);

    const now = new Date();
    if (existing) {
      const [updated] = await db
        .update(projectReviews)
        .set({
          rating: body.rating,
          title: body.title,
          body: body.body,
          verifiedPlaytimeSecondsAtPost: actualSeconds,
          updatedAt: now,
        })
        .where(eq(projectReviews.id, existing.id))
        .returning();

      return reply.status(200).send({
        review: formatReviewItem(updated!, user),
        updated: true,
      });
    }

    const [inserted] = await db
      .insert(projectReviews)
      .values({
        projectId: project.id,
        authorId: user.id,
        rating: body.rating,
        title: body.title,
        body: body.body,
        verifiedPlaytimeSecondsAtPost: actualSeconds,
      })
      .returning();

    return reply.status(201).send({
      review: formatReviewItem(inserted!, user),
      updated: false,
    });
  });

  // ============================================================================
  // 3. Inheritable & Extensible Leaderboards
  // ============================================================================

  app.get("/api/projects/:slug/leaderboards", async (request) => {
    const { slug } = request.params as { slug: string };
    const query = LeaderboardQuerySchema.parse(request.query ?? {});
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, caller);

    const resolvedBoards = await resolveBoardsForProject(project, caller);
    const leaderboards: LeaderboardWithEntries[] = await Promise.all(
      resolvedBoards.map(async (b) => {
        const { entries } = await queryBoardScores({
          board: b.row,
          projectId: project.id,
          scope: query.scope,
          limit: query.limit,
        });
        return {
          id: b.row.id,
          projectId: b.row.projectId,
          boardKey: b.row.boardKey,
          title: b.row.title,
          unit: b.row.unit,
          sortDirection: b.row.sortDirection,
          scope: b.scope,
          originProjectSlug: b.originProjectSlug,
          originProjectTitle: b.originProjectTitle,
          entries,
        };
      }),
    );

    return { leaderboards };
  });

  app.post("/api/projects/:slug/leaderboards", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (!isCreatorOrModerator(user, project)) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can define leaderboards",
      );
    }

    const body = CreateLeaderboardRequestSchema.parse(request.body);
    const [existing] = await db
      .select({ id: projectLeaderboards.id })
      .from(projectLeaderboards)
      .where(
        and(
          eq(projectLeaderboards.projectId, project.id),
          eq(projectLeaderboards.boardKey, body.boardKey),
        ),
      )
      .limit(1);

    if (existing) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Leaderboard "${body.boardKey}" already exists on this project`,
      );
    }

    const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, user);
    let inheritedFromBoardId: string | null = null;
    for (const anc of ancestors) {
      const [ancBoard] = await db
        .select({ id: projectLeaderboards.id })
        .from(projectLeaderboards)
        .where(
          and(
            eq(projectLeaderboards.projectId, anc.project.id),
            eq(projectLeaderboards.boardKey, body.boardKey),
          ),
        )
        .limit(1);
      if (ancBoard) {
        inheritedFromBoardId = ancBoard.id;
        break;
      }
    }

    const [created] = await db
      .insert(projectLeaderboards)
      .values({
        projectId: project.id,
        boardKey: body.boardKey,
        title: body.title,
        unit: body.unit,
        sortDirection: body.sortDirection,
        inheritedFromBoardId,
      })
      .returning();

    return reply.status(201).send({
      leaderboard: {
        ...created!,
        scope: "LOCAL" as const,
        originProjectSlug: project.slug,
        originProjectTitle: project.title,
        entries: [],
      },
    });
  });

  app.get("/api/projects/:slug/leaderboards/:boardKey/scores", async (request) => {
    const { slug, boardKey } = request.params as { slug: string; boardKey: string };
    const query = LeaderboardScoresQuerySchema.parse(request.query ?? {});
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, caller);

    const resolved = await resolveSingleBoardForProject(project, boardKey, caller);
    if (!resolved) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Leaderboard "${boardKey}" not found`);
    }

    const { total, entries } = await queryBoardScores({
      board: resolved.row,
      projectId: project.id,
      scope: query.scope,
      limit: query.limit,
      offset: query.offset,
    });

    return {
      leaderboard: {
        id: resolved.row.id,
        projectId: resolved.row.projectId,
        boardKey: resolved.row.boardKey,
        title: resolved.row.title,
        unit: resolved.row.unit,
        sortDirection: resolved.row.sortDirection,
        scope: resolved.scope,
        originProjectSlug: resolved.originProjectSlug,
        originProjectTitle: resolved.originProjectTitle,
      },
      scope: query.scope,
      total,
      entries,
    };
  });

  app.post("/api/projects/:slug/leaderboards/:boardKey/scores", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug, boardKey } = request.params as { slug: string; boardKey: string };
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, user);
    ensureMutablePlayerTarget(project);

    const body = SubmitLeaderboardScoreRequestSchema.parse(request.body);
    const resolved = await resolveSingleBoardForProject(project, boardKey, user);
    if (!resolved) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Leaderboard "${boardKey}" not found`);
    }

    const now = new Date();
    const txResult = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(leaderboardEntries)
        .where(
          and(
            eq(leaderboardEntries.leaderboardId, resolved.row.id),
            eq(leaderboardEntries.userId, user.id),
            eq(leaderboardEntries.projectId, project.id),
          ),
        )
        .for("update");

      if (!existing) {
        const [inserted] = await tx
          .insert(leaderboardEntries)
          .values({
            leaderboardId: resolved.row.id,
            userId: user.id,
            projectId: project.id,
            score: body.score,
            metadataJson: body.metadata ?? {},
            achievedAt: now,
          })
          .returning();

        return { row: inserted!, improved: true, isNew: true };
      }

      const strictlyBetter =
        resolved.row.sortDirection === "ASC"
          ? body.score < existing.score
          : body.score > existing.score;

      if (!strictlyBetter) {
        return { row: existing, improved: false, isNew: false };
      }

      const [updated] = await tx
        .update(leaderboardEntries)
        .set({
          score: body.score,
          metadataJson: body.metadata ?? existing.metadataJson,
          achievedAt: now,
        })
        .where(eq(leaderboardEntries.id, existing.id))
        .returning();

      return { row: updated!, improved: true, isNew: false };
    });

    const entry = {
      id: txResult.row.id,
      userId: user.id,
      displayName: user.displayName,
      githubLogin: user.githubLogin ?? null,
      avatarUrl: user.avatarUrl ?? null,
      projectId: project.id,
      projectSlug: project.slug,
      projectTitle: project.title,
      score: txResult.row.score,
      metadataJson: txResult.row.metadataJson ?? {},
      achievedAt: txResult.row.achievedAt.toISOString(),
    };

    return reply.status(txResult.isNew ? 201 : 200).send({
      entry,
      improved: txResult.improved,
      leaderboard: {
        id: resolved.row.id,
        boardKey: resolved.row.boardKey,
        title: resolved.row.title,
        unit: resolved.row.unit,
        sortDirection: resolved.row.sortDirection,
        scope: resolved.scope,
        originProjectSlug: resolved.originProjectSlug,
        originProjectTitle: resolved.originProjectTitle,
      },
    });
  });

  // ============================================================================
  // 4. Inheritable & Extensible Achievements
  // ============================================================================

  app.get("/api/projects/:slug/achievements", async (request) => {
    const { slug } = request.params as { slug: string };
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, caller);

    const resolved = await resolveAchievementsForProject(project, caller);
    const achievementIds = resolved.map((a) => a.row.id);

    const unlockedMap = new Map<string, Date>();
    if (caller && achievementIds.length > 0) {
      const unlocks = await db
        .select()
        .from(userAchievements)
        .where(
          and(
            eq(userAchievements.userId, caller.id),
            inArray(userAchievements.achievementId, achievementIds),
          ),
        );
      for (const u of unlocks) {
        unlockedMap.set(u.achievementId, u.unlockedAt);
      }
    }

    const achievements: AchievementItem[] = resolved.map((a) => {
      const unlockedAt = unlockedMap.get(a.row.id);
      return {
        id: a.row.id,
        projectId: a.row.projectId,
        code: a.row.code,
        title: a.row.title,
        description: a.row.description,
        iconBadge: a.row.iconBadge,
        points: a.row.points,
        scope: a.scope,
        originProjectSlug: a.originProjectSlug,
        unlocked: Boolean(unlockedAt),
        unlockedAt: unlockedAt ? unlockedAt.toISOString() : null,
      };
    });

    return { achievements };
  });

  app.post("/api/projects/:slug/achievements", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (!isCreatorOrModerator(user, project)) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can define achievements",
      );
    }

    const body = CreateAchievementRequestSchema.parse(request.body);
    const [existing] = await db
      .select({ id: projectAchievements.id })
      .from(projectAchievements)
      .where(
        and(eq(projectAchievements.projectId, project.id), eq(projectAchievements.code, body.code)),
      )
      .limit(1);

    if (existing) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Achievement "${body.code}" already exists on this project`,
      );
    }

    const ancestors = await walkProjectAncestors(project.id, MAX_INHERITANCE_DEPTH, user);
    let inheritedFromAchievementId: string | null = null;
    for (const anc of ancestors) {
      const [ancAch] = await db
        .select({ id: projectAchievements.id })
        .from(projectAchievements)
        .where(
          and(
            eq(projectAchievements.projectId, anc.project.id),
            eq(projectAchievements.code, body.code),
          ),
        )
        .limit(1);
      if (ancAch) {
        inheritedFromAchievementId = ancAch.id;
        break;
      }
    }

    const [created] = await db
      .insert(projectAchievements)
      .values({
        projectId: project.id,
        code: body.code,
        title: body.title,
        description: body.description,
        iconBadge: body.iconBadge,
        points: body.points,
        inheritedFromAchievementId,
      })
      .returning();

    return reply.status(201).send({
      achievement: {
        id: created!.id,
        projectId: created!.projectId,
        code: created!.code,
        title: created!.title,
        description: created!.description,
        iconBadge: created!.iconBadge,
        points: created!.points,
        scope: "LOCAL" as const,
        originProjectSlug: project.slug,
        unlocked: false,
        unlockedAt: null,
      },
    });
  });

  app.post("/api/projects/:slug/achievements/:code/unlock", async (request) => {
    const user = await requireAuth(request);
    const { slug, code } = request.params as { slug: string; code: string };
    const project = await getProjectBySlugOrThrow(slug);
    ensureReadableProject(project, user);
    ensureMutablePlayerTarget(project);

    const resolved = await resolveSingleAchievementForProject(project, code, user);
    if (!resolved) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Achievement "${code}" not found`);
    }

    const inserted = await db
      .insert(userAchievements)
      .values({
        achievementId: resolved.row.id,
        userId: user.id,
        unlockedInProjectId: project.id,
      })
      .onConflictDoNothing({
        target: [userAchievements.achievementId, userAchievements.userId],
      })
      .returning();

    const [record] =
      inserted.length > 0
        ? inserted
        : await db
            .select()
            .from(userAchievements)
            .where(
              and(
                eq(userAchievements.achievementId, resolved.row.id),
                eq(userAchievements.userId, user.id),
              ),
            )
            .limit(1);

    const achievement: AchievementItem = {
      id: resolved.row.id,
      projectId: resolved.row.projectId,
      code: resolved.row.code,
      title: resolved.row.title,
      description: resolved.row.description,
      iconBadge: resolved.row.iconBadge,
      points: resolved.row.points,
      scope: resolved.scope,
      originProjectSlug: resolved.originProjectSlug,
      unlocked: true,
      unlockedAt: record?.unlockedAt.toISOString() ?? new Date().toISOString(),
    };

    return {
      achievement,
      unlocked: true,
      alreadyUnlocked: inserted.length === 0,
    };
  });
}
