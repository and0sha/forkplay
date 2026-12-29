import type { FastifyInstance } from "fastify";
import { and, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  DirectUploadJsonRequestSchema,
  PresignUploadRequestSchema,
  UploadPurposeSchema,
  type UploadPurpose,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  db,
  projectSandboxBuilds,
  projects,
  projectTiers,
  releaseAssets,
  subscriptions,
  uploadedAssets,
} from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  ATTACHMENT_PURPOSES,
  buildStorageKey,
  getStorageAdapter,
  INLINE_SAFE_MEDIA_MIMES,
  normalizeStorageKey,
  S3R2StorageAdapter,
  sanitizeUploadFilename,
} from "../services/storage/adapter.js";
import { defaultMalwareScanner, isDangerousFilename } from "../services/storage/scanner.js";
import { AppError } from "../utils/errors.js";
import { verifyReleaseAccessToken } from "./releases.js";

const BLOCKED_UPLOAD_MIMES = new Set(["text/html", "application/xhtml+xml"]);

const SafeMimeTypeSchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .refine(
    (val) => {
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(val)) return false;
      if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(?:\s*;\s*[^\r\n]*)?$/.test(val)) {
        return false;
      }
      const base = val.split(";")[0]?.trim().toLowerCase() ?? "";
      return !BLOCKED_UPLOAD_MIMES.has(base);
    },
    { message: "Invalid or unsafe MIME type" },
  );

const AssetIdParamsSchema = z.object({
  assetId: z.string().uuid(),
});

function stripBase64DataUrlPrefix(raw: string): string {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(",");
  if (trimmed.startsWith("data:") && commaIdx !== -1) {
    return trimmed.slice(commaIdx + 1).replace(/\s+/g, "");
  }
  return trimmed.replace(/\s+/g, "");
}

function toUploadedAssetSummary(row: typeof uploadedAssets.$inferSelect) {
  return {
    id: row.id,
    storageBackend: row.storageBackend,
    storageKey: row.storageKey,
    publicUrl: row.publicUrl,
    originalFilename: row.originalFilename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    scanStatus: row.scanStatus,
    scanEngine: row.scanEngine,
    createdAt: row.createdAt.toISOString(),
  };
}

async function resolveProjectAccessForUpload(
  projectSlug: string | undefined,
  userId: string,
  isModerator: boolean,
): Promise<string | null> {
  if (!projectSlug) return null;
  const [project] = await db
    .select({ id: projects.id, creatorId: projects.creatorId })
    .from(projects)
    .where(eq(projects.slug, projectSlug))
    .limit(1);

  if (!project) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${projectSlug}" not found`);
  }
  if (project.creatorId !== userId && !isModerator) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      "Only the project creator or moderator can upload assets to this project",
    );
  }
  return project.id;
}

