import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  buildFlattenedSplitsFromChain,
  computeRequiredUpstreamBps,
  MAX_DAG_DEPTH,
  MAX_UPSTREAM_BPS,
  parseUsdcToBaseUnits,
  type ComputedFlattenedSplits,
  type DagChainNodeInput,
  type FlattenedSplitEntry,
} from "@forkplay/shared";
import {
  creatorProfiles,
  db,
  forkEdges,
  projectMedia,
  projectSandboxBuilds,
  projects,
  splitConfigs,
  splitRecipients,
  users,
  type DbExecutor,
} from "../db/index.js";
import { upsertProjectEmbedding } from "../services/semantic-search.js";
import { AppError } from "../utils/errors.js";

const MAX_SUBSCRIPTION_DURATION_MS = 3650 * 86400_000;

export function computeSubscriptionExpiryMs(params: {
  nowMs: number;
  existing:
    | {
        tierId: string;
        expiresAt: Date;
        amountUsdc: string;
        paidRateUsdc?: string | null;
        paidPeriodDays?: number | null;
      }
    | null
    | undefined;
  newTier: { id: string; priceUsdc: string; billingPeriodDays: number };
  oldTier?: { priceUsdc: string; billingPeriodDays: number } | null;
}): number {
  const { nowMs, existing, newTier, oldTier } = params;
  const tierPeriodMs = Math.max(1, newTier.billingPeriodDays) * 86400_000;

  let baseMs = nowMs;
  if (existing && existing.expiresAt.getTime() > nowMs) {
    const existingRateMicro = parseUsdcToBaseUnits(
      existing.paidRateUsdc ?? existing.amountUsdc ?? oldTier?.priceUsdc ?? "0",
    );
    const newPriceMicro = parseUsdcToBaseUnits(newTier.priceUsdc);
    const existingPeriodDays = existing.paidPeriodDays ?? oldTier?.billingPeriodDays ?? 30;
    const existingPeriodMs = BigInt(Math.max(1, existingPeriodDays) * 86400_000);
    const newPeriodMs = BigInt(tierPeriodMs);

    if (
      existing.tierId === newTier.id &&
      existingPeriodMs > 0n &&
      newPeriodMs > 0n &&
      (existingRateMicro === 0n ||
        newPriceMicro * existingPeriodMs <= existingRateMicro * newPeriodMs)
    ) {
      baseMs = existing.expiresAt.getTime();
    } else {
      const remainingMs = existing.expiresAt.getTime() - nowMs;
      let convertedMs = 0;
      if (existingRateMicro > 0n && existingPeriodMs > 0n && newPriceMicro > 0n) {
        const remBig = BigInt(remainingMs);
        let rawConverted =
          (remBig * existingRateMicro * newPeriodMs) / (existingPeriodMs * newPriceMicro);
        if (rawConverted > remBig) {
          rawConverted = remBig;
        }
        const maxCarry = BigInt(Math.max(0, MAX_SUBSCRIPTION_DURATION_MS - tierPeriodMs));
        if (rawConverted > maxCarry) {
          rawConverted = maxCarry;
        }
        convertedMs = Number(rawConverted);
      }
      baseMs = nowMs + convertedMs;
    }
  }

  return Math.min(nowMs + MAX_SUBSCRIPTION_DURATION_MS, baseMs + tierPeriodMs);
}

export async function acquireSubscriptionLock(
  tx: DbExecutor,
  projectId: string,
  subscriberId: string,
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${projectId}:${subscriberId}`}))`);
}

export function isProjectVisibleToCaller(
  project: Pick<typeof projects.$inferSelect, "discoveryStatus" | "creatorId">,
  caller: Pick<typeof users.$inferSelect, "id" | "isModerator"> | null,
): boolean {
  if (project.discoveryStatus === "PUBLIC") {
    return true;
  }
  return Boolean(caller && (caller.id === project.creatorId || caller.isModerator));
}

export function assertProjectVisibleToCaller(
  project: Pick<typeof projects.$inferSelect, "discoveryStatus" | "creatorId" | "slug">,
  caller: Pick<typeof users.$inferSelect, "id" | "isModerator"> | null,
): void {
  if (!isProjectVisibleToCaller(project, caller)) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${project.slug}" not found`);
  }
}

