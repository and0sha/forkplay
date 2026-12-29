import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { and, asc, eq, inArray, isNotNull, lte } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { OctokitClient } from "@forkplay/provenance";
import { revenueSplitDagAbi } from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  bounties,
  bountySubmissions,
  curationEntries,
  db,
  disputes,
  pendingSplitAttachments,
  projects,
} from "../db/index.js";
import {
  applyUpstreamSplitAttachedTx,
  contractAddresses,
  executeFinalizeBountyClaim,
  executePendingUpstreamSplitOnChain,
  executeSetCurationLock,
  executeSetListingBondLock,
  executeSubmitBountyClaimWithSig,
  isRpcAvailable,
  pollChainEvents,
  publicClient,
  recordIndexedEventTx,
  type BountyClaimSignaturePayload,
} from "../services/blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import {
  deliverExternalNotification,
  registerNotificationJobEnqueuer,
  type ExternalNotificationJobData,
} from "../services/notifications/dispatcher.js";
import { evaluateProjectUnlocks, revokeExpiredSubscriptions } from "../services/unlocks.js";
import { runVisualEmbeddingBackfillBatch } from "../services/visual-search.js";

export interface WorkerRuntimeStatus {
  mode: "bullmq" | "in-process" | "disabled";
  redisConnected: boolean;
  running: boolean;
}

export interface BountyPayoutRetryJobData {
  bountyId: string;
  submissionId: string;
  claimPayload: BountyClaimSignaturePayload;
}

const QUEUE_NAME = "forkplay-background";

export async function runTimeUnlockJob(): Promise<void> {
  await evaluateProjectUnlocks();
  await revokeExpiredSubscriptions();
}

export async function runGithubSyncJob(): Promise<void> {
  if (!env.GITHUB_TOKEN) return;

  const octokit = new OctokitClient({ token: env.GITHUB_TOKEN });
  const publicProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.discoveryStatus, "PUBLIC"));

  for (const project of publicProjects) {
    try {
      const commits30d = await octokit.getRepoCommits30d(project.githubOwner, project.githubRepo);
      await db
        .update(projects)
        .set({
          githubCommits30d: commits30d,
          updatedAt: new Date(),
        })
        .where(eq(projects.id, project.id));
      await recalculateProjectDiscoveryScore(db, project.id);
    } catch {
      // Ignore transient GitHub rate/network errors
    }
  }

  const openBounties = await db.select().from(bounties).where(eq(bounties.status, "OPEN"));

  for (const bounty of openBounties) {
    const subs = await db
      .select()
      .from(bountySubmissions)
      .where(eq(bountySubmissions.bountyId, bounty.id));

    for (const sub of subs) {
      if (sub.status !== "PENDING") continue;
      try {
        const prInfo = await octokit.getPullRequest(
          bounty.githubIssueOwner,
          bounty.githubIssueRepo,
          sub.prNumber,
        );
        if (prInfo.ciStatus !== sub.ciStatus) {
          await db
            .update(bountySubmissions)
            .set({ ciStatus: prInfo.ciStatus, updatedAt: new Date() })
            .where(eq(bountySubmissions.id, sub.id));
        }
      } catch {
        // Ignore transient GitHub errors
      }
    }
  }
}

export async function runIndexerPollJob(): Promise<void> {
  try {
    await pollChainEvents();
  } catch {
    // RPC may be offline during unit tests or startup
  }
}

const MAX_SPLIT_ATTACHMENT_ATTEMPTS = 10;

