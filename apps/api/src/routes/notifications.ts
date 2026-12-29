import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  NotificationChannelSchema,
  UpdateNotificationChannelRequestSchema,
} from "@forkplay/shared";
import { resolveAndVerifyPublicIp, validateWebhookUrl } from "@forkplay/provenance";
import { env } from "../config/env.js";
import { db, notificationChannelConfigs, notifications } from "../db/index.js";
import { constantTimeTokenEqual, requireAuth } from "../services/auth/session.js";
import {
  isValidSingleEmail,
  isValidTelegramTarget,
  sendChannelVerificationChallenge,
} from "../services/notifications/dispatcher.js";
import { AppError } from "../utils/errors.js";

const VERIFICATION_TTL_MS = 30 * 60 * 1000;
const VERIFICATION_COOLDOWN_WINDOW_MS = 15 * 60 * 1000;
const VERIFICATION_COOLDOWN_MAX_SENDS = 3;
const MAX_COOLDOWN_TRACKED_KEYS = 5_000;

const verificationSendHistory = new Map<string, number[]>();

function enforceAndRecordVerificationCooldown(keys: string[], nowMs: number): void {
  const cutoff = nowMs - VERIFICATION_COOLDOWN_WINDOW_MS;

  for (const key of keys) {
    const existing = verificationSendHistory.get(key) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      verificationSendHistory.delete(key);
    } else {
      verificationSendHistory.set(key, recent);
    }
    if (recent.length >= VERIFICATION_COOLDOWN_MAX_SENDS) {
      throw new AppError(
        429,
        "RATE_LIMITED",
        "Verification challenge rate limit exceeded (max 3 sends per 15 minutes); please wait before retrying",
      );
    }
  }

  if (verificationSendHistory.size >= MAX_COOLDOWN_TRACKED_KEYS) {
    for (const [k, list] of verificationSendHistory.entries()) {
      const kept = list.filter((ts) => ts > cutoff);
      if (kept.length === 0) {
        verificationSendHistory.delete(k);
      } else {
        verificationSendHistory.set(k, kept);
      }
    }
    while (verificationSendHistory.size >= MAX_COOLDOWN_TRACKED_KEYS) {
      const oldestKey = verificationSendHistory.keys().next().value;
      if (oldestKey === undefined) break;
      verificationSendHistory.delete(oldestKey);
    }
  }

  for (const key of keys) {
    const recent = verificationSendHistory.get(key) ?? [];
    recent.push(nowMs);
    verificationSendHistory.set(key, recent);
  }
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

const VerifyChannelParamsSchema = z.object({
  channel: NotificationChannelSchema,
});

const VerifyChannelBodySchema = z
  .object({
    token: z.string().trim().min(8).max(256).optional(),
    verificationToken: z.string().trim().min(8).max(256).optional(),
  })
  .refine((v) => Boolean(v.token || v.verificationToken), {
    message: "verificationToken is required",
  });

