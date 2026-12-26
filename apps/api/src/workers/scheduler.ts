import { Queue, Worker } from "bullmq";
import { Redis } from "ioredis";
import { eq } from "drizzle-orm";
import { OctokitClient } from "@forkplay/provenance";
import { env } from "../config/env.js";
import { bounties, bountySubmissions, db, projects } from "../db/index.js";
import {
  contractAddresses,
  executeSubmitBountyClaimWithSig,
  isRpcAvailable,
  pollChainEvents,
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
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private queueConnection: Redis | null = null;
  private workerConnection: Redis | null = null;

  getStatus(): WorkerRuntimeStatus {
    return { ...this.status };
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
    return false;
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