export async function runScheduledSplitAttachmentsJob(): Promise<number> {
  const now = new Date();
  const dueRows = await db
    .select()
    .from(pendingSplitAttachments)
    .where(
      and(
        eq(pendingSplitAttachments.status, "SCHEDULED"),
        lte(pendingSplitAttachments.executeAfter, now),
      ),
    )
    .orderBy(asc(pendingSplitAttachments.updatedAt), asc(pendingSplitAttachments.createdAt))
    .limit(50);

  if (dueRows.length === 0) return 0;

  const rpc = await isRpcAvailable();
  if (!rpc.ok) return 0;

  let executedCount = 0;

  for (const row of dueRows) {
    if (row.attempts > 0) {
      const backoffMs = Math.min(3_600_000, 30_000 * 2 ** (row.attempts - 1));
      if (now.getTime() - row.updatedAt.getTime() < backoffMs) {
        continue;
      }
    }

    try {
      let pendingAtt: readonly [Hex, number, bigint, boolean] | null = null;
      let childNode: readonly [Address, Hex, Hex, number, number, number, boolean] | null = null;
      try {
        [pendingAtt, childNode] = await Promise.all([
          publicClient.readContract({
            address: contractAddresses.revenueSplitDag,
            abi: revenueSplitDagAbi,
            functionName: "pendingAttachments",
            args: [row.onChainChildId as Hex],
          }) as Promise<readonly [Hex, number, bigint, boolean]>,
          publicClient.readContract({
            address: contractAddresses.revenueSplitDag,
            abi: revenueSplitDagAbi,
            functionName: "nodes",
            args: [row.onChainChildId as Hex],
          }) as Promise<readonly [Address, Hex, Hex, number, number, number, boolean]>,
        ]);
      } catch {
        // RPC may be offline in unit tests with mocked executePendingUpstreamSplitOnChain
        pendingAtt = null;
        childNode = null;
      }

      if (pendingAtt && !pendingAtt[3]) {
        if (
          childNode &&
          childNode[6] &&
          childNode[1].toLowerCase() === row.onChainParentId.toLowerCase()
        ) {
          await db.transaction(async (tx) => {
            const [childProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.id, row.childProjectId))
              .limit(1);
            const [parentProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.id, row.parentProjectId))
              .limit(1);
            if (childProj && parentProj) {
              await applyUpstreamSplitAttachedTx(tx, {
                childProj,
                parentProj,
                upstreamBps: Number(childNode[3] ?? row.upstreamBps),
                txHash: row.scheduleTxHash ?? `reconciled_${row.id}`,
              });
            } else {
              await tx
                .update(pendingSplitAttachments)
                .set({
                  status: "EXECUTED",
                  executedAt: new Date(),
                  lastError: null,
                  updatedAt: new Date(),
                })
                .where(eq(pendingSplitAttachments.id, row.id));
            }
          });
          executedCount += 1;
        } else {
          await db
            .update(pendingSplitAttachments)
            .set({
              status: "CANCELLED",
              lastError: "On-chain pending attachment is no longer pending",
              updatedAt: new Date(),
            })
            .where(eq(pendingSplitAttachments.id, row.id));

          const [remainingDispute] = await db
            .select({ id: disputes.id })
            .from(disputes)
            .where(
              and(
                eq(disputes.projectId, row.childProjectId),
                inArray(disputes.status, ["OPEN", "UNDER_REVIEW"]),
              ),
            )
            .limit(1);
          if (!remainingDispute) {
            const [childProjAfter] = await db
              .select({
                onChainProjectId: projects.onChainProjectId,
                listingBondStatus: projects.listingBondStatus,
              })
              .from(projects)
              .where(eq(projects.id, row.childProjectId))
              .limit(1);
            if (childProjAfter?.onChainProjectId && childProjAfter.listingBondStatus === "BONDED") {
              await executeSetListingBondLock(childProjAfter.onChainProjectId as Hex, false).catch(
                () => undefined,
              );
            }
            const lockableStakes = await db
              .select({ onChainStakeId: curationEntries.onChainStakeId })
              .from(curationEntries)
              .where(
                and(
                  eq(curationEntries.projectId, row.childProjectId),
                  inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
                ),
              );
            for (const stake of lockableStakes) {
              if (stake.onChainStakeId) {
                await executeSetCurationLock(stake.onChainStakeId as Hex, false).catch(
                  () => undefined,
                );
              }
            }
          }
        }
        continue;
      }

      const execRes = await executePendingUpstreamSplitOnChain(row.onChainChildId as Hex);

      await db.transaction(async (tx) => {
        const [childProj] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, row.childProjectId))
          .limit(1);
        const [parentProj] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, row.parentProjectId))
          .limit(1);

        await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: contractAddresses.revenueSplitDag,
          eventName: "UpstreamSplitAttached",
          txHash: execRes.txHash,
          logIndex: execRes.logIndex,
          blockNumber: execRes.blockNumber,
          payloadJson: {
            childId: row.onChainChildId,
            parentId: execRes.parentId ?? row.onChainParentId,
            upstreamBps: execRes.upstreamBps ?? row.upstreamBps,
          },
        });

        if (childProj && parentProj) {
          await applyUpstreamSplitAttachedTx(tx, {
            childProj,
            parentProj,
            upstreamBps: execRes.upstreamBps ?? row.upstreamBps,
            txHash: execRes.txHash,
          });
        } else {
          await tx
            .update(pendingSplitAttachments)
            .set({
              status: "EXECUTED",
              executeTxHash: execRes.txHash.toLowerCase(),
              executedAt: new Date(),
              lastError: null,
              updatedAt: new Date(),
            })
            .where(eq(pendingSplitAttachments.id, row.id));
        }
      });

      const [remainingDispute] = await db
        .select({ id: disputes.id })
        .from(disputes)
        .where(
          and(
            eq(disputes.projectId, row.childProjectId),
            inArray(disputes.status, ["OPEN", "UNDER_REVIEW"]),
          ),
        )
        .limit(1);

      const [remainingScheduled] = await db
        .select({ id: pendingSplitAttachments.id })
        .from(pendingSplitAttachments)
        .where(
          and(
            eq(pendingSplitAttachments.childProjectId, row.childProjectId),
            eq(pendingSplitAttachments.status, "SCHEDULED"),
          ),
        )
        .limit(1);

      if (!remainingDispute && !remainingScheduled) {
        const [childProjAfter] = await db
          .select({
            onChainProjectId: projects.onChainProjectId,
            listingBondStatus: projects.listingBondStatus,
          })
          .from(projects)
          .where(eq(projects.id, row.childProjectId))
          .limit(1);

        if (childProjAfter?.onChainProjectId && childProjAfter.listingBondStatus === "BONDED") {
          await executeSetListingBondLock(childProjAfter.onChainProjectId as Hex, false).catch(
            () => undefined,
          );
        }

        const activeStakes = await db
          .select({ onChainStakeId: curationEntries.onChainStakeId })
          .from(curationEntries)
          .where(
            and(
              eq(curationEntries.projectId, row.childProjectId),
              inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
            ),
          );
        for (const stake of activeStakes) {
          if (stake.onChainStakeId) {
            await executeSetCurationLock(stake.onChainStakeId as Hex, false).catch(() => undefined);
          }
        }
      }

      executedCount += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const nextAttempts = row.attempts + 1;
      await db
        .update(pendingSplitAttachments)
        .set({
          attempts: nextAttempts,
          status: nextAttempts >= MAX_SPLIT_ATTACHMENT_ATTEMPTS ? "FAILED" : "SCHEDULED",
          lastError: msg.slice(0, 1000),
          updatedAt: new Date(),
        })
        .where(eq(pendingSplitAttachments.id, row.id));
    }
  }

  return executedCount;
}

