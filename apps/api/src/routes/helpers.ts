import { eq } from "drizzle-orm";
import {
  ApiErrorCode,
  buildFlattenedSplitsFromChain,
  MAX_DAG_DEPTH,
  type ComputedFlattenedSplits,
  type DagChainNodeInput,
  type FlattenedSplitEntry,
} from "@forkplay/shared";
import {
  creatorProfiles,
  db,
  forkEdges,
  projects,
  splitConfigs,
  splitRecipients,
  users,
  type DbExecutor,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";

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
): Promise<{
  splitConfig: typeof splitConfigs.$inferSelect | null;
  splits: FlattenedSplitEntry[];
}> {
  const [splitCfg] = await db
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

  const rows = await db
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
}> {
  let currentId = projectId;
  const visited = new Set<string>([currentId]);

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
  }

  const [rootProj] = await executor
    .select({
      id: projects.id,
      defaultMinUpstreamBps: projects.defaultMinUpstreamBps,
    })
    .from(projects)
    .where(eq(projects.id, currentId))
    .limit(1);

  return {
    rootProjectId: rootProj?.id ?? projectId,
    rootMinUpstreamBps: rootProj?.defaultMinUpstreamBps ?? 0,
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
  const allEdges = await executor.select().from(forkEdges);
  const childrenByParent = new Map<string, Array<typeof forkEdges.$inferSelect>>();
  for (const edge of allEdges) {
    const arr = childrenByParent.get(edge.parentProjectId) ?? [];
    arr.push(edge);
    childrenByParent.set(edge.parentProjectId, arr);
  }

  const queue: string[] = [parentProjectId];
  const visited = new Set<string>([parentProjectId]);
  let updatedCount = 0;

  while (queue.length > 0) {
    const currentParentId = queue.shift()!;
    const [parentProj] = await executor
      .select({ defaultMinUpstreamBps: projects.defaultMinUpstreamBps })
      .from(projects)
      .where(eq(projects.id, currentParentId))
      .limit(1);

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

      const effectiveMin = Math.max(
        childProj.defaultMinUpstreamBps,
        parentProj?.defaultMinUpstreamBps ?? 0,
      );
      const effectiveUpstream = Math.max(edge.upstreamBps, effectiveMin);

      if (effectiveMin !== childProj.defaultMinUpstreamBps) {
        await executor
          .update(projects)
          .set({ defaultMinUpstreamBps: effectiveMin, updatedAt: new Date() })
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
        minUpstreamBps: effectiveMin,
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
      queue.push(childProj.id);
    }
  }

  return updatedCount;
}
