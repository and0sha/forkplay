import { z } from "zod";
import { SafeHttpOrLocalUploadUrlSchema, Sha256HexSchema, SlugSchema } from "./api.js";
import { DiscoveryProjectCardSchema } from "./wallet-recs.js";

// ==============================================================================
// Object Storage Uploads, Antivirus Scanning & Visual Similarity Search Schemas
// ==============================================================================

export const UploadPurposeSchema = z.enum([
  "BUILD_BINARY",
  "SANDBOX_BUNDLE",
  "COVER_IMAGE",
  "MEDIA_SCREENSHOT",
  "MEDIA_VIDEO",
  "SOURCE_ARCHIVE",
]);
export type UploadPurpose = z.infer<typeof UploadPurposeSchema>;

export const UploadScanStatusSchema = z.enum(["PENDING", "CLEAN", "INFECTED", "FAILED"]);
export type UploadScanStatus = z.infer<typeof UploadScanStatusSchema>;

export const StorageBackendSchema = z.enum(["LOCAL", "S3_R2"]);
export type StorageBackend = z.infer<typeof StorageBackendSchema>;

export const PresignUploadRequestSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(3).max(120),
  sizeBytes: z.number().int().positive().max(250_000_000),
  sha256: Sha256HexSchema.optional(),
  purpose: UploadPurposeSchema,
  projectSlug: SlugSchema.optional(),
});
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>;

export const PresignUploadResponseSchema = z.object({
  storageBackend: StorageBackendSchema,
  storageKey: z.string(),
  uploadUrl: z.string(),
  method: z.enum(["PUT", "POST"]),
  headers: z.record(z.string()),
  publicUrl: z.string(),
});
export type PresignUploadResponse = z.infer<typeof PresignUploadResponseSchema>;

export const DirectUploadJsonRequestSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(3).max(120),
  dataBase64: z.string().min(1).max(14_000_000),
  purpose: UploadPurposeSchema,
  projectSlug: SlugSchema.optional(),
});
export type DirectUploadJsonRequest = z.infer<typeof DirectUploadJsonRequestSchema>;

export const UploadedAssetSummarySchema = z.object({
  id: z.string().uuid(),
  storageBackend: StorageBackendSchema,
  storageKey: z.string(),
  publicUrl: z.string(),
  originalFilename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  scanStatus: UploadScanStatusSchema,
  scanEngine: z.string(),
  createdAt: z.string(),
});
export type UploadedAssetSummary = z.infer<typeof UploadedAssetSummarySchema>;

export const VisualSearchRequestSchema = z
  .object({
    imageDataUrl: z.string().trim().min(1).max(6_000_000).optional(),
    imageUrl: SafeHttpOrLocalUploadUrlSchema.optional(),
    query: z.string().trim().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(24).default(12),
  })
  .refine((val) => Boolean(val.imageDataUrl || val.imageUrl), {
    message: "Either imageDataUrl or imageUrl is required for visual search",
  });
export type VisualSearchRequest = z.infer<typeof VisualSearchRequestSchema>;

export const VisualSearchResultSchema = z.object({
  project: DiscoveryProjectCardSchema,
  visualSimilarity: z.number().min(0).max(1),
  matchedPalette: z.array(z.string()),
  matchedMediaUrl: z.string().nullable(),
  explanation: z.string(),
});
export type VisualSearchResult = z.infer<typeof VisualSearchResultSchema>;

export const VisualSearchResponseSchema = z.object({
  provider: z.string(),
  pgvectorActive: z.boolean(),
  queryPalette: z.array(z.string()),
  results: z.array(VisualSearchResultSchema),
});
export type VisualSearchResponse = z.infer<typeof VisualSearchResponseSchema>;
