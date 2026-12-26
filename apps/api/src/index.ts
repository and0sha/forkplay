import { sql } from "drizzle-orm";
import { buildApp } from "./app.js";
import { env } from "./config/env.js";
import { closeDb, db, projects } from "./db/index.js";
import { runSeed } from "./db/seed.js";
import { backgroundScheduler } from "./workers/scheduler.js";

async function main() {
  const app = await buildApp({ logger: true });

  if (env.AUTO_SEED) {
    try {
      const [existing] = await db.select({ count: sql<number>`COUNT(*)::int` }).from(projects);
      if ((existing?.count ?? 0) === 0) {
        app.log.info("AUTO_SEED=true and database is empty — running seed...");
        await runSeed({ withBlockchain: true });
      }
    } catch (err) {
      app.log.warn({ err }, "AUTO_SEED check/run encountered an error");
    }
  }

  const workerStatus = await backgroundScheduler.start();
  app.log.info({ workerStatus }, "Background worker scheduler started");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down API server...");
    try {
      await app.close();
    } catch (err) {
      app.log.error({ err }, "Error closing Fastify server");
    }
    try {
      await backgroundScheduler.stop();
    } catch (err) {
      app.log.error({ err }, "Error stopping background scheduler");
    }
    try {
      await closeDb();
    } catch (err) {
      app.log.error({ err }, "Error closing database pool");
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    app.log.error({ err: reason }, "Unhandled promise rejection");
  });
  process.on("uncaughtException", (err) => {
    app.log.fatal({ err }, "Uncaught exception — initiating graceful shutdown");
    void shutdown("uncaughtException").finally(() => process.exit(1));
  });

  await app.listen({ port: env.API_PORT, host: env.API_HOST });
  app.log.info(`${env.branding.appName} API listening on http://${env.API_HOST}:${env.API_PORT}`);
}

main().catch((err) => {
  console.error("Fatal API startup error:", err);
  process.exit(1);
});
