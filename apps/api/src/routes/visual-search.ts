import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  SafeHttpOrLocalUploadUrlSchema,
  SlugSchema,
  VisualSearchRequestSchema,
} from "@forkplay/shared";
import { db, projectMedia } from "../db/index.js";
import { requireAuth } from "../services/auth/session.js";
import { upsertProjectVisualEmbedding, visualSearchProjects } from "../services/visual-search.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const SlugParamSchema = z.object({
  slug: SlugSchema,
});

const VisualIndexRequestSchema = z.object({
  mediaId: z.string().uuid().optional(),
  imageUrl: SafeHttpOrLocalUploadUrlSchema.optional(),
  imageDataUrl: z.string().trim().min(1).max(6_000_000).optional(),
});

export async function visualSearchRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/search/visual", async (request) => {
    if (request.isMultipart()) {
      let imageBytes: Buffer | undefined;
      let imageMimeType = "image/png";
      const fields: Record<string, string> = {};

      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (imageBytes) {
            await part.toBuffer();
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              "Only one image file per visual search request is allowed",
            );
          }
          imageBytes = await part.toBuffer();
          imageMimeType = part.mimetype || "image/png";
        } else {
          fields[part.fieldname] = String(part.value ?? "");
        }
      }

      const limit = fields.limit ? Math.max(1, Math.min(24, Number(fields.limit) || 12)) : 12;
      const query = fields.query?.trim() || undefined;

      if (!imageBytes && !fields.imageDataUrl && !fields.imageUrl) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Provide a multipart image file, imageDataUrl, or imageUrl",
        );
      }

      return visualSearchProjects({
        imageBytes,
        imageMimeType,
        imageDataUrl: fields.imageDataUrl,
        imageUrl: fields.imageUrl,
        query,
        limit,
      });
    }

    const body = VisualSearchRequestSchema.parse(request.body);
    return visualSearchProjects({
      imageDataUrl: body.imageDataUrl,
      imageUrl: body.imageUrl,
      query: body.query,
      limit: body.limit,
    });
  });

  app.post("/api/projects/:slug/visual-index", async (request) => {
    const user = await requireAuth(request);
    const { slug } = SlugParamSchema.parse(request.params);
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or moderator can reindex visual embeddings",
      );
    }

    const body = VisualIndexRequestSchema.parse(request.body ?? {});
    let imageUrl = body.imageUrl;

    if (body.mediaId && !imageUrl && !body.imageDataUrl) {
      const [media] = await db
        .select()
        .from(projectMedia)
        .where(and(eq(projectMedia.id, body.mediaId), eq(projectMedia.projectId, project.id)))
        .limit(1);
      if (!media) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Project media item not found");
      }
      imageUrl = media.url;
    }

    const updated = await upsertProjectVisualEmbedding(db, project.id, {
      mediaId: body.mediaId ?? null,
      imageUrl,
      imageDataUrl: body.imageDataUrl,
    });

    if (!updated) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "No cover or screenshot image available to compute visual embedding",
      );
    }

    return {
      visualEmbedding: {
        projectId: updated.projectId,
        mediaId: updated.mediaId,
        embeddingModel: updated.embeddingModel,
        embeddingDim: updated.embeddingDim,
        palette: updated.paletteJson,
        styleTags: updated.styleTagsJson,
        contentHash: updated.contentHash,
        updatedAt: updated.updatedAt.toISOString(),
      },
    };
  });
}
