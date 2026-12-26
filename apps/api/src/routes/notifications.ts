import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { ApiErrorCode, UpdateNotificationChannelRequestSchema } from "@forkplay/shared";
import { resolveAndVerifyPublicIp, validateWebhookUrl } from "@forkplay/provenance";
import { db, notificationChannelConfigs, notifications } from "../db/index.js";
import { requireAuth } from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";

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
        updatedAt: notificationChannelConfigs.updatedAt,
      })
      .from(notificationChannelConfigs)
      .where(eq(notificationChannelConfigs.userId, user.id));

    return {
      notifications: items,
      unreadCount: items.filter((n) => !n.isRead).length,
      channels,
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
    }

    const [config] = await db
      .insert(notificationChannelConfigs)
      .values({
        userId: user.id,
        channel: body.channel,
        endpointOrTarget: endpoint,
        secretOrToken: body.secretOrToken ?? null,
        enabled: body.enabled,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [notificationChannelConfigs.userId, notificationChannelConfigs.channel],
        set: {
          endpointOrTarget: endpoint,
          secretOrToken: body.secretOrToken ?? null,
          enabled: body.enabled,
          updatedAt: new Date(),
        },
      })
      .returning({
        id: notificationChannelConfigs.id,
        channel: notificationChannelConfigs.channel,
        endpointOrTarget: notificationChannelConfigs.endpointOrTarget,
        enabled: notificationChannelConfigs.enabled,
        updatedAt: notificationChannelConfigs.updatedAt,
      });

    return { channel: config };
  });
}