export async function runBountyFinalizationJob(): Promise<number> {
  const now = new Date();
  const dueBounties = await db
    .select()
    .from(bounties)
    .where(
      and(
        eq(bounties.status, "PENDING_SETTLEMENT"),
        isNotNull(bounties.executableAt),
        lte(bounties.executableAt, now),
        isNotNull(bounties.onChainBountyId),
      ),
    )
    .limit(50);

  if (dueBounties.length === 0) return 0;

  const rpc = await isRpcAvailable();
  if (!rpc.ok) return 0;

  let finalizedCount = 0;

  for (const bounty of dueBounties) {
    if (!bounty.onChainBountyId) continue;
    try {
      const res = await executeFinalizeBountyClaim(bounty.onChainBountyId as Hex);
      if (!res) continue;

      await db.transaction(async (tx) => {
        if (!res.alreadyClaimed && res.txHash) {
          await recordIndexedEventTx(tx, {
            chainId: env.CHAIN_ID,
            contractAddress: contractAddresses.bountyEscrow,
            eventName: "BountyClaimed",
            txHash: res.txHash,
            logIndex: res.logIndex,
            blockNumber: res.blockNumber,
            payloadJson: {
              bountyId: bounty.onChainBountyId,
            },
          });
        }

        await tx
          .update(bounties)
          .set({
            status: "CLAIMED",
            executableAt: null,
            ...(res.txHash ? { payoutTxHash: res.txHash.toLowerCase() } : {}),
            updatedAt: new Date(),
          })
          .where(eq(bounties.id, bounty.id));
      });

      finalizedCount += 1;
    } catch {
      // Leave PENDING_SETTLEMENT for next scheduler tick
    }
  }

  return finalizedCount;
}

