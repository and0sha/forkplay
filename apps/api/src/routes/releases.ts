import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, eq, gt, inArray } from "drizzle-orm";
import {
  ApiErrorCode,
  CreateReleaseRequestSchema,
  MalwareReportRequestSchema,
  PatronAccessRequestBodySchema,
  UnfreezeProjectRequestSchema,
} from "@forkplay/shared";
import { OctokitClient, validateAssetUrl } from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  db,
  malwareReports,
  patronAccessRequests,
  projects,
  projectTiers,
  releaseAssets,
  subscriptions,
  uploadedAssets,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth, requireModerator } from "../services/auth/session.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { normalizeStorageKey } from "../services/storage/adapter.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";
import { trySignNativeReleaseManifest } from "./native-releases.js";

const AUTO_FREEZE_UNIQUE_REPORTERS_THRESHOLD = 3;

export function buildReleaseAccessToken(assetId: string, userId: string | null): string {
  const exp = Math.floor(Date.now() / 1000) + 300;
  const payload = `${assetId}:${userId ?? "public"}:${exp}`;
  const sig = createHmac("sha256", env.SESSION_SECRET).update(payload).digest("hex");
  return `${payload}:${sig}`;
}

export function verifyReleaseAccessToken(
  token: string,
  expectedAssetId: string,
): { assetId: string; userId: string | null } | null {
  const parts = token.trim().split(":");
  if (parts.length !== 4) return null;
  const [assetId, rawUserId, expRaw, providedSig] = parts;
  if (!assetId || !rawUserId || !expRaw || !providedSig) return null;
  if (assetId !== expectedAssetId) return null;

  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }

  if (!/^[a-fA-F0-9]{64}$/.test(providedSig)) {
    return null;
  }

  const payload = `${assetId}:${rawUserId}:${expRaw}`;
  const expectedSig = createHmac("sha256", env.SESSION_SECRET).update(payload).digest("hex");
  const providedBuf = Buffer.from(providedSig.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  return {
    assetId,
    userId: rawUserId === "public" ? null : rawUserId,
  };
}

