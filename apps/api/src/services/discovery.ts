import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { computeDiscoveryScore } from "@forkplay/provenance";
import { curationEntries, playtimeSessions, projects, type DbExecutor } from "../db/index.js";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export async function computeCohortRetention(
  executor: DbExecutor,
  projectId: string,
  fallbackD1: number,
  fallbackD7: number,
  fallbackD30: number,
): Promise<{ retentionD1: number; retentionD7: number; retentionD30: number }> {
  const sessions = await executor
    .select({
      userId: playtimeSessions.userId,
      startedAt: playtimeSessions.startedAt,
      lastHeartbeatAt: playtimeSessions.lastHeartbeatAt,
    })
    .from(playtimeSessions)
    .where(
      and(
        eq(playtimeSessions.projectId, projectId),
        eq(playtimeSessions.verified, true),
        gt(playtimeSessions.durationSeconds, 0),
        isNotNull(playtimeSessions.userId),
      ),
    );

  if (sessions.length === 0) {
    return { retentionD1: fallbackD1, retentionD7: fallbackD7, retentionD30: fallbackD30 };
  }

  const byUser = new Map<string, { firstAt: number; lastAt: number }>();
  for (const s of sessions) {
    if (!s.userId) continue;
    const startMs = s.startedAt.getTime();
    const lastMs = s.lastHeartbeatAt.getTime();
    const existing = byUser.get(s.userId);
    if (!existing) {
      byUser.set(s.userId, { firstAt: startMs, lastAt: lastMs });
    } else {
      existing.firstAt = Math.min(existing.firstAt, startMs);
      existing.lastAt = Math.max(existing.lastAt, lastMs);
    }
  }

  const nowMs = Date.now();
  let d1Eligible = 0;
  let d1Retained = 0;
  let d7Eligible = 0;
  let d7Retained = 0;
  let d30Eligible = 0;
  let d30Retained = 0;

  for (const span of byUser.values()) {
    if (nowMs - span.firstAt >= ONE_DAY_MS) {
      d1Eligible += 1;
      if (span.lastAt - span.firstAt >= ONE_DAY_MS) {
        d1Retained += 1;
      }
    }
    if (nowMs - span.firstAt >= SEVEN_DAYS_MS) {
      d7Eligible += 1;
      if (span.lastAt - span.firstAt >= SEVEN_DAYS_MS) {
        d7Retained += 1;
      }
    }
    if (nowMs - span.firstAt >= THIRTY_DAYS_MS) {
      d30Eligible += 1;
      if (span.lastAt - span.firstAt >= THIRTY_DAYS_MS) {
        d30Retained += 1;
      }
    }
  }

  if (d1Eligible === 0 && d7Eligible === 0 && d30Eligible === 0) {
    return { retentionD1: fallbackD1, retentionD7: fallbackD7, retentionD30: fallbackD30 };
  }

  const retentionD1 = d1Eligible > 0 ? Number((d1Retained / d1Eligible).toFixed(4)) : fallbackD1;
  const retentionD7 = d7Eligible > 0 ? Number((d7Retained / d7Eligible).toFixed(4)) : fallbackD7;
  const retentionD30 =
    d30Eligible > 0 ? Number((d30Retained / d30Eligible).toFixed(4)) : fallbackD30;

  return { retentionD1, retentionD7, retentionD30 };
}

export async function recalculateProjectDiscoveryScore(
  executor: DbExecutor,
  projectId: string,
  sybilPenalty = 0,
): Promise<number> {
  const [project] = await executor
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) return 0;

  const [stakeAgg] = await executor
    .select({
      totalStake: sql<string>`COALESCE(SUM(${curationEntries.stakeAmountUsdc}), 0)`,
    })
    .from(curationEntries)
    .where(and(eq(curationEntries.projectId, projectId), eq(curationEntries.status, "ACTIVE")));

  const curatorStakeUsdc = Number(stakeAgg?.totalStake ?? "0");
  const { retentionD1, retentionD7, retentionD30 } = await computeCohortRetention(
    executor,
    projectId,
    project.retentionD1,
    project.retentionD7,
    project.retentionD30,
  );

  const score = computeDiscoveryScore({
    verifiedPlaytimeSeconds: project.verifiedPlaytimeSeconds,
    retentionD1,
    retentionD7,
    activePatronsCount: project.activePatronsCount,
    githubCommits30d: project.githubCommits30d,
    curatorStakeUsdc,
    sybilPenalty,
  });

  await executor
    .update(projects)
    .set({
      retentionD1,
      retentionD7,
      retentionD30,
      discoveryScore: score,
      updatedAt: new Date(),
    })
    .where(eq(projects.id, projectId));

  return score;
}
