import type { FastifyInstance, FastifyRequest } from "fastify";
import { eq } from "drizzle-orm";
import {
  ApiErrorCode,
  type SandboxBuildInfo,
  type SandboxRuntimeType,
  UpsertSandboxBuildRequestSchema,
} from "@forkplay/shared";
import { db, projectSandboxBuilds, uploadedAssets, users, type projects } from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  buildSandboxCspHeader,
  createSandboxPreviewToken,
  extractZipEntriesSafeAsync,
  getBuiltinShowcaseSandboxBuild,
  getCachedSandboxZipEntries,
  injectForkPlayBridge,
  normalizeSandboxAssetPath,
  readSandboxBundleBuffer,
  resolveSandboxAssetContentType,
  verifySandboxPreviewToken,
} from "../services/sandbox-builds.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

function assertSandboxProjectAccessible(
  project: typeof projects.$inferSelect,
  caller: typeof users.$inferSelect | null,
): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Sandbox blocked: project is ${project.discoveryStatus}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      "Sandbox blocked: project is under provenance review",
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

async function assertSandboxServeAccessible(
  project: typeof projects.$inferSelect,
  request: FastifyRequest,
): Promise<string | undefined> {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Sandbox blocked: project is ${project.discoveryStatus}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      "Sandbox blocked: project is under provenance review",
    );
  }
  if (project.discoveryStatus === "PUBLIC") {
    return undefined;
  }

  // Non-PUBLIC sandbox serving NEVER honors ambient forkplay_session cookies;
  // it requires a short-lived project/slug-scoped previewToken issued via authenticated API.
  const rawToken = (request.query as { previewToken?: unknown } | undefined)?.previewToken;
  const previewToken = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!previewToken) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${project.slug}" not found`);
  }

  const verified = verifySandboxPreviewToken(previewToken, project.id, project.slug);
  if (!verified) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${project.slug}" not found`);
  }

  const [tokenOwner] = await db
    .select({ id: users.id, isModerator: users.isModerator })
    .from(users)
    .where(eq(users.id, verified.sub))
    .limit(1);

  if (!tokenOwner || (tokenOwner.id !== project.creatorId && !tokenOwner.isModerator)) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${project.slug}" not found`);
  }

  return previewToken;
}

function resolveRequestOrigin(request: FastifyRequest): string | undefined {
  const host = request.headers.host;
  if (!host) return undefined;
  const proto = request.protocol === "https" ? "https" : "http";
  return `${proto}://${host}`;
}

interface ResolvedSandboxBuild {
  id: string;
  projectId: string;
  runtimeType: SandboxRuntimeType;
  entryFile: string;
  bundleStorageKey: string | null;
  inlineHtml: string | null;
  filesJson: Record<string, string>;
  allowPointerLock: boolean;
  allowAudio: boolean;
  sdkVersion: string;
  updatedAt: Date;
}

async function resolveSandboxBuildForProject(
  project: typeof projects.$inferSelect,
): Promise<ResolvedSandboxBuild | null> {
  const [row] = await db
    .select()
    .from(projectSandboxBuilds)
    .where(eq(projectSandboxBuilds.projectId, project.id))
    .limit(1);

  if (row) {
    return {
      id: row.id,
      projectId: row.projectId,
      runtimeType: row.runtimeType,
      entryFile: row.entryFile,
      bundleStorageKey: row.bundleStorageKey,
      inlineHtml: row.inlineHtml,
      filesJson: row.filesJson ?? {},
      allowPointerLock: row.allowPointerLock,
      allowAudio: row.allowAudio,
      sdkVersion: row.sdkVersion,
      updatedAt: row.updatedAt,
    };
  }

  if (project.discoveryStatus === "PUBLIC") {
    const builtin = getBuiltinShowcaseSandboxBuild(project.slug);
    if (builtin) {
      return {
        id: project.id,
        projectId: project.id,
        runtimeType: builtin.runtimeType,
        entryFile: builtin.entryFile,
        bundleStorageKey: null,
        inlineHtml: builtin.inlineHtml,
        filesJson: builtin.filesJson,
        allowPointerLock: builtin.allowPointerLock,
        allowAudio: builtin.allowAudio,
        sdkVersion: builtin.sdkVersion,
        updatedAt: project.updatedAt,
      };
    }
  }

  return null;
}

