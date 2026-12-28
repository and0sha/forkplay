import { z } from "zod";

// ==============================================================================
// Native Desktop Launcher & Manifest Schemas (Tauri v2 — apps/desktop)
// ==============================================================================

export const NativeRuntimeSchema = z.enum(["PYTHON", "RUST_BIN", "CPP_BIN", "GODOT"]);
export type NativeRuntime = z.infer<typeof NativeRuntimeSchema>;

export const NativeArchiveTypeSchema = z.enum(["zip", "tar.gz", "raw"]);
export type NativeArchiveType = z.infer<typeof NativeArchiveTypeSchema>;

const NATIVE_SLUG_SCHEMA = z
  .string()
  .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase alphanumeric characters and hyphens")
  .min(2)
  .max(100);
const NATIVE_SHA256_SCHEMA = z
  .string()
  .regex(/^[a-fA-F0-9]{64}$/, "Expected 64-char SHA-256 hex digest");
const LOCAL_MEDIA_OR_BUNDLE_PATH_REGEX =
  /^\/(?:api\/uploads\/files|covers|media|api\/projects\/[a-z0-9-]+\/native-bundle)(?:\/[a-zA-Z0-9._-]+)*$/;
const FORBIDDEN_SCRIPT_EXTENSIONS = [".bat", ".cmd", ".ps1", ".vbs", ".sh", ".js", ".hta"];
const SHELL_METACHARS_REGEX = /[;&|`$<>()\r\n\0]/;

export function isSafeNativeDownloadUrl(value: string): boolean {
  const trimmed = value.trim();
  if (
    LOCAL_MEDIA_OR_BUNDLE_PATH_REGEX.test(trimmed) &&
    !trimmed.includes("..") &&
    !trimmed.includes("\\") &&
    !trimmed.includes("\0")
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const SafeNativeDownloadUrlSchema = z
  .string()
  .trim()
  .min(1, "Download URL is required")
  .max(2048)
  .refine(isSafeNativeDownloadUrl, {
    message:
      "URL must use http://, https://, /api/uploads/files/, /covers/, /media/, or /api/projects/<slug>/native-bundle",
  });

export function isSafeRelativeEntrypoint(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (trimmed.includes("\\") || trimmed.includes("\0") || trimmed.includes(":")) return false;
  if (SHELL_METACHARS_REGEX.test(trimmed)) return false;
  const segments = trimmed.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

export const SafeNativeEntrypointSchema = z
  .string()
  .trim()
  .min(1, "Entrypoint is required")
  .max(256)
  .refine(isSafeRelativeEntrypoint, {
    message: "Entrypoint must be a clean relative path without '..' or drive prefixes",
  });

export const SafeNativeArgSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((arg) => !SHELL_METACHARS_REGEX.test(arg), {
    message: "CLI argument contains disallowed shell metacharacters",
  });

export const NativeLaunchConfigSchema = z
  .object({
    runtime: NativeRuntimeSchema,
    archiveType: NativeArchiveTypeSchema.default("zip"),
    downloadUrl: SafeNativeDownloadUrlSchema,
    sha256: NATIVE_SHA256_SCHEMA,
    entrypoint: SafeNativeEntrypointSchema,
    args: z.array(SafeNativeArgSchema).max(16).optional(),
    minPythonVersion: z
      .string()
      .trim()
      .regex(/^\d+\.\d+(?:\.\d+)?$/, "Expected semver major.minor version")
      .optional(),
    versionTag: z.string().trim().min(1).max(64),
  })
  .superRefine((val, ctx) => {
    const lowerEntry = val.entrypoint.toLowerCase();
    if (val.runtime === "PYTHON") {
      if (!lowerEntry.endsWith(".py")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["entrypoint"],
          message: "PYTHON runtime entrypoint must end with .py",
        });
      }
    } else if (FORBIDDEN_SCRIPT_EXTENSIONS.some((ext) => lowerEntry.endsWith(ext))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["entrypoint"],
        message: `Native runtime ${val.runtime} forbids shell/script entrypoints`,
      });
    }
  });
export type NativeLaunchConfig = z.infer<typeof NativeLaunchConfigSchema>;

export const NativeInstallReceiptSchema = z.object({
  slug: NATIVE_SLUG_SCHEMA,
  assetId: z.string().min(1).nullable().optional(),
  version: z.string().min(1).max(64),
  runtime: NativeRuntimeSchema,
  archiveType: NativeArchiveTypeSchema,
  sha256: NATIVE_SHA256_SCHEMA,
  entrypoint: SafeNativeEntrypointSchema,
  entrypointSha256: NATIVE_SHA256_SCHEMA,
  args: z.array(SafeNativeArgSchema).default([]),
  installedAt: z.string().min(1),
});
export type NativeInstallReceipt = z.infer<typeof NativeInstallReceiptSchema>;

export const DesktopStatusSchema = z.object({
  appVersion: z.string(),
  webBaseUrl: z.string(),
  apiBaseUrl: z.string(),
  installRoot: z.string(),
  authenticated: z.boolean(),
  activeSessionCount: z.number().int().nonnegative(),
  installedCount: z.number().int().nonnegative(),
  platformOnline: z.boolean(),
});
export type DesktopStatus = z.infer<typeof DesktopStatusSchema>;

export const NativeManifestTrustTierSchema = z.enum([
  "TRUSTED_OFFICIAL",
  "COMMUNITY_VERIFIED",
  "UNVERIFIED_WARNING",
]);
export type NativeManifestTrustTier = z.infer<typeof NativeManifestTrustTierSchema>;

export const ForkPlayNativeManifestV1Schema = z.object({
  v: z.literal(1),
  projectSlug: NATIVE_SLUG_SCHEMA,
  assetId: z.string().uuid(),
  versionTag: z.string().trim().min(1).max(64),
  kind: z.literal("BUILD_BINARY"),
  runtime: NativeRuntimeSchema,
  archiveType: NativeArchiveTypeSchema,
  entrypoint: SafeNativeEntrypointSchema,
  args: z.array(SafeNativeArgSchema).max(16),
  sha256: NATIVE_SHA256_SCHEMA,
  downloadUrl: SafeNativeDownloadUrlSchema,
  trustTier: NativeManifestTrustTierSchema,
});
export type ForkPlayNativeManifestV1 = z.infer<typeof ForkPlayNativeManifestV1Schema>;

export function serializeCanonicalNativeManifestV1(manifest: ForkPlayNativeManifestV1): string {
  const parsed = ForkPlayNativeManifestV1Schema.parse(manifest);
  return JSON.stringify({
    v: parsed.v,
    projectSlug: parsed.projectSlug,
    assetId: parsed.assetId,
    versionTag: parsed.versionTag,
    kind: parsed.kind,
    runtime: parsed.runtime,
    archiveType: parsed.archiveType,
    entrypoint: parsed.entrypoint,
    args: parsed.args,
    sha256: parsed.sha256.toLowerCase(),
    downloadUrl: parsed.downloadUrl,
    trustTier: parsed.trustTier,
  });
}

export const DesktopActiveSessionSchema = z.object({
  slug: NATIVE_SLUG_SCHEMA,
  runtime: NativeRuntimeSchema,
  pid: z.number().int().nonnegative().nullable(),
  sessionId: z.string().nullable(),
  startedAt: z.string(),
  elapsedSeconds: z.number().int().nonnegative(),
  heartbeatsSent: z.number().int().nonnegative(),
  verifiedPlaytimeSeconds: z.number().int().nonnegative(),
});
export type DesktopActiveSession = z.infer<typeof DesktopActiveSessionSchema>;
