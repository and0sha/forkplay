import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  ForkPlayNativeManifestV1Schema,
  NativeArchiveTypeSchema,
  NativeManifestTrustTierSchema,
  NativeRuntimeSchema,
  SafeNativeArgSchema,
  SafeNativeEntrypointSchema,
  serializeCanonicalNativeManifestV1,
  type ForkPlayNativeManifestV1,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  db,
  projectTiers,
  releaseAssets,
  subscriptions,
  type projects,
  type users,
} from "../db/index.js";
import { optionalAuth } from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const FORBIDDEN_NATIVE_SCRIPT_EXTENSIONS = [".bat", ".cmd", ".ps1", ".vbs", ".sh", ".js", ".hta"];

export function loadManifestSigningPrivateKey(): KeyObject {
  const raw = env.MANIFEST_SIGNING_PRIVATE_KEY.trim();
  if (!raw) {
    if (env.NODE_ENV === "production") {
      throw new AppError(
        500,
        ApiErrorCode.NOT_CONFIGURED,
        "MANIFEST_SIGNING_PRIVATE_KEY must be configured in production",
      );
    }
    const devSeed = createHash("sha256").update("forkplay-dev-manifest-signing-v1").digest();
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, devSeed]),
      format: "der",
      type: "pkcs8",
    });
  }

  if (raw.includes("-----BEGIN")) {
    return createPrivateKey(raw);
  }
  if (/^[a-fA-F0-9]{64}$/.test(raw)) {
    const seed = Buffer.from(raw, "hex");
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
  }

  const decoded = Buffer.from(raw, "base64");
  if (decoded.length === 32) {
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, decoded]),
      format: "der",
      type: "pkcs8",
    });
  }
  if (decoded.length >= 48) {
    return createPrivateKey({
      key: decoded,
      format: "der",
      type: "pkcs8",
    });
  }

  throw new AppError(
    500,
    ApiErrorCode.INTERNAL_ERROR,
    "Invalid MANIFEST_SIGNING_PRIVATE_KEY format",
  );
}

export function signCanonicalNativeManifest(manifest: ForkPlayNativeManifestV1): {
  manifestPayload: string;
  manifestSignature: string;
} {
  const manifestPayload = serializeCanonicalNativeManifestV1(manifest);
  const privateKey = loadManifestSigningPrivateKey();
  const manifestSignature = sign(null, Buffer.from(manifestPayload, "utf8"), privateKey).toString(
    "base64",
  );
  return { manifestPayload, manifestSignature };
}

export function trySignNativeReleaseManifest(params: {
  projectSlug: string;
  assetId: string;
  versionTag: string;
  kind: string;
  sha256: string | null | undefined;
  downloadUrl: string;
  trustTier: string;
  nativeLaunch: unknown;
}): { manifestPayload: string | null; manifestSignature: string | null } {
  if (params.kind !== "BUILD_BINARY" || params.trustTier === "BLOCKED") {
    return { manifestPayload: null, manifestSignature: null };
  }
  if (!params.nativeLaunch || typeof params.nativeLaunch !== "object") {
    return { manifestPayload: null, manifestSignature: null };
  }

  const nl = params.nativeLaunch as Record<string, unknown>;
  const runtimeParsed = NativeRuntimeSchema.safeParse(nl.runtime);
  const archiveParsed = NativeArchiveTypeSchema.safeParse(nl.archiveType ?? "zip");
  const entrypointParsed = SafeNativeEntrypointSchema.safeParse(nl.entrypoint);
  const argsParsed = z
    .array(SafeNativeArgSchema)
    .max(16)
    .safeParse(nl.args ?? []);
  const trustParsed = NativeManifestTrustTierSchema.safeParse(params.trustTier);

  if (
    !runtimeParsed.success ||
    !archiveParsed.success ||
    !entrypointParsed.success ||
    !argsParsed.success ||
    !trustParsed.success
  ) {
    return { manifestPayload: null, manifestSignature: null };
  }

  const lowerEntry = entrypointParsed.data.toLowerCase();
  if (runtimeParsed.data === "PYTHON") {
    if (!lowerEntry.endsWith(".py")) {
      return { manifestPayload: null, manifestSignature: null };
    }
  } else if (FORBIDDEN_NATIVE_SCRIPT_EXTENSIONS.some((ext) => lowerEntry.endsWith(ext))) {
    return { manifestPayload: null, manifestSignature: null };
  }

  const manifestParsed = ForkPlayNativeManifestV1Schema.safeParse({
    v: 1,
    projectSlug: params.projectSlug,
    assetId: params.assetId,
    versionTag: params.versionTag,
    kind: "BUILD_BINARY",
    runtime: runtimeParsed.data,
    archiveType: archiveParsed.data,
    entrypoint: entrypointParsed.data,
    args: argsParsed.data,
    sha256: (params.sha256 ?? "").trim().toLowerCase(),
    downloadUrl: params.downloadUrl,
    trustTier: trustParsed.data,
  });

  if (!manifestParsed.success) {
    return { manifestPayload: null, manifestSignature: null };
  }

  return signCanonicalNativeManifest(manifestParsed.data);
}

const NATIVE_BUNDLE_FILENAMES: Record<string, string> = {
  "eyes-of-a-squirrel": "eyes-of-a-squirrel-native/eyes-of-a-squirrel-native-v0.9.0.zip",
};

function assertNativeProjectAccessible(
  project: typeof projects.$inferSelect,
  caller: typeof users.$inferSelect | null,
): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Native release blocked: project is ${project.discoveryStatus}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      "Native release blocked: project is under provenance review",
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