export async function loadProjectCardMetaMap(
  projectIds: string[],
): Promise<Map<string, { coverMediaUrl: string | null; hasSandbox: boolean }>> {
  const result = new Map<string, { coverMediaUrl: string | null; hasSandbox: boolean }>();
  if (projectIds.length === 0) {
    return result;
  }

  const uniqueIds = Array.from(new Set(projectIds));
  const [coverRows, sandboxRows] = await Promise.all([
    db
      .select({
        projectId: projectMedia.projectId,
        url: projectMedia.url,
      })
      .from(projectMedia)
      .where(and(inArray(projectMedia.projectId, uniqueIds), eq(projectMedia.kind, "COVER")))
      .orderBy(asc(projectMedia.sortOrder), asc(projectMedia.createdAt)),
    db
      .select({
        projectId: projectSandboxBuilds.projectId,
      })
      .from(projectSandboxBuilds)
      .where(inArray(projectSandboxBuilds.projectId, uniqueIds)),
  ]);

  const coverByProject = new Map<string, string>();
  for (const row of coverRows) {
    if (!coverByProject.has(row.projectId)) {
      coverByProject.set(row.projectId, row.url);
    }
  }
  const sandboxSet = new Set(sandboxRows.map((r) => r.projectId));

  for (const id of uniqueIds) {
    result.set(id, {
      coverMediaUrl: coverByProject.get(id) ?? null,
      hasSandbox: sandboxSet.has(id),
    });
  }

  return result;
}

export async function getProjectBySlugOrThrow(slug: string) {
  const [project] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);

  if (!project) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
  }
  return project;
}

export async function getProjectPayoutAddress(
  projectId: string,
  creatorId: string,
  executor: DbExecutor = db,
): Promise<string> {
  const [splitCfg] = await executor
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, projectId))
    .limit(1);

  if (splitCfg) {
    const recipients = await executor
      .select()
      .from(splitRecipients)
      .where(eq(splitRecipients.splitConfigId, splitCfg.id));
    const creatorRecip = recipients.find((r) => r.role === "CREATOR");
    if (creatorRecip) return creatorRecip.recipientAddress;
  }

  const [profile] = await executor
    .select({ payoutAddress: creatorProfiles.payoutAddress })
    .from(creatorProfiles)
    .where(eq(creatorProfiles.userId, creatorId))
    .limit(1);

  if (profile?.payoutAddress) return profile.payoutAddress;

  const [creator] = await executor
    .select({ walletAddress: users.walletAddress })
    .from(users)
    .where(eq(users.id, creatorId))
    .limit(1);

  return creator?.walletAddress ?? "0x0000000000000000000000000000000000000001";
}

export async function getFlattenedSplitsForProject(
  projectId: string,
  fallbackAddress: string,
  executor: DbExecutor = db,
): Promise<{
  splitConfig: typeof splitConfigs.$inferSelect | null;
  splits: FlattenedSplitEntry[];
}> {
  const [splitCfg] = await executor
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, projectId))
    .limit(1);

  if (!splitCfg) {
    return {
      splitConfig: null,
      splits: [
        {
          recipient: fallbackAddress as `0x${string}`,
          bps: 10_000,
          role: "CREATOR",
          depthFromChild: 0,
          projectId,
        },
      ],
    };
  }

  const rows = await executor
    .select()
    .from(splitRecipients)
    .where(eq(splitRecipients.splitConfigId, splitCfg.id));

  const sorted = [...rows].sort((a, b) => {
    if (a.role === "CREATOR" && b.role !== "CREATOR") return -1;
    if (a.role !== "CREATOR" && b.role === "CREATOR") return 1;
    return a.depthFromChild - b.depthFromChild;
  });

  if (sorted.length === 0) {
    return {
      splitConfig: splitCfg,
      splits: [
        {
          recipient: fallbackAddress as `0x${string}`,
          bps: 10_000,
          role: "CREATOR",
          depthFromChild: 0,
          projectId,
        },
      ],
    };
  }

  return {
    splitConfig: splitCfg,
    splits: sorted.map((r) => ({
      recipient: r.recipientAddress as `0x${string}`,
      bps: r.bps,
      role: r.role,
      depthFromChild: r.depthFromChild,
      ...(r.recipientProjectId ? { projectId: r.recipientProjectId } : {}),
    })),
  };
}

