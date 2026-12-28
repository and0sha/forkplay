import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  MultimodalReindexRequestSchema,
  SlugSchema,
  type BatchReindexResponse,
  type MultimodalReindexResponse,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import { db, projects } from "../db/index.js";
import { requireAuth, requireModerator } from "../services/auth/session.js";
import { upsertProjectEmbedding } from "../services/semantic-search.js";
import { hasPgvectorSupport, upsertProjectVisualEmbedding } from "../services/visual-search.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const SlugParamSchema = z.object({
  slug: SlugSchema,
});

export async function embeddingsRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/projects/:slug/embeddings/reindex", async (request) => {
    const user = await requireAuth(request);
    const { slug } = SlugParamSchema.parse(request.params);
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can reindex project embeddings",
      );
    }

    const body = MultimodalReindexRequestSchema.parse(request.body ?? {});
    const pgvectorActive = await hasPgvectorSupport();

    const textRow = await upsertProjectEmbedding(db, project.id, { force: body.force });
    if (!textRow) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to compute text embedding");
    }

    const visualRow = await upsertProjectVisualEmbedding(
      db,
      project.id,
      body.imageUrl ? { imageUrl: body.imageUrl, caller: user } : { caller: user },
    );

    const response: MultimodalReindexResponse = {
      projectId: project.id,
      slug: project.slug,
      provider: textRow.provider,
      visualProvider: visualRow?.provider ?? env.VISUAL_EMBEDDING_PROVIDER,
      pgvectorActive,
      textEmbedding: {
        model: textRow.embeddingModel,
        dim: textRow.embeddingDim,
        clipModel: textRow.clipModel ?? null,
        clipDim: textRow.clipDim ?? null,
      },
      visualEmbedding: visualRow
        ? {
            model: visualRow.embeddingModel,
            dim: visualRow.embeddingDim,
            modality:
              visualRow.modality === "TEXT" || visualRow.modality === "MULTIMODAL"
                ? visualRow.modality
                : "IMAGE",
            clipTextAlignmentScore: visualRow.clipTextAlignmentScore ?? 0,
            palette: visualRow.paletteJson,
          }
        : null,
      updatedAt: (visualRow?.updatedAt ?? textRow.updatedAt).toISOString(),
    };

    return response;
  });

  app.post("/api/admin/embeddings/reindex", async (request) => {
    await requireModerator(request);
    const pgvectorActive = await hasPgvectorSupport();

    const publicProjects = await db
      .select({ id: projects.id, slug: projects.slug })
      .from(projects)
      .where(eq(projects.discoveryStatus, "PUBLIC"));

    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    let textModel = "none";
    let visionModel = "none";
    let textDim = 0;
    let visionDim = 0;
    const errors: Array<{ slug: string; message: string }> = [];

    for (const proj of publicProjects) {
      try {
        const textRow = await upsertProjectEmbedding(db, proj.id, { force: true });
        const visualRow = await upsertProjectVisualEmbedding(db, proj.id);
        if (textRow) {
          textModel = textRow.embeddingModel;
          textDim = textRow.embeddingDim;
        }
        if (visualRow) {
          visionModel = visualRow.embeddingModel;
          visionDim = visualRow.embeddingDim;
        }
        if (textRow || visualRow) {
          indexed += 1;
        } else {
          skipped += 1;
        }
      } catch (err) {
        failed += 1;
        errors.push({
          slug: proj.slug,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const response: BatchReindexResponse = {
      indexed,
      skipped,
      failed,
      models: {
        text: textModel,
        vision: visionModel,
        textDim,
        visionDim,
      },
      pgvectorActive,
      ...(errors.length > 0 ? { errors } : {}),
    };

    return response;
  });
}