export async function notificationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/notifications", async (request) => {
    const user = await requireAuth(request);

    const items = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, user.id), eq(notifications.channel, "IN_APP")))
      .orderBy(desc(notifications.createdAt))
      .limit(100);

    const channels = await db
      .select({
        id: notificationChannelConfigs.id,
        channel: notificationChannelConfigs.channel,
        endpointOrTarget: notificationChannelConfigs.endpointOrTarget,
        enabled: notificationChannelConfigs.enabled,
        verifiedAt: notificationChannelConfigs.verifiedAt,
        updatedAt: notificationChannelConfigs.updatedAt,
      })
      .from(notificationChannelConfigs)
      .where(eq(notificationChannelConfigs.userId, user.id));

    return {
      notifications: items,
      unreadCount: items.filter((n) => !n.isRead).length,
      channels: channels.map((c) => ({
        ...c,
        verified: Boolean(c.verifiedAt),
      })),
    };
  });

  app.post("/api/notifications/:id/read", async (request) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };

    const [updated] = await db
      .update(notifications)
      .set({ isRead: true })
      .where(and(eq(notifications.id, id), eq(notifications.userId, user.id)))
      .returning();

    if (!updated) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Notification not found");
    }

    return { notification: updated };
  });

  app.put("/api/notifications/channels", async (request) => {
    const user = await requireAuth(request);
    const body = UpdateNotificationChannelRequestSchema.parse(request.body);

    let endpoint = body.endpointOrTarget.trim();

    if (body.channel === "WEBHOOK") {
      const check = validateWebhookUrl(endpoint);
      if (!check.valid || !check.normalizedUrl || !check.hostname) {
        throw new AppError(
          400,
          ApiErrorCode.UNSAFE_LINK,
          check.reason ?? "Webhook URL failed SSRF safety check",
        );
      }
      try {
        await resolveAndVerifyPublicIp(check.hostname);
      } catch (err) {
        throw new AppError(
          400,
          ApiErrorCode.UNSAFE_LINK,
          err instanceof Error ? err.message : "Webhook hostname resolved to blocked IP",
        );
      }
      endpoint = check.normalizedUrl;
    } else if (body.channel === "EMAIL") {
      if (!isValidSingleEmail(endpoint)) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "EMAIL target must be a single valid email address without commas, spaces, angle brackets, or newlines",
        );
      }
    } else if (body.channel === "TELEGRAM") {
      if (!isValidTelegramTarget(endpoint)) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "TELEGRAM target must be a numeric chat ID or @username",
        );
      }
    }

    const now = new Date();
    const [existing] = await db
      .select()
      .from(notificationChannelConfigs)
      .where(
        and(
          eq(notificationChannelConfigs.userId, user.id),
          eq(notificationChannelConfigs.channel, body.channel),
        ),
      )
      .limit(1);

    const requiresVerification = body.channel === "EMAIL" || body.channel === "TELEGRAM";
    const alreadyVerifiedSameTarget =
      existing && existing.endpointOrTarget === endpoint && existing.verifiedAt !== null;

    let rawVerificationToken: string | null = null;
    let verifiedAt: Date | null = alreadyVerifiedSameTarget ? existing.verifiedAt : null;
    let verificationTokenHash: string | null = null;
    let verificationExpiresAt: Date | null = null;

    if (requiresVerification) {
      if (!alreadyVerifiedSameTarget) {
        enforceAndRecordVerificationCooldown(
          [`user:${user.id}:${body.channel}`, `target:${body.channel}:${endpoint.toLowerCase()}`],
          now.getTime(),
        );
        rawVerificationToken = randomBytes(24).toString("hex");
        verificationTokenHash = sha256Hex(rawVerificationToken);
        verificationExpiresAt = new Date(now.getTime() + VERIFICATION_TTL_MS);
        verifiedAt = null;
      }
    } else {
      verifiedAt = existing?.verifiedAt ?? now;
    }

    const [config] = await db
      .insert(notificationChannelConfigs)
      .values({
        userId: user.id,
        channel: body.channel,
        endpointOrTarget: endpoint,
        secretOrToken: body.secretOrToken ?? null,
        enabled: body.enabled,
        verifiedAt,
        verificationTokenHash,
        verificationExpiresAt,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [notificationChannelConfigs.userId, notificationChannelConfigs.channel],
        set: {
          endpointOrTarget: endpoint,
          secretOrToken: body.secretOrToken ?? null,
          enabled: body.enabled,
          verifiedAt,
          verificationTokenHash,
          verificationExpiresAt,
          updatedAt: now,
        },
      })
      .returning({
        id: notificationChannelConfigs.id,
        channel: notificationChannelConfigs.channel,
        endpointOrTarget: notificationChannelConfigs.endpointOrTarget,
        enabled: notificationChannelConfigs.enabled,
        verifiedAt: notificationChannelConfigs.verifiedAt,
        updatedAt: notificationChannelConfigs.updatedAt,
      });

    if (rawVerificationToken && (body.channel === "EMAIL" || body.channel === "TELEGRAM")) {
      await sendChannelVerificationChallenge({
        channel: body.channel,
        endpointOrTarget: endpoint,
        token: rawVerificationToken,
      });
    }

    return {
      channel: {
        ...config,
        verified: Boolean(config?.verifiedAt),
      },
      verificationRequired: requiresVerification && !config?.verifiedAt,
      verificationInstructions:
        requiresVerification && !config?.verifiedAt
          ? "Verification code sent. Enter it below within 30 minutes to activate delivery."
          : null,
      ...(rawVerificationToken && env.NODE_ENV !== "production"
        ? { verificationTokenPreview: rawVerificationToken }
        : {}),
    };
  });

  app.post("/api/notifications/channels/:channel/verify", async (request) => {
    const user = await requireAuth(request);
    const { channel } = VerifyChannelParamsSchema.parse(request.params);
    const body = VerifyChannelBodySchema.parse(request.body);
    const providedToken = (body.verificationToken ?? body.token ?? "").trim();

    if (channel !== "EMAIL" && channel !== "TELEGRAM") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Channel ${channel} does not require token verification`,
      );
    }

    const [cfg] = await db
      .select()
      .from(notificationChannelConfigs)
      .where(
        and(
          eq(notificationChannelConfigs.userId, user.id),
          eq(notificationChannelConfigs.channel, channel),
        ),
      )
      .limit(1);

    if (!cfg) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `No ${channel} channel configuration found`);
    }

    const now = new Date();
    if (cfg.verifiedAt && !cfg.verificationTokenHash) {
      return {
        channel: {
          id: cfg.id,
          channel: cfg.channel,
          endpointOrTarget: cfg.endpointOrTarget,
          enabled: cfg.enabled,
          verifiedAt: cfg.verifiedAt,
          verified: true,
          updatedAt: cfg.updatedAt,
        },
        alreadyVerified: true,
      };
    }

    if (
      !cfg.verificationTokenHash ||
      !cfg.verificationExpiresAt ||
      cfg.verificationExpiresAt <= now
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Verification token is missing or expired; reconfigure the channel to request a new token",
      );
    }

    const providedHash = sha256Hex(providedToken);
    if (!constantTimeTokenEqual(providedHash, cfg.verificationTokenHash)) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Invalid verification token");
    }

    const [updated] = await db
      .update(notificationChannelConfigs)
      .set({
        verifiedAt: now,
        verificationTokenHash: null,
        verificationExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(notificationChannelConfigs.id, cfg.id))
      .returning({
        id: notificationChannelConfigs.id,
        channel: notificationChannelConfigs.channel,
        endpointOrTarget: notificationChannelConfigs.endpointOrTarget,
        enabled: notificationChannelConfigs.enabled,
        verifiedAt: notificationChannelConfigs.verifiedAt,
        updatedAt: notificationChannelConfigs.updatedAt,
      });

    return {
      channel: {
        ...updated,
        verified: true,
      },
      alreadyVerified: false,
    };
  });

  app.delete("/api/notifications/channels/:channel", async (request) => {
    const user = await requireAuth(request);
    const { channel } = VerifyChannelParamsSchema.parse(request.params);

    const deleted = await db
      .delete(notificationChannelConfigs)
      .where(
        and(
          eq(notificationChannelConfigs.userId, user.id),
          eq(notificationChannelConfigs.channel, channel),
        ),
      )
      .returning({ id: notificationChannelConfigs.id });

    if (deleted.length === 0) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `No ${channel} channel configuration found`);
    }

    return {
      deleted: true,
      channel,
    };
  });
}
