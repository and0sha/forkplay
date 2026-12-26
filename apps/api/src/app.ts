import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import { env } from "./config/env.js";
import { authRoutes } from "./routes/auth.js";
import { bountyRoutes } from "./routes/bounties.js";
import { creatorRoutes } from "./routes/creators.js";
import { curationRoutes } from "./routes/curations.js";
import { forkRoutes } from "./routes/forks.js";
import { healthRoutes } from "./routes/health.js";
import { notificationRoutes } from "./routes/notifications.js";
import { projectRoutes } from "./routes/projects.js";
import { proposalRoutes } from "./routes/proposals.js";
import { provenanceRoutes } from "./routes/provenance.js";
import { recommendationRoutes } from "./routes/recommendations.js";
import { releaseRoutes } from "./routes/releases.js";
import { telegramWalletRoutes } from "./routes/telegram-wallet.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { sendError } from "./utils/errors.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface BuildAppOptions {
  logger?: boolean;
  rateLimitMax?: number;
}

const SENSITIVE_MUTATING_PATHS = [
  "/api/auth/",
  "/api/provenance/scan",
  "/api/telemetry/",
  "/api/telegram/wallet/",
  "/api/transfers",
  "/malware-reports",
];

function isSensitiveRateLimitRequest(method: string, url: string): boolean {
  const pathOnly = url.split("?")[0] ?? url;
  const upperMethod = method.toUpperCase();
  if (upperMethod === "GET" || upperMethod === "HEAD" || upperMethod === "OPTIONS") {
    // Allow read-only auth/transfer lookups (GET /api/auth/me, GET /api/transfers, GET /api/transfers/recipients)
    // to use the standard bucket; still rate-limit OAuth initiation & SIWE nonce generation
    return pathOnly.startsWith("/api/auth/github") || pathOnly.startsWith("/api/auth/siwe/");
  }
  return SENSITIVE_MUTATING_PATHS.some((seg) => pathOnly.includes(seg));
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    trustProxy: true,
    logger: options.logger ?? env.NODE_ENV === "development",
    bodyLimit: 10 * 1024 * 1024,
  });

  // Preserve exact rawBody bytes for GitHub / Stripe webhook HMAC-SHA256 verification
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    request.rawBody = buf;
    if (buf.length === 0) {
      done(null, {});
      return;
    }
    try {
      const parsed = JSON.parse(buf.toString("utf8"));
      done(null, parsed);
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const allowedOrigins = env.CORS_ORIGIN.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  await app.register(cors, {
    origin:
      allowedOrigins.length === 0
        ? false
        : allowedOrigins.length === 1
          ? allowedOrigins[0]
          : allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  await app.register(rateLimit, {
    global: true,
    timeWindow: "1 minute",
    keyGenerator: (request) => {
      const bucket = isSensitiveRateLimitRequest(request.method, request.url)
        ? "sensitive"
        : "standard";
      return `${request.ip}:${bucket}`;
    },
    max: (request) => {
      if (options.rateLimitMax !== undefined) {
        return options.rateLimitMax;
      }
      if (env.NODE_ENV === "test") {
        return 10_000;
      }
      if (isSensitiveRateLimitRequest(request.method, request.url)) {
        return 15;
      }
      return env.RATE_LIMIT_MAX;
    },
  });

  await app.register(cookie);

  app.setErrorHandler((err, request, reply) => {
    return sendError(reply, err, request);
  });

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(creatorRoutes);
  await app.register(projectRoutes);
  await app.register(releaseRoutes);
  await app.register(forkRoutes);
  await app.register(proposalRoutes);
  await app.register(bountyRoutes);
  await app.register(telemetryRoutes);
  await app.register(curationRoutes);
  await app.register(provenanceRoutes);
  await app.register(notificationRoutes);
  await app.register(webhookRoutes);
  await app.register(telegramWalletRoutes);
  await app.register(recommendationRoutes);

  return app;
}
