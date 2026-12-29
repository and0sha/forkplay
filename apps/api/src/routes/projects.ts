import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt, ilike, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  BondConfirmRequestSchema,
  CheckoutSessionRequestSchema,
  computeFlattenedSplits,
  computeOnChainProjectId,
  computeRequiredUpstreamBps,
  CreateProjectRequestSchema,
  CreateTierRequestSchema,
  DonateRequestSchema,
  EthereumAddressSchema,
  formatBaseUnitsToUsdc,
  listingAndCurationStakeAbi,
  MAX_CURATOR_BPS,
  MAX_UPSTREAM_BPS,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
  previewPaymentBreakdownUsdc,
  ProjectRegistrationSigRequestSchema,
  ProjectsListQuerySchema,
  PublishProjectRequestSchema,
  revenueSplitDagAbi,
  SplitPreviewQuerySchema,
  SubscribeRequestSchema,
  SubscriptionQuoteRequestSchema,
  UpdateProjectRequestSchema,
  VouchProjectRequestSchema,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} from "@forkplay/shared";
import { OctokitClient } from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  checkoutSessions,
  creatorProfiles,
  curationEntries,
  curationLists,
  db,
  donations,
  forkEdges,
  indexedEvents,
  patronAccessRequests,
  processedWebhookDeliveries,
  projects,
  projectTiers,
  projectVouches,
  provenanceReports,
  releaseAssets,
  slugReservations,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptionPayments,
  subscriptions,
  userInteractions,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth, toUserSummary } from "../services/auth/session.js";
import {
  contractAddresses,
  executeSetPatronageTierConfig,
  isRpcAvailable,
  publicClient,
  readOnChainListingBond,
  recordIndexedEventTx,
  signPatronageTierQuote,
  signProjectRegistration,
  syncProjectTiersToChain,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { defaultPaymentAdapter, recordSplitLedgerEntries } from "../services/payments/adapter.js";
import { scanProjectProvenance, upsertProjectFingerprint } from "../services/provenance.js";
import { recordServerInteractionBestEffort } from "../services/recommendations.js";
import {
  evaluateProjectUnlocks,
  revokePatronPrivateRepoAccessIfIneligible,
} from "../services/unlocks.js";
import { AppError } from "../utils/errors.js";
import {
  acquireSubscriptionLock,
  assertProjectVisibleToCaller,
  computeSubscriptionExpiryMs,
  getFlattenedSplitsForProject,
  getProjectBySlugOrThrow,
  getProjectPayoutAddress,
  isProjectVisibleToCaller,
  loadProjectCardMetaMap,
  resolveRootInfoForProject,
  upsertProjectEmbeddingBounded,
} from "./helpers.js";

const SLUG_RESERVATION_TTL_MS = 30 * 60 * 1000;

async function resolveCuratorForPayment(
  projectId: string,
  curatorRefId?: string,
  caller?: { id: string; walletAddress?: string | null } | null,
): Promise<{
  curatorUserId: string;
  curatorWallet: string;
  curatorBps: number;
} | null> {
  if (!curatorRefId) return null;

  const [curatorUser] = await db.select().from(users).where(eq(users.id, curatorRefId)).limit(1);

  if (!curatorUser) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Referenced curator user not found");
  }

  if (caller) {
    if (curatorUser.id === caller.id) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Curator self-referral is not allowed",
      );
    }
    if (
      caller.walletAddress &&
      curatorUser.walletAddress &&
      curatorUser.walletAddress.toLowerCase() === caller.walletAddress.toLowerCase()
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Curator self-referral is not allowed",
      );
    }
  }

  const [activeRow] = await db
    .select({ entry: curationEntries })
    .from(curationEntries)
    .innerJoin(curationLists, eq(curationEntries.listId, curationLists.id))
    .where(
      and(
        eq(curationEntries.projectId, projectId),
        eq(curationEntries.curatorId, curatorRefId),
        eq(curationEntries.status, "ACTIVE"),
        eq(curationLists.isPublic, true),
        isNotNull(curationEntries.onChainStakeId),
        gt(curationEntries.curatorSplitBps, 0),
        sql`${curationEntries.stakeAmountUsdc}::numeric >= 5`,
      ),
    )
    .orderBy(desc(curationEntries.stakeAmountUsdc))
    .limit(1);

  if (!activeRow) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "curatorRefId must reference an active, publicly listed, on-chain staked curation entry (>= 5 USDC) for this project",
    );
  }

  if (!curatorUser.walletAddress) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Referenced curator does not have a payout wallet address",
    );
  }

  const bps = Math.min(MAX_CURATOR_BPS, activeRow.entry.curatorSplitBps);
  return {
    curatorUserId: curatorUser.id,
    curatorWallet: curatorUser.walletAddress,
    curatorBps: bps,
  };
}

function verifyStripeWebhookSignature(
  rawBody: Buffer,
  sigHeader: string | undefined,
  secret: string,
): boolean {
  if (!sigHeader || !secret) return false;
  const parts = sigHeader.split(",").map((p) => p.trim());
  const timestamp = parts.find((p) => p.startsWith("t="))?.slice(2);
  const signatures = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!timestamp || !/^\d+$/.test(timestamp) || signatures.length === 0) return false;

  const tsSec = Number.parseInt(timestamp, 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
    return false;
  }

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody.toString("utf8")}`)
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");

  return signatures.some((sig) => {
    if (!/^[a-fA-F0-9]{64}$/.test(sig)) return false;
    const providedBuf = Buffer.from(sig, "hex");
    return expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf);
  });
}

async function verifyGithubRepoAdminAccess(
  owner: string,
  repo: string,
  userOauthToken: string,
  expectedGithubId?: string | null,
): Promise<{ isAdmin: boolean; repoId: string | null }> {
  const staticFn = (
    OctokitClient as unknown as {
      verifyUserRepoAdmin?: (
        o: string,
        r: string,
        t: string,
        override?: unknown,
        expectedGithubId?: string | null,
      ) => Promise<boolean>;
    }
  ).verifyUserRepoAdmin;
  if (typeof staticFn === "function") {
    const isAdmin = await staticFn(
      owner,
      repo,
      userOauthToken,
      undefined,
      expectedGithubId ?? undefined,
    );
    return { isAdmin, repoId: null };
  }
  const client = new OctokitClient({ token: userOauthToken });
  const instFn = (
    client as unknown as {
      verifyUserRepoAdmin?: (
        o: string,
        r: string,
        t?: string,
        override?: unknown,
        expectedGithubId?: string | null,
      ) => Promise<boolean>;
    }
  ).verifyUserRepoAdmin;
  if (typeof instFn === "function") {
    const isAdmin = await instFn.call(
      client,
      owner,
      repo,
      userOauthToken,
      undefined,
      expectedGithubId ?? undefined,
    );
    const repoId = isAdmin ? await client.getRepoNumericId(owner, repo).catch(() => null) : null;
    return { isAdmin, repoId };
  }
  if (expectedGithubId) {
    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${userOauthToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "ForkPlay-API",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!userRes.ok) {
      return { isAdmin: false, repoId: null };
    }
    const authUser = (await userRes.json()) as { id?: number | string };
    if (authUser.id === undefined || String(authUser.id) !== String(expectedGithubId)) {
      return { isAdmin: false, repoId: null };
    }
  }
  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    {
      headers: {
        authorization: `Bearer ${userOauthToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "ForkPlay-API",
      },
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!res.ok) {
    return { isAdmin: false, repoId: null };
  }
  const data = (await res.json()) as {
    id?: number;
    permissions?: { admin?: boolean; maintain?: boolean };
  };
  return {
    isAdmin: data.permissions?.admin === true,
    repoId: data.id ? String(data.id) : null,
  };
}