export async function runVisualEmbeddingBackfillJob(): Promise<void> {
  await runVisualEmbeddingBackfillBatch(50);
}

export async function runBountyPayoutRetryJob(data: BountyPayoutRetryJobData): Promise<void> {
  const [bounty] = await db.select().from(bounties).where(eq(bounties.id, data.bountyId)).limit(1);

  if (!bounty || bounty.status !== "OPEN") {
    return;
  }

  const rpc = await isRpcAvailable();
  if (!rpc.ok) {
    throw new Error("RPC unavailable for bounty-payout-retry");
  }

  const claimRes = await executeSubmitBountyClaimWithSig(data.claimPayload);

  await db.transaction(async (tx) => {
    await recordIndexedEventTx(tx, {
      chainId: env.CHAIN_ID,
      contractAddress: contractAddresses.bountyEscrow,
      eventName: claimRes.eventName,
      txHash: claimRes.txHash,
      logIndex: claimRes.logIndex,
      blockNumber: claimRes.blockNumber,
      payloadJson: {
        bountyId: data.claimPayload.bountyId,
        prNumber: data.claimPayload.prNumber,
        recipients: data.claimPayload.recipients,
        bps: data.claimPayload.bps,
      },
    });

    await tx
      .update(bounties)
      .set({
        status: claimRes.eventName === "BountyClaimSubmitted" ? "PENDING_SETTLEMENT" : "CLAIMED",
        winningSubmissionId: data.submissionId,
        payoutTxHash: claimRes.txHash,
        executableAt: claimRes.executableAt,
        updatedAt: new Date(),
      })
      .where(eq(bounties.id, bounty.id));
  });
}

async function checkRedisReachable(redisUrl: string): Promise<boolean> {
  if (!redisUrl) return false;
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 1200,
    lazyConnect: true,
    retryStrategy: () => null,
  });
  client.on("error", () => {
    // Suppress unhandled error events during probe
  });

  try {
    await client.connect();
    const pong = await client.ping();
    await client.quit();
    return pong === "PONG";
  } catch {
    try {
      client.disconnect();
    } catch {
      // ignore
    }
    return false;
  }
}

export class BackgroundScheduler {
  private status: WorkerRuntimeStatus = {
    mode: "disabled",
    redisConnected: false,
    running: false,
  };
  private intervals: NodeJS.Timeout[] = [];
  private runningIntervals = new Set<string>();
  private inProcessRetryQueue: Array<{
    data: BountyPayoutRetryJobData;
    attempts: number;
    nextRunAt: number;
  }> = [];
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private queueConnection: Redis | null = null;
  private workerConnection: Redis | null = null;