function toSandboxBuildInfo(
  slug: string,
  build: ResolvedSandboxBuild,
  previewToken?: string,
): SandboxBuildInfo {
  const baseLaunchUrl = `/api/sandbox/${encodeURIComponent(slug)}/index.html`;
  return {
    id: build.id,
    projectId: build.projectId,
    projectSlug: slug,
    runtimeType: build.runtimeType,
    entryFile: build.entryFile,
    launchUrl: previewToken
      ? `${baseLaunchUrl}?previewToken=${encodeURIComponent(previewToken)}`
      : baseLaunchUrl,
    cspMode: build.runtimeType === "PYTHON_PYODIDE" ? "pyodide-wasm" : "strict-opaque",
    sdkVersion: build.sdkVersion,
    allowPointerLock: build.allowPointerLock,
    allowAudio: build.allowAudio,
    updatedAt: build.updatedAt.toISOString(),
  };
}

export async function sandboxRoutes(app: FastifyInstance): Promise<void> {
  // Scoped plugin for /api/sandbox/:slug/* so onSend runs AFTER @fastify/helmet
  // and ensures X-Frame-Options/Set-Cookie are removed, Vary: Origin is set, and CORP: cross-origin is preserved.
  await app.register(async (sandboxScope) => {
    sandboxScope.addHook("onSend", async (_request, reply, payload) => {
      reply.removeHeader("X-Frame-Options");
      reply.removeHeader("x-frame-options");
      reply.removeHeader("Set-Cookie");
      reply.removeHeader("set-cookie");
      reply.header("Cross-Origin-Resource-Policy", "cross-origin");
      reply.header("X-Content-Type-Options", "nosniff");
      const existingVary = reply.getHeader("vary");
      if (typeof existingVary === "string" && existingVary.trim().length > 0) {
        if (!existingVary.toLowerCase().includes("origin")) {
          reply.header("Vary", `${existingVary}, Origin`);
        }
      } else {
        reply.header("Vary", "Origin");
      }
      return payload;
    });

    sandboxScope.get("/api/sandbox/:slug/index.html", async (request, reply) => {
      const { slug } = request.params as { slug: string };
      const project = await getProjectBySlugOrThrow(slug);
      const previewToken = await assertSandboxServeAccessible(project, request);

      const build = await resolveSandboxBuildForProject(project);
      if (!build) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Playable sandbox build not found");
      }

      const entryKey = normalizeSandboxAssetPath(build.entryFile || "index.html", {
        decodeUri: false,
      });
      let rawHtml: string | null = build.inlineHtml ?? null;

      if (!rawHtml && build.filesJson && typeof build.filesJson[entryKey] === "string") {
        rawHtml = build.filesJson[entryKey] ?? null;
      }

      if (!rawHtml && build.bundleStorageKey) {
        const entries = await getCachedSandboxZipEntries({
          projectId: build.projectId,
          updatedAt: build.updatedAt,
          bundleStorageKey: build.bundleStorageKey,
        });
        if (entries) {
          const entryBuf = entries.get(entryKey) ?? entries.get("index.html");
          if (entryBuf) {
            rawHtml = entryBuf.toString("utf8");
          }
        }
      }

      if (!rawHtml) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Sandbox entry HTML not found");
      }

      const htmlWithBridge = injectForkPlayBridge(
        rawHtml,
        project.slug,
        build.sdkVersion,
        previewToken,
      );
      const csp = buildSandboxCspHeader({
        slug: project.slug,
        runtimeType: build.runtimeType,
        requestOrigin: resolveRequestOrigin(request),
        allowPointerLock: build.allowPointerLock,
      });

      reply.header("Content-Type", "text/html; charset=utf-8");
      reply.header("Cache-Control", "no-store");
      reply.header("Content-Security-Policy", csp);
      return reply.send(htmlWithBridge);
    });

    sandboxScope.get("/api/sandbox/:slug/assets/*", async (request, reply) => {
      const params = request.params as { slug: string; "*": string };
      const project = await getProjectBySlugOrThrow(params.slug);
      await assertSandboxServeAccessible(project, request);

      const assetPath = normalizeSandboxAssetPath(params["*"] ?? "");

      const build = await resolveSandboxBuildForProject(project);
      if (!build) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Playable sandbox build not found");
      }

      let assetPayload: string | Buffer | null = null;
      if (build.filesJson && Object.prototype.hasOwnProperty.call(build.filesJson, assetPath)) {
        assetPayload = build.filesJson[assetPath] ?? null;
      }

      if (assetPayload === null && build.bundleStorageKey) {
        const entries = await getCachedSandboxZipEntries({
          projectId: build.projectId,
          updatedAt: build.updatedAt,
          bundleStorageKey: build.bundleStorageKey,
        });
        if (entries) {
          assetPayload = entries.get(assetPath) ?? null;
        }
      }

      if (assetPayload === null) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, `Sandbox asset "${assetPath}" not found`);
      }

      const csp = buildSandboxCspHeader({
        slug: project.slug,
        runtimeType: build.runtimeType,
        requestOrigin: resolveRequestOrigin(request),
        allowPointerLock: build.allowPointerLock,
      });

      reply.header("Content-Type", resolveSandboxAssetContentType(assetPath));
      reply.header("Cache-Control", "no-store");
      reply.header("Content-Security-Policy", csp);
      return reply.send(assetPayload);
    });
  });

  app.get("/api/projects/:slug/sandbox", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertSandboxProjectAccessible(project, caller);

    const build = await resolveSandboxBuildForProject(project);
    const previewToken =
      build && project.discoveryStatus !== "PUBLIC" && caller
        ? createSandboxPreviewToken({
            projectId: project.id,
            slug: project.slug,
            userId: caller.id,
          })
        : undefined;
    return {
      sandbox: build ? toSandboxBuildInfo(project.slug, build, previewToken) : null,
    };
  });

  app.put("/api/projects/:slug/sandbox", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can update sandbox builds",
      );
    }

    const body = UpsertSandboxBuildRequestSchema.parse(request.body);
    const entryFile = normalizeSandboxAssetPath(body.entryFile, { decodeUri: false });

    const normalizedFilesJson: Record<string, string> = {};
    for (const [rawKey, content] of Object.entries(body.filesJson ?? {})) {
      const cleanKey = normalizeSandboxAssetPath(rawKey, { decodeUri: false });
      normalizedFilesJson[cleanKey] = content;
    }

    let bundleStorageKey: string | null = body.bundleStorageKey ?? null;
    if (bundleStorageKey) {
      bundleStorageKey = normalizeSandboxAssetPath(bundleStorageKey, { decodeUri: false });

      const [asset] = await db
        .select()
        .from(uploadedAssets)
        .where(eq(uploadedAssets.storageKey, bundleStorageKey))
        .limit(1);

      if (!asset) {
        throw new AppError(
          404,
          ApiErrorCode.NOT_FOUND,
          "Uploaded sandbox bundle storageKey not found",
        );
      }

      if (asset.uploaderId !== user.id && !user.isModerator) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "You do not own the referenced sandbox bundle asset",
        );
      }

      if (asset.projectId && asset.projectId !== project.id) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Referenced sandbox bundle belongs to a different project",
        );
      }

      if (asset.scanStatus !== "CLEAN") {
        throw new AppError(
          422,
          ApiErrorCode.UNSAFE_LINK,
          `Sandbox bundle failed malware scan (status: ${asset.scanStatus})`,
        );
      }

      const zipBuf = await readSandboxBundleBuffer(bundleStorageKey);
      if (!zipBuf) {
        throw new AppError(
          404,
          ApiErrorCode.NOT_FOUND,
          "Sandbox bundle bytes could not be read from storage",
        );
      }
      const entries = await extractZipEntriesSafeAsync(zipBuf);
      if (!entries.has(entryFile) && !entries.has("index.html") && !body.inlineHtml) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Sandbox bundle ZIP must contain "${entryFile}" or "index.html"`,
        );
      }
    }

    const now = new Date();
    const [upserted] = await db
      .insert(projectSandboxBuilds)
      .values({
        projectId: project.id,
        runtimeType: body.runtimeType,
        entryFile,
        bundleStorageKey,
        inlineHtml: body.inlineHtml ?? null,
        filesJson: normalizedFilesJson,
        allowPointerLock: body.allowPointerLock,
        allowAudio: body.allowAudio,
        sdkVersion: body.sdkVersion,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: projectSandboxBuilds.projectId,
        set: {
          runtimeType: body.runtimeType,
          entryFile,
          bundleStorageKey,
          inlineHtml: body.inlineHtml ?? null,
          filesJson: normalizedFilesJson,
          allowPointerLock: body.allowPointerLock,
          allowAudio: body.allowAudio,
          sdkVersion: body.sdkVersion,
          updatedAt: now,
        },
      })
      .returning();

    if (!upserted) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to save sandbox build");
    }

    const previewToken =
      project.discoveryStatus !== "PUBLIC"
        ? createSandboxPreviewToken({
            projectId: project.id,
            slug: project.slug,
            userId: user.id,
          })
        : undefined;

    return {
      sandbox: toSandboxBuildInfo(
        project.slug,
        {
          ...upserted,
          filesJson: upserted.filesJson ?? {},
        },
        previewToken,
      ),
    };
  });
}