export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects", async (request) => {
    const caller = await optionalAuth(request);
    const query = ProjectsListQuerySchema.parse(request.query);
    const conditions = [];

    if (query.status && query.status !== "PUBLIC") {
      if (!caller) {
        return { projects: [] };
      }
      conditions.push(eq(projects.discoveryStatus, query.status));
      if (!caller.isModerator) {
        conditions.push(eq(projects.creatorId, caller.id));
      }
    } else {
      conditions.push(eq(projects.discoveryStatus, "PUBLIC"));
    }

    if (query.engine) {
      conditions.push(ilike(projects.engine, `%${query.engine}%`));
    }
    if (query.language) {
      conditions.push(ilike(projects.language, `%${query.language}%`));
    }
    if (query.genre) {
      conditions.push(ilike(projects.genre, `%${query.genre}%`));
    }
    if (query.q) {
      const pattern = `%${query.q.trim()}%`;
      conditions.push(
        or(
          ilike(projects.title, pattern),
          ilike(projects.description, pattern),
          ilike(projects.slug, pattern),
        ),
      );
    }

    if (query.curatorSlug) {
      const [list] = await db
        .select()
        .from(curationLists)
        .where(eq(curationLists.slug, query.curatorSlug))
        .limit(1);

      const canViewList = Boolean(
        list && (list.isPublic || (caller && (caller.id === list.curatorId || caller.isModerator))),
      );
      if (!list || !canViewList) {
        return { projects: [] };
      }

      const entries = await db
        .select({ projectId: curationEntries.projectId })
        .from(curationEntries)
        .where(and(eq(curationEntries.listId, list.id), eq(curationEntries.status, "ACTIVE")));

      const ids = entries.map((e) => e.projectId);
      if (ids.length === 0) {
        return { projects: [] };
      }
      conditions.push(inArray(projects.id, ids));
    }

    const orderByClause =
      query.sort === "playtime"
        ? desc(projects.verifiedPlaytimeSeconds)
        : query.sort === "patrons"
          ? desc(projects.activePatronsCount)
          : query.sort === "newest"
            ? desc(projects.createdAt)
            : desc(projects.discoveryScore);

    const rows = await db
      .select({
        project: projects,
        creator: users,
      })
      .from(projects)
      .innerJoin(users, eq(projects.creatorId, users.id))
      .where(and(...conditions))
      .orderBy(orderByClause)
      .limit(100);

    const projectIds = rows.map((r) => r.project.id);
    const edges =
      projectIds.length > 0
        ? await db.select().from(forkEdges).where(inArray(forkEdges.childProjectId, projectIds))
        : [];
    const edgeByChild = new Map(edges.map((e) => [e.childProjectId, e]));

    const stakes =
      projectIds.length > 0
        ? await db
            .select({
              projectId: curationEntries.projectId,
              totalStakeUsdc: sql<string>`COALESCE(SUM(${curationEntries.stakeAmountUsdc}), 0)`,
              count: sql<number>`COUNT(*)::int`,
            })
            .from(curationEntries)
            .where(
              and(
                inArray(curationEntries.projectId, projectIds),
                eq(curationEntries.status, "ACTIVE"),
              ),
            )
            .groupBy(curationEntries.projectId)
        : [];
    const stakeByProject = new Map(stakes.map((s) => [s.projectId, s]));
    const cardMetaMap = await loadProjectCardMetaMap(projectIds);

    return {
      projects: rows.map((r) => {
        const cardMeta = cardMetaMap.get(r.project.id);
        return {
          ...r.project,
          coverMediaUrl: cardMeta?.coverMediaUrl ?? null,
          hasSandbox: Boolean(
            cardMeta?.hasSandbox ||
            (r.project.forkplayJson as { sandbox?: unknown } | null)?.sandbox,
          ),
          creator: toUserSummary(r.creator),
          forkEdge: edgeByChild.get(r.project.id) ?? null,
          curationSummary: stakeByProject.get(r.project.id) ?? {
            totalStakeUsdc: "0",
            count: 0,
          },
        };
      }),
    };
  });

  async function issueRegistrationSignatureForSlug(params: {
    user: typeof users.$inferSelect;
    slug: string;
    payoutAddress?: string;
    parentSlug?: string;
    upstreamBps: number;
    minUpstreamBps: number;
  }) {
    const { user, slug } = params;
    const now = new Date();
    await db.delete(slugReservations).where(lt(slugReservations.expiresAt, now));

    const [existingProject] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, slug))
      .limit(1);

    if (existingProject && existingProject.creatorId !== user.id && !user.isModerator) {
      throw new AppError(409, ApiErrorCode.CONFLICT, `Slug "${slug}" is already taken`);
    }

    const [existingReservation] = await db
      .select()
      .from(slugReservations)
      .where(and(eq(slugReservations.slug, slug), gt(slugReservations.expiresAt, now)))
      .limit(1);

    if (existingReservation && existingReservation.userId !== user.id && !user.isModerator) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Slug "${slug}" is currently reserved by another creator`,
      );
    }

    const [creatorProfile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, user.id))
      .limit(1);

    const resolvedPayout = (
      params.payoutAddress ??
      creatorProfile?.payoutAddress ??
      user.walletAddress
    )?.trim();

    if (!resolvedPayout || !/^0x[a-fA-F0-9]{40}$/.test(resolvedPayout)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "A connected wallet address or payoutAddress is required to sign on-chain registration",
      );
    }

    let parentId = ZERO_BYTES32 as `0x${string}`;
    let upstreamBps = 0;
    const minUpstreamBps = params.minUpstreamBps;

    if (params.parentSlug) {
      if (params.parentSlug === slug) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Project cannot fork itself");
      }
      const parentProject = await getProjectBySlugOrThrow(params.parentSlug);
      assertProjectVisibleToCaller(parentProject, user);
      const rootInfo = await resolveRootInfoForProject(parentProject.id);
      const requiredUpstreamBps = computeRequiredUpstreamBps(
        rootInfo.depth + 1,
        rootInfo.effectiveMinUpstreamBps,
        rootInfo.rootMinUpstreamBps,
      );
      if (params.upstreamBps > MAX_UPSTREAM_BPS || minUpstreamBps > MAX_UPSTREAM_BPS) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `upstreamBps and minUpstreamBps cannot exceed ${MAX_UPSTREAM_BPS} bps`,
        );
      }
      if (minUpstreamBps < rootInfo.effectiveMinUpstreamBps) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `minUpstreamBps (${minUpstreamBps}) must be >= parent effective minUpstreamBps (${rootInfo.effectiveMinUpstreamBps})`,
        );
      }
      if (params.upstreamBps < requiredUpstreamBps) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `upstreamBps (${params.upstreamBps}) is below required upstream minimum (${requiredUpstreamBps})`,
        );
      }
      parentId = (parentProject.onChainProjectId ??
        computeOnChainProjectId(parentProject.slug)) as `0x${string}`;
      upstreamBps = params.upstreamBps;
    } else if (params.upstreamBps !== 0) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Root project registration must have upstreamBps === 0",
      );
    }

    if (!existingReservation) {
      const [activeCountRow] = await db
        .select({ count: sql<number>`COUNT(*)::int` })
        .from(slugReservations)
        .where(and(eq(slugReservations.userId, user.id), gt(slugReservations.expiresAt, now)));
      if ((activeCountRow?.count ?? 0) >= 5) {
        throw new AppError(
          429,
          ApiErrorCode.VALIDATION_ERROR,
          "Maximum of 5 active slug reservations per user reached",
        );
      }
    }

    await db
      .insert(slugReservations)
      .values({
        slug,
        userId: user.id,
        expiresAt: new Date(now.getTime() + SLUG_RESERVATION_TTL_MS),
      })
      .onConflictDoUpdate({
        target: slugReservations.slug,
        set: {
          userId: user.id,
          expiresAt: new Date(now.getTime() + SLUG_RESERVATION_TTL_MS),
        },
      });

    const projectId = computeOnChainProjectId(slug);
    return signProjectRegistration({
      projectId,
      payout: resolvedPayout as `0x${string}`,
      parentId,
      upstreamBps,
      minUpstreamBps,
    });
  }

  app.post("/api/projects/registration-sig", async (request) => {
    const user = await requireAuth(request);
    const body = ProjectRegistrationSigRequestSchema.parse(request.body);
    return issueRegistrationSignatureForSlug({
      user,
      slug: body.slug,
      payoutAddress: body.payoutAddress,
      parentSlug: body.parentSlug,
      upstreamBps: body.upstreamBps,
      minUpstreamBps: body.minUpstreamBps,
    });
  });

  app.post("/api/projects/:slug/registration-sig", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const body = ProjectRegistrationSigRequestSchema.parse({
      ...rawBody,
      slug,
    });
    return issueRegistrationSignatureForSlug({
      user,
      slug,
      payoutAddress: body.payoutAddress,
      parentSlug: body.parentSlug,
      upstreamBps: body.upstreamBps,
      minUpstreamBps: body.minUpstreamBps,
    });
  });

  app.post("/api/projects", async (request, reply) => {
    const user = await requireAuth(request);
    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const hasExplicitMinUpstream = rawBody.defaultMinUpstreamBps !== undefined;
    const body = CreateProjectRequestSchema.parse(request.body);

    const [existing] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, body.slug))
      .limit(1);

    if (existing) {
      throw new AppError(409, ApiErrorCode.CONFLICT, `Slug "${body.slug}" is already taken`);
    }

    const now = new Date();
    const [reservation] = await db
      .select()
      .from(slugReservations)
      .where(and(eq(slugReservations.slug, body.slug), gt(slugReservations.expiresAt, now)))
      .limit(1);

    if (reservation && reservation.userId !== user.id && !user.isModerator) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Slug "${body.slug}" is currently reserved by another creator`,
      );
    }

    if (body.forkplayJson && body.forkplayJson.slug !== body.slug) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "forkplayJson.slug must match project slug",
      );
    }

    const onChainProjectId = computeOnChainProjectId(body.slug);

    let verifiedEvent: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    if (body.txHash) {
      verifiedEvent = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.revenueSplitDag,
        abi: revenueSplitDagAbi,
        expectedEventName: "ProjectRegistered",
        predicate: (args) =>
          typeof args.projectId === "string" &&
          args.projectId.toLowerCase() === onChainProjectId.toLowerCase(),
      });
    }

    const [creatorProfile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, user.id))
      .limit(1);

    const payoutAddress = (
      creatorProfile?.payoutAddress ??
      user.walletAddress ??
      "0x0000000000000000000000000000000000000001"
    ).toLowerCase();

    const flattened = computeFlattenedSplits({
      payout: payoutAddress,
      upstreamBps: 0,
    });

    const createdProject = await db.transaction(async (tx) => {
      let effectiveMinUpstreamBps = body.defaultMinUpstreamBps;
      if (verifiedEvent) {
        const eventProjectId =
          typeof verifiedEvent.args.projectId === "string"
            ? verifiedEvent.args.projectId.toLowerCase()
            : null;
        const eventParentId =
          typeof verifiedEvent.args.parentId === "string"
            ? verifiedEvent.args.parentId.toLowerCase()
            : null;
        const eventPayout =
          typeof verifiedEvent.args.payout === "string"
            ? verifiedEvent.args.payout.toLowerCase()
            : null;
        const eventUpstreamBps = Number(verifiedEvent.args.upstreamBps ?? -1);
        const eventMinUpstreamBps = Number(verifiedEvent.args.minUpstreamBps ?? -1);

        if (!eventProjectId || eventProjectId !== onChainProjectId.toLowerCase()) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered txHash does not match this project's onChainProjectId",
          );
        }
        if (eventParentId !== ZERO_BYTES32.toLowerCase()) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "Root ProjectRegistered event must have parentId == ZERO_BYTES32",
          );
        }
        if (!eventPayout || eventPayout !== payoutAddress) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered on-chain payout does not match creator payout address",
          );
        }
        if (eventUpstreamBps !== 0) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "Root ProjectRegistered event must have upstreamBps == 0",
          );
        }
        if (hasExplicitMinUpstream) {
          if (eventMinUpstreamBps !== body.defaultMinUpstreamBps) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              "ProjectRegistered on-chain minUpstreamBps does not match defaultMinUpstreamBps",
            );
          }
        } else if (eventMinUpstreamBps >= 0 && eventMinUpstreamBps <= 5000) {
          effectiveMinUpstreamBps = eventMinUpstreamBps;
        } else {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered on-chain minUpstreamBps is out of allowed bounds",
          );
        }

        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedEvent.contractAddress,
          eventName: verifiedEvent.eventName,
          txHash: body.txHash!,
          logIndex: verifiedEvent.logIndex,
          blockNumber: verifiedEvent.blockNumber,
          payloadJson: verifiedEvent.args,
        });
        if (!dedup.inserted) {
          const [existingCfg] = await tx
            .select({ id: splitConfigs.id })
            .from(splitConfigs)
            .where(eq(splitConfigs.txHash, body.txHash!.toLowerCase()))
            .limit(1);
          if (existingCfg) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
        }
      }

      const [project] = await tx
        .insert(projects)
        .values({
          creatorId: user.id,
          slug: body.slug,
          title: body.title,
          description: body.description,
          engine: body.engine,
          language: body.language,
          buildFromScratch: body.buildFromScratch,
          genre: body.genre ?? null,
          githubOwner: body.githubOwner,
          githubRepo: body.githubRepo,
          githubRepoVerified: false,
          defaultBranch: body.defaultBranch,
          discoveryStatus: verifiedEvent ? "PENDING_BOND" : "DRAFT",
          listingBondStatus: "NONE",
          timeDelayedEnabled: body.timeDelayedEnabled,
          defaultMinUpstreamBps: effectiveMinUpstreamBps,
          forkplayJson: body.forkplayJson ?? null,
          onChainProjectId,
        })
        .returning();

      if (!project) {
        throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to insert project");
      }

      const [splitCfg] = await tx
        .insert(splitConfigs)
        .values({
          projectId: project.id,
          onChainSplitId: onChainProjectId,
          splitHash: flattened.splitHash,
          depth: flattened.depth,
          totalBps: flattened.totalBps,
          txHash: body.txHash ?? null,
          syncedAt: body.txHash ? new Date() : null,
        })
        .returning();

      if (splitCfg) {
        await tx.insert(splitRecipients).values({
          splitConfigId: splitCfg.id,
          recipientProjectId: project.id,
          recipientAddress: payoutAddress,
          role: "CREATOR",
          bps: 10_000,
          depthFromChild: 0,
        });
      }

      if (body.files && body.files.length > 0) {
        await upsertProjectFingerprint(tx, project.id, body.files);
      }

      await tx.delete(slugReservations).where(eq(slugReservations.slug, body.slug));

      return project;
    });

    if ((!body.files || body.files.length === 0) && env.GITHUB_TOKEN) {
      try {
        const octokit = new OctokitClient({ token: env.GITHUB_TOKEN });
        const snapshot = await octokit.fetchRepoSourceSnapshot(
          createdProject.githubOwner,
          createdProject.githubRepo,
        );
        if (snapshot.length > 0) {
          await upsertProjectFingerprint(db, createdProject.id, snapshot);
        }
      } catch {
        // Non-fatal
      }
    }

    await recalculateProjectDiscoveryScore(db, createdProject.id);
    await upsertProjectEmbeddingBounded(createdProject.id);

    return reply.status(201).send({ project: createdProject });
  });

  app.get("/api/projects/:slug", async (request) => {
    const { slug } = request.params as { slug: string };
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);

    const isCreatorOrMod = Boolean(
      caller && (caller.id === project.creatorId || caller.isModerator),
    );
    if (
      (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") &&
      !isProjectVisibleToCaller(project, caller)
    ) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
    }

    const [creator] = await db.select().from(users).where(eq(users.id, project.creatorId)).limit(1);

    const [creatorProfile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, project.creatorId))
      .limit(1);

    const tiers = await db
      .select()
      .from(projectTiers)
      .where(eq(projectTiers.projectId, project.id))
      .orderBy(projectTiers.sortOrder);

    const now = new Date();
    let activeSubscription: typeof subscriptions.$inferSelect | null = null;
    let activeTier: typeof projectTiers.$inferSelect | null = null;

    if (caller) {
      const [sub] = await db
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, project.id),
            eq(subscriptions.subscriberId, caller.id),
            eq(subscriptions.status, "ACTIVE"),
            gt(subscriptions.expiresAt, now),
          ),
        )
        .limit(1);
      if (sub) {
        activeSubscription = sub;
        activeTier = tiers.find((t) => t.id === sub.tierId) ?? null;
      }
    }

    const canAccessGatedBuilds = Boolean(
      isCreatorOrMod || (activeSubscription && (activeTier?.grantsGatedBuilds ?? true)),
    );
    const canAccessDevBranch = Boolean(
      isCreatorOrMod || (activeSubscription && (activeTier?.grantsPrivateBranch ?? true)),
    );
    const isFrozenOrBanned =
      project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED";

    const rawReleases = await db
      .select()
      .from(releaseAssets)
      .where(eq(releaseAssets.projectId, project.id))
      .orderBy(desc(releaseAssets.createdAt));

    const releases = rawReleases.map((asset) => {
      const lockedByFreeze = isFrozenOrBanned;
      const canAccessThisAsset =
        asset.kind === "DEV_BRANCH" ? canAccessDevBranch : canAccessGatedBuilds;
      const lockedByGate = asset.isGated && asset.unlockStatus === "GATED" && !canAccessThisAsset;

      const masked = lockedByFreeze || lockedByGate;
      return {
        ...asset,
        url: masked ? null : asset.url,
        githubBranch: masked ? null : asset.githubBranch,
        accessGranted: !masked,
        accessDeniedReason: lockedByFreeze
          ? `PROJECT_${project.discoveryStatus}`
          : lockedByGate
            ? "PATRON_TIER_REQUIRED"
            : null,
      };
    });

    const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId);
    const splitData = await getFlattenedSplitsForProject(project.id, payoutAddr);

    const [parentEdge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, project.id))
      .limit(1);

    let parentProject: { id: string; slug: string; title: string } | null = null;
    if (parentEdge) {
      const [p] = await db
        .select({
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          discoveryStatus: projects.discoveryStatus,
          creatorId: projects.creatorId,
        })
        .from(projects)
        .where(eq(projects.id, parentEdge.parentProjectId))
        .limit(1);
      if (p && isProjectVisibleToCaller(p, caller)) {
        parentProject = { id: p.id, slug: p.slug, title: p.title };
      }
    }

    const childEdges = await db
      .select({
        edge: forkEdges,
        child: {
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          discoveryStatus: projects.discoveryStatus,
          creatorId: projects.creatorId,
        },
      })
      .from(forkEdges)
      .innerJoin(projects, eq(forkEdges.childProjectId, projects.id))
      .where(eq(forkEdges.parentProjectId, project.id));

    const visibleChildEdges = childEdges.filter(
      (c) =>
        (c.child.discoveryStatus !== "DRAFT" && c.child.discoveryStatus !== "PENDING_BOND") ||
        isProjectVisibleToCaller(c.child, caller),
    );

    const reports = await db
      .select()
      .from(provenanceReports)
      .where(eq(provenanceReports.candidateProjectId, project.id))
      .orderBy(desc(provenanceReports.createdAt));

    const rawCurations = await db
      .select({
        entry: curationEntries,
        curator: users,
        list: curationLists,
      })
      .from(curationEntries)
      .innerJoin(users, eq(curationEntries.curatorId, users.id))
      .innerJoin(curationLists, eq(curationEntries.listId, curationLists.id))
      .where(and(eq(curationEntries.projectId, project.id), eq(curationEntries.status, "ACTIVE")));

    const activeCurations = rawCurations.filter(
      (c) => c.list.isPublic || (caller && (caller.id === c.list.curatorId || caller.isModerator)),
    );

    const accessRequests = isCreatorOrMod
      ? await db
          .select()
          .from(patronAccessRequests)
          .where(eq(patronAccessRequests.projectId, project.id))
          .orderBy(desc(patronAccessRequests.createdAt))
      : caller
        ? await db
            .select()
            .from(patronAccessRequests)
            .where(
              and(
                eq(patronAccessRequests.projectId, project.id),
                eq(patronAccessRequests.patronId, caller.id),
              ),
            )
            .orderBy(desc(patronAccessRequests.createdAt))
        : [];

    const cardMetaMap = await loadProjectCardMetaMap([project.id]);
    const cardMeta = cardMetaMap.get(project.id);

    let liked = false;
    let bookmarked = false;
    if (caller) {
      const interactions = await db
        .select({ eventType: userInteractions.eventType })
        .from(userInteractions)
        .where(
          and(
            eq(userInteractions.userId, caller.id),
            eq(userInteractions.projectId, project.id),
            inArray(userInteractions.eventType, ["LIKE", "BOOKMARK"]),
          ),
        );
      liked = interactions.some((i) => i.eventType === "LIKE");
      bookmarked = interactions.some((i) => i.eventType === "BOOKMARK");
    }

    let bondReleaseEligibleAt: string | null = null;
    if (project.listingBondStatus === "BONDED") {
      let postedAtMs: number | null = null;
      if (project.onChainProjectId && (await isRpcAvailable()).ok) {
        try {
          const liveBond = await readOnChainListingBond(project.onChainProjectId as `0x${string}`);
          if (liveBond.active && liveBond.postedAt > 0n) {
            postedAtMs = Number(liveBond.postedAt) * 1000;
          }
        } catch {
          // Fallback to indexed event / project timestamp
        }
      }
      if (postedAtMs === null) {
        const expectedProjectId = (
          project.onChainProjectId ?? computeOnChainProjectId(project.slug)
        ).toLowerCase();
        const [bondEvt] = await db
          .select({ processedAt: indexedEvents.processedAt })
          .from(indexedEvents)
          .where(
            and(
              eq(indexedEvents.eventName, "ListingBondPosted"),
              sql`lower(COALESCE(${indexedEvents.payloadJson}->>'projectId', '')) = ${expectedProjectId}`,
            ),
          )
          .orderBy(desc(indexedEvents.processedAt))
          .limit(1);
        postedAtMs = (bondEvt?.processedAt ?? project.updatedAt ?? project.createdAt).getTime();
      }
      bondReleaseEligibleAt = new Date(postedAtMs + 30 * 86400_000).toISOString();
    }

    return {
      project: {
        ...project,
        coverMediaUrl: cardMeta?.coverMediaUrl ?? null,
        hasSandbox: Boolean(
          cardMeta?.hasSandbox || (project.forkplayJson as { sandbox?: unknown } | null)?.sandbox,
        ),
      },
      creator: creator ? toUserSummary(creator) : null,
      creatorProfile: creatorProfile ?? null,
      tiers,
      releases,
      frozen: isFrozenOrBanned,
      splitConfig: splitData.splitConfig,
      splitRecipients: splitData.splits,
      parentFork: parentEdge ? { edge: parentEdge, project: parentProject } : null,
      childForks: visibleChildEdges.map((c) => ({
        edge: c.edge,
        project: {
          id: c.child.id,
          slug: c.child.slug,
          title: c.child.title,
          discoveryStatus: c.child.discoveryStatus,
        },
      })),
      provenanceReports: reports,
      curatorEntries: activeCurations.map((c) => ({
        ...c.entry,
        curator: toUserSummary(c.curator),
        list: { id: c.list.id, slug: c.list.slug, title: c.list.title },
      })),
      patronAccessRequests: accessRequests,
      viewerContext: {
        isCreator: Boolean(caller && caller.id === project.creatorId),
        isModerator: Boolean(caller?.isModerator),
        isActivePatron: Boolean(activeSubscription),
        hasActiveSubscription: Boolean(activeSubscription),
        activeTierId: activeSubscription?.tierId ?? null,
        subscriptionExpiresAt: activeSubscription?.expiresAt.toISOString() ?? null,
        activeSubscription,
        liked,
        bookmarked,
        bondReleaseEligibleAt,
      },
    };
  });

  app.patch("/api/projects/:slug", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only the project creator can edit");
    }

    if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Cannot edit project while discoveryStatus is ${project.discoveryStatus}`,
      );
    }

    const body = UpdateProjectRequestSchema.parse(request.body);

    if (body.defaultMinUpstreamBps !== undefined) {
      if (body.defaultMinUpstreamBps !== project.defaultMinUpstreamBps) {
        const [existingSplitCfg] = await db
          .select({
            id: splitConfigs.id,
            txHash: splitConfigs.txHash,
            syncedAt: splitConfigs.syncedAt,
          })
          .from(splitConfigs)
          .where(eq(splitConfigs.projectId, project.id))
          .limit(1);

        const [existingChildEdge] = await db
          .select({ id: forkEdges.id })
          .from(forkEdges)
          .where(eq(forkEdges.parentProjectId, project.id))
          .limit(1);

        let isRegisteredOnChain = false;
        if (project.onChainProjectId && (await isRpcAvailable()).ok) {
          try {
            const nodeTuple = (await publicClient.readContract({
              address: contractAddresses.revenueSplitDag,
              abi: revenueSplitDagAbi,
              functionName: "nodes",
              args: [project.onChainProjectId as `0x${string}`],
            })) as readonly unknown[] | { registered?: boolean };
            isRegisteredOnChain = Array.isArray(nodeTuple)
              ? Boolean(nodeTuple[6])
              : Boolean((nodeTuple as { registered?: boolean }).registered);
          } catch {
            isRegisteredOnChain = false;
          }
        }

        if (
          project.discoveryStatus !== "DRAFT" ||
          Boolean(existingSplitCfg?.txHash) ||
          Boolean(existingSplitCfg?.syncedAt) ||
          Boolean(existingChildEdge) ||
          isRegisteredOnChain
        ) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "defaultMinUpstreamBps cannot be modified after splits are synced, children fork this project, or the project is registered on-chain",
          );
        }
      }

      if (body.defaultMinUpstreamBps < project.defaultMinUpstreamBps) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `defaultMinUpstreamBps (${body.defaultMinUpstreamBps}) cannot be lowered below current value (${project.defaultMinUpstreamBps})`,
        );
      }

      const [parentEdge] = await db
        .select({ parentProjectId: forkEdges.parentProjectId })
        .from(forkEdges)
        .where(eq(forkEdges.childProjectId, project.id))
        .limit(1);

      if (parentEdge) {
        const [parentProject] = await db
          .select({ defaultMinUpstreamBps: projects.defaultMinUpstreamBps })
          .from(projects)
          .where(eq(projects.id, parentEdge.parentProjectId))
          .limit(1);
        if (parentProject && body.defaultMinUpstreamBps < parentProject.defaultMinUpstreamBps) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            `defaultMinUpstreamBps (${body.defaultMinUpstreamBps}) cannot be lowered below parent minUpstreamBps (${parentProject.defaultMinUpstreamBps})`,
          );
        }
      }
    }

    const effectiveMinBps = body.defaultMinUpstreamBps ?? project.defaultMinUpstreamBps;
    if (
      body.forkplayJson?.minUpstreamBps !== undefined &&
      body.forkplayJson.minUpstreamBps < effectiveMinBps
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `forkplayJson.minUpstreamBps (${body.forkplayJson.minUpstreamBps}) cannot be below ${effectiveMinBps}`,
      );
    }
    const maybeRepoFields = body as { githubOwner?: string; githubRepo?: string };
    const repoChanged =
      (maybeRepoFields.githubOwner !== undefined &&
        maybeRepoFields.githubOwner.toLowerCase() !== project.githubOwner.toLowerCase()) ||
      (maybeRepoFields.githubRepo !== undefined &&
        maybeRepoFields.githubRepo.toLowerCase() !== project.githubRepo.toLowerCase());

    const [updated] = await db
      .update(projects)
      .set({
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.engine !== undefined ? { engine: body.engine } : {}),
        ...(body.language !== undefined ? { language: body.language } : {}),
        ...(body.genre !== undefined ? { genre: body.genre } : {}),
        ...(maybeRepoFields.githubOwner !== undefined
          ? { githubOwner: maybeRepoFields.githubOwner }
          : {}),
        ...(maybeRepoFields.githubRepo !== undefined
          ? { githubRepo: maybeRepoFields.githubRepo }
          : {}),
        ...(repoChanged ? { githubRepoVerified: false, githubRepoId: null } : {}),
        ...(body.defaultBranch !== undefined ? { defaultBranch: body.defaultBranch } : {}),
        ...(body.timeDelayedEnabled !== undefined
          ? { timeDelayedEnabled: body.timeDelayedEnabled }
          : {}),
        ...(body.defaultMinUpstreamBps !== undefined
          ? { defaultMinUpstreamBps: body.defaultMinUpstreamBps }
          : {}),
        ...(body.forkplayJson !== undefined ? { forkplayJson: body.forkplayJson } : {}),
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id))
      .returning();

    if (updated) {
      await upsertProjectEmbeddingBounded(updated.id);
    }

    return { project: updated };
  });

  app.post("/api/projects/:slug/verify-github", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can verify repository ownership",
      );
    }

    const body = z
      .object({
        oauthToken: z.string().trim().min(1).max(500).optional(),
        githubOauthToken: z.string().trim().min(1).max(500).optional(),
      })
      .parse(request.body ?? {});

    const userOauthToken = body.oauthToken ?? body.githubOauthToken;
    if (!userOauthToken) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "GitHub user OAuth token (oauthToken) is required to verify repository admin access",
      );
    }

    const expectedGithubId =
      user.githubId && /^\d+$/.test(user.githubId) ? user.githubId : undefined;
    const { isAdmin, repoId } = await verifyGithubRepoAdminAccess(
      project.githubOwner,
      project.githubRepo,
      userOauthToken,
      expectedGithubId,
    );
    if (!isAdmin) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Provided GitHub OAuth token lacks admin permissions on ${project.githubOwner}/${project.githubRepo}`,
      );
    }

    const [updated] = await db
      .update(projects)
      .set({
        githubRepoVerified: true,
        ...(repoId ? { githubRepoId: repoId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id))
      .returning();

    return { verified: true, project: updated };
  });

  app.post("/api/projects/:slug/bond-confirm", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only creator or moderator can confirm bond");
    }

    const body = BondConfirmRequestSchema.parse(request.body);
    const verified = await verifyTxEvent({
      txHash: body.txHash as `0x${string}`,
      contractAddress: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      expectedEventName: "ListingBondPosted",
      predicate: (args) =>
        !project.onChainProjectId ||
        (typeof args.projectId === "string" &&
          args.projectId.toLowerCase() === project.onChainProjectId.toLowerCase()),
    });

    const eventProjectId =
      typeof verified.args.projectId === "string" ? verified.args.projectId.toLowerCase() : null;
    if (
      project.onChainProjectId &&
      eventProjectId &&
      eventProjectId !== project.onChainProjectId.toLowerCase()
    ) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "ListingBondPosted txHash does not match this project's onChainProjectId",
      );
    }

    if (project.onChainProjectId) {
      const liveBond = await readOnChainListingBond(project.onChainProjectId as `0x${string}`);
      if (!liveBond.active) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `On-chain listing bond is not active (active=${liveBond.active}, slashed=${liveBond.slashed})`,
        );
      }
    }

    const updated = await db.transaction(async (tx) => {
      const [lockedProj] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, project.id))
        .for("update");
      if (!lockedProj) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
      }

      const dedup = await recordIndexedEventTx(tx, {
        chainId: env.CHAIN_ID,
        contractAddress: verified.contractAddress,
        eventName: verified.eventName,
        txHash: body.txHash,
        logIndex: verified.logIndex,
        blockNumber: verified.blockNumber,
        payloadJson: verified.args,
      });

      if (!dedup.inserted && lockedProj.listingBondStatus !== "BONDED") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Transaction ${body.txHash} has already been processed`,
        );
      }

      if (lockedProj.listingBondStatus === "BONDED") {
        return lockedProj;
      }

      const [row] = await tx
        .update(projects)
        .set({
          listingBondStatus: "BONDED",
          updatedAt: new Date(),
        })
        .where(eq(projects.id, project.id))
        .returning();

      return row;
    });

    if (project.onChainProjectId) {
      await syncProjectTiersToChain(project.id, project.onChainProjectId as `0x${string}`);
    }

    return { project: updated };
  });

  app.post("/api/projects/:slug/vouch", async (request) => {
    const user = await requireAuth(request);
    if (!user.isVerifiedCreator && !user.isVerifiedCurator && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only verified creators, verified curators, or moderators can vouch for projects",
      );
    }

    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId === user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Creators cannot vouch for their own project",
      );
    }

    const body = VouchProjectRequestSchema.parse(request.body ?? {});

    await db
      .insert(projectVouches)
      .values({
        projectId: project.id,
        voucherId: user.id,
        comment: body.comment ?? null,
      })
      .onConflictDoNothing({
        target: [projectVouches.projectId, projectVouches.voucherId],
      });

    let nextBondStatus = project.listingBondStatus;
    if (nextBondStatus === "NONE") {
      nextBondStatus = "VOUCHED";
    }

    let nextDiscoveryStatus = project.discoveryStatus;
    if (project.discoveryStatus === "PENDING_BOND" || project.discoveryStatus === "DRAFT") {
      const scan = await scanProjectProvenance({
        candidateProjectId: project.id,
        triggeredByUserId: user.id,
      });
      if (!scan.isSuspectedParasite) {
        nextDiscoveryStatus = "PUBLIC";
      } else {
        nextDiscoveryStatus = "SUSPECTED_PARASITE";
      }
    }

    const [updated] = await db
      .update(projects)
      .set({
        listingBondStatus: nextBondStatus,
        discoveryStatus: nextDiscoveryStatus,
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id))
      .returning();

    if (updated) {
      await upsertProjectEmbeddingBounded(updated.id);
    }

    return { project: updated };
  });

  app.post("/api/projects/:slug/publish", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only creator or moderator can publish");
    }

    if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Cannot publish project while discoveryStatus is ${project.discoveryStatus}`,
      );
    }

    const body = PublishProjectRequestSchema.parse(request.body ?? {});

    let currentBondStatus = project.listingBondStatus;

    if (body.txHash) {
      let matched = false;
      let bondEvt: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
      try {
        bondEvt = await verifyTxEvent({
          txHash: body.txHash as `0x${string}`,
          contractAddress: contractAddresses.listingAndCurationStake,
          abi: listingAndCurationStakeAbi,
          expectedEventName: "ListingBondPosted",
          predicate: (args) =>
            !project.onChainProjectId ||
            (typeof args.projectId === "string" &&
              args.projectId.toLowerCase() === project.onChainProjectId.toLowerCase()),
        });
      } catch (err) {
        if (err instanceof AppError && err.code === "CHAIN_TX_PENDING") {
          throw err;
        }
        bondEvt = null;
      }

      if (bondEvt) {
        const eventProjectId =
          typeof bondEvt.args.projectId === "string" ? bondEvt.args.projectId.toLowerCase() : null;
        if (
          project.onChainProjectId &&
          (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
        ) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ListingBondPosted txHash does not match this project's onChainProjectId",
          );
        }

        if (project.onChainProjectId) {
          const liveBond = await readOnChainListingBond(project.onChainProjectId as `0x${string}`);
          if (!liveBond.active) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `On-chain listing bond is not active (active=${liveBond.active}, slashed=${liveBond.slashed})`,
            );
          }
        }

        await db.transaction(async (tx) => {
          const [lockedProj] = await tx
            .select()
            .from(projects)
            .where(eq(projects.id, project.id))
            .for("update");
          if (!lockedProj) {
            throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
          }

          const dedup = await recordIndexedEventTx(tx, {
            chainId: env.CHAIN_ID,
            contractAddress: bondEvt.contractAddress,
            eventName: bondEvt.eventName,
            txHash: body.txHash!,
            logIndex: bondEvt.logIndex,
            blockNumber: bondEvt.blockNumber,
            payloadJson: bondEvt.args,
          });
          if (!dedup.inserted && lockedProj.listingBondStatus !== "BONDED") {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
          if (lockedProj.listingBondStatus !== "BONDED") {
            await tx
              .update(projects)
              .set({ listingBondStatus: "BONDED", updatedAt: new Date() })
              .where(eq(projects.id, project.id));
          }
        });
        currentBondStatus = "BONDED";
        matched = true;
      }

      if (!matched) {
        const regEvt = await verifyTxEvent({
          txHash: body.txHash as `0x${string}`,
          contractAddress: contractAddresses.revenueSplitDag,
          abi: revenueSplitDagAbi,
          expectedEventName: "ProjectRegistered",
          predicate: (args) =>
            !project.onChainProjectId ||
            (typeof args.projectId === "string" &&
              args.projectId.toLowerCase() === project.onChainProjectId.toLowerCase()),
        });
        const eventProjectId =
          typeof regEvt.args.projectId === "string" ? regEvt.args.projectId.toLowerCase() : null;
        const eventParentId =
          typeof regEvt.args.parentId === "string" ? regEvt.args.parentId.toLowerCase() : null;
        const eventPayout =
          typeof regEvt.args.payout === "string" ? regEvt.args.payout.toLowerCase() : null;
        const eventUpstreamBps = Number(regEvt.args.upstreamBps ?? -1);
        const eventMinUpstreamBps = Number(regEvt.args.minUpstreamBps ?? -1);

        if (
          project.onChainProjectId &&
          (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
        ) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered txHash does not match this project's onChainProjectId",
          );
        }

        const expectedPayout = (
          await getProjectPayoutAddress(project.id, project.creatorId)
        ).toLowerCase();
        if (!eventPayout || eventPayout !== expectedPayout) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered on-chain payout does not match project payout address",
          );
        }

        const [parentEdge] = await db
          .select({
            parentProjectId: forkEdges.parentProjectId,
            upstreamBps: forkEdges.upstreamBps,
          })
          .from(forkEdges)
          .where(eq(forkEdges.childProjectId, project.id))
          .limit(1);

        if (parentEdge) {
          const [parentProj] = await db
            .select({ slug: projects.slug, onChainProjectId: projects.onChainProjectId })
            .from(projects)
            .where(eq(projects.id, parentEdge.parentProjectId))
            .limit(1);
          const expectedParentOnChainId = (
            parentProj?.onChainProjectId ??
            (parentProj ? computeOnChainProjectId(parentProj.slug) : ZERO_BYTES32)
          ).toLowerCase();
          if (eventParentId !== expectedParentOnChainId) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              "ProjectRegistered parentId does not match parent project's onChainProjectId",
            );
          }
          if (eventUpstreamBps !== parentEdge.upstreamBps) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              `ProjectRegistered on-chain upstreamBps (${eventUpstreamBps}) does not match fork upstreamBps (${parentEdge.upstreamBps})`,
            );
          }
        } else {
          if (eventParentId !== ZERO_BYTES32.toLowerCase()) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              "Root ProjectRegistered event must have parentId == ZERO_BYTES32",
            );
          }
          if (eventUpstreamBps !== 0) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              "Root ProjectRegistered event must have upstreamBps == 0",
            );
          }
        }

        if (eventMinUpstreamBps !== project.defaultMinUpstreamBps) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "ProjectRegistered on-chain minUpstreamBps does not match project defaultMinUpstreamBps",
          );
        }

        await db.transaction(async (tx) => {
          const dedup = await recordIndexedEventTx(tx, {
            chainId: env.CHAIN_ID,
            contractAddress: regEvt.contractAddress,
            eventName: regEvt.eventName,
            txHash: body.txHash!,
            logIndex: regEvt.logIndex,
            blockNumber: regEvt.blockNumber,
            payloadJson: regEvt.args,
          });
          if (!dedup.inserted) {
            const [existingCfg] = await tx
              .select({ txHash: splitConfigs.txHash })
              .from(splitConfigs)
              .where(eq(splitConfigs.projectId, project.id))
              .limit(1);
            if (!existingCfg || existingCfg.txHash?.toLowerCase() !== body.txHash!.toLowerCase()) {
              throw new AppError(
                409,
                ApiErrorCode.CONFLICT,
                `Transaction ${body.txHash} has already been processed`,
              );
            }
          }
          await tx
            .update(splitConfigs)
            .set({
              txHash: body.txHash!,
              syncedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(splitConfigs.projectId, project.id));
        });

        if (project.onChainProjectId) {
          await syncProjectTiersToChain(project.id, project.onChainProjectId as `0x${string}`);
        }
      }
    }

    const vouches = await db
      .select({ id: projectVouches.id })
      .from(projectVouches)
      .where(eq(projectVouches.projectId, project.id));

    const isBondOrVouchSatisfied =
      currentBondStatus === "BONDED" || currentBondStatus === "VOUCHED" || vouches.length >= 1;

    if (!isBondOrVouchSatisfied) {
      await db
        .update(projects)
        .set({
          discoveryStatus: "PENDING_BOND",
          updatedAt: new Date(),
        })
        .where(eq(projects.id, project.id));

      throw new AppError(
        402,
        ApiErrorCode.PENDING_BOND,
        "Project requires a listing bond or a vouch from a verified creator/curator before publishing to PUBLIC discovery.",
      );
    }

    const scan = await scanProjectProvenance({
      candidateProjectId: project.id,
      files: body.files,
      triggeredByUserId: user.id,
    });

    if (scan.isSuspectedParasite) {
      throw new AppError(
        409,
        ApiErrorCode.PARASITE_DETECTED,
        "Provenance scan detected high codebase overlap without an upstream revenue split; project flagged as SUSPECTED_PARASITE.",
        { scan },
      );
    }

    const [published] = await db
      .update(projects)
      .set({
        discoveryStatus: "PUBLIC",
        listingBondStatus:
          currentBondStatus === "NONE" && vouches.length >= 1 ? "VOUCHED" : currentBondStatus,
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id))
      .returning();

    if (published) {
      await upsertProjectEmbeddingBounded(published.id);
    }

    return { project: published, provenanceScan: scan };
  });

  app.post("/api/projects/:slug/tiers", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only creator can manage tiers");
    }

    const rawBody = (request.body ?? {}) as Record<string, unknown>;
    const sortOrderProvided = rawBody.sortOrder !== undefined;
    const body = CreateTierRequestSchema.parse(request.body);

    const isPgUniqueViolation = (err: unknown): boolean => {
      if (!err || typeof err !== "object") return false;
      const e = err as { code?: string; cause?: { code?: string } };
      return e.code === "23505" || e.cause?.code === "23505";
    };

    try {
      if (body.id) {
        const updated = await db.transaction(async (tx) => {
          const [existingTier] = await tx
            .select()
            .from(projectTiers)
            .where(and(eq(projectTiers.id, body.id!), eq(projectTiers.projectId, project.id)))
            .for("update");

          if (!existingTier) {
            throw new AppError(404, ApiErrorCode.NOT_FOUND, "Tier not found for project");
          }

          if (sortOrderProvided && body.sortOrder !== existingTier.sortOrder) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              "Tier sortOrder is immutable after creation",
            );
          }

          const [row] = await tx
            .update(projectTiers)
            .set({
              name: body.name,
              description: body.description,
              priceUsdc: body.priceUsdc,
              billingPeriodDays: body.billingPeriodDays,
              voteWeight: body.voteWeight,
              grantsPrivateBranch: body.grantsPrivateBranch,
              grantsGatedBuilds: body.grantsGatedBuilds,
              isActive: body.isActive,
            })
            .where(and(eq(projectTiers.id, body.id!), eq(projectTiers.projectId, project.id)))
            .returning();

          return row;
        });

        if (updated && project.onChainProjectId) {
          await executeSetPatronageTierConfig({
            onChainProjectId: project.onChainProjectId as `0x${string}`,
            tierId: BigInt(updated.sortOrder + 1),
            minAmount: parseUsdcToBaseUnits(updated.priceUsdc),
            durationSeconds: BigInt(updated.billingPeriodDays * 86400),
            active: updated.isActive,
          });
        }

        return { tier: updated };
      }

      const tier = await db.transaction(async (tx) => {
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, project.id))
          .for("update");

        let assignedSortOrder = body.sortOrder;
        if (!sortOrderProvided) {
          const [maxRow] = await tx
            .select({
              maxOrder: sql<number | null>`MAX(${projectTiers.sortOrder})`,
            })
            .from(projectTiers)
            .where(eq(projectTiers.projectId, project.id));
          assignedSortOrder = Number(maxRow?.maxOrder ?? -1) + 1;
        }

        const [created] = await tx
          .insert(projectTiers)
          .values({
            projectId: project.id,
            name: body.name,
            description: body.description,
            priceUsdc: body.priceUsdc,
            billingPeriodDays: body.billingPeriodDays,
            voteWeight: body.voteWeight,
            grantsPrivateBranch: body.grantsPrivateBranch,
            grantsGatedBuilds: body.grantsGatedBuilds,
            sortOrder: assignedSortOrder,
            isActive: body.isActive,
          })
          .returning();

        return created;
      });

      if (tier && project.onChainProjectId) {
        await executeSetPatronageTierConfig({
          onChainProjectId: project.onChainProjectId as `0x${string}`,
          tierId: BigInt(tier.sortOrder + 1),
          minAmount: parseUsdcToBaseUnits(tier.priceUsdc),
          durationSeconds: BigInt(tier.billingPeriodDays * 86400),
          active: tier.isActive,
        });
      }

      return reply.status(201).send({ tier });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `A tier with sortOrder=${body.sortOrder} already exists for this project`,
        );
      }
      throw err;
    }
  });

  app.post("/api/projects/:slug/subscription-quote", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, user);

    if (project.discoveryStatus !== "PUBLIC") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Cannot sign subscription quote while project discoveryStatus is ${project.discoveryStatus}`,
      );
    }

    if (!project.onChainProjectId) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Project is missing onChainProjectId");
    }

    const body = SubscriptionQuoteRequestSchema.parse(request.body ?? {});

    const [tier] = await db
      .select()
      .from(projectTiers)
      .where(
        and(
          eq(projectTiers.id, body.tierId),
          eq(projectTiers.projectId, project.id),
          eq(projectTiers.isActive, true),
        ),
      )
      .limit(1);

    if (!tier) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Active subscription tier not found");
    }

    const quote = await signPatronageTierQuote({
      projectId: project.onChainProjectId as `0x${string}`,
      tierId: BigInt(tier.sortOrder + 1),
      minAmount: parseUsdcToBaseUnits(tier.priceUsdc),
      durationSeconds: BigInt(tier.billingPeriodDays * 24 * 60 * 60),
    });

    return {
      quote,
      tier: {
        id: tier.id,
        name: tier.name,
        sortOrder: tier.sortOrder,
        onChainTierId: tier.sortOrder + 1,
        priceUsdc: tier.priceUsdc,
        billingPeriodDays: tier.billingPeriodDays,
      },
    };
  });

  app.get("/api/projects/:slug/split-preview", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    if (
      (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") &&
      !isProjectVisibleToCaller(project, caller)
    ) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
    }
    const query = SplitPreviewQuerySchema.parse(request.query);

    const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId);
    const { splits } = await getFlattenedSplitsForProject(project.id, payoutAddr);

    const curator = await resolveCuratorForPayment(project.id, query.curatorId, caller);

    const breakdown = previewPaymentBreakdownUsdc({
      flattenedSplits: splits,
      amountUsdc: query.amountUsdc,
      curator: curator?.curatorWallet ?? null,
      curatorBps: curator?.curatorBps ?? 0,
      protocolFeeBps: env.PROTOCOL_FEE_BPS,
      protocolTreasury: env.PROTOCOL_TREASURY_ADDRESS || null,
    });

    return {
      projectSlug: project.slug,
      amountUsdc: breakdown.totalAmountUsdc,
      protocolFeeBaseUnits: breakdown.protocolFeeBaseUnits.toString(),
      protocolFeeUsdc: breakdown.protocolFeeUsdc,
      protocolFeeEntry: breakdown.protocolFeeEntry
        ? {
            ...breakdown.protocolFeeEntry,
            amountBaseUnits: breakdown.protocolFeeEntry.amountBaseUnits.toString(),
          }
        : null,
      netAmountUsdc: breakdown.netAmountUsdc,
      curatorEntry: breakdown.curatorEntry
        ? {
            ...breakdown.curatorEntry,
            amountBaseUnits: breakdown.curatorEntry.amountBaseUnits.toString(),
          }
        : null,
      entries: breakdown.entries.map((e) => ({
        ...e,
        amountBaseUnits: e.amountBaseUnits.toString(),
      })),
    };
  });

  app.post("/api/projects/:slug/checkout-session", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    const body = CheckoutSessionRequestSchema.parse(request.body);

    if (
      project.discoveryStatus === "FROZEN" ||
      project.discoveryStatus === "BANNED" ||
      project.discoveryStatus === "SUSPECTED_PARASITE"
    ) {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Project "${slug}" is ${project.discoveryStatus} and cannot accept payments`,
      );
    }

    let buyerId = "anonymous";
    let caller: Awaited<ReturnType<typeof optionalAuth>> = null;
    let amountUsdc = body.amountUsdc ?? "0";
    let tierId: string | undefined;

    if (body.kind === "SUBSCRIPTION") {
      const user = await requireAuth(request);
      caller = user;
      buyerId = user.id;
      assertProjectVisibleToCaller(project, user);

      const [tier] = await db
        .select()
        .from(projectTiers)
        .where(
          and(
            eq(projectTiers.id, body.tierId!),
            eq(projectTiers.projectId, project.id),
            eq(projectTiers.isActive, true),
          ),
        )
        .limit(1);

      if (!tier) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Active subscription tier not found");
      }

      if (project.discoveryStatus !== "PUBLIC") {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          `Project "${slug}" is ${project.discoveryStatus} and cannot accept subscriptions`,
        );
      }

      tierId = tier.id;
      amountUsdc = tier.priceUsdc;
    } else {
      caller = await optionalAuth(request);
      if (
        (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") &&
        !isProjectVisibleToCaller(project, caller)
      ) {
        assertProjectVisibleToCaller(project, caller);
      }
      buyerId = caller?.id ?? "anonymous";
    }

    if (Number(amountUsdc) < 0.5) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Minimum ${body.provider === "TELEGRAM_TRIBUTE" ? "Telegram Tribute" : "FIAT_ADAPTER"} payment is 0.50 USDC`,
      );
    }

    const curator = await resolveCuratorForPayment(project.id, body.curatorRefId, caller);

    let customCheckoutUrl: string | undefined;
    let explicitExternalPaymentId: string | undefined;
    if (body.provider === "TELEGRAM_TRIBUTE") {
      explicitExternalPaymentId = `tribute_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const [creatorProfile] = await db
        .select({
          tributeUrl: creatorProfiles.tributeUrl,
          tributeDonateUrl: creatorProfiles.tributeDonateUrl,
        })
        .from(creatorProfiles)
        .where(eq(creatorProfiles.userId, project.creatorId))
        .limit(1);

      const safeSlug = project.slug.replace(/[^a-zA-Z0-9_]/g, "_");
      const baseTributeUrl =
        body.kind === "SUBSCRIPTION"
          ? (creatorProfile?.tributeUrl ?? `${env.TRIBUTE_APP_URL}?startapp=s_${safeSlug}`)
          : (creatorProfile?.tributeDonateUrl ??
            creatorProfile?.tributeUrl ??
            `${env.TRIBUTE_APP_URL}?startapp=d_${safeSlug}`);
      const parsedTributeUrl = new URL(baseTributeUrl);
      parsedTributeUrl.searchParams.set("external_id", explicitExternalPaymentId);
      customCheckoutUrl = parsedTributeUrl.toString();
    }

    const session = await defaultPaymentAdapter.createCheckoutSession({
      kind: body.kind,
      provider: body.provider,
      customCheckoutUrl,
      externalPaymentId: explicitExternalPaymentId,
      projectId: project.id,
      projectSlug: project.slug,
      tierId,
      amountUsdc,
      buyerId,
      curatorRefId: curator?.curatorUserId,
    });

    return reply.status(201).send(session);
  });

  app.get("/api/checkout-sessions/:externalPaymentId", async (request) => {
    const caller = await optionalAuth(request);
    const { externalPaymentId } = request.params as { externalPaymentId: string };

    const [row] = await db
      .select({
        session: checkoutSessions,
        projectSlug: projects.slug,
      })
      .from(checkoutSessions)
      .innerJoin(projects, eq(checkoutSessions.projectId, projects.id))
      .where(eq(checkoutSessions.externalPaymentId, externalPaymentId))
      .limit(1);

    if (!row) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Checkout session not found");
    }

    if (row.session.buyerId === "anonymous") {
      if (row.session.kind !== "DONATION") {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Not authorized to inspect checkout session",
        );
      }
    } else {
      if (!caller) {
        throw new AppError(401, ApiErrorCode.UNAUTHORIZED, "Authentication required");
      }
      if (row.session.buyerId !== caller.id && !caller.isModerator) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Not authorized to inspect checkout session",
        );
      }
    }

    return {
      externalPaymentId: row.session.externalPaymentId,
      status: row.session.status,
      kind: row.session.kind,
      projectId: row.session.projectId,
      projectSlug: row.projectSlug,
      consumed: row.session.consumedAt !== null,
    };
  });

  app.post("/api/dev/mock-stripe/complete", async (request) => {
    if (!env.ENABLE_DEV_AUTH || env.NODE_ENV === "production") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Mock Stripe completion endpoint is disabled in this environment",
      );
    }

    const body = z
      .object({
        externalPaymentId: z.string().min(1).max(128),
      })
      .parse(request.body);

    return defaultPaymentAdapter.completeCheckoutSession(body.externalPaymentId);
  });

  app.post("/api/webhooks/stripe", async (request) => {
    if (!env.STRIPE_WEBHOOK_SECRET) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "STRIPE_WEBHOOK_SECRET is not configured",
      );
    }

    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}));
    const sigHeader = request.headers["stripe-signature"];
    const normalizedSig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

    if (!verifyStripeWebhookSignature(rawBody, normalizedSig, env.STRIPE_WEBHOOK_SECRET)) {
      throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid Stripe webhook signature");
    }

    const event = (request.body ?? {}) as {
      id?: string;
      type?: string;
      data?: {
        object?: {
          id?: string;
          payment_status?: string;
          currency?: string;
          amount_total?: number;
        };
      };
    };

    const eventId = typeof event.id === "string" ? event.id.trim() : "";
    if (!eventId) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Stripe webhook event.id is required");
    }

    const deliveryId = createHash("sha256").update(`stripe:${eventId}`).digest("hex");

    const result = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(processedWebhookDeliveries)
        .values({
          deliveryId,
          eventName: event.type ?? "stripe.unknown",
        })
        .onConflictDoNothing({ target: processedWebhookDeliveries.deliveryId })
        .returning({ deliveryId: processedWebhookDeliveries.deliveryId });

      if (inserted.length === 0) {
        return { ok: true, duplicate: true };
      }

      const isSupportedCompletion =
        event.type === "checkout.session.completed" ||
        event.type === "checkout.session.async_payment_succeeded" ||
        event.type === "async_payment_succeeded";

      const sessionObj = event.data?.object;
      if (!isSupportedCompletion || !sessionObj?.id) {
        return { ok: true, ignored: true };
      }

      const [existingSession] = await tx
        .select()
        .from(checkoutSessions)
        .where(eq(checkoutSessions.externalPaymentId, sessionObj.id))
        .for("update");

      if (!existingSession) {
        return { ok: true, ignored: true };
      }
      if (existingSession.refunded) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Checkout session "${sessionObj.id}" has been refunded`,
        );
      }

      if (sessionObj.payment_status === "unpaid") {
        return { ok: true, ignored: true };
      }

      if (sessionObj.payment_status !== "paid") {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          `Stripe checkout session payment_status is "${sessionObj.payment_status ?? "unknown"}", expected "paid"`,
        );
      }

      const paidCurrency =
        typeof sessionObj.currency === "string" ? sessionObj.currency.trim().toUpperCase() : "";
      if (!paidCurrency || paidCurrency !== existingSession.fiatCurrency.toUpperCase()) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Stripe session currency (${paidCurrency || "missing"}) does not match expected ${existingSession.fiatCurrency}`,
        );
      }

      if (
        typeof sessionObj.amount_total !== "number" ||
        !Number.isFinite(sessionObj.amount_total) ||
        sessionObj.amount_total < existingSession.fiatAmountMinor
      ) {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          `Stripe amount_total (${String(sessionObj.amount_total)}) is below expected ${existingSession.fiatAmountMinor}`,
        );
      }

      if (existingSession.consumedAt !== null) {
        await tx
          .update(checkoutSessions)
          .set({ status: "CONFIRMED", updatedAt: new Date() })
          .where(eq(checkoutSessions.id, existingSession.id));
        return { ok: true, completedSessionId: sessionObj.id, alreadyConsumed: true };
      }

      const now = new Date();
      await tx
        .update(checkoutSessions)
        .set({
          status: "CONFIRMED",
          consumedAt: now,
          updatedAt: now,
        })
        .where(eq(checkoutSessions.id, existingSession.id));

      const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, existingSession.projectId))
        .limit(1);

      if (!project) {
        return { ok: true, completedSessionId: sessionObj.id };
      }

      if (
        project.discoveryStatus === "FROZEN" ||
        project.discoveryStatus === "BANNED" ||
        project.discoveryStatus === "SUSPECTED_PARASITE"
      ) {
        throw new AppError(
          403,
          ApiErrorCode.PROJECT_FROZEN,
          `Project "${project.slug}" is ${project.discoveryStatus} and cannot accept payments`,
        );
      }

      const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId, tx);
      const { splitConfig } = await getFlattenedSplitsForProject(project.id, payoutAddr, tx);
      let curator: Awaited<ReturnType<typeof resolveCuratorForPayment>> = null;
      try {
        curator = await resolveCuratorForPayment(
          project.id,
          existingSession.curatorRefId ?? undefined,
          existingSession.buyerId !== "anonymous" ? { id: existingSession.buyerId } : null,
        );
      } catch {
        curator = null;
      }
      const amountUsdc = existingSession.amountUsdc;

      if (existingSession.kind === "SUBSCRIPTION" && existingSession.tierId) {
        if (project.discoveryStatus !== "PUBLIC") {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            `Project "${project.slug}" is ${project.discoveryStatus} and cannot accept subscriptions`,
          );
        }

        const [tier] = await tx
          .select()
          .from(projectTiers)
          .where(
            and(
              eq(projectTiers.id, existingSession.tierId),
              eq(projectTiers.projectId, project.id),
              eq(projectTiers.isActive, true),
            ),
          )
          .limit(1);
        if (!tier) {
          throw new AppError(404, ApiErrorCode.NOT_FOUND, "Active subscription tier not found");
        }

        const [buyer] = await tx
          .select()
          .from(users)
          .where(eq(users.id, existingSession.buyerId))
          .limit(1);

        if (buyer) {
          await acquireSubscriptionLock(tx, project.id, buyer.id);

          const [existingPayment] = await tx
            .select({ id: subscriptionPayments.id })
            .from(subscriptionPayments)
            .where(eq(subscriptionPayments.externalPaymentId, existingSession.externalPaymentId))
            .limit(1);

          if (!existingPayment) {
            const [existingActive] = await tx
              .select()
              .from(subscriptions)
              .where(
                and(
                  eq(subscriptions.projectId, project.id),
                  eq(subscriptions.subscriberId, buyer.id),
                  eq(subscriptions.status, "ACTIVE"),
                ),
              )
              .for("update");

            let oldTier: {
              priceUsdc: string;
              billingPeriodDays: number;
              grantsPrivateBranch: boolean;
            } | null = null;
            if (existingActive && existingActive.tierId !== tier.id) {
              const [foundOldTier] = await tx
                .select({
                  priceUsdc: projectTiers.priceUsdc,
                  billingPeriodDays: projectTiers.billingPeriodDays,
                  grantsPrivateBranch: projectTiers.grantsPrivateBranch,
                })
                .from(projectTiers)
                .where(eq(projectTiers.id, existingActive.tierId))
                .limit(1);
              oldTier = foundOldTier ?? null;
            }

            const downgradedFromPrivateBranch = Boolean(
              oldTier?.grantsPrivateBranch && !tier.grantsPrivateBranch,
            );

            const expiresAt = new Date(
              computeSubscriptionExpiryMs({
                nowMs: now.getTime(),
                existing: existingActive
                  ? {
                      tierId: existingActive.tierId,
                      expiresAt: existingActive.expiresAt,
                      amountUsdc: existingActive.amountUsdc,
                      paidRateUsdc: existingActive.paidRateUsdc,
                      paidPeriodDays: existingActive.paidPeriodDays,
                    }
                  : null,
                newTier: tier,
                oldTier,
              }),
            );

            let subRow: typeof subscriptions.$inferSelect | undefined;
            if (existingActive) {
              const [updated] = await tx
                .update(subscriptions)
                .set({
                  tierId: tier.id,
                  amountUsdc,
                  paidRateUsdc: tier.priceUsdc,
                  paidPeriodDays: tier.billingPeriodDays,
                  paymentRail: "FIAT_ADAPTER",
                  curatorRefId: curator?.curatorUserId ?? existingActive.curatorRefId,
                  externalSubscriptionId: existingSession.externalPaymentId,
                  expiresAt,
                  updatedAt: now,
                })
                .where(eq(subscriptions.id, existingActive.id))
                .returning();
              subRow = updated;
            } else {
              const [insertedSub] = await tx
                .insert(subscriptions)
                .values({
                  projectId: project.id,
                  tierId: tier.id,
                  subscriberId: buyer.id,
                  subscriberWallet: buyer.walletAddress ?? null,
                  paymentRail: "FIAT_ADAPTER",
                  amountUsdc,
                  paidRateUsdc: tier.priceUsdc,
                  paidPeriodDays: tier.billingPeriodDays,
                  curatorRefId: curator?.curatorUserId ?? null,
                  externalSubscriptionId: existingSession.externalPaymentId,
                  status: "ACTIVE",
                  startedAt: now,
                  expiresAt,
                })
                .returning();
              subRow = insertedSub;
            }

            if (subRow) {
              await tx.insert(subscriptionPayments).values({
                subscriptionId: subRow.id,
                projectId: project.id,
                tierId: tier.id,
                subscriberId: buyer.id,
                paymentRail: "FIAT_ADAPTER",
                amountUsdc,
                curatorRefId: curator?.curatorUserId ?? null,
                externalPaymentId: existingSession.externalPaymentId,
              });

              const activePatrons = await tx
                .select({ subscriberId: subscriptions.subscriberId })
                .from(subscriptions)
                .where(
                  and(
                    eq(subscriptions.projectId, project.id),
                    eq(subscriptions.status, "ACTIVE"),
                    gt(subscriptions.expiresAt, now),
                  ),
                );
              const uniquePatronsCount = new Set(activePatrons.map((p) => p.subscriberId)).size;

              await tx
                .update(projects)
                .set({
                  activePatronsCount: uniquePatronsCount,
                  totalRaisedUsdc: sql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                  updatedAt: now,
                })
                .where(eq(projects.id, project.id));

              await recordSplitLedgerEntries(tx, {
                paymentType: "SUBSCRIPTION",
                paymentId: subRow.id,
                projectId: project.id,
                splitConfigId: splitConfig?.id ?? null,
                fallbackRecipientAddress: payoutAddr,
                amountUsdc,
                paymentRail: "FIAT_ADAPTER",
                curatorAddress: curator?.curatorWallet ?? null,
                curatorUserId: curator?.curatorUserId ?? null,
                curatorBps: curator?.curatorBps ?? 0,
              });

              await recalculateProjectDiscoveryScore(tx, project.id);

              return {
                ok: true,
                completedSessionId: sessionObj.id,
                activatedKind: "SUBSCRIPTION" as const,
                project,
                tier,
                buyer,
                amountUsdc,
                downgradedFromPrivateBranch,
              };
            }
          }
        }
      } else if (existingSession.kind === "DONATION") {
        const [existingDon] = await tx
          .select({ id: donations.id })
          .from(donations)
          .where(eq(donations.externalPaymentId, existingSession.externalPaymentId))
          .limit(1);

        if (!existingDon) {
          const donorUser =
            existingSession.buyerId !== "anonymous"
              ? (
                  await tx
                    .select({ id: users.id, walletAddress: users.walletAddress })
                    .from(users)
                    .where(eq(users.id, existingSession.buyerId))
                    .limit(1)
                )[0]
              : undefined;

          const [donation] = await tx
            .insert(donations)
            .values({
              projectId: project.id,
              donorId: donorUser?.id ?? null,
              donorWallet: donorUser?.walletAddress?.toLowerCase() ?? null,
              paymentRail: "FIAT_ADAPTER",
              amountUsdc,
              fiatCurrency: existingSession.fiatCurrency,
              fiatAmountMinor: existingSession.fiatAmountMinor,
              externalPaymentId: existingSession.externalPaymentId,
              curatorRefId: curator?.curatorUserId ?? null,
              status: "CONFIRMED",
            })
            .returning();

          if (donation) {
            await tx
              .update(projects)
              .set({
                totalRaisedUsdc: sql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                updatedAt: now,
              })
              .where(eq(projects.id, project.id));

            await recordSplitLedgerEntries(tx, {
              paymentType: "DONATION",
              paymentId: donation.id,
              projectId: project.id,
              splitConfigId: splitConfig?.id ?? null,
              fallbackRecipientAddress: payoutAddr,
              amountUsdc,
              paymentRail: "FIAT_ADAPTER",
              curatorAddress: curator?.curatorWallet ?? null,
              curatorUserId: curator?.curatorUserId ?? null,
              curatorBps: curator?.curatorBps ?? 0,
            });

            return {
              ok: true,
              completedSessionId: sessionObj.id,
              activatedKind: "DONATION" as const,
              project,
              donorUserId: donorUser?.id ?? null,
              amountUsdc,
            };
          }
        }
      }

      return { ok: true, completedSessionId: sessionObj.id };
    });

    if ("activatedKind" in result && result.activatedKind === "SUBSCRIPTION") {
      await evaluateProjectUnlocks(result.project.id);
      await recordServerInteractionBestEffort({
        userId: result.buyer.id,
        projectId: result.project.id,
        eventType: "SUBSCRIBE",
        context: { tierId: result.tier.id },
      });
      await dispatchNotification({
        userId: result.project.creatorId,
        projectId: result.project.id,
        type: "SUBSCRIPTION_CREATED",
        title: `New Patron on ${result.project.title}`,
        body: `${result.buyer.displayName} subscribed to "${result.tier.name}" (${result.amountUsdc} USDC via FIAT_ADAPTER).`,
        payloadJson: {
          projectSlug: result.project.slug,
          tierId: result.tier.id,
          amountUsdc: result.amountUsdc,
          paymentRail: "FIAT_ADAPTER",
        },
      });
      if (
        result.tier.grantsPrivateBranch &&
        result.buyer.githubLogin &&
        result.project.githubRepoVerified === true &&
        result.project.discoveryStatus === "PUBLIC" &&
        result.buyer.id !== result.project.creatorId
      ) {
        const now = new Date();
        await db
          .insert(patronAccessRequests)
          .values({
            projectId: result.project.id,
            patronId: result.buyer.id,
            githubUsername: result.buyer.githubLogin,
            status: "APPROVED",
            reviewedById: result.project.creatorId,
          })
          .onConflictDoUpdate({
            target: [patronAccessRequests.projectId, patronAccessRequests.patronId],
            set: {
              githubUsername: result.buyer.githubLogin,
              status: "APPROVED",
              reviewedById: result.project.creatorId,
              updatedAt: now,
            },
          });
        try {
          const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
          await octokit.addCollaborator(
            result.project.githubOwner,
            result.project.githubRepo,
            result.buyer.githubLogin,
            "pull",
          );
        } catch {
          // Best-effort collaborator grant
        }
      } else if (result.downgradedFromPrivateBranch) {
        await revokePatronPrivateRepoAccessIfIneligible(db, result.project, result.buyer.id).catch(
          () => undefined,
        );
      }
      return { ok: true, completedSessionId: result.completedSessionId };
    }

    if ("activatedKind" in result && result.activatedKind === "DONATION") {
      await evaluateProjectUnlocks(result.project.id);
      if (result.donorUserId) {
        await recordServerInteractionBestEffort({
          userId: result.donorUserId,
          projectId: result.project.id,
          eventType: "DONATE",
          context: { amountUsdc: result.amountUsdc },
        });
      }
      return { ok: true, completedSessionId: result.completedSessionId };
    }

    return result;
  });

  app.post("/api/projects/:slug/subscribe", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    if (
      project.discoveryStatus === "FROZEN" ||
      project.discoveryStatus === "BANNED" ||
      project.discoveryStatus === "SUSPECTED_PARASITE"
    ) {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Project "${slug}" is ${project.discoveryStatus} and cannot accept subscriptions`,
      );
    }
    if (
      (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") &&
      !isProjectVisibleToCaller(project, user)
    ) {
      assertProjectVisibleToCaller(project, user);
    }
    if (project.discoveryStatus !== "PUBLIC") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Project "${slug}" is ${project.discoveryStatus} and cannot accept subscriptions`,
      );
    }
    const body = SubscribeRequestSchema.parse(request.body);

    const [tier] = await db
      .select()
      .from(projectTiers)
      .where(
        and(
          eq(projectTiers.id, body.tierId),
          eq(projectTiers.projectId, project.id),
          eq(projectTiers.isActive, true),
        ),
      )
      .limit(1);

    if (!tier || !tier.isActive) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Active subscription tier not found");
    }

    if (body.paymentRail !== "USDC_ONCHAIN" && body.externalPaymentId) {
      const [existingRedemption] = await db
        .select()
        .from(subscriptionPayments)
        .where(
          and(
            eq(subscriptionPayments.externalPaymentId, body.externalPaymentId),
            eq(subscriptionPayments.projectId, project.id),
            eq(subscriptionPayments.subscriberId, user.id),
          ),
        )
        .limit(1);
      if (existingRedemption) {
        const [existingSub] = await db
          .select()
          .from(subscriptions)
          .where(eq(subscriptions.id, existingRedemption.subscriptionId))
          .limit(1);
        if (existingSub) {
          const ledger = await db
            .select()
            .from(splitLedgerEntries)
            .where(
              and(
                eq(splitLedgerEntries.paymentType, "SUBSCRIPTION"),
                eq(splitLedgerEntries.paymentId, existingSub.id),
              ),
            );
          return reply.status(200).send({
            subscription: existingSub,
            ledgerEntries: ledger,
            duplicate: true,
          });
        }
      }
    }

    let curator: {
      curatorUserId: string | null;
      curatorWallet: string;
      curatorBps: number;
    } | null = await resolveCuratorForPayment(project.id, body.curatorRefId, user);
    const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId);
    const { splitConfig } = await getFlattenedSplitsForProject(project.id, payoutAddr);

    let verifiedOnChain: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    let externalSubscriptionId: string | null = body.externalPaymentId ?? null;
    let amountUsdc = tier.priceUsdc;

    if (body.paymentRail === "USDC_ONCHAIN") {
      if (!user.walletAddress) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Authenticated account must have a linked walletAddress for USDC_ONCHAIN subscriptions",
        );
      }
      if (!body.txHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "txHash is required for USDC_ONCHAIN subscriptions",
        );
      }
      const expectedOnChainTierId = tier.sortOrder + 1;
      verifiedOnChain = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.patronageVault,
        abi: patronageVaultAbi,
        expectedEventName: "Subscribed",
        predicate: (args) => {
          const matchesProject =
            !project.onChainProjectId ||
            (typeof args.projectId === "string" &&
              args.projectId.toLowerCase() === project.onChainProjectId.toLowerCase());
          const matchesSubscriber =
            typeof args.subscriber === "string" &&
            args.subscriber.toLowerCase() === user.walletAddress!.toLowerCase();
          const matchesTier =
            args.tierId === undefined || Number(args.tierId) === expectedOnChainTierId;
          return matchesProject && matchesSubscriber && matchesTier;
        },
      });
      const eventProjectId =
        typeof verifiedOnChain.args.projectId === "string"
          ? verifiedOnChain.args.projectId.toLowerCase()
          : null;
      if (
        project.onChainProjectId &&
        (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
      ) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Subscribed txHash does not match this project's onChainProjectId",
        );
      }
      const eventSubscriber =
        typeof verifiedOnChain.args.subscriber === "string"
          ? verifiedOnChain.args.subscriber.toLowerCase()
          : null;
      if (!eventSubscriber || eventSubscriber !== user.walletAddress.toLowerCase()) {
        throw new AppError(
          403,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Subscribed txHash payer does not match authenticated wallet address",
        );
      }
      if (verifiedOnChain.args.tierId !== undefined) {
        const expectedOnChainTierId = tier.sortOrder + 1;
        if (Number(verifiedOnChain.args.tierId) !== expectedOnChainTierId) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            `Subscribed on-chain tierId (${String(verifiedOnChain.args.tierId)}) does not match requested tier (${expectedOnChainTierId})`,
          );
        }
      } else if (env.NODE_ENV === "production") {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Subscribed event is missing tierId",
        );
      }

      const rawEventCurator =
        typeof verifiedOnChain.args.curator === "string"
          ? verifiedOnChain.args.curator.toLowerCase()
          : ZERO_ADDRESS.toLowerCase();
      const eventCuratorBps = Number(verifiedOnChain.args.curatorBps ?? 0);
      const hasEventCurator = rawEventCurator !== ZERO_ADDRESS.toLowerCase() && eventCuratorBps > 0;

      if (curator) {
        if (
          !hasEventCurator ||
          rawEventCurator !== curator.curatorWallet.toLowerCase() ||
          eventCuratorBps !== curator.curatorBps
        ) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "On-chain curator referral does not match curatorRefId",
          );
        }
      } else if (hasEventCurator) {
        if (rawEventCurator === user.walletAddress.toLowerCase()) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Curator self-referral is not allowed",
          );
        }
        const [derivedCuratorUser] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.walletAddress, rawEventCurator))
          .limit(1);
        curator = {
          curatorUserId: derivedCuratorUser?.id ?? null,
          curatorWallet: rawEventCurator,
          curatorBps: Math.min(MAX_CURATOR_BPS, eventCuratorBps),
        };
      }

      if (typeof verifiedOnChain.args.amount === "string") {
        const onChainBase = BigInt(verifiedOnChain.args.amount);
        if (onChainBase < parseUsdcToBaseUnits(tier.priceUsdc)) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "On-chain subscription amount is below tier price",
          );
        }
        amountUsdc = formatBaseUnitsToUsdc(onChainBase);
      }
    } else {
      const expectedProvider =
        body.paymentRail === "TELEGRAM_TRIBUTE" ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER";
      if (!body.externalPaymentId) {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          `externalPaymentId from a confirmed checkout session is required for ${body.paymentRail}`,
        );
      }
      const check = await defaultPaymentAdapter.verifyPayment(body.externalPaymentId, {
        kind: "SUBSCRIPTION",
        provider: expectedProvider,
        projectId: project.id,
        buyerId: user.id,
        tierId: tier.id,
        amountUsdc: tier.priceUsdc,
        curatorRefId: curator?.curatorUserId ?? null,
      });
      if (!check.confirmed) {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          check.reason ?? "Checkout session is not confirmed",
        );
      }
      if (body.paymentRail === "TELEGRAM_TRIBUTE" && body.externalPaymentId) {
        const [sessionMetaRow] = await db
          .select({ metadataJson: checkoutSessions.metadataJson })
          .from(checkoutSessions)
          .where(eq(checkoutSessions.externalPaymentId, body.externalPaymentId))
          .limit(1);
        const linkedSubId = sessionMetaRow?.metadataJson?.tributeSubscriptionId;
        if (typeof linkedSubId === "string" && linkedSubId.trim().length > 0) {
          externalSubscriptionId = linkedSubId.trim();
        }
      }
    }

    const now = new Date();

    const txResult = await db.transaction(async (tx) => {
      if (body.paymentRail !== "USDC_ONCHAIN" && body.externalPaymentId) {
        const consumed = await defaultPaymentAdapter.consumePayment(body.externalPaymentId, tx);
        if (!consumed) {
          throw new AppError(
            402,
            ApiErrorCode.PAYMENT_REQUIRED,
            "Checkout session has already been redeemed or is invalid",
          );
        }
      }

      if (verifiedOnChain && body.txHash) {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedOnChain.contractAddress,
          eventName: verifiedOnChain.eventName,
          txHash: body.txHash,
          logIndex: verifiedOnChain.logIndex,
          blockNumber: verifiedOnChain.blockNumber,
          payloadJson: verifiedOnChain.args,
        });

        if (!dedup.inserted) {
          const txHashLower = body.txHash.toLowerCase();
          const [existingPayment] = await tx
            .select()
            .from(subscriptionPayments)
            .where(
              and(
                eq(subscriptionPayments.txHash, txHashLower),
                eq(subscriptionPayments.logIndex, verifiedOnChain.logIndex),
              ),
            )
            .limit(1);

          const [existingSub] = existingPayment
            ? await tx
                .select()
                .from(subscriptions)
                .where(eq(subscriptions.id, existingPayment.subscriptionId))
                .limit(1)
            : await tx
                .select()
                .from(subscriptions)
                .where(eq(subscriptions.txHash, txHashLower))
                .limit(1);

          if (
            existingSub &&
            existingSub.projectId === project.id &&
            existingSub.subscriberId === user.id &&
            existingPayment
          ) {
            const ledger = await tx
              .select()
              .from(splitLedgerEntries)
              .where(
                and(
                  eq(splitLedgerEntries.paymentType, "SUBSCRIPTION"),
                  eq(splitLedgerEntries.paymentId, existingSub.id),
                ),
              );
            return {
              duplicate: true,
              subscription: existingSub,
              ledgerEntries: ledger,
              downgradedFromPrivateBranch: false,
            };
          }

          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${body.txHash} (logIndex ${verifiedOnChain.logIndex}) has already been processed`,
          );
        }
      }

      await acquireSubscriptionLock(tx, project.id, user.id);

      const [existingActive] = await tx
        .select()
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, project.id),
            eq(subscriptions.subscriberId, user.id),
            eq(subscriptions.status, "ACTIVE"),
          ),
        )
        .for("update");

      let oldTier: {
        priceUsdc: string;
        billingPeriodDays: number;
        grantsPrivateBranch: boolean;
      } | null = null;
      if (existingActive && existingActive.tierId !== tier.id) {
        const [foundOldTier] = await tx
          .select({
            priceUsdc: projectTiers.priceUsdc,
            billingPeriodDays: projectTiers.billingPeriodDays,
            grantsPrivateBranch: projectTiers.grantsPrivateBranch,
          })
          .from(projectTiers)
          .where(eq(projectTiers.id, existingActive.tierId))
          .limit(1);
        oldTier = foundOldTier ?? null;
      }

      const downgradedFromPrivateBranch = Boolean(
        oldTier?.grantsPrivateBranch && !tier.grantsPrivateBranch,
      );

      const expiresAt = new Date(
        computeSubscriptionExpiryMs({
          nowMs: now.getTime(),
          existing: existingActive
            ? {
                tierId: existingActive.tierId,
                expiresAt: existingActive.expiresAt,
                amountUsdc: existingActive.amountUsdc,
                paidRateUsdc: existingActive.paidRateUsdc,
                paidPeriodDays: existingActive.paidPeriodDays,
              }
            : null,
          newTier: tier,
          oldTier,
        }),
      );

      let subRow: typeof subscriptions.$inferSelect | undefined;
      if (existingActive) {
        const [updated] = await tx
          .update(subscriptions)
          .set({
            tierId: tier.id,
            amountUsdc,
            paidRateUsdc: tier.priceUsdc,
            paidPeriodDays: tier.billingPeriodDays,
            paymentRail: body.paymentRail,
            curatorRefId: curator?.curatorUserId ?? existingActive.curatorRefId,
            txHash: body.txHash?.toLowerCase() ?? existingActive.txHash,
            externalSubscriptionId: externalSubscriptionId ?? existingActive.externalSubscriptionId,
            expiresAt,
            updatedAt: now,
          })
          .where(eq(subscriptions.id, existingActive.id))
          .returning();
        subRow = updated;
      } else {
        const [inserted] = await tx
          .insert(subscriptions)
          .values({
            projectId: project.id,
            tierId: tier.id,
            subscriberId: user.id,
            subscriberWallet: user.walletAddress ?? null,
            paymentRail: body.paymentRail,
            amountUsdc,
            paidRateUsdc: tier.priceUsdc,
            paidPeriodDays: tier.billingPeriodDays,
            curatorRefId: curator?.curatorUserId ?? null,
            txHash: body.txHash?.toLowerCase() ?? null,
            externalSubscriptionId,
            status: "ACTIVE",
            startedAt: now,
            expiresAt,
          })
          .returning();
        subRow = inserted;
      }

      if (!subRow) {
        throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to persist subscription");
      }

      await tx.insert(subscriptionPayments).values({
        subscriptionId: subRow.id,
        projectId: project.id,
        tierId: tier.id,
        subscriberId: user.id,
        paymentRail: body.paymentRail,
        amountUsdc,
        curatorRefId: curator?.curatorUserId ?? null,
        txHash: body.txHash?.toLowerCase() ?? null,
        logIndex: verifiedOnChain?.logIndex ?? 0,
        externalPaymentId: body.externalPaymentId ?? null,
      });

      const activePatrons = await tx
        .select({ subscriberId: subscriptions.subscriberId })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, project.id),
            eq(subscriptions.status, "ACTIVE"),
            gt(subscriptions.expiresAt, now),
          ),
        );
      const uniquePatronsCount = new Set(activePatrons.map((p) => p.subscriberId)).size;

      await tx
        .update(projects)
        .set({
          activePatronsCount: uniquePatronsCount,
          totalRaisedUsdc: sql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
          updatedAt: now,
        })
        .where(eq(projects.id, project.id));

      const ledger = await recordSplitLedgerEntries(tx, {
        paymentType: "SUBSCRIPTION",
        paymentId: subRow.id,
        projectId: project.id,
        splitConfigId: splitConfig?.id ?? null,
        fallbackRecipientAddress: payoutAddr,
        amountUsdc,
        paymentRail: body.paymentRail,
        curatorAddress: curator?.curatorWallet ?? null,
        curatorUserId: curator?.curatorUserId ?? null,
        curatorBps: curator?.curatorBps ?? 0,
        protocolFeeBaseUnits:
          verifiedOnChain?.args.protocolFee !== undefined
            ? BigInt(String(verifiedOnChain.args.protocolFee))
            : null,
        txHash: body.txHash?.toLowerCase() ?? null,
      });

      await recalculateProjectDiscoveryScore(tx, project.id);

      return {
        duplicate: false,
        subscription: subRow,
        ledgerEntries: ledger,
        downgradedFromPrivateBranch,
      };
    });

    if (!txResult.duplicate && txResult.subscription) {
      await evaluateProjectUnlocks(project.id);
      await recordServerInteractionBestEffort({
        userId: user.id,
        projectId: project.id,
        eventType: "SUBSCRIBE",
        context: { tierId: tier.id },
      });

      await dispatchNotification({
        userId: project.creatorId,
        projectId: project.id,
        type: "SUBSCRIPTION_CREATED",
        title: `New Patron on ${project.title}`,
        body: `${user.displayName} subscribed to "${tier.name}" (${amountUsdc} USDC via ${body.paymentRail}).`,
        payloadJson: {
          projectSlug: project.slug,
          tierId: tier.id,
          amountUsdc,
          paymentRail: body.paymentRail,
        },
      });

      if (
        tier.grantsPrivateBranch &&
        user.githubLogin &&
        project.githubRepoVerified === true &&
        project.discoveryStatus === "PUBLIC" &&
        user.id !== project.creatorId
      ) {
        await db
          .insert(patronAccessRequests)
          .values({
            projectId: project.id,
            patronId: user.id,
            githubUsername: user.githubLogin,
            status: "APPROVED",
            reviewedById: project.creatorId,
          })
          .onConflictDoUpdate({
            target: [patronAccessRequests.projectId, patronAccessRequests.patronId],
            set: {
              githubUsername: user.githubLogin,
              status: "APPROVED",
              reviewedById: project.creatorId,
              updatedAt: now,
            },
          });

        try {
          const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
          await octokit.addCollaborator(
            project.githubOwner,
            project.githubRepo,
            user.githubLogin,
            "pull",
          );
        } catch {
          // Best-effort collaborator grant
        }
      } else if (txResult.downgradedFromPrivateBranch) {
        await revokePatronPrivateRepoAccessIfIneligible(db, project, user.id).catch(
          () => undefined,
        );
      }
    }

    return reply.status(txResult.duplicate ? 200 : 201).send({
      subscription: txResult.subscription,
      ledgerEntries: txResult.ledgerEntries,
      duplicate: txResult.duplicate,
    });
  });

  app.post("/api/projects/:slug/donate", async (request, reply) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    if (
      project.discoveryStatus === "FROZEN" ||
      project.discoveryStatus === "BANNED" ||
      project.discoveryStatus === "SUSPECTED_PARASITE"
    ) {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Project "${slug}" is ${project.discoveryStatus} and cannot accept donations`,
      );
    }
    if (
      (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") &&
      !isProjectVisibleToCaller(project, caller)
    ) {
      assertProjectVisibleToCaller(project, caller);
    }
    const body = DonateRequestSchema.extend({
      donorWallet: EthereumAddressSchema.optional(),
    }).parse(request.body);

    if (body.paymentRail !== "USDC_ONCHAIN" && body.externalPaymentId) {
      const [existingDon] = await db
        .select()
        .from(donations)
        .where(
          and(
            eq(donations.externalPaymentId, body.externalPaymentId),
            eq(donations.projectId, project.id),
          ),
        )
        .limit(1);
      if (
        existingDon &&
        (caller ? existingDon.donorId === caller.id : existingDon.donorId === null)
      ) {
        const ledger = await db
          .select()
          .from(splitLedgerEntries)
          .where(
            and(
              eq(splitLedgerEntries.paymentType, "DONATION"),
              eq(splitLedgerEntries.paymentId, existingDon.id),
            ),
          );
        return reply.status(200).send({
          donation: existingDon,
          ledgerEntries: ledger,
          unlockedReleases: [],
          duplicate: true,
        });
      }
    }

    let curator: {
      curatorUserId: string | null;
      curatorWallet: string;
      curatorBps: number;
    } | null = await resolveCuratorForPayment(project.id, body.curatorRefId, caller);
    const payoutAddr = await getProjectPayoutAddress(project.id, project.creatorId);
    const { splitConfig } = await getFlattenedSplitsForProject(project.id, payoutAddr);

    let verifiedOnChain: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    const externalPaymentId: string | null = body.externalPaymentId ?? null;
    let amountUsdc = body.amountUsdc;
    let resolvedDonorWallet: string | null = caller?.walletAddress?.toLowerCase() ?? null;

    if (body.paymentRail === "USDC_ONCHAIN") {
      if (!body.txHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "txHash is required for USDC_ONCHAIN donations",
        );
      }
      verifiedOnChain = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.patronageVault,
        abi: patronageVaultAbi,
        expectedEventName: "Donated",
        predicate: (args) => {
          const matchesProject =
            !project.onChainProjectId ||
            (typeof args.projectId === "string" &&
              args.projectId.toLowerCase() === project.onChainProjectId.toLowerCase());
          const expectedWallet = (caller?.walletAddress ?? body.donorWallet ?? "").toLowerCase();
          const matchesDonor =
            !expectedWallet ||
            (typeof args.donor === "string" && args.donor.toLowerCase() === expectedWallet);
          return matchesProject && matchesDonor;
        },
      });
      const eventProjectId =
        typeof verifiedOnChain.args.projectId === "string"
          ? verifiedOnChain.args.projectId.toLowerCase()
          : null;
      if (
        project.onChainProjectId &&
        (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
      ) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Donated txHash does not match this project's onChainProjectId",
        );
      }

      const eventDonor =
        typeof verifiedOnChain.args.donor === "string"
          ? verifiedOnChain.args.donor.toLowerCase()
          : null;
      if (caller) {
        if (!caller.walletAddress) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Authenticated account must have a linked walletAddress for USDC_ONCHAIN donations",
          );
        }
        if (!eventDonor || eventDonor !== caller.walletAddress.toLowerCase()) {
          throw new AppError(
            403,
            ApiErrorCode.CHAIN_TX_INVALID,
            "Donated txHash donor does not match authenticated wallet address",
          );
        }
        resolvedDonorWallet = eventDonor;
      } else {
        if (!body.donorWallet) {
          throw new AppError(
            401,
            ApiErrorCode.UNAUTHORIZED,
            "Authentication or donorWallet matching the on-chain donor is required for USDC_ONCHAIN donations",
          );
        }
        if (!eventDonor || eventDonor !== body.donorWallet.toLowerCase()) {
          throw new AppError(
            403,
            ApiErrorCode.CHAIN_TX_INVALID,
            "Donated txHash donor does not match donorWallet",
          );
        }
        resolvedDonorWallet = eventDonor;
      }

      const rawEventCurator =
        typeof verifiedOnChain.args.curator === "string"
          ? verifiedOnChain.args.curator.toLowerCase()
          : ZERO_ADDRESS.toLowerCase();
      const eventCuratorBps = Number(verifiedOnChain.args.curatorBps ?? 0);
      const hasEventCurator = rawEventCurator !== ZERO_ADDRESS.toLowerCase() && eventCuratorBps > 0;

      if (curator) {
        if (
          !hasEventCurator ||
          rawEventCurator !== curator.curatorWallet.toLowerCase() ||
          eventCuratorBps !== curator.curatorBps
        ) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "On-chain curator referral does not match curatorRefId",
          );
        }
      } else if (hasEventCurator) {
        if (resolvedDonorWallet && rawEventCurator === resolvedDonorWallet.toLowerCase()) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Curator self-referral is not allowed",
          );
        }
        const [derivedCuratorUser] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.walletAddress, rawEventCurator))
          .limit(1);
        curator = {
          curatorUserId: derivedCuratorUser?.id ?? null,
          curatorWallet: rawEventCurator,
          curatorBps: Math.min(MAX_CURATOR_BPS, eventCuratorBps),
        };
      }

      if (typeof verifiedOnChain.args.amount === "string") {
        amountUsdc = formatBaseUnitsToUsdc(BigInt(verifiedOnChain.args.amount));
      }
    } else {
      const expectedProvider =
        body.paymentRail === "TELEGRAM_TRIBUTE" ? "TELEGRAM_TRIBUTE" : "FIAT_ADAPTER";
      if (!body.externalPaymentId) {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          `externalPaymentId from a confirmed checkout session is required for ${body.paymentRail} donations`,
        );
      }
      const check = await defaultPaymentAdapter.verifyPayment(body.externalPaymentId, {
        kind: "DONATION",
        provider: expectedProvider,
        projectId: project.id,
        buyerId: caller?.id ?? "anonymous",
        amountUsdc: body.amountUsdc,
        curatorRefId: curator?.curatorUserId ?? null,
      });
      if (!check.confirmed) {
        throw new AppError(
          402,
          ApiErrorCode.PAYMENT_REQUIRED,
          check.reason ?? "Donation payment is not confirmed",
        );
      }
    }

    const txResult = await db.transaction(async (tx) => {
      if (body.paymentRail !== "USDC_ONCHAIN" && body.externalPaymentId) {
        const consumed = await defaultPaymentAdapter.consumePayment(body.externalPaymentId, tx);
        if (!consumed) {
          throw new AppError(
            402,
            ApiErrorCode.PAYMENT_REQUIRED,
            "Checkout session has already been redeemed or is invalid",
          );
        }
      }

      if (verifiedOnChain && body.txHash) {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedOnChain.contractAddress,
          eventName: verifiedOnChain.eventName,
          txHash: body.txHash,
          logIndex: verifiedOnChain.logIndex,
          blockNumber: verifiedOnChain.blockNumber,
          payloadJson: verifiedOnChain.args,
        });

        if (!dedup.inserted) {
          const txHashLower = body.txHash.toLowerCase();
          const [existingDon] = await tx
            .select()
            .from(donations)
            .where(
              and(
                eq(donations.txHash, txHashLower),
                eq(donations.logIndex, verifiedOnChain.logIndex),
              ),
            )
            .limit(1);

          const sameDonor = Boolean(
            existingDon &&
            ((caller && existingDon.donorId === caller.id) ||
              (resolvedDonorWallet && existingDon.donorWallet === resolvedDonorWallet)),
          );

          if (existingDon && existingDon.projectId === project.id && sameDonor) {
            let finalDonation = existingDon;
            if (
              existingDon.donorId === null &&
              caller?.walletAddress &&
              existingDon.donorWallet?.toLowerCase() === caller.walletAddress.toLowerCase()
            ) {
              const [backfilled] = await tx
                .update(donations)
                .set({ donorId: caller.id })
                .where(eq(donations.id, existingDon.id))
                .returning();
              if (backfilled) {
                finalDonation = backfilled;
              }
            }
            const ledger = await tx
              .select()
              .from(splitLedgerEntries)
              .where(
                and(
                  eq(splitLedgerEntries.paymentType, "DONATION"),
                  eq(splitLedgerEntries.paymentId, finalDonation.id),
                ),
              );
            return {
              duplicate: true,
              donation: finalDonation,
              ledgerEntries: ledger,
            };
          }

          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${body.txHash} has already been processed`,
          );
        }
      }

      const [donation] = await tx
        .insert(donations)
        .values({
          projectId: project.id,
          donorId: caller?.id ?? null,
          donorWallet: resolvedDonorWallet,
          paymentRail: body.paymentRail,
          amountUsdc,
          fiatCurrency: body.paymentRail === "FIAT_ADAPTER" ? "USD" : null,
          fiatAmountMinor:
            body.paymentRail === "FIAT_ADAPTER" ? Math.round(Number(amountUsdc) * 100) : null,
          externalPaymentId,
          txHash: body.txHash?.toLowerCase() ?? null,
          logIndex: verifiedOnChain?.logIndex ?? 0,
          curatorRefId: curator?.curatorUserId ?? null,
          status: "CONFIRMED",
        })
        .returning();

      if (!donation) {
        throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to record donation");
      }

      await tx
        .update(projects)
        .set({
          totalRaisedUsdc: sql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(projects.id, project.id));

      const ledger = await recordSplitLedgerEntries(tx, {
        paymentType: "DONATION",
        paymentId: donation.id,
        projectId: project.id,
        splitConfigId: splitConfig?.id ?? null,
        fallbackRecipientAddress: payoutAddr,
        amountUsdc,
        paymentRail: body.paymentRail,
        curatorAddress: curator?.curatorWallet ?? null,
        curatorUserId: curator?.curatorUserId ?? null,
        curatorBps: curator?.curatorBps ?? 0,
        protocolFeeBaseUnits:
          verifiedOnChain?.args.protocolFee !== undefined
            ? BigInt(String(verifiedOnChain.args.protocolFee))
            : null,
        txHash: body.txHash?.toLowerCase() ?? null,
      });

      return {
        duplicate: false,
        donation,
        ledgerEntries: ledger,
      };
    });

    const unlocked = txResult.duplicate ? [] : await evaluateProjectUnlocks(project.id);
    if (!txResult.duplicate && caller) {
      await recordServerInteractionBestEffort({
        userId: caller.id,
        projectId: project.id,
        eventType: "DONATE",
        context: { amountUsdc },
      });
    }

    return reply.status(txResult.duplicate ? 200 : 201).send({
      donation: txResult.donation,
      ledgerEntries: txResult.ledgerEntries,
      unlockedReleases: unlocked,
      duplicate: txResult.duplicate,
    });
  });
}
