import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import { env } from "./config/env.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { authRoutes } from "./routes/auth.js";
import { bountyRoutes } from "./routes/bounties.js";
import { creatorRoutes } from "./routes/creators.js";
import { curationRoutes } from "./routes/curations.js";
import { embeddingsRoutes } from "./routes/embeddings.js";
import { forkDiffRoutes } from "./routes/fork-diff.js";
import { forkRoutes } from "./routes/forks.js";
import { healthRoutes } from "./routes/health.js";
import { mediaRoutes } from "./routes/media.js";
import { multiplayerRoutes } from "./routes/multiplayer.js";
import { nativeReleasesRoutes } from "./routes/native-releases.js";
import { notificationRoutes } from "./routes/notifications.js";
import { projectRoutes } from "./routes/projects.js";
import { proposalRoutes } from "./routes/proposals.js";
import { provenanceCheckRoutes } from "./routes/provenance-check.js";
import { provenanceRoutes } from "./routes/provenance.js";
import { recommendationRoutes } from "./routes/recommendations.js";
import { releaseRoutes } from "./routes/releases.js";
import { sandboxRoutes } from "./routes/sandbox.js";
import { savesGhostsRoutes } from "./routes/saves-ghosts.js";
import { socialRoutes } from "./routes/social.js";
import { telegramWalletRoutes } from "./routes/telegram-wallet.js";
import { telemetryRoutes } from "./routes/telemetry.js";
import { uploadRoutes } from "./routes/uploads.js";
import { visualSearchRoutes } from "./routes/visual-search.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { ApiErrorCode } from "@forkplay/shared";
import { startRoomCleanupLoop, stopRoomCleanupLoop } from "./services/multiplayer-relay.js";
import { shutdownNeuralWorker } from "./services/neural-embeddings.js";
import {
  assertTokenScopeAllowed,
  extractTokenFromRequest,
  verifySessionToken,
} from "./services/auth/session.js";
import { AppError, sendError } from "./utils/errors.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface BuildAppOptions {
  logger?: boolean;
  rateLimitMax?: number;
}

export const SENSITIVE_MUTATING_PATHS = [
  "/api/auth/",
  "/api/provenance/scan",
  "/api/provenance/check-local",
  "/api/disputes",
  "/api/search/visual",
  "/api/saves",
  "/saves",
  "/api/ghosts",
  "/ghosts",
  "/api/telemetry/",
  "/api/telegram/wallet/",
  "/api/transfers",
  "/malware-reports",
  "/rooms",
];

function parseTrustProxy(
  raw: string | undefined,
): boolean | string | string[] | ((address: string, hop: number) => boolean) {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "false" || trimmed === "0") {
    return false;
  }
  if (trimmed.toLowerCase() === "true") {
    return true;
  }
  if (/^\d+$/.test(trimmed)) {
    const maxHops = Number.parseInt(trimmed, 10);
    return (_address: string, hop: number) => hop < maxHops;
  }
  if (trimmed.includes(",")) {
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed;
}

export function isSensitiveRateLimitRequest(method: string, url: string): boolean {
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
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    logger: options.logger ?? env.NODE_ENV === "development",
    bodyLimit: 2 * 1024 * 1024,
  });

  // Preserve exact rawBody bytes ONLY on /api/webhooks/* for HMAC-SHA256 verification
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const pathOnly = request.url.split("?")[0] ?? request.url;
    if (pathOnly.startsWith("/api/webhooks/")) {
      request.rawBody = buf;
    }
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
      if (env.RATE_LIMIT_MAX >= 1000) {
        return env.RATE_LIMIT_MAX;
      }
      if (isSensitiveRateLimitRequest(request.method, request.url)) {
        return 15;
      }
      return env.RATE_LIMIT_MAX;
    },
  });

  await app.register(cookie);

  await app.register(multipart, {
    limits: {
      fileSize: env.MAX_UPLOAD_BYTES,
      files: 1,
    },
  });

  await app.register(websocket, {
    options: {
      maxPayload: 128 * 1024,
      handleProtocols: (protocols) => {
        if (protocols.has("forkplay-v1")) {
          return "forkplay-v1";
        }
        return false;
      },
    },
  });

  app.addHook("preHandler", async (request) => {
    const token = extractTokenFromRequest(request);
    if (!token) return;
    const payload = verifySessionToken(token);
    if (!payload) return;
    assertTokenScopeAllowed(payload, request);
  });

  app.setErrorHandler((err, request, reply) => {
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string } | null;
    if (
      fastifyErr &&
      (fastifyErr.statusCode === 413 || fastifyErr.code === "FST_ERR_CTP_BODY_TOO_LARGE")
    ) {
      return sendError(
        reply,
        new AppError(
          413,
          ApiErrorCode.VALIDATION_ERROR,
          fastifyErr.message || "Request body is too large",
        ),
        request,
      );
    }
    return sendError(reply, err, request);
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    if (!reply.hasHeader("content-security-policy")) {
      reply.header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    }
    if (!reply.hasHeader("x-content-type-options")) {
      reply.header("X-Content-Type-Options", "nosniff");
    }
    return payload;
  });

  await app.register(healthRoutes);
  await app.register(analyticsRoutes);
  await app.register(authRoutes);
  await app.register(creatorRoutes);
  await app.register(projectRoutes);
  await app.register(releaseRoutes);
  await app.register(nativeReleasesRoutes);
  await app.register(forkRoutes);
  await app.register(forkDiffRoutes);
  await app.register(proposalRoutes);
  await app.register(bountyRoutes);
  await app.register(telemetryRoutes);
  await app.register(curationRoutes);
  await app.register(provenanceRoutes);
  await app.register(provenanceCheckRoutes);
  await app.register(notificationRoutes);
  await app.register(webhookRoutes);
  await app.register(telegramWalletRoutes);
  await app.register(recommendationRoutes);
  await app.register(sandboxRoutes);
  await app.register(savesGhostsRoutes);
  await app.register(multiplayerRoutes);
  await app.register(mediaRoutes);
  await app.register(socialRoutes);
  await app.register(uploadRoutes);
  await app.register(visualSearchRoutes);
  await app.register(embeddingsRoutes);

  app.addHook("onReady", async () => {
    startRoomCleanupLoop();
  });

  app.addHook("onClose", async () => {
    stopRoomCleanupLoop();
    await shutdownNeuralWorker();
  });

  return app;
}