export async function resolveRootInfoForProject(
  projectId: string,
  executor: DbExecutor = db,
): Promise<{
  rootProjectId: string;
  rootMinUpstreamBps: number;
  effectiveMinUpstreamBps: number;
  depth: number;
}> {
  let currentId = projectId;
  const visited = new Set<string>([currentId]);
  const chainIds: string[] = [currentId];
  let depth = 0;

  for (let i = 0; i < 16; i += 1) {
    const [edge] = await executor
      .select({ parentProjectId: forkEdges.parentProjectId })
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, currentId))
      .limit(1);

    if (!edge || visited.has(edge.parentProjectId)) {
      break;
    }
    visited.add(edge.parentProjectId);
    currentId = edge.parentProjectId;
    chainIds.push(currentId);
    depth += 1;
  }

  const chainProjs = await executor
    .select({
      id: projects.id,
      defaultMinUpstreamBps: projects.defaultMinUpstreamBps,
    })
    .from(projects)
    .where(inArray(projects.id, chainIds));

  const rootProj = chainProjs.find((p) => p.id === currentId);
  const effectiveMinUpstreamBps = chainProjs.reduce(
    (maxMin, p) => Math.max(maxMin, p.defaultMinUpstreamBps),
    0,
  );

  return {
    rootProjectId: rootProj?.id ?? projectId,
    rootMinUpstreamBps: rootProj?.defaultMinUpstreamBps ?? 0,
    effectiveMinUpstreamBps,
    depth,
  };
}

/**
 * Walks the full ancestry chain `[root, ..., parent]` from `forkEdges` + `projects`
 * and computes exact flattened splits using `buildFlattenedSplitsFromChain` so
 * shared-payout ancestors preserve the root's `minUpstreamBps` floor identically to Solidity.
 */
export async function buildSplitsFromProjectChain(
  executor: DbExecutor,
  params: {
    parentProjectId: string;
    childProjectId?: string;
    childPayout: string;
    upstreamBps: number;
    minUpstreamBps: number;
  },
): Promise<ComputedFlattenedSplits> {
  const chainReversed: DagChainNodeInput[] = [];
  let cursorId: string | undefined = params.parentProjectId;
  const visited = new Set<string>();

  for (let i = 0; i < 16 && cursorId; i += 1) {
    if (visited.has(cursorId)) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Cycle detected in fork ancestry");
    }
    visited.add(cursorId);

    const [proj] = await executor.select().from(projects).where(eq(projects.id, cursorId)).limit(1);

    if (!proj) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Ancestor project not found: ${cursorId}`);
    }

    const payout = await getProjectPayoutAddress(proj.id, proj.creatorId, executor);
    const [incomingEdge] = await executor
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, proj.id))
      .limit(1);

    chainReversed.push({
      projectId: proj.id,
      payout,
      upstreamBps: incomingEdge ? incomingEdge.upstreamBps : 0,
      minUpstreamBps: proj.defaultMinUpstreamBps,
    });

    cursorId = incomingEdge?.parentProjectId;
  }

  const ancestors = chainReversed.reverse();
  const fullChain: DagChainNodeInput[] = [
    ...ancestors,
    {
      ...(params.childProjectId ? { projectId: params.childProjectId } : {}),
      payout: params.childPayout,
      upstreamBps: params.upstreamBps,
      minUpstreamBps: params.minUpstreamBps,
    },
  ];

  if (fullChain.length - 1 > MAX_DAG_DEPTH) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Maximum DAG depth (${MAX_DAG_DEPTH}) exceeded`,
    );
  }

  return buildFlattenedSplitsFromChain(fullChain);
}

/**
 * Recomputes `splitConfigs` and `splitRecipients` in topological BFS order for all
 * descendants of `parentProjectId` (e.g., after `RESOLVED_ATTACH_SPLIT` or `UpstreamSplitAttached`).
 */