  getStatus(): WorkerRuntimeStatus {
    return { ...this.status };
  }

  getInProcessRetryQueueSize(): number {
    return this.inProcessRetryQueue.length;
  }

  private scheduleSafeInterval(name: string, fn: () => Promise<void>, everyMs: number): void {
    const timer = setInterval(() => {
      if (this.runningIntervals.has(name)) return;
      this.runningIntervals.add(name);
      void fn()
        .catch((err) => {
          console.error(`[scheduler] Interval "${name}" error:`, err);
        })
        .finally(() => {
          this.runningIntervals.delete(name);
        });
    }, everyMs);
    timer.unref();
    this.intervals.push(timer);
  }

  async enqueueBountyPayoutRetry(data: BountyPayoutRetryJobData): Promise<boolean> {
    if (this.queue) {
      await this.queue.add("bounty-payout-retry", data, {
        attempts: 5,
        backoff: { type: "exponential", delay: 5_000 },
      });
      return true;
    }
    const alreadyQueued = this.inProcessRetryQueue.some(
      (item) => item.data.bountyId === data.bountyId,
    );
    if (!alreadyQueued && this.inProcessRetryQueue.length < 200) {
      this.inProcessRetryQueue.push({
        data,
        attempts: 0,
        nextRunAt: Date.now() + 5_000,
      });
    }
    return true;
  }

  async processInProcessBountyRetries(nowMs = Date.now()): Promise<number> {
    if (this.inProcessRetryQueue.length === 0) return 0;

    let succeeded = 0;
    const remaining: typeof this.inProcessRetryQueue = [];

    for (const item of this.inProcessRetryQueue) {
      if (item.nextRunAt > nowMs) {
        remaining.push(item);
        continue;
      }
      try {
        await runBountyPayoutRetryJob(item.data);
        succeeded += 1;
      } catch (err) {
        const nextAttempts = item.attempts + 1;
        if (nextAttempts < 5) {
          remaining.push({
            data: item.data,
            attempts: nextAttempts,
            nextRunAt: nowMs + 5_000 * 2 ** nextAttempts,
          });
        } else {
          console.error(
            `[scheduler] Dropping in-process bounty-payout-retry for ${item.data.bountyId} after 5 attempts:`,
            err,
          );
        }
      }
    }

    this.inProcessRetryQueue = remaining;
    return succeeded;
  }

