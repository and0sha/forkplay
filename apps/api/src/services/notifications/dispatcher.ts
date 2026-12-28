import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import nodemailer, { type Transporter } from "nodemailer";
import type { NotificationType } from "@forkplay/shared";
import { resolveAndVerifyPublicIp, ssrfSafeFetch, validateWebhookUrl } from "@forkplay/provenance";
import { env } from "../../config/env.js";
import { db, notificationChannelConfigs, notifications, type DbExecutor } from "../../db/index.js";

export interface DispatchNotificationInput {
  userId: string;
  projectId?: string | null;
  type: NotificationType;
  title: string;
  body: string;
  payloadJson?: Record<string, unknown>;
}

export interface ExternalNotificationJobData {
  userId: string;
  projectId: string | null;
  type: NotificationType;
  title: string;
  body: string;
  payload: Record<string, unknown>;
  channel: "WEBHOOK" | "TELEGRAM" | "EMAIL";
  endpointOrTarget: string;
  secretOrToken: string | null;
}

const MAX_OUTBOX_ITEMS = 200;
export const MAX_CONCURRENT_EXTERNAL_DELIVERIES = 5;
const MAX_QUEUED_EXTERNAL_DELIVERIES = 500;

const SINGLE_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;

export function isValidSingleEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 254) {
    return false;
  }
  if (/[\r\n\0,<>;\s"']/.test(trimmed)) {
    return false;
  }
  return SINGLE_EMAIL_REGEX.test(trimmed);
}

export function isValidTelegramTarget(raw: string): boolean {
  const trimmed = raw.trim();
  if (/[\r\n\0\s]/.test(trimmed)) {
    return false;
  }
  return /^@[a-zA-Z0-9_]{5,32}$/.test(trimmed) || /^-?\d{5,20}$/.test(trimmed);
}

const localOutbox: Array<{
  channel: "TELEGRAM" | "EMAIL" | "WEBHOOK";
  target: string;
  title: string;
  body: string;
  createdAt: string;
}> = [];

function pushOutboxItem(item: (typeof localOutbox)[number]): void {
  localOutbox.push(item);
  if (localOutbox.length > MAX_OUTBOX_ITEMS) {
    localOutbox.splice(0, localOutbox.length - MAX_OUTBOX_ITEMS);
  }
}

export function getLocalNotificationOutbox() {
  return [...localOutbox];
}

let cachedSmtpTransporter: Transporter | null = null;

function getSmtpTransporter(): Transporter | null {
  const smtpHost = env.SMTP_HOST.trim();
  if (!smtpHost) return null;
  if (!cachedSmtpTransporter) {
    cachedSmtpTransporter = nodemailer.createTransport({
      host: smtpHost,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      pool: true,
      maxConnections: 3,
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 10_000,
      auth:
        env.SMTP_USER && env.SMTP_PASS ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    });
  }
  return cachedSmtpTransporter;
}

type ExternalJobEnqueuer = (job: ExternalNotificationJobData) => Promise<boolean>;
let externalJobEnqueuer: ExternalJobEnqueuer | null = null;

export function registerNotificationJobEnqueuer(enqueuer: ExternalJobEnqueuer | null): void {
  externalJobEnqueuer = enqueuer;
}

export interface DeliverExternalNotificationOptions {
  webhookFetch?: (
    url: string,
    init: Parameters<typeof ssrfSafeFetch>[1],
  ) => Promise<{ ok: boolean; status: number }>;
  skipDnsPrecheck?: boolean;
}

