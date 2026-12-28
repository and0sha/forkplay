import type { FastifyInstance } from "fastify";
import { and, asc, eq } from "drizzle-orm";
import {
  ApiErrorCode,
  CreateProjectMediaRequestSchema,
  type ProjectMediaItem,
} from "@forkplay/shared";
import { db, projectMedia, uploadedAssets, type projects, type users } from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { normalizeSandboxAssetPath } from "../services/sandbox-builds.js";
import { getStorageAdapter } from "../services/storage/adapter.js";
import { upsertProjectVisualEmbedding } from "../services/visual-search.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

function assertMediaProjectAccessible(
  project: typeof projects.$inferSelect,
  caller: typeof users.$inferSelect | null,
): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Media blocked: project is ${project.discoveryStatus}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      "Media blocked: project is under provenance review",
    );
  }
  if (project.discoveryStatus !== "PUBLIC") {
    const isCreatorOrMod = Boolean(
      caller && (caller.id === project.creatorId || caller.isModerator),
    );
    if (!isCreatorOrMod) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${project.slug}" not found`);
    }
  }
}

function toMediaItem(row: typeof projectMedia.$inferSelect): ProjectMediaItem {
  return {
    id: row.id,
    projectId: row.projectId,
    kind: row.kind,
    url: row.url,
    thumbnailUrl: row.thumbnailUrl,
    storageKey: row.storageKey,
    mimeType: row.mimeType,
    width: row.width,
    height: row.height,
    durationSeconds: row.durationSeconds,
    caption: row.caption,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt.toISOString(),
  };
}

async function indexProjectVisualBestEffort(params: {
  projectId: string;
  mediaId: string;
  url: string;
  storageKey: string | null;
  mimeType: string;
}): Promise<void> {
  try {
    if (params.storageKey) {
      const obj = await getStorageAdapter()
        .getObjectStream(params.storageKey)
        .catch(() => null);
      if (obj) {
        await upsertProjectVisualEmbedding(db, params.projectId, {
          mediaId: params.mediaId,
          bytes: obj.buffer,
          mimeType: params.mimeType || obj.contentType,
        });
        return;
      }
    }

    await upsertProjectVisualEmbedding(db, params.projectId, {
      mediaId: params.mediaId,
      imageUrl: params.url,
      mimeType: params.mimeType,
    });
  } catch {
    // Non-fatal: media insertion succeeds even if visual indexing cannot fetch/decode
  }
}

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/media", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertMediaProjectAccessible(project, caller);

    const rows = await db
      .select()
      .from(projectMedia)
      .where(eq(projectMedia.projectId, project.id))
      .orderBy(asc(projectMedia.sortOrder), asc(projectMedia.createdAt));

    return {
      media: rows.map(toMediaItem),
    };
  });

  app.post("/api/projects/:slug/media", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can add project media",
      );
    }

    const body = CreateProjectMediaRequestSchema.parse(request.body);
    let cleanStorageKey: string | null = null;
    const isUploadedFileUrl = body.url.startsWith("/api/uploads/files/");

    if (body.storageKey || isUploadedFileUrl) {
      const lookupKey = body.storageKey
        ? normalizeSandboxAssetPath(body.storageKey)
        : normalizeSandboxAssetPath(body.url.slice("/api/uploads/files/".length));

      const [asset] = await db
        .select()
        .from(uploadedAssets)
        .where(eq(uploadedAssets.storageKey, lookupKey))
        .limit(1);

      if (!asset) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Referenced uploaded asset not found");
      }
      if (asset.uploaderId !== user.id && !user.isModerator) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "You do not own the referenced uploaded asset",
        );
      }
      if (asset.projectId !== null && asset.projectId !== project.id) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Referenced uploaded asset belongs to a different project",
        );
      }
      if (body.url !== asset.publicUrl) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Media url must match the referenced uploaded asset publicUrl",
        );
      }
      if (asset.scanStatus !== "CLEAN") {
        throw new AppError(
          422,
          ApiErrorCode.UNSAFE_LINK,
          `Referenced asset is not clean (status: ${asset.scanStatus})`,
        );
      }
      cleanStorageKey = asset.storageKey;
    }

    const [created] = await db
      .insert(projectMedia)
      .values({
        projectId: project.id,
        kind: body.kind,
        url: body.url,
        thumbnailUrl: body.thumbnailUrl ?? null,
        storageKey: cleanStorageKey,
        mimeType: body.mimeType,
        width: body.width ?? null,
        height: body.height ?? null,
        durationSeconds: body.durationSeconds ?? null,
        caption: body.caption ?? null,
        sortOrder: body.sortOrder,
      })
      .returning();

    if (!created) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to create media item");
    }

    if (body.kind === "COVER" || body.kind === "SCREENSHOT") {
      await indexProjectVisualBestEffort({
        projectId: project.id,
        mediaId: created.id,
        url: created.url,
        storageKey: created.storageKey,
        mimeType: created.mimeType,
      });
    }

    return reply.status(201).send({ media: toMediaItem(created) });
  });

  app.delete("/api/projects/:slug/media/:mediaId", async (request) => {
    const user = await requireAuth(request);
    const { slug, mediaId } = request.params as { slug: string; mediaId: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can delete project media",
      );
    }

    const deleted = await db
      .delete(projectMedia)
      .where(and(eq(projectMedia.id, mediaId), eq(projectMedia.projectId, project.id)))
      .returning({ id: projectMedia.id });

    if (deleted.length === 0) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Project media item not found");
    }

    return {
      deleted: true,
      id: mediaId,
    };
  });
}