export async function uploadRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/uploads/direct",
    {
      bodyLimit: Math.max(10 * 1024 * 1024, Math.ceil(env.MAX_UPLOAD_BYTES * 1.4)),
    },
    async (request, reply) => {
      const user = await requireAuth(request);

      let filename = "";
      let mimeType = "application/octet-stream";
      let purpose: UploadPurpose = "BUILD_BINARY";
      let projectSlug: string | undefined;
      let bytes: Buffer | null = null;

      if (request.isMultipart()) {
        const fields: Record<string, string> = {};
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (bytes !== null) {
              // Drain extra file part cleanly, then reject
              await part.toBuffer();
              throw new AppError(
                400,
                ApiErrorCode.VALIDATION_ERROR,
                "Only one file per upload request is allowed",
              );
            }
            bytes = await part.toBuffer();
            filename = part.filename || "upload.bin";
            mimeType = part.mimetype || "application/octet-stream";
          } else {
            fields[part.fieldname] = String(part.value ?? "");
          }
        }

        if (!bytes) {
          throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Missing multipart file field");
        }
        if (fields.filename?.trim()) {
          filename = fields.filename.trim();
        }
        if (fields.mimeType !== undefined && fields.mimeType.trim()) {
          mimeType = SafeMimeTypeSchema.parse(fields.mimeType);
        } else {
          mimeType = SafeMimeTypeSchema.parse(mimeType);
        }
        if (fields.purpose) {
          purpose = UploadPurposeSchema.parse(fields.purpose);
        }
        if (fields.projectSlug?.trim()) {
          projectSlug = fields.projectSlug.trim();
        }
      } else {
        const body = DirectUploadJsonRequestSchema.parse(request.body);
        filename = body.filename;
        mimeType = SafeMimeTypeSchema.parse(body.mimeType);
        purpose = body.purpose;
        projectSlug = body.projectSlug;
        const cleanB64 = stripBase64DataUrlPrefix(body.dataBase64);
        bytes = Buffer.from(cleanB64, "base64");
      }

      if (!bytes || bytes.length === 0) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Uploaded file cannot be empty");
      }

      if (bytes.length > env.MAX_UPLOAD_BYTES) {
        throw new AppError(
          413,
          ApiErrorCode.VALIDATION_ERROR,
          `File exceeds maximum upload size (${env.MAX_UPLOAD_BYTES} bytes)`,
        );
      }

      const projectId = await resolveProjectAccessForUpload(
        projectSlug,
        user.id,
        Boolean(user.isModerator),
      );

      const safeFilename = sanitizeUploadFilename(filename);
      const storage = getStorageAdapter();
      const storageKey = buildStorageKey(purpose, safeFilename);

      const scan = await defaultMalwareScanner.scan({
        bytes,
        filename: safeFilename,
        mimeType,
        purpose,
      });

      if (scan.status === "INFECTED" || scan.status === "FAILED") {
        // Ensure nothing remains on storage and record quarantined metadata
        await storage.deleteObject(storageKey).catch(() => undefined);
        const [blockedRow] = await db
          .insert(uploadedAssets)
          .values({
            uploaderId: user.id,
            projectId,
            storageBackend: storage.backend,
            storageKey,
            publicUrl: `quarantined://${storageKey}`,
            originalFilename: safeFilename,
            mimeType,
            sizeBytes: scan.sizeBytes,
            sha256: scan.sha256,
            scanStatus: scan.status,
            scanEngine: scan.engine,
            scanDetailJson: {
              reasons: scan.reasons,
              ...scan.details,
              purpose,
            },
          })
          .returning();

        throw new AppError(
          scan.status === "INFECTED" ? 422 : 502,
          scan.status === "INFECTED" ? ApiErrorCode.UNSAFE_LINK : ApiErrorCode.INTERNAL_ERROR,
          scan.reasons.join("; ") || "Uploaded file blocked by malware scanner",
          {
            assetId: blockedRow?.id,
            sha256: scan.sha256,
            scanStatus: scan.status,
            reasons: scan.reasons,
          },
        );
      }

      const canonicalMime = scan.detectedMimeType ?? mimeType;
      const putResult = await storage.putObject({
        key: storageKey,
        body: bytes,
        contentType: canonicalMime,
        purpose,
      });
      const finalPublicUrl =
        storage.backend === "S3_R2" && ATTACHMENT_PURPOSES.has(purpose)
          ? `/api/uploads/files/${putResult.storageKey}`
          : putResult.publicUrl;

      const [asset] = await db
        .insert(uploadedAssets)
        .values({
          uploaderId: user.id,
          projectId,
          storageBackend: putResult.storageBackend,
          storageKey: putResult.storageKey,
          publicUrl: finalPublicUrl,
          originalFilename: safeFilename,
          mimeType: canonicalMime,
          sizeBytes: scan.sizeBytes,
          sha256: scan.sha256,
          scanStatus: scan.status,
          scanEngine: scan.engine,
          scanDetailJson: {
            ...scan.details,
            purpose,
          },
        })
        .returning();

      return reply.status(201).send({
        asset: toUploadedAssetSummary(asset!),
      });
    },
  );

  app.post("/api/uploads/presign", async (request) => {
    const user = await requireAuth(request);
    const body = PresignUploadRequestSchema.parse(request.body);
    const safeMimeType = SafeMimeTypeSchema.parse(body.mimeType);

    if (body.sizeBytes > env.MAX_UPLOAD_BYTES) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Requested size exceeds MAX_UPLOAD_BYTES (${env.MAX_UPLOAD_BYTES})`,
      );
    }

    const dangerousExt = isDangerousFilename(body.filename, body.purpose);
    if (dangerousExt) {
      throw new AppError(
        422,
        ApiErrorCode.UNSAFE_LINK,
        `Executable or unsafe file extension blocked: ${dangerousExt}`,
      );
    }

    const projectId = await resolveProjectAccessForUpload(
      body.projectSlug,
      user.id,
      Boolean(user.isModerator),
    );

    const safeFilename = sanitizeUploadFilename(body.filename);
    const storage = getStorageAdapter();
    const baseStorageKey = buildStorageKey(body.purpose, safeFilename);
    const isS3 = storage.backend === "S3_R2";
    const uploadKey = isS3 ? normalizeStorageKey(`quarantine/${baseStorageKey}`) : baseStorageKey;
    const cleanKey = isS3 ? normalizeStorageKey(`clean/${baseStorageKey}`) : baseStorageKey;

    const presigned = await storage.createPresignedUploadUrl({
      key: uploadKey,
      contentType: safeMimeType,
      sizeBytes: body.sizeBytes,
      purpose: body.purpose,
    });

    const dbPublicUrl = isS3 ? `quarantined://${uploadKey}` : presigned.publicUrl;
    const advertisedPublicUrl = isS3
      ? ATTACHMENT_PURPOSES.has(body.purpose)
        ? `/api/uploads/files/${cleanKey}`
        : storage instanceof S3R2StorageAdapter
          ? storage.buildPublicUrl(cleanKey, body.purpose)
          : presigned.publicUrl
      : presigned.publicUrl;

    const [pendingAsset] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: user.id,
        projectId,
        storageBackend: presigned.storageBackend,
        storageKey: presigned.storageKey,
        publicUrl: dbPublicUrl,
        originalFilename: safeFilename,
        mimeType: safeMimeType,
        sizeBytes: body.sizeBytes,
        sha256: body.sha256 ?? "",
        scanStatus: "PENDING",
        scanEngine: "pending",
        scanDetailJson: {
          expectedSizeBytes: body.sizeBytes,
          purpose: body.purpose,
          ...(isS3 ? { targetCleanKey: cleanKey } : {}),
        },
      })
      .returning();

    return {
      ...presigned,
      publicUrl: advertisedPublicUrl,
      assetId: pendingAsset!.id,
    };
  });

  app.post("/api/uploads/presign/:assetId/complete", async (request) => {
    const user = await requireAuth(request);
    const { assetId } = AssetIdParamsSchema.parse(request.params);

    const [asset] = await db
      .select()
      .from(uploadedAssets)
      .where(eq(uploadedAssets.id, assetId))
      .limit(1);

    if (!asset) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Presigned upload asset not found");
    }

    if (asset.uploaderId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the uploader or a moderator can finalize this upload",
      );
    }

    if (asset.scanStatus === "CLEAN") {
      return { asset: toUploadedAssetSummary(asset) };
    }
    if (asset.scanStatus === "INFECTED") {
      throw new AppError(422, ApiErrorCode.UNSAFE_LINK, "Upload was blocked by malware scanner");
    }
    if (asset.scanStatus === "FAILED") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Failed upload cannot be completed; request a new presigned upload",
      );
    }
    if (asset.scanStatus === "SCANNING") {
      throw new AppError(409, ApiErrorCode.CONFLICT, "Upload completion is already in progress");
    }

    const claimed = await db
      .update(uploadedAssets)
      .set({
        scanStatus: "SCANNING",
        scanEngine: "scanning",
      })
      .where(and(eq(uploadedAssets.id, asset.id), eq(uploadedAssets.scanStatus, "PENDING")))
      .returning();

    if (claimed.length === 0) {
      const [latest] = await db
        .select()
        .from(uploadedAssets)
        .where(eq(uploadedAssets.id, asset.id))
        .limit(1);
      if (latest?.scanStatus === "CLEAN") {
        return { asset: toUploadedAssetSummary(latest) };
      }
      if (latest?.scanStatus === "INFECTED") {
        throw new AppError(422, ApiErrorCode.UNSAFE_LINK, "Upload was blocked by malware scanner");
      }
      if (latest?.scanStatus === "FAILED") {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Failed upload cannot be completed; request a new presigned upload",
        );
      }
      throw new AppError(409, ApiErrorCode.CONFLICT, "Upload completion is already in progress");
    }

    const detail = (asset.scanDetailJson ?? {}) as {
      expectedSizeBytes?: number;
      purpose?: UploadPurpose;
    };
    const purposeParse = UploadPurposeSchema.safeParse(detail.purpose);
    const purpose: UploadPurpose = purposeParse.success ? purposeParse.data : "BUILD_BINARY";

    const storage = getStorageAdapter();
    let stage: "fetch" | "scan" | "promote" | "done" = "fetch";
    let statusFinalized = false;

    try {
      const obj = await storage.getObjectStream(asset.storageKey);
      if (!obj) {
        statusFinalized = true;
        await db
          .update(uploadedAssets)
          .set({
            scanStatus: "FAILED",
            scanEngine: "presign-complete",
            scanDetailJson: { reason: "Uploaded object not found in storage", purpose },
          })
          .where(eq(uploadedAssets.id, asset.id));
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Uploaded object not found in storage");
      }

      const expectedSizeBytes =
        typeof detail.expectedSizeBytes === "number" ? detail.expectedSizeBytes : asset.sizeBytes;

      if (obj.buffer.length > env.MAX_UPLOAD_BYTES) {
        await storage.deleteObject(asset.storageKey).catch(() => undefined);
        statusFinalized = true;
        await db
          .update(uploadedAssets)
          .set({
            scanStatus: "FAILED",
            publicUrl: `quarantined://${asset.storageKey}`,
            sizeBytes: obj.buffer.length,
            scanEngine: "presign-complete",
            scanDetailJson: {
              reason: `File exceeds MAX_UPLOAD_BYTES (${env.MAX_UPLOAD_BYTES})`,
              purpose,
            },
          })
          .where(eq(uploadedAssets.id, asset.id));
        throw new AppError(
          413,
          ApiErrorCode.VALIDATION_ERROR,
          `Uploaded object exceeds maximum size (${env.MAX_UPLOAD_BYTES} bytes)`,
        );
      }

      if (expectedSizeBytes > 0 && obj.buffer.length > expectedSizeBytes) {
        await storage.deleteObject(asset.storageKey).catch(() => undefined);
        statusFinalized = true;
        await db
          .update(uploadedAssets)
          .set({
            scanStatus: "FAILED",
            publicUrl: `quarantined://${asset.storageKey}`,
            sizeBytes: obj.buffer.length,
            scanEngine: "presign-complete",
            scanDetailJson: {
              reason: `Actual object size (${obj.buffer.length}) exceeds declared sizeBytes (${expectedSizeBytes})`,
              purpose,
            },
          })
          .where(eq(uploadedAssets.id, asset.id));
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Uploaded object size exceeds declared presigned sizeBytes",
        );
      }

      stage = "scan";
      const scan = await defaultMalwareScanner.scan({
        bytes: obj.buffer,
        filename: asset.originalFilename,
        mimeType: asset.mimeType,
        purpose,
      });

      if (scan.status === "INFECTED" || scan.status === "FAILED") {
        await storage.deleteObject(asset.storageKey).catch(() => undefined);
        statusFinalized = true;
        await db
          .update(uploadedAssets)
          .set({
            scanStatus: scan.status,
            publicUrl: `quarantined://${asset.storageKey}`,
            sizeBytes: scan.sizeBytes,
            sha256: scan.sha256,
            scanEngine: scan.engine,
            scanDetailJson: {
              reasons: scan.reasons,
              ...scan.details,
              purpose,
            },
          })
          .where(eq(uploadedAssets.id, asset.id));

        throw new AppError(
          scan.status === "INFECTED" ? 422 : 502,
          scan.status === "INFECTED" ? ApiErrorCode.UNSAFE_LINK : ApiErrorCode.INTERNAL_ERROR,
          scan.reasons.join("; ") || "Uploaded file blocked by malware scanner",
          {
            assetId: asset.id,
            sha256: scan.sha256,
            scanStatus: scan.status,
            reasons: scan.reasons,
          },
        );
      }

      stage = "promote";
      const canonicalMime = scan.detectedMimeType ?? asset.mimeType;

      let nextStorageKey = asset.storageKey;
      let nextPublicUrl = asset.publicUrl;

      if (storage.backend === "S3_R2" && asset.storageKey.startsWith("quarantine/")) {
        const cleanKey = normalizeStorageKey(
          `clean/${asset.storageKey.slice("quarantine/".length)}`,
        );
        const putClean = await storage.putObject({
          key: cleanKey,
          body: obj.buffer,
          contentType: canonicalMime,
          purpose,
        });
        await storage.deleteObject(asset.storageKey).catch(() => undefined);
        nextStorageKey = cleanKey;
        nextPublicUrl = ATTACHMENT_PURPOSES.has(purpose)
          ? `/api/uploads/files/${cleanKey}`
          : putClean.publicUrl;
      }

      const [updated] = await db
        .update(uploadedAssets)
        .set({
          storageKey: nextStorageKey,
          publicUrl: nextPublicUrl,
          mimeType: canonicalMime,
          sizeBytes: scan.sizeBytes,
          sha256: scan.sha256,
          scanStatus: "CLEAN",
          scanEngine: scan.engine,
          scanDetailJson: {
            ...scan.details,
            purpose,
          },
        })
        .where(eq(uploadedAssets.id, asset.id))
        .returning();

      stage = "done";
      statusFinalized = true;

      return {
        asset: toUploadedAssetSummary(updated!),
      };
    } catch (err) {
      if (!statusFinalized) {
        if (stage === "fetch") {
          await db
            .update(uploadedAssets)
            .set({
              scanStatus: "PENDING",
              scanEngine: "pending",
            })
            .where(and(eq(uploadedAssets.id, asset.id), eq(uploadedAssets.scanStatus, "SCANNING")))
            .catch(() => undefined);
        } else {
          await db
            .update(uploadedAssets)
            .set({
              scanStatus: "FAILED",
              scanEngine: "presign-complete",
              scanDetailJson: {
                reason: err instanceof Error ? err.message : "Upload completion failed",
                purpose,
              },
            })
            .where(and(eq(uploadedAssets.id, asset.id), eq(uploadedAssets.scanStatus, "SCANNING")))
            .catch(() => undefined);
        }
      }
      throw err;
    }
  });

  app.get("/api/uploads/files/*", async (request, reply) => {
    const rawWildcard = (request.params as { "*": string })["*"] ?? "";
    const safeKey = normalizeStorageKey(rawWildcard);

    const [assetRecord] = await db
      .select({
        id: uploadedAssets.id,
        projectId: uploadedAssets.projectId,
        uploaderId: uploadedAssets.uploaderId,
        publicUrl: uploadedAssets.publicUrl,
        scanStatus: uploadedAssets.scanStatus,
        scanDetailJson: uploadedAssets.scanDetailJson,
        originalFilename: uploadedAssets.originalFilename,
        mimeType: uploadedAssets.mimeType,
      })
      .from(uploadedAssets)
      .where(eq(uploadedAssets.storageKey, safeKey))
      .limit(1);

    if (!assetRecord || assetRecord.scanStatus !== "CLEAN") {
      throw new AppError(
        403,
        ApiErrorCode.UNSAFE_LINK,
        "Access to unscanned, missing, or blocked upload is forbidden",
      );
    }

    const fileRouteUrl = `/api/uploads/files/${safeKey}`;
    const candidateUrls =
      assetRecord.publicUrl && assetRecord.publicUrl !== fileRouteUrl
        ? [fileRouteUrl, assetRecord.publicUrl]
        : [fileRouteUrl];

    const linkedReleases = await db
      .select()
      .from(releaseAssets)
      .where(inArray(releaseAssets.url, candidateUrls));

    if (linkedReleases.some((r) => r.trustTier === "BLOCKED")) {
      throw new AppError(403, ApiErrorCode.UNSAFE_LINK, "Release asset is blocked");
    }

    const assetPurpose = (assetRecord.scanDetailJson as { purpose?: unknown } | null)?.purpose;
    const linkedSandboxBuilds =
      assetRecord.projectId === null && assetPurpose === "SANDBOX_BUNDLE"
        ? await db
            .select({ projectId: projectSandboxBuilds.projectId })
            .from(projectSandboxBuilds)
            .where(inArray(projectSandboxBuilds.bundleStorageKey, [safeKey, ...candidateUrls]))
        : [];

    const projectIds = Array.from(
      new Set(
        [
          assetRecord.projectId,
          ...linkedReleases.map((r) => r.projectId),
          ...linkedSandboxBuilds.map((b) => b.projectId),
        ].filter((id): id is string => Boolean(id)),
      ),
    );

    const linkedProjects =
      projectIds.length > 0
        ? await db.select().from(projects).where(inArray(projects.id, projectIds))
        : [];
    const projectById = new Map(linkedProjects.map((p) => [p.id, p]));

    const gatedReleases = linkedReleases.filter((r) => r.isGated && r.unlockStatus === "GATED");
    const hasRestrictedProjectStatus = linkedProjects.some((p) => p.discoveryStatus !== "PUBLIC");

    const caller =
      hasRestrictedProjectStatus || gatedReleases.length > 0 ? await optionalAuth(request) : null;

    let isPrivateOrGated = false;

    for (const proj of linkedProjects) {
      if (proj.discoveryStatus === "FROZEN" || proj.discoveryStatus === "BANNED") {
        throw new AppError(
          403,
          ApiErrorCode.PROJECT_FROZEN,
          `Upload access blocked: project is ${proj.discoveryStatus}`,
        );
      }
      if (proj.discoveryStatus === "SUSPECTED_PARASITE") {
        throw new AppError(
          403,
          ApiErrorCode.PARASITE_DETECTED,
          "Upload access blocked: project is under provenance review",
        );
      }
      if (proj.discoveryStatus !== "PUBLIC") {
        isPrivateOrGated = true;
        const isCreatorOrMod = Boolean(
          caller && (caller.id === proj.creatorId || caller.isModerator),
        );
        if (!isCreatorOrMod) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Access to non-public project upload is restricted to the creator or moderator",
          );
        }
      }
    }

    if (gatedReleases.length > 0) {
      isPrivateOrGated = true;
      const queryToken = (request.query as { token?: unknown } | undefined)?.token;
      const headerToken = request.headers["x-release-access-token"];
      const rawToken =
        typeof queryToken === "string"
          ? queryToken
          : typeof headerToken === "string"
            ? headerToken
            : null;

      const now = new Date();
      for (const gatedAsset of gatedReleases) {
        const tokenValid =
          rawToken !== null && verifyReleaseAccessToken(rawToken, gatedAsset.id) !== null;
        if (tokenValid) {
          continue;
        }

        const proj = projectById.get(gatedAsset.projectId);
        const isCreatorOrMod = Boolean(
          caller && proj && (caller.id === proj.creatorId || caller.isModerator),
        );
        if (isCreatorOrMod) {
          continue;
        }

        let patronAuthorized = false;
        if (caller) {
          const [activeSub] = await db
            .select({
              grantsGatedBuilds: projectTiers.grantsGatedBuilds,
              grantsPrivateBranch: projectTiers.grantsPrivateBranch,
            })
            .from(subscriptions)
            .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
            .where(
              and(
                eq(subscriptions.projectId, gatedAsset.projectId),
                eq(subscriptions.subscriberId, caller.id),
                eq(subscriptions.status, "ACTIVE"),
                gt(subscriptions.expiresAt, now),
              ),
            )
            .limit(1);

          if (activeSub) {
            patronAuthorized =
              gatedAsset.kind === "DEV_BRANCH"
                ? activeSub.grantsPrivateBranch
                : activeSub.grantsGatedBuilds;
          }
        }

        if (!patronAuthorized) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Active patron subscription or valid release access token is required",
          );
        }
      }
    }

    const storage = getStorageAdapter();
    const obj = await storage.getObjectStream(safeKey);
    if (!obj) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Uploaded file not found");
    }

    const effectiveMime = (assetRecord.mimeType || obj.contentType || "application/octet-stream")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const isInlineMedia = INLINE_SAFE_MEDIA_MIMES.has(effectiveMime);

    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cross-Origin-Resource-Policy", "cross-origin");
    reply.header("Content-Type", assetRecord.mimeType || obj.contentType);

    if (isInlineMedia && !isPrivateOrGated) {
      reply.header("Cache-Control", "public, max-age=31536000, immutable");
    } else if (isInlineMedia) {
      reply.header("Cache-Control", "private, no-store");
    } else {
      const downloadName = sanitizeUploadFilename(
        assetRecord.originalFilename || safeKey.split("/").pop() || "download.bin",
      );
      reply.header("Content-Disposition", `attachment; filename="${downloadName}"`);
      reply.header("Cache-Control", "private, no-store");
    }

    return reply.send(obj.buffer);
  });
}