async function resolveNativeBundleBytes(
  slug: string,
): Promise<{ buffer: Buffer; filename: string; sha256: string } | null> {
  const relPath = NATIVE_BUNDLE_FILENAMES[slug];
  if (!relPath) return null;

  const candidateRoots = [
    path.resolve(process.cwd(), "assets"),
    path.resolve(process.cwd(), "apps/api/assets"),
    path.resolve(process.cwd(), "../api/assets"),
  ];

  for (const root of candidateRoots) {
    const full = path.resolve(root, relPath);
    if (full !== root && !full.startsWith(root + path.sep)) continue;
    try {
      const buffer = await readFile(full);
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      return {
        buffer,
        filename: path.basename(full),
        sha256,
      };
    } catch {
      // try next candidate root
    }
  }
  return null;
}

export async function nativeReleasesRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/native-manifest", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertNativeProjectAccessible(project, caller);

    const expectedBundleUrl = `/api/projects/${project.slug}/native-bundle`;
    const assets = await db
      .select()
      .from(releaseAssets)
      .where(and(eq(releaseAssets.projectId, project.id), eq(releaseAssets.kind, "BUILD_BINARY")))
      .orderBy(desc(releaseAssets.createdAt));

    const matchingAsset =
      assets.find((a) => a.url === expectedBundleUrl && a.trustTier !== "BLOCKED") ??
      assets.find((a) => a.trustTier !== "BLOCKED") ??
      null;

    const rawNativeLaunch = project.forkplayJson?.nativeLaunch ?? null;
    const isAssetGated = Boolean(matchingAsset?.isGated && matchingAsset.unlockStatus === "GATED");

    let gatedLocked = false;
    if (isAssetGated) {
      const isCreatorOrMod = Boolean(
        caller && (caller.id === project.creatorId || caller.isModerator),
      );
      let authorized = isCreatorOrMod;

      if (!authorized && caller) {
        const now = new Date();
        const [activeSub] = await db
          .select({ grantsGatedBuilds: projectTiers.grantsGatedBuilds })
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
        authorized = Boolean(activeSub?.grantsGatedBuilds);
      }

      if (!authorized) {
        gatedLocked = true;
      }
    }

    const nativeLaunch = rawNativeLaunch
      ? gatedLocked
        ? { ...rawNativeLaunch, downloadUrl: null }
        : rawNativeLaunch
      : null;

    const signedManifest =
      !gatedLocked && matchingAsset && rawNativeLaunch
        ? trySignNativeReleaseManifest({
            projectSlug: project.slug,
            assetId: matchingAsset.id,
            versionTag: matchingAsset.versionTag,
            kind: matchingAsset.kind,
            sha256: matchingAsset.sha256 ?? rawNativeLaunch.sha256,
            downloadUrl: matchingAsset.url,
            trustTier: matchingAsset.trustTier,
            nativeLaunch: rawNativeLaunch,
          })
        : { manifestPayload: null, manifestSignature: null };

    return {
      projectSlug: project.slug,
      projectTitle: project.title,
      discoveryStatus: project.discoveryStatus,
      gatedLocked,
      nativeLaunch,
      manifestPayload: signedManifest.manifestPayload,
      manifestSignature: signedManifest.manifestSignature,
      releaseAsset: matchingAsset
        ? {
            id: matchingAsset.id,
            versionTag: matchingAsset.versionTag,
            title: matchingAsset.title,
            kind: matchingAsset.kind,
            url: gatedLocked ? null : matchingAsset.url,
            sha256: matchingAsset.sha256,
            sizeBytes: matchingAsset.sizeBytes,
            trustTier: matchingAsset.trustTier,
            isGated: matchingAsset.isGated,
            unlockStatus: matchingAsset.unlockStatus,
          }
        : null,
    };
  });

  app.get("/api/projects/:slug/native-bundle", async (request, reply) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertNativeProjectAccessible(project, caller);

    const expectedBundleUrl = `/api/projects/${project.slug}/native-bundle`;
    const [asset] = await db
      .select()
      .from(releaseAssets)
      .where(and(eq(releaseAssets.projectId, project.id), eq(releaseAssets.url, expectedBundleUrl)))
      .limit(1);

    if (asset?.trustTier === "BLOCKED") {
      throw new AppError(403, ApiErrorCode.UNSAFE_LINK, "Native release bundle is blocked");
    }

    if (asset?.isGated && asset.unlockStatus === "GATED") {
      if (!caller) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Active patron subscription required for this gated native bundle",
        );
      }
      const isCreatorOrMod = caller.id === project.creatorId || caller.isModerator;
      if (!isCreatorOrMod) {
        const now = new Date();
        const [activeSub] = await db
          .select({ grantsGatedBuilds: projectTiers.grantsGatedBuilds })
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
        if (!activeSub || !activeSub.grantsGatedBuilds) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Active patron tier with gated builds required",
          );
        }
      }
    }

    const bundle = await resolveNativeBundleBytes(project.slug);
    if (!bundle) {
      throw new AppError(
        404,
        ApiErrorCode.NOT_FOUND,
        `No native bundle available for "${project.slug}"`,
      );
    }

    if (asset?.sha256 && asset.sha256.toLowerCase() !== bundle.sha256.toLowerCase()) {
      throw new AppError(
        500,
        ApiErrorCode.INTERNAL_ERROR,
        "Native bundle SHA-256 mismatch with release asset metadata",
      );
    }

    const isGatedBundle = Boolean(asset?.isGated && asset.unlockStatus === "GATED");
    reply.header("Content-Type", "application/zip");
    reply.header("Content-Disposition", `attachment; filename="${bundle.filename}"`);
    reply.header("X-ForkPlay-Sha256", bundle.sha256);
    reply.header(
      "Cache-Control",
      project.discoveryStatus === "PUBLIC" && !isGatedBundle
        ? "public, max-age=60"
        : "private, no-store",
    );
    return reply.send(bundle.buffer);
  });
}