export async function recomputeDescendantSplits(
  executor: DbExecutor,
  parentProjectId: string,
): Promise<number> {
  const childrenByParent = new Map<string, Array<typeof forkEdges.$inferSelect>>();
  let frontier: string[] = [parentProjectId];
  const discoveredProjects = new Set<string>([parentProjectId]);

  for (let depth = 0; depth <= MAX_DAG_DEPTH + 4 && frontier.length > 0; depth += 1) {
    const levelEdges = await executor
      .select()
      .from(forkEdges)
      .where(inArray(forkEdges.parentProjectId, frontier));
    if (levelEdges.length === 0) break;

    const nextFrontier: string[] = [];
    for (const edge of levelEdges) {
      const arr = childrenByParent.get(edge.parentProjectId) ?? [];
      arr.push(edge);
      childrenByParent.set(edge.parentProjectId, arr);
      if (!discoveredProjects.has(edge.childProjectId)) {
        discoveredProjects.add(edge.childProjectId);
        nextFrontier.push(edge.childProjectId);
      }
    }
    frontier = nextFrontier;
  }

  const rootInfo = await resolveRootInfoForProject(parentProjectId, executor);
  const queue: Array<{
    projectId: string;
    depth: number;
    parentEffectiveMin: number;
  }> = [
    {
      projectId: parentProjectId,
      depth: rootInfo.depth,
      parentEffectiveMin: rootInfo.effectiveMinUpstreamBps,
    },
  ];
  const visited = new Set<string>([parentProjectId]);
  let updatedCount = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentParentId = current.projectId;
    const childDepth = current.depth + 1;
    const parentEffectiveMin = current.parentEffectiveMin;

    const childEdges = childrenByParent.get(currentParentId) ?? [];
    for (const edge of childEdges) {
      if (visited.has(edge.childProjectId)) continue;
      visited.add(edge.childProjectId);

      const [childProj] = await executor
        .select()
        .from(projects)
        .where(eq(projects.id, edge.childProjectId))
        .limit(1);
      if (!childProj) continue;

      const requiredUpstream = computeRequiredUpstreamBps(
        childDepth,
        parentEffectiveMin,
        rootInfo.rootMinUpstreamBps,
      );
      const effectiveUpstream = Math.min(
        MAX_UPSTREAM_BPS,
        Math.max(edge.upstreamBps, requiredUpstream),
      );
      const nextParentEffectiveMin = Math.max(parentEffectiveMin, childProj.defaultMinUpstreamBps);

      if (nextParentEffectiveMin !== childProj.defaultMinUpstreamBps) {
        await executor
          .update(projects)
          .set({ defaultMinUpstreamBps: nextParentEffectiveMin, updatedAt: new Date() })
          .where(eq(projects.id, childProj.id));
      }
      if (effectiveUpstream !== edge.upstreamBps) {
        await executor
          .update(forkEdges)
          .set({ upstreamBps: effectiveUpstream })
          .where(eq(forkEdges.id, edge.id));
      }

      const childPayout = await getProjectPayoutAddress(
        childProj.id,
        childProj.creatorId,
        executor,
      );
      const flattened = await buildSplitsFromProjectChain(executor, {
        parentProjectId: currentParentId,
        childProjectId: childProj.id,
        childPayout,
        upstreamBps: effectiveUpstream,
        minUpstreamBps: nextParentEffectiveMin,
      });

      const [existingCfg] = await executor
        .select()
        .from(splitConfigs)
        .where(eq(splitConfigs.projectId, childProj.id))
        .limit(1);

      const now = new Date();
      let splitCfgId = existingCfg?.id;
      if (existingCfg) {
        await executor
          .update(splitConfigs)
          .set({
            splitHash: flattened.splitHash,
            depth: flattened.depth,
            totalBps: flattened.totalBps,
            updatedAt: now,
          })
          .where(eq(splitConfigs.id, existingCfg.id));
        await executor
          .delete(splitRecipients)
          .where(eq(splitRecipients.splitConfigId, existingCfg.id));
      } else {
        const [inserted] = await executor
          .insert(splitConfigs)
          .values({
            projectId: childProj.id,
            onChainSplitId: childProj.onChainProjectId,
            splitHash: flattened.splitHash,
            depth: flattened.depth,
            totalBps: flattened.totalBps,
          })
          .returning();
        splitCfgId = inserted?.id;
      }

      if (splitCfgId) {
        await executor.insert(splitRecipients).values(
          flattened.splits.map((s) => ({
            splitConfigId: splitCfgId!,
            recipientProjectId:
              s.role === "CREATOR" ? childProj.id : (s.projectId ?? currentParentId),
            recipientAddress: s.recipient.toLowerCase(),
            role: s.role,
            bps: s.bps,
            depthFromChild: s.depthFromChild,
          })),
        );
      }

      updatedCount += 1;
      queue.push({
        projectId: childProj.id,
        depth: childDepth,
        parentEffectiveMin: nextParentEffectiveMin,
      });
    }
  }

  return updatedCount;
}

export async function upsertProjectEmbeddingBounded(
  projectId: string,
  timeoutMs = 2000,
): Promise<void> {
  const embeddingPromise = upsertProjectEmbedding(db, projectId).catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      embeddingPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
