import { createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  HeartbeatPlaytimeRequestSchema,
  StartPlaytimeSessionRequestSchema,
} from "@forkplay/shared";
import { evaluateHeartbeat, HEARTBEAT_SPAM_THRESHOLD_SECONDS } from "@forkplay/provenance";
import { env } from "../config/env.js";
import { db, playtimeSessions, projects, users } from "../db/index.js";
import { optionalAuth } from "../services/auth/session.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import { recordServerInteractionBestEffort } from "../services/recommendations.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const recentFastHeartbeats = new Map<string, { count: number; lastAt: number }>();

function getAndUpdateFastHeartbeatCount(
  sessionId: string,
  rawDeltaSeconds: number,
  nowMs: number,
): number {
  if (recentFastHeartbeats.size > 500) {
    const cutoff = nowMs - 5 * 60 * 1000;
    for (const [k, v] of recentFastHeartbeats.entries()) {
      if (v.lastAt < cutoff) recentFastHeartbeats.delete(k);
    }
  }

  if (rawDeltaSeconds >= HEARTBEAT_SPAM_THRESHOLD_SECONDS) {
    recentFastHeartbeats.delete(sessionId);
    return 0;
  }

  const prev = recentFastHeartbeats.get(sessionId);
  const currentCount = prev && nowMs - prev.lastAt < 5 * 60 * 1000 ? prev.count : 0;
  recentFastHeartbeats.set(sessionId, { count: currentCount + 1, lastAt: nowMs });
  return currentCount;
}

function hashIp(ip: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(ip).digest("hex");
}

function assertPublicProjectForTelemetry(project: typeof projects.$inferSelect): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Telemetry blocked: project is ${project.discoveryStatus}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      "Telemetry blocked: project is under provenance review",
    );
  }
  if (project.discoveryStatus !== "PUBLIC") {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      "Playtime telemetry is only enabled for PUBLIC projects",
    );
  }
}

