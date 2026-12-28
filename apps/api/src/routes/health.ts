import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { SUPPORTED_CHAINS } from "@forkplay/shared";
import { env } from "../config/env.js";
import { db } from "../db/index.js";
import { contractAddresses, isRpcAvailable } from "../services/blockchain/client.js";
import { getNeuralWorkerHealth } from "../services/neural-embeddings.js";
import { backgroundScheduler } from "../workers/scheduler.js";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/health", async (_request, reply) => {
    let dbOk = false;
    let pgvectorEnabled = false;
    try {
      await db.execute(sql`SELECT 1`);
      dbOk = true;
      const vecRes = await db.execute(
        sql`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS enabled`,
      );
      const firstRow = vecRes[0] as { enabled?: boolean } | undefined;
      pgvectorEnabled = Boolean(firstRow?.enabled);
    } catch {
      dbOk = false;
    }

    const rpc = await isRpcAvailable();
    const workers = backgroundScheduler.getStatus();
    const isProd = env.NODE_ENV === "production";
    const devAuthEnabled = env.ENABLE_DEV_AUTH && !isProd;
    const webhookSimulatorEnabled = env.ENABLE_WEBHOOK_SIMULATOR && !isProd;
    const fiatCheckoutEnabled = Boolean(env.STRIPE_SECRET_KEY) || devAuthEnabled;
    const telegramWalletDemoEnabled = env.ENABLE_DEV_AUTH && !isProd;
    const telegramWalletPayConfigured = Boolean(env.TELEGRAM_WALLET_PAY_API_KEY);
    const embeddingProvider = env.EMBEDDING_PROVIDER;
    const neuralHealth = await getNeuralWorkerHealth({ probe: false });
    const sandboxPublicUrl = env.SANDBOX_PUBLIC_URL.trim() || null;

    const payload = {
      ok: dbOk,
      status: dbOk ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
      sandboxPublicUrl,
      branding: env.branding,
      chain: {
        chainId: env.CHAIN_ID,
        rpcConnected: rpc.ok,
        blockNumber: rpc.blockNumber ?? null,
        supportedChainIds: Object.keys(SUPPORTED_CHAINS).map(Number),
        contracts: contractAddresses,
      },
      database: {
        connected: dbOk,
      },
      workers,
      features: {
        devAuthEnabled,
        webhookSimulatorEnabled,
        fiatCheckoutEnabled,
        githubOAuthConfigured: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
        githubTokenConfigured: Boolean(env.GITHUB_TOKEN),
        telegramWalletDemoEnabled,
        telegramWalletPayConfigured,
        tributeConfigured: Boolean(env.TRIBUTE_API_KEY),
        sandboxPublicUrl,
        embeddingProvider,
        neuralEmbeddings: {
          provider: env.EMBEDDING_PROVIDER,
          visualProvider: env.VISUAL_EMBEDDING_PROVIDER,
          textModel: neuralHealth.textModel,
          visionModel: neuralHealth.visionModel,
          pgvectorEnabled,
          gpuAvailable: neuralHealth.gpuAvailable,
          status: neuralHealth.status,
          device: neuralHealth.device,
        },
        storageBackend: env.STORAGE_BACKEND,
        pgvectorEnabled,
        clamavConfigured: Boolean(env.CLAMAV_HOST.trim()),
        virusTotalConfigured: Boolean(env.VIRUSTOTAL_API_KEY.trim()),
        reviewMinPlaytimeSeconds: env.REVIEW_MIN_PLAYTIME_SECONDS,
      },
    };

    return reply.status(dbOk ? 200 : 503).send(payload);
  });
}
