import type { FastifyInstance } from "fastify";
import { sql } from "drizzle-orm";
import { SUPPORTED_CHAINS } from "@forkplay/shared";
import { env } from "../config/env.js";
import { db } from "../db/index.js";
import { contractAddresses, isRpcAvailable } from "../services/blockchain/client.js";
import { backgroundScheduler } from "../workers/scheduler.js";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/health", async (_request, reply) => {
    let dbOk = false;
    try {
      await db.execute(sql`SELECT 1`);
      dbOk = true;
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

    const payload = {
      ok: dbOk,
      status: dbOk ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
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
        embeddingProvider,
      },
    };

    return reply.status(dbOk ? 200 : 503).send(payload);
  });
}