export async function telemetryRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/telemetry/sessions/start", async (request, reply) => {
    const user = await optionalAuth(request);
    const body = StartPlaytimeSessionRequestSchema.parse(request.body);
    const project = await getProjectBySlugOrThrow(body.projectSlug);
    assertPublicProjectForTelemetry(project);

    const now = new Date();
    const sessionToken = randomBytes(24).toString("hex");
    const ipHash = hashIp(request.ip || "127.0.0.1");

    const [session] = await db
      .insert(playtimeSessions)
      .values({
        userId: user?.id ?? null,
        sessionToken,
        projectId: project.id,
        ipHash,
        clientVersion: body.clientVersion ?? null,
        startedAt: now,
        lastHeartbeatAt: now,
        durationSeconds: 0,
        heartbeatCount: 0,
        sybilScore: 0,
        verified: true,
      })
      .returning();

    if (user) {
      await recordServerInteractionBestEffort({
        userId: user.id,
        projectId: project.id,
        eventType: "PLAY_START",
      });
    }

    return reply.status(201).send({
      sessionId: session?.id,
      sessionToken,
      heartbeatIntervalSeconds: 30,
    });
  });

  app.post("/api/telemetry/sessions/heartbeat", async (request) => {
    const user = await optionalAuth(request);
    const body = HeartbeatPlaytimeRequestSchema.parse(request.body);

    const result = await db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(playtimeSessions)
        .where(eq(playtimeSessions.sessionToken, body.sessionToken))
        .for("update");

      if (!session) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Playtime session not found");
      }

      const callerUserId = user?.id ?? null;
      if (session.userId !== callerUserId) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Playtime session does not belong to the authenticated caller",
        );
      }

      const [projectRow] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, session.projectId))
        .limit(1);
      if (!projectRow) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Project not found");
      }
      assertPublicProjectForTelemetry(projectRow);

      let accountReputation = 20;
      if (session.userId !== null) {
        const [latestForUserProject] = await tx
          .select({ id: playtimeSessions.id })
          .from(playtimeSessions)
          .where(
            and(
              eq(playtimeSessions.userId, session.userId),
              eq(playtimeSessions.projectId, session.projectId),
            ),
          )
          .orderBy(desc(playtimeSessions.startedAt), desc(playtimeSessions.id))
          .limit(1);

        if (latestForUserProject && latestForUserProject.id !== session.id) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "Max 1 active playtime session per user and project is permitted; session superseded",
          );
        }

        const [sessionOwner] = await tx
          .select({ reputationScore: users.reputationScore })
          .from(users)
          .where(eq(users.id, session.userId))
          .limit(1);
        accountReputation = sessionOwner?.reputationScore ?? 20;
      }

      const now = new Date();
      const activeWindowCutoff = new Date(now.getTime() - 5 * 60 * 1000);

      let activeSessionCountForIp = 1;
      if (session.ipHash) {
        const [agg] = await tx
          .select({ count: sql<number>`COUNT(*)::int` })
          .from(playtimeSessions)
          .where(
            and(
              eq(playtimeSessions.ipHash, session.ipHash),
              gt(playtimeSessions.lastHeartbeatAt, activeWindowCutoff),
            ),
          );
        activeSessionCountForIp = Math.max(1, agg?.count ?? 1);
      }

      const rawDeltaSeconds = (now.getTime() - session.lastHeartbeatAt.getTime()) / 1000;
      const recentFastHeartbeatCount = getAndUpdateFastHeartbeatCount(
        session.id,
        rawDeltaSeconds,
        now.getTime(),
      );

      const evaluation = evaluateHeartbeat({
        previousHeartbeatAt: session.lastHeartbeatAt,
        now,
        sessionDurationSeconds: session.durationSeconds,
        activeSessionCountForIp,
        accountReputation,
        recentFastHeartbeatCount,
      });

      const newDuration = session.durationSeconds + evaluation.acceptedDeltaSeconds;

      await tx
        .update(playtimeSessions)
        .set({
          lastHeartbeatAt: now,
          durationSeconds: newDuration,
          heartbeatCount: session.heartbeatCount + 1,
          sybilScore: evaluation.sybilScore,
          verified: evaluation.verified,
        })
        .where(eq(playtimeSessions.id, session.id));

      if (evaluation.acceptedDeltaSeconds > 0) {
        await tx
          .update(projects)
          .set({
            verifiedPlaytimeSeconds: sql`${projects.verifiedPlaytimeSeconds} + ${evaluation.acceptedDeltaSeconds}`,
            updatedAt: now,
          })
          .where(eq(projects.id, session.projectId));
      }

      // Never penalize the target project for Sybil heartbeats; unverified deltas are already rejected (0)
      const discoveryScore = await recalculateProjectDiscoveryScore(tx, session.projectId, 0);

      const [updatedProject] = await tx
        .select({ verifiedPlaytimeSeconds: projects.verifiedPlaytimeSeconds })
        .from(projects)
        .where(eq(projects.id, session.projectId))
        .limit(1);

      return {
        projectId: session.projectId,
        durationSeconds: newDuration,
        acceptedDeltaSeconds: evaluation.acceptedDeltaSeconds,
        verified: evaluation.verified,
        sybilScore: evaluation.sybilScore,
        flags: evaluation.flags,
        projectVerifiedPlaytimeSeconds: updatedProject?.verifiedPlaytimeSeconds ?? 0,
        discoveryScore,
      };
    });

    if (user && result.acceptedDeltaSeconds > 0) {
      await recordServerInteractionBestEffort({
        userId: user.id,
        projectId: result.projectId,
        eventType: "PLAY_HEARTBEAT",
        durationSeconds: result.acceptedDeltaSeconds,
      });
    }

    const { projectId: _ignored, ...responseBody } = result;
    return responseBody;
  });
}