export async function deliverExternalNotification(
  job: ExternalNotificationJobData,
  executor: DbExecutor = db,
  options?: DeliverExternalNotificationOptions,
): Promise<void> {
  const {
    userId,
    projectId,
    type,
    title,
    body,
    payload,
    channel,
    endpointOrTarget,
    secretOrToken,
  } = job;

  if (channel === "WEBHOOK") {
    const check = validateWebhookUrl(endpointOrTarget);
    if (!check.valid || !check.normalizedUrl || !check.hostname) {
      await executor.insert(notifications).values({
        userId,
        projectId,
        type,
        title,
        body,
        payloadJson: {
          ...payload,
          channelError: check.reason ?? "Blocked webhook URL",
        },
        channel: "WEBHOOK",
        deliveryStatus: "FAILED",
        isRead: true,
      });
      return;
    }

    const webhookBody = JSON.stringify({
      type,
      title,
      body,
      projectId,
      payload,
      timestamp: new Date().toISOString(),
    });

    const sig = secretOrToken
      ? `sha256=${createHmac("sha256", secretOrToken).update(webhookBody).digest("hex")}`
      : "";

    let delivered = false;
    let statusInfo = "ok";
    try {
      if (!options?.skipDnsPrecheck) {
        await resolveAndVerifyPublicIp(check.hostname);
      }
      const fetchFn = options?.webhookFetch ?? ssrfSafeFetch;
      const res = await fetchFn(check.normalizedUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(sig ? { "x-forkplay-signature": sig } : {}),
        },
        body: webhookBody,
        redirect: "error",
        requireHttps: true,
        signal: AbortSignal.timeout(4000),
      });
      delivered = res.ok;
      statusInfo = `http_${res.status}`;
    } catch (err) {
      delivered = false;
      const causeMsg =
        err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : "";
      statusInfo = err instanceof Error ? `${err.message}${causeMsg}` : "fetch_failed";
    }

    pushOutboxItem({
      channel: "WEBHOOK",
      target: check.normalizedUrl,
      title,
      body,
      createdAt: new Date().toISOString(),
    });

    await executor.insert(notifications).values({
      userId,
      projectId,
      type,
      title,
      body,
      payloadJson: { ...payload, webhookTarget: check.normalizedUrl, statusInfo },
      channel: "WEBHOOK",
      deliveryStatus: delivered ? "DELIVERED" : "FAILED",
      isRead: true,
    });
    return;
  }

  if (channel === "TELEGRAM") {
    const botToken = env.TELEGRAM_BOT_TOKEN.trim();
    let deliveryStatus: "DELIVERED" | "FAILED" = "DELIVERED";
    let mode: "live" | "local_outbox" = "local_outbox";

    if (botToken) {
      mode = "live";
      try {
        const res = await fetch(
          `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              chat_id: endpointOrTarget,
              text: `${title}\n\n${body}`,
            }),
            signal: AbortSignal.timeout(4000),
          },
        );
        if (!res.ok) deliveryStatus = "FAILED";
      } catch {
        deliveryStatus = "FAILED";
      }
    } else {
      pushOutboxItem({
        channel: "TELEGRAM",
        target: endpointOrTarget,
        title,
        body,
        createdAt: new Date().toISOString(),
      });
    }

    await executor.insert(notifications).values({
      userId,
      projectId,
      type,
      title,
      body,
      payloadJson: { ...payload, telegramTarget: endpointOrTarget, mode },
      channel: "TELEGRAM",
      deliveryStatus,
      isRead: true,
    });
    return;
  }

  if (channel === "EMAIL") {
    if (!isValidSingleEmail(endpointOrTarget)) {
      await executor.insert(notifications).values({
        userId,
        projectId,
        type,
        title,
        body,
        payloadJson: {
          ...payload,
          channelError: "Invalid single email target",
        },
        channel: "EMAIL",
        deliveryStatus: "FAILED",
        isRead: true,
      });
      return;
    }

    const transporter = getSmtpTransporter();
    let deliveryStatus: "DELIVERED" | "FAILED" = "DELIVERED";
    let mode: "smtp" | "local_outbox" = "local_outbox";

    if (transporter) {
      mode = "smtp";
      try {
        await transporter.sendMail({
          from: env.SMTP_FROM,
          to: endpointOrTarget,
          subject: `[${env.branding.appName}] ${title}`,
          text: body,
        });
      } catch {
        deliveryStatus = "FAILED";
      }
    } else {
      pushOutboxItem({
        channel: "EMAIL",
        target: endpointOrTarget,
        title,
        body,
        createdAt: new Date().toISOString(),
      });
    }

    await executor.insert(notifications).values({
      userId,
      projectId,
      type,
      title,
      body,
      payloadJson: { ...payload, emailTarget: endpointOrTarget, mode },
      channel: "EMAIL",
      deliveryStatus,
      isRead: true,
    });
  }
}

export async function sendChannelVerificationChallenge(params: {
  channel: "EMAIL" | "TELEGRAM";
  endpointOrTarget: string;
  token: string;
}): Promise<void> {
  const title = `${env.branding.appName} ${params.channel} Verification`;
  const body = `Your ${params.channel} notification verification token is: ${params.token}`;

  if (params.channel === "EMAIL") {
    if (!isValidSingleEmail(params.endpointOrTarget)) return;
    const transporter = getSmtpTransporter();
    if (transporter) {
      await transporter
        .sendMail({
          from: env.SMTP_FROM,
          to: params.endpointOrTarget,
          subject: `[${env.branding.appName}] Verify notification channel`,
          text: body,
        })
        .catch(() => undefined);
    } else {
      pushOutboxItem({
        channel: "EMAIL",
        target: params.endpointOrTarget,
        title,
        body,
        createdAt: new Date().toISOString(),
      });
    }
    return;
  }

  if (params.channel === "TELEGRAM") {
    if (!isValidTelegramTarget(params.endpointOrTarget)) return;
    const botToken = env.TELEGRAM_BOT_TOKEN.trim();
    if (botToken) {
      await fetch(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: params.endpointOrTarget,
          text: `${title}\n\n${body}`,
        }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => undefined);
    } else {
      pushOutboxItem({
        channel: "TELEGRAM",
        target: params.endpointOrTarget,
        title,
        body,
        createdAt: new Date().toISOString(),
      });
    }
  }
}

let activeExternalDeliveries = 0;
const pendingExternalDeliveries: ExternalNotificationJobData[] = [];

function drainExternalDeliveryQueue(): void {
  while (
    activeExternalDeliveries < MAX_CONCURRENT_EXTERNAL_DELIVERIES &&
    pendingExternalDeliveries.length > 0
  ) {
    const nextJob = pendingExternalDeliveries.shift()!;
    activeExternalDeliveries += 1;
    void deliverExternalNotification(nextJob)
      .catch((err) => {
        console.error("[notifications] Async external delivery error:", err);
      })
      .finally(() => {
        activeExternalDeliveries = Math.max(0, activeExternalDeliveries - 1);
        drainExternalDeliveryQueue();
      });
  }
}

export function enqueueInProcessExternalDelivery(jobData: ExternalNotificationJobData): boolean {
  if (pendingExternalDeliveries.length >= MAX_QUEUED_EXTERNAL_DELIVERIES) {
    return false;
  }
  pendingExternalDeliveries.push(jobData);
  setImmediate(drainExternalDeliveryQueue);
  return true;
}

export function getExternalDeliveryConcurrencyStats(): {
  active: number;
  queued: number;
  maxConcurrent: number;
} {
  return {
    active: activeExternalDeliveries,
    queued: pendingExternalDeliveries.length,
    maxConcurrent: MAX_CONCURRENT_EXTERNAL_DELIVERIES,
  };
}

export async function dispatchNotification(
  input: DispatchNotificationInput,
  executor: DbExecutor = db,
): Promise<void> {
  const payload = input.payloadJson ?? {};

  // Always record IN_APP notification synchronously
  await executor.insert(notifications).values({
    userId: input.userId,
    projectId: input.projectId ?? null,
    type: input.type,
    title: input.title,
    body: input.body,
    payloadJson: payload,
    channel: "IN_APP",
    deliveryStatus: "DELIVERED",
    isRead: false,
  });

  // Load user's external notification channels
  const channelConfigs = await executor
    .select()
    .from(notificationChannelConfigs)
    .where(
      and(
        eq(notificationChannelConfigs.userId, input.userId),
        eq(notificationChannelConfigs.enabled, true),
      ),
    );

  for (const cfg of channelConfigs) {
    if (cfg.channel === "IN_APP") continue;
    if ((cfg.channel === "EMAIL" || cfg.channel === "TELEGRAM") && !cfg.verifiedAt) {
      continue;
    }

    const jobData: ExternalNotificationJobData = {
      userId: input.userId,
      projectId: input.projectId ?? null,
      type: input.type,
      title: input.title,
      body: input.body,
      payload,
      channel: cfg.channel,
      endpointOrTarget: cfg.endpointOrTarget,
      secretOrToken: cfg.secretOrToken ?? null,
    };

    if (externalJobEnqueuer) {
      const enqueued = await externalJobEnqueuer(jobData).catch(() => false);
      if (enqueued) continue;
    }

    if (env.NODE_ENV === "test") {
      await deliverExternalNotification(jobData, executor);
    } else {
      enqueueInProcessExternalDelivery(jobData);
    }
  }
}
