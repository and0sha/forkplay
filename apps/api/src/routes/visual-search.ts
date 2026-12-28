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
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  MAX_VISUAL_IMAGE_BYTES,
  upsertProjectVisualEmbedding,
  visualSearchProjects,
} from "../services/visual-search.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const SlugParamSchema = z.object({
  slug: SlugSchema,
});

const MultipartVisualFieldsSchema = VisualSearchRequestSchema.sourceType();

const VisualIndexRequestSchema = z.object({
  mediaId: z.string().uuid().optional(),
  imageUrl: SafeHttpOrLocalUploadUrlSchema.optional(),
  imageDataUrl: z.string().trim().min(1).max(6_000_000).optional(),
});

const MAX_MULTIPART_FIELDS = 16;

async function readMultipartPartBounded(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      if (
        "destroy" in stream &&
        typeof (stream as { destroy?: () => void }).destroy === "function"
      ) {
        (stream as { destroy: () => void }).destroy();
      }
      throw new AppError(
        413,
        ApiErrorCode.VALIDATION_ERROR,
        `Uploaded image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export async function visualSearchRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/search/visual", { bodyLimit: 6_500_000 }, async (request) => {
    const caller = await optionalAuth(request);
    if (request.isMultipart()) {
      let imageBytes: Buffer | undefined;
      let imageMimeType = "image/png";
      const fields: Record<string, string> = {};
      let fieldCount = 0;

      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (imageBytes) {
            part.file.resume();
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              "Only one image file per visual search request is allowed",
            );
          }
          imageBytes = await readMultipartPartBounded(part.file, MAX_VISUAL_IMAGE_BYTES);
          if (part.file.truncated) {
            throw new AppError(
              413,
              ApiErrorCode.VALIDATION_ERROR,
              `Uploaded image exceeds ${Math.round(MAX_VISUAL_IMAGE_BYTES / (1024 * 1024))} MB limit`,
            );
          }
          imageMimeType = part.mimetype || "image/png";
        } else {
          fieldCount += 1;
          if (fieldCount > MAX_MULTIPART_FIELDS) {
            throw new AppError(
              400,
              ApiErrorCode.VALIDATION_ERROR,
              "Too many multipart fields in visual search request",
            );
          }
          fields[part.fieldname] = String(part.value ?? "");
        }
      }

      const rawFields = {
        imageDataUrl: fields.imageDataUrl === "" ? undefined : fields.imageDataUrl,
        imageUrl: fields.imageUrl === "" ? undefined : fields.imageUrl,
        query: fields.query === "" ? undefined : fields.query,
        limit: fields.limit === "" ? undefined : fields.limit,
      };

      const hasFileBytes = Boolean(imageBytes && imageBytes.length > 0);
      if (imageBytes && imageBytes.length === 0 && !rawFields.imageDataUrl && !rawFields.imageUrl) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Uploaded image file cannot be empty",
        );
      }

      const parsedFields = hasFileBytes
        ? MultipartVisualFieldsSchema.parse(rawFields)
        : VisualSearchRequestSchema.parse(rawFields);

      return visualSearchProjects({
        imageBytes: hasFileBytes ? imageBytes : undefined,
        imageMimeType,
        imageDataUrl: parsedFields.imageDataUrl,
        imageUrl: parsedFields.imageUrl,
        query: parsedFields.query || undefined,
        limit: parsedFields.limit,
        caller,
      });
    }

    const body = VisualSearchRequestSchema.parse(request.body);
    return visualSearchProjects({
      imageDataUrl: body.imageDataUrl,
      imageUrl: body.imageUrl,
      query: body.query,
      limit: body.limit,
      caller,
    });
  });

  app.post("/api/projects/:slug/visual-index", { bodyLimit: 6_500_000 }, async (request) => {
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

    if (body.mediaId) {
      const [media] = await db
        .select()
        .from(projectMedia)
        .where(and(eq(projectMedia.id, body.mediaId), eq(projectMedia.projectId, project.id)))
        .limit(1);
      if (!media) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Project media item not found");
      }
      if (!imageUrl && !body.imageDataUrl) {
        imageUrl = media.url;
      }
    }

    const updated = await upsertProjectVisualEmbedding(db, project.id, {
      mediaId: body.mediaId ?? null,
      imageUrl,
      imageDataUrl: body.imageDataUrl,
      caller: user,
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