export async function releaseRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/projects/:slug/releases", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only project creator can add releases");
    }

    const body = CreateReleaseRequestSchema.parse(request.body);

    let resolvedUrl: string;
    let resolvedSha256: string | null = body.sha256 ?? null;
    let resolvedSizeBytes: number | null = body.sizeBytes ?? null;
    let safety: ReturnType<typeof validateAssetUrl>;

    if (body.uploadedAssetId || body.url?.startsWith("/api/uploads/files/")) {
      let assetRow: typeof uploadedAssets.$inferSelect | undefined;

      if (body.uploadedAssetId) {
        [assetRow] = await db
          .select()
          .from(uploadedAssets)
          .where(eq(uploadedAssets.id, body.uploadedAssetId))
          .limit(1);
      } else if (body.url?.startsWith("/api/uploads/files/")) {
        const key = normalizeStorageKey(body.url.slice("/api/uploads/files/".length));
        [assetRow] = await db
          .select()
          .from(uploadedAssets)
          .where(eq(uploadedAssets.storageKey, key))
          .limit(1);
      }

      if (!assetRow) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Referenced uploaded asset not found");
      }
      if (assetRow.uploaderId !== user.id && !user.isModerator) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "You do not own the referenced uploaded asset",
        );
      }
      if (assetRow.projectId !== null && assetRow.projectId !== project.id) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Referenced uploaded asset belongs to a different project",
        );
      }
      if (assetRow.scanStatus !== "CLEAN") {
        throw new AppError(
          422,
          ApiErrorCode.UNSAFE_LINK,
          `Uploaded asset cannot be attached (scanStatus: ${assetRow.scanStatus})`,
        );
      }

      resolvedUrl = `/api/uploads/files/${assetRow.storageKey}`;
      resolvedSha256 = assetRow.sha256;
      resolvedSizeBytes = assetRow.sizeBytes;
      safety = {
        safe: true,
        valid: true,
        urlSafe: true,
        sha256Valid: true,
        normalizedUrl: resolvedUrl,
        hostname: null,
        trustTier: "TRUSTED_OFFICIAL",
        isTrustedHost: true,
        dangerousExtension: null,
        warnings: [],
        reasons: [],
      };
    } else if (body.url) {
      safety = validateAssetUrl({
        url: body.url,
        kind: body.kind,
        sha256: body.sha256 ?? null,
        verifiedRepo: project.githubRepoVerified
          ? { owner: project.githubOwner, repo: project.githubRepo }
          : null,
      });

      if (!safety.safe || !safety.normalizedUrl) {
        throw new AppError(
          400,
          ApiErrorCode.UNSAFE_LINK,
          safety.reasons.join("; ") || "Release URL failed safety validation",
          { safety },
        );
      }
      resolvedUrl = safety.normalizedUrl;
    } else {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Either url or uploadedAssetId is required",
      );
    }

    const isGated = body.isGated || body.unlockConditionType !== "NONE";
    const unlockStatus = isGated ? "GATED" : "PUBLIC_FORKABLE";

    const [asset] = await db
      .insert(releaseAssets)
      .values({
        projectId: project.id,
        versionTag: body.versionTag,
        title: body.title,
        kind: body.kind,
        url: resolvedUrl,
        trustTier: safety.trustTier,
        sha256: resolvedSha256,
        sizeBytes: resolvedSizeBytes,
        signature: body.signature ?? null,
        isGated,
        unlockConditionType: body.unlockConditionType,
        unlockAt: body.unlockAt ? new Date(body.unlockAt) : null,
        fundingGoalUsdc: body.fundingGoalUsdc ?? null,
        unlockStatus,
        githubBranch: body.githubBranch ?? null,
        unlockedAt: unlockStatus === "PUBLIC_FORKABLE" ? new Date() : null,
      })
      .returning();

    return reply.status(201).send({ asset, linkSafety: safety });
  });

  app.get("/api/releases/:assetId/access", async (request) => {
    const { assetId } = request.params as { assetId: string };
    const caller = await optionalAuth(request);

    const [row] = await db
      .select({
        asset: releaseAssets,
        project: projects,
      })
      .from(releaseAssets)
      .innerJoin(projects, eq(releaseAssets.projectId, projects.id))
      .where(eq(releaseAssets.id, assetId))
      .limit(1);

    if (!row) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Release asset not found");
    }

    const { asset, project } = row;

    if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Release access blocked: project is ${project.discoveryStatus}`,
      );
    }

    if (project.discoveryStatus === "SUSPECTED_PARASITE") {
      throw new AppError(
        403,
        ApiErrorCode.PARASITE_DETECTED,
        "Release access blocked: project is under provenance review",
      );
    }

    if (project.discoveryStatus === "DRAFT" || project.discoveryStatus === "PENDING_BOND") {
      const isCreatorOrMod = Boolean(
        caller && (caller.id === project.creatorId || caller.isModerator),
      );
      if (!isCreatorOrMod) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Release asset not found");
      }
    }

    if (asset.isGated && asset.unlockStatus === "GATED") {
      if (!caller) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Active patron subscription required to access this gated release",
        );
      }

      const isCreatorOrMod = caller.id === project.creatorId || caller.isModerator;
      if (!isCreatorOrMod) {
        const now = new Date();
        const [activeSub] = await db
          .select({
            sub: subscriptions,
            grantsGatedBuilds: projectTiers.grantsGatedBuilds,
            grantsPrivateBranch: projectTiers.grantsPrivateBranch,
          })
          .from(subscriptions)
          .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
          .where(
            and(
              eq(subscriptions.projectId, project.id),
              eq(subscriptions.subscriberId, caller.id),
              eq(subscriptions.status, "ACTIVE"),
              gt(subscriptions.expiresAt, now),
            ),
          )
          .limit(1);

        if (!activeSub) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Active patron subscription is required to access this gated release",
          );
        }

        if (asset.kind === "DEV_BRANCH") {
          if (!activeSub.grantsPrivateBranch) {
            throw new AppError(
              403,
              ApiErrorCode.FORBIDDEN,
              "Active patron tier does not include private dev branch access",
            );
          }
        } else if (!activeSub.grantsGatedBuilds) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Active patron tier does not include gated build access",
          );
        }
      }
    }

    const signedManifest =
      asset.kind === "BUILD_BINARY"
        ? trySignNativeReleaseManifest({
            projectSlug: project.slug,
            assetId: asset.id,
            versionTag: asset.versionTag,
            kind: asset.kind,
            sha256: asset.sha256,
            downloadUrl: asset.url,
            trustTier: asset.trustTier,
            nativeLaunch: project.forkplayJson?.nativeLaunch ?? null,
          })
        : { manifestPayload: null, manifestSignature: null };

    return {
      assetId: asset.id,
      projectSlug: project.slug,
      versionTag: asset.versionTag,
      title: asset.title,
      kind: asset.kind,
      url: asset.url,
      sha256: asset.sha256,
      trustTier: asset.trustTier,
      unlockStatus: asset.unlockStatus,
      accessToken: buildReleaseAccessToken(asset.id, caller?.id ?? null),
      manifestPayload: signedManifest.manifestPayload,
      manifestSignature: signedManifest.manifestSignature,
    };
  });

  app.post("/api/projects/:slug/patron-access-requests", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
      throw new AppError(
        403,
        ApiErrorCode.PROJECT_FROZEN,
        `Patron access requests blocked: project is ${project.discoveryStatus}`,
      );
    }
    if (project.discoveryStatus === "SUSPECTED_PARASITE") {
      throw new AppError(
        403,
        ApiErrorCode.PARASITE_DETECTED,
        "Patron access requests blocked: project is under provenance review",
      );
    }
    if (project.discoveryStatus !== "PUBLIC") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Patron access requests are only permitted for PUBLIC projects",
      );
    }

    const body = PatronAccessRequestBodySchema.parse(request.body);

    const now = new Date();
    const isCreatorOrMod = user.id === project.creatorId || user.isModerator;

    if (!isCreatorOrMod) {
      const [activeSub] = await db
        .select({
          sub: subscriptions,
          grantsPrivateBranch: projectTiers.grantsPrivateBranch,
        })
        .from(subscriptions)
        .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
        .where(
          and(
            eq(subscriptions.projectId, project.id),
            eq(subscriptions.subscriberId, user.id),
            eq(subscriptions.status, "ACTIVE"),
            gt(subscriptions.expiresAt, now),
          ),
        )
        .limit(1);

      if (!activeSub || !activeSub.grantsPrivateBranch) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Active subscription with private branch access is required",
        );
      }
    }

    const [reqRow] = await db
      .insert(patronAccessRequests)
      .values({
        projectId: project.id,
        patronId: user.id,
        githubUsername: body.githubUsername.trim(),
        status: "PENDING",
      })
      .onConflictDoUpdate({
        target: [patronAccessRequests.projectId, patronAccessRequests.patronId],
        set: {
          githubUsername: body.githubUsername.trim(),
          status: "PENDING",
          updatedAt: now,
        },
      })
      .returning();

    return reply.status(201).send({ accessRequest: reqRow });
  });

  app.post("/api/projects/:slug/patron-access-requests/:requestId/approve", async (request) => {
    const user = await requireAuth(request);
    const { slug, requestId } = request.params as { slug: string; requestId: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Creator or moderator required");
    }

    if (project.discoveryStatus !== "PUBLIC" || project.githubRepoVerified !== true) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "GitHub repository ownership must be verified and project must be PUBLIC to approve collaborator access",
      );
    }

    const [updated] = await db
      .update(patronAccessRequests)
      .set({
        status: "APPROVED",
        reviewedById: user.id,
        updatedAt: new Date(),
      })
      .where(
        and(eq(patronAccessRequests.id, requestId), eq(patronAccessRequests.projectId, project.id)),
      )
      .returning();

    if (!updated) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Patron access request not found");
    }

    try {
      const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
      await octokit.addCollaborator(
        project.githubOwner,
        project.githubRepo,
        updated.githubUsername,
        "pull",
      );
    } catch {
      // Non-fatal in offline mode
    }

    return { accessRequest: updated };
  });

  app.post("/api/projects/:slug/patron-access-requests/:requestId/revoke", async (request) => {
    const user = await requireAuth(request);
    const { slug, requestId } = request.params as { slug: string; requestId: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Creator or moderator required");
    }

    if (project.githubRepoVerified !== true) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "GitHub repository ownership must be verified to revoke collaborator access",
      );
    }

    const [existingRequest] = await db
      .select()
      .from(patronAccessRequests)
      .where(
        and(eq(patronAccessRequests.id, requestId), eq(patronAccessRequests.projectId, project.id)),
      )
      .limit(1);

    if (!existingRequest) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Patron access request not found");
    }

    let ghRemoved = true;
    try {
      const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
      const res = await octokit.removeCollaborator(
        project.githubOwner,
        project.githubRepo,
        existingRequest.githubUsername,
      );
      ghRemoved = res.ok;
    } catch {
      ghRemoved = false;
    }

    if (!ghRemoved) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        "Failed to remove GitHub collaborator; access request remains APPROVED for retry",
      );
    }

    const [updated] = await db
      .update(patronAccessRequests)
      .set({
        status: "REVOKED",
        reviewedById: user.id,
        updatedAt: new Date(),
      })
      .where(
        and(eq(patronAccessRequests.id, requestId), eq(patronAccessRequests.projectId, project.id)),
      )
      .returning();

    return { accessRequest: updated };
  });

  app.post("/api/projects/:slug/malware-reports", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, user);
    const body = MalwareReportRequestSchema.parse(request.body);

    if (body.assetId) {
      const [asset] = await db
        .select({ id: releaseAssets.id })
        .from(releaseAssets)
        .where(and(eq(releaseAssets.id, body.assetId), eq(releaseAssets.projectId, project.id)))
        .limit(1);
      if (!asset) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "assetId does not belong to the target project",
        );
      }
    }

    const [existingOpen] = await db
      .select({ id: malwareReports.id })
      .from(malwareReports)
      .where(
        and(
          eq(malwareReports.projectId, project.id),
          eq(malwareReports.reporterId, user.id),
          eq(malwareReports.status, "OPEN"),
        ),
      )
      .limit(1);

    if (existingOpen) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "You already have an open report for this project",
      );
    }

    const result = await db.transaction(async (tx) => {
      const [report] = await tx
        .insert(malwareReports)
        .values({
          projectId: project.id,
          assetId: body.assetId ?? null,
          reporterId: user.id,
          category: body.category,
          reason: body.reason,
          evidenceUrl: body.evidenceUrl ?? null,
          status: "OPEN",
        })
        .returning();

      if (body.category === "BROKEN_DOWNLOAD") {
        return {
          report,
          uniqueOpenReporters: 0,
          eligibleOpenReporters: 0,
          frozen: project.discoveryStatus === "FROZEN",
        };
      }

      const now = new Date();
      const matureAccountCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

      const openMalwareReports = await tx
        .select({
          reporterId: malwareReports.reporterId,
          isModerator: users.isModerator,
          isVerifiedCreator: users.isVerifiedCreator,
          isVerifiedCurator: users.isVerifiedCurator,
          reputationScore: users.reputationScore,
          createdAt: users.createdAt,
        })
        .from(malwareReports)
        .innerJoin(users, eq(malwareReports.reporterId, users.id))
        .where(
          and(
            eq(malwareReports.projectId, project.id),
            eq(malwareReports.status, "OPEN"),
            eq(malwareReports.category, "MALWARE"),
          ),
        );

      const uniqueReporterIds = Array.from(new Set(openMalwareReports.map((r) => r.reporterId)));
      const subsByReporter =
        uniqueReporterIds.length > 0
          ? await tx
              .select({ subscriberId: subscriptions.subscriberId })
              .from(subscriptions)
              .where(
                and(
                  eq(subscriptions.projectId, project.id),
                  eq(subscriptions.status, "ACTIVE"),
                  gt(subscriptions.expiresAt, now),
                  inArray(subscriptions.subscriberId, uniqueReporterIds),
                ),
              )
          : [];
      const subscribedReporterIds = new Set(subsByReporter.map((s) => s.subscriberId));

      const eligibleIds = new Set<string>();
      for (const r of openMalwareReports) {
        const isMatureReputable = r.reputationScore >= 50 && r.createdAt <= matureAccountCutoff;
        const eligible =
          r.isModerator ||
          r.isVerifiedCreator ||
          r.isVerifiedCurator ||
          isMatureReputable ||
          subscribedReporterIds.has(r.reporterId);
        if (eligible) {
          eligibleIds.add(r.reporterId);
        }
      }

      const uniqueOpenReporters = uniqueReporterIds.length;
      const eligibleOpenReporters = eligibleIds.size;
      const shouldFreeze =
        eligibleOpenReporters >= AUTO_FREEZE_UNIQUE_REPORTERS_THRESHOLD || user.isModerator;

      let frozen = project.discoveryStatus === "FROZEN";
      if (shouldFreeze && project.discoveryStatus !== "BANNED") {
        await tx
          .update(projects)
          .set({
            discoveryStatus: "FROZEN",
            updatedAt: new Date(),
          })
          .where(eq(projects.id, project.id));
        frozen = true;
      }

      return { report, uniqueOpenReporters, eligibleOpenReporters, frozen };
    });

    if (body.category === "MALWARE" && result.frozen) {
      await dispatchNotification({
        userId: project.creatorId,
        projectId: project.id,
        type: "MALWARE_FREEZE",
        title: `Project Frozen: ${project.title}`,
        body: `Release downloads for ${project.title} were automatically frozen after ${result.eligibleOpenReporters} verified malware report(s).`,
        payloadJson: {
          projectSlug: project.slug,
          openReportCount: result.uniqueOpenReporters,
          eligibleReportCount: result.eligibleOpenReporters,
        },
      });
    }

    return reply.status(201).send(result);
  });

  app.post("/api/projects/:slug/unfreeze", async (request) => {
    await requireModerator(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    const body = UnfreezeProjectRequestSchema.parse(request.body ?? {});

    if (project.discoveryStatus !== "FROZEN") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Only FROZEN projects can be unfrozen (current status: ${project.discoveryStatus})`,
      );
    }

    const now = new Date();
    const { updatedProject, dismissedReportsCount } = await db.transaction(async (tx) => {
      let dismissedCount = 0;
      if (body.dismissReports) {
        const dismissed = await tx
          .update(malwareReports)
          .set({
            status: "DISMISSED",
            resolvedAt: now,
          })
          .where(and(eq(malwareReports.projectId, project.id), eq(malwareReports.status, "OPEN")))
          .returning({ id: malwareReports.id });
        dismissedCount = dismissed.length;
      }

      const [updated] = await tx
        .update(projects)
        .set({
          discoveryStatus: body.targetStatus,
          updatedAt: now,
        })
        .where(eq(projects.id, project.id))
        .returning();

      return { updatedProject: updated, dismissedReportsCount: dismissedCount };
    });

    await dispatchNotification({
      userId: project.creatorId,
      projectId: project.id,
      type: "DISPUTE_RESOLVED",
      title: `Project Unfrozen: ${project.title}`,
      body:
        body.resolution ??
        `Moderator unfroze ${project.title} and restored discovery status to ${body.targetStatus}.`,
      payloadJson: {
        projectSlug: project.slug,
        targetStatus: body.targetStatus,
        dismissedReportsCount,
      },
    });

    return {
      project: updatedProject,
      dismissedReportsCount,
    };
  });
}