  async start(): Promise<WorkerRuntimeStatus> {
    if (this.status.running) {
      return this.getStatus();
    }

    if (env.DISABLE_WORKERS) {
      this.status = { mode: "disabled", redisConnected: false, running: false };
      return this.getStatus();
    }

    const redisOk = env.REDIS_URL ? await checkRedisReachable(env.REDIS_URL) : false;

    if (redisOk && env.REDIS_URL) {
      try {
        this.queueConnection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
        this.workerConnection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });

        this.queue = new Queue(QUEUE_NAME, {
          connection: this.queueConnection,
          defaultJobOptions: {
            removeOnComplete: { count: 500 },
            removeOnFail: { count: 500 },
          },
        });
        this.worker = new Worker(
          QUEUE_NAME,
          async (job) => {
            if (job.name === "time-unlock") {
              await runTimeUnlockJob();
            } else if (job.name === "github-sync") {
              await runGithubSyncJob();
            } else if (job.name === "indexer-poll") {
              await runIndexerPollJob();
            } else if (job.name === "split-attachment") {
              await runScheduledSplitAttachmentsJob();
            } else if (job.name === "bounty-finalization") {
              await runBountyFinalizationJob();
            } else if (job.name === "visual-embedding-backfill") {
              await runVisualEmbeddingBackfillJob();
            } else if (job.name === "notification-dispatch") {
              await deliverExternalNotification(job.data as ExternalNotificationJobData);
            } else if (job.name === "bounty-payout-retry") {
              await runBountyPayoutRetryJob(job.data as BountyPayoutRetryJobData);
            }
          },
          { connection: this.workerConnection },
        );

        this.worker.on("failed", (job, err) => {
          console.error(`[worker] Job ${job?.name ?? "unknown"} (${job?.id}) failed:`, err);
        });
        this.worker.on("error", (err) => {
          console.error("[worker] BullMQ worker error:", err);
        });

        await this.queue.upsertJobScheduler(
          "time-unlock-scheduler",
          { every: 30_000 },
          { name: "time-unlock", data: {} },
        );
        await this.queue.upsertJobScheduler(
          "github-sync-scheduler",
          { every: 120_000 },
          { name: "github-sync", data: {} },
        );
        await this.queue.upsertJobScheduler(
          "indexer-poll-scheduler",
          { every: 10_000 },
          { name: "indexer-poll", data: {} },
        );
        await this.queue.upsertJobScheduler(
          "split-attachment-scheduler",
          { every: 30_000 },
          { name: "split-attachment", data: {} },
        );
        await this.queue.upsertJobScheduler(
          "bounty-finalization-scheduler",
          { every: 30_000 },
          { name: "bounty-finalization", data: {} },
        );
        await this.queue.upsertJobScheduler(
          "visual-embedding-backfill-scheduler",
          { every: 60_000 },
          { name: "visual-embedding-backfill", data: {} },
        );

        registerNotificationJobEnqueuer(async (jobData) => {
          if (!this.queue) return false;
          await this.queue.add("notification-dispatch", jobData, {
            attempts: 3,
            backoff: { type: "exponential", delay: 2_000 },
          });
          return true;
        });

        this.status = { mode: "bullmq", redisConnected: true, running: true };
        return this.getStatus();
      } catch {
        await this.stop();
      }
    }

    // Graceful in-process fallback when Redis is absent or unreachable
    this.scheduleSafeInterval("time-unlock", runTimeUnlockJob, 30_000);
    this.scheduleSafeInterval("github-sync", runGithubSyncJob, 120_000);
    this.scheduleSafeInterval("indexer-poll", runIndexerPollJob, 10_000);
    this.scheduleSafeInterval(
      "split-attachment",
      async () => {
        await runScheduledSplitAttachmentsJob();
      },
      30_000,
    );
    this.scheduleSafeInterval(
      "bounty-finalization",
      async () => {
        await runBountyFinalizationJob();
      },
      30_000,
    );
    this.scheduleSafeInterval("visual-embedding-backfill", runVisualEmbeddingBackfillJob, 60_000);
    this.scheduleSafeInterval(
      "bounty-payout-retry-in-process",
      async () => {
        await this.processInProcessBountyRetries();
      },
      10_000,
    );

    this.status = {
      mode: "in-process",
      redisConnected: false,
      running: true,
    };
    return this.getStatus();
  }

  async stop(): Promise<void> {
    registerNotificationJobEnqueuer(null);

    for (const timer of this.intervals) {
      clearInterval(timer);
    }
    this.intervals = [];
    this.runningIntervals.clear();
    this.inProcessRetryQueue = [];

    if (this.worker) {
      await this.worker.close().catch(() => undefined);
      this.worker = null;
    }
    if (this.queue) {
      await this.queue.close().catch(() => undefined);
      this.queue = null;
    }
    if (this.workerConnection) {
      await this.workerConnection.quit().catch(() => undefined);
      this.workerConnection = null;
    }
    if (this.queueConnection) {
      await this.queueConnection.quit().catch(() => undefined);
      this.queueConnection = null;
    }

    this.status = {
      mode: "disabled",
      redisConnected: false,
      running: false,
    };
  }
}

export const backgroundScheduler = new BackgroundScheduler();
