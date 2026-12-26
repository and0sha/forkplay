import { z } from "zod";
import { SafeHttpOrLocalUploadUrlSchema } from "./api.js";

// ==============================================================================
// In-Browser Playable Sandbox & Multimedia Gallery Schemas
// ==============================================================================

export const SandboxRuntimeTypeSchema = z.enum(["HTML5", "WEBGL", "CANVAS", "PYTHON_PYODIDE"]);
export type SandboxRuntimeType = z.infer<typeof SandboxRuntimeTypeSchema>;

export const MediaKindSchema = z.enum(["COVER", "SCREENSHOT", "GIF", "VIDEO"]);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const UpsertSandboxBuildRequestSchema = z
  .object({
    runtimeType: SandboxRuntimeTypeSchema.default("HTML5"),
    entryFile: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((v) => !v.includes("..") && !v.startsWith("/") && !v.includes("\\"), {
        message: "entryFile must be a safe relative path",
      })
      .default("index.html"),
    bundleStorageKey: z.string().trim().min(1).max(512).nullable().optional(),
    inlineHtml: z.string().max(2_000_000).nullable().optional(),
    filesJson: z.record(z.string().max(500_000)).optional().default({}),
    allowPointerLock: z.boolean().default(true),
    allowAudio: z.boolean().default(true),
    sdkVersion: z.string().trim().min(1).max(32).default("1.0"),
  })
  .superRefine((val, ctx) => {
    const hasInline = Boolean(val.inlineHtml && val.inlineHtml.trim().length > 0);
    const hasBundle = Boolean(val.bundleStorageKey && val.bundleStorageKey.trim().length > 0);
    const hasFiles = Object.keys(val.filesJson ?? {}).length > 0;
    if (!hasInline && !hasBundle && !hasFiles) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["inlineHtml"],
        message: "Provide inlineHtml, bundleStorageKey, or filesJson for sandbox build",
      });
    }
  });
export type UpsertSandboxBuildRequest = z.infer<typeof UpsertSandboxBuildRequestSchema>;

export const SandboxBuildInfoSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  projectSlug: z.string(),
  runtimeType: SandboxRuntimeTypeSchema,
  entryFile: z.string(),
  launchUrl: z.string(),
  cspMode: z.enum(["strict-opaque", "pyodide-wasm"]),
  sdkVersion: z.string(),
  allowPointerLock: z.boolean(),
  allowAudio: z.boolean(),
  updatedAt: z.string(),
});
export type SandboxBuildInfo = z.infer<typeof SandboxBuildInfoSchema>;

export const CreateProjectMediaRequestSchema = z.object({
  kind: MediaKindSchema,
  url: SafeHttpOrLocalUploadUrlSchema,
  thumbnailUrl: SafeHttpOrLocalUploadUrlSchema.nullable().optional(),
  storageKey: z.string().trim().min(1).max(512).nullable().optional(),
  mimeType: z.string().trim().min(3).max(100),
  width: z.number().int().positive().max(16384).nullable().optional(),
  height: z.number().int().positive().max(16384).nullable().optional(),
  durationSeconds: z.number().int().nonnegative().max(3600).nullable().optional(),
  caption: z.string().trim().max(240).nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});
export type CreateProjectMediaRequest = z.infer<typeof CreateProjectMediaRequestSchema>;

export const ProjectMediaItemSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  kind: MediaKindSchema,
  url: z.string(),
  thumbnailUrl: z.string().nullable(),
  storageKey: z.string().nullable(),
  mimeType: z.string(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationSeconds: z.number().int().nullable(),
  caption: z.string().nullable(),
  sortOrder: z.number().int(),
  createdAt: z.string(),
});
export type ProjectMediaItem = z.infer<typeof ProjectMediaItemSchema>;

export const SdkRpcMethodSchema = z.enum([
  "saveState",
  "loadState",
  "listSaves",
  "migrateSave",
  "saveGhost",
  "loadGhosts",
  "lobby.listRooms",
  "lobby.createRoom",
  "lobby.joinRoom",
  "lobby.leaveRoom",
  "net.send",
]);
export type SdkRpcMethod = z.infer<typeof SdkRpcMethodSchema>;

export const SandboxPostMessageSchema = z.discriminatedUnion("type", [
  z.object({
    source: z.literal("forkplay-game"),
    type: z.literal("GAME_READY"),
  }),
  z.object({
    source: z.literal("forkplay-game"),
    type: z.literal("SCORE_SUBMIT"),
    payload: z.object({
      boardKey: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9-]+$/),
      score: z.number().finite(),
      metadata: z.record(z.unknown()).optional(),
    }),
  }),
  z.object({
    source: z.literal("forkplay-game"),
    type: z.literal("ACHIEVEMENT_UNLOCK"),
    payload: z.object({
      code: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .regex(/^[a-z0-9_-]+$/),
    }),
  }),
  z.object({
    source: z.literal("forkplay-game"),
    type: z.literal("SDK_RPC_REQUEST"),
    requestId: z.string().min(1).max(128),
    method: SdkRpcMethodSchema,
    params: z.record(z.unknown()).optional().default({}),
  }),
]);
export type SandboxPostMessage = z.infer<typeof SandboxPostMessageSchema>;
