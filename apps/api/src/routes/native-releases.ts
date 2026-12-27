import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt } from "drizzle-orm";
import { ApiErrorCode } from "@forkplay/shared";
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

    return {
      projectSlug: project.slug,
      projectTitle: project.title,
      discoveryStatus: project.discoveryStatus,
      gatedLocked,
      nativeLaunch,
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
