import { z } from "zod";
import { SafeHttpOrLocalUploadUrlSchema, SlugSchema } from "./api.js";

// ==============================================================================
// Multimodal Neural Embeddings (CLIP / SigLIP + BGE-M3 / Gemini) Schemas
// ==============================================================================

export const EmbeddingProviderSchema = z.enum([
  "neural-local",
  "gemini",
  "openai",
  "onnx",
  "hybrid-local",
]);
export type EmbeddingProvider = z.infer<typeof EmbeddingProviderSchema>;

export const VisualEmbeddingProviderSchema = z.enum([
  "neural-local",
  "gemini",
  "gemini-vision",
  "openai-vision",
  "local-grid",
]);
export type VisualEmbeddingProvider = z.infer<typeof VisualEmbeddingProviderSchema>;

export const EmbeddingModalitySchema = z.enum(["IMAGE", "TEXT", "MULTIMODAL"]);
export type EmbeddingModality = z.infer<typeof EmbeddingModalitySchema>;

export const NeuralEmbeddingsHealthSchema = z.object({
  provider: z.string(),
  visualProvider: z.string(),
  textModel: z.string(),
  visionModel: z.string(),
  pgvectorEnabled: z.boolean(),
  gpuAvailable: z.boolean(),
  status: z.enum(["ready", "unavailable", "deterministic", "cloud"]),
  device: z.string().nullable().optional(),
});
export type NeuralEmbeddingsHealth = z.infer<typeof NeuralEmbeddingsHealthSchema>;

export const SemanticSearchSignalsSchema = z.object({
  dense: z.number(),
  lexical: z.number(),
  concepts: z.number(),
  rrf: z.number(),
  crossModal: z.number().optional(),
});
export type SemanticSearchSignals = z.infer<typeof SemanticSearchSignalsSchema>;

export const MultimodalModelsInfoSchema = z.object({
  text: z.string(),
  vision: z.string(),
  textDim: z.number().int().nonnegative().optional(),
  visionDim: z.number().int().nonnegative().optional(),
});
export type MultimodalModelsInfo = z.infer<typeof MultimodalModelsInfoSchema>;

export const MultimodalReindexRequestSchema = z.object({
  force: z.boolean().default(true),
  imageUrl: SafeHttpOrLocalUploadUrlSchema.optional(),
});
export type MultimodalReindexRequest = z.infer<typeof MultimodalReindexRequestSchema>;

export const MultimodalReindexResponseSchema = z.object({
  projectId: z.string().uuid(),
  slug: SlugSchema,
  provider: z.string(),
  visualProvider: z.string(),
  pgvectorActive: z.boolean(),
  textEmbedding: z.object({
    model: z.string(),
    dim: z.number().int().positive(),
    clipModel: z.string().nullable(),
    clipDim: z.number().int().positive().nullable(),
  }),
  visualEmbedding: z
    .object({
      model: z.string(),
      dim: z.number().int().positive(),
      modality: EmbeddingModalitySchema,
      clipTextAlignmentScore: z.number(),
      palette: z.array(z.string()),
    })
    .nullable(),
  updatedAt: z.string(),
});
export type MultimodalReindexResponse = z.infer<typeof MultimodalReindexResponseSchema>;

export const BatchReindexResponseSchema = z.object({
  indexed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  models: MultimodalModelsInfoSchema,
  pgvectorActive: z.boolean(),
  errors: z
    .array(
      z.object({
        slug: z.string(),
        message: z.string(),
      }),
    )
    .optional(),
});
export type BatchReindexResponse = z.infer<typeof BatchReindexResponseSchema>;
