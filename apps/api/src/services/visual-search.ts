import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { and, asc, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import {
  ApiErrorCode,
  type DiscoveryProjectCard,
  type VisualSearchResponse,
  type VisualSearchResult,
} from "@forkplay/shared";
import {
  computeVisualEmbeddingFromBytes,
  ssrfSafeFetch,
  VISUAL_EMBEDDING_DIM,
  VISUAL_EMBEDDING_MODEL,
  visualCosineSimilarity,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  db,
  projectEmbeddings,
  projectMedia,
  projects,
  projectTiers,
  projectVisualEmbeddings,
  releaseAssets,
  sql as pgSql,
  subscriptions,
  uploadedAssets,
  users,
  type DbExecutor,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";
import { loadProjectCardMetaMap } from "../routes/helpers.js";
import {
  cosineSimilarityVectors,
  embedCrossModalTextGemini,
  embedCrossModalTextNeural,
  embedImageGemini,
  embedImageNeural,
  l2NormalizeVector,
  resolveGeminiApiKey,
  validateSvgSafety,
} from "./neural-embeddings.js";
import { getStorageAdapter, normalizeStorageKey } from "./storage/adapter.js";

export const MAX_VISUAL_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_REMOTE_IMAGE_BYTES = MAX_VISUAL_IMAGE_BYTES;
const MAX_DATA_URL_BYTES = 4 * 1024 * 1024;
const BACKFILL_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_BACKFILL_COOLDOWN_ENTRIES = 500;
const NEGATIVE_PGVECTOR_CACHE_TTL_MS = 60_000;
const failedBackfillCooldown = new Map<string, number>();

let cachedPgvectorResult: { supported: boolean; expiresAt: number } | null = null;
let inflightPgvectorCheck: Promise<boolean> | null = null;

export function resetPgvectorSupportCache(): void {
  cachedPgvectorResult = null;
  inflightPgvectorCheck = null;
}

export async function hasPgvectorSupport(): Promise<boolean> {
  const now = Date.now();
  if (
    cachedPgvectorResult &&
    (cachedPgvectorResult.supported || now < cachedPgvectorResult.expiresAt)
  ) {
    return cachedPgvectorResult.supported;
  }

  if (!inflightPgvectorCheck) {
    inflightPgvectorCheck = (async () => {
      try {
        const rows = await pgSql<Array<{ ext_ok: boolean; col_ok: boolean }>>`
          SELECT
            EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS ext_ok,
            EXISTS (
              SELECT 1
              FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name = 'project_visual_embeddings'
                AND column_name IN ('embedding_pgvec', 'clip_pgvec_768', 'clip_pgvec_512')
            ) AS col_ok
        `;
        const ok = Boolean(rows[0]?.ext_ok && rows[0]?.col_ok);
        cachedPgvectorResult = {
          supported: ok,
          expiresAt: ok ? Number.POSITIVE_INFINITY : Date.now() + NEGATIVE_PGVECTOR_CACHE_TTL_MS,
        };
        return ok;
      } catch {
        cachedPgvectorResult = {
          supported: false,
          expiresAt: Date.now() + NEGATIVE_PGVECTOR_CACHE_TTL_MS,
        };
        return false;
      } finally {
        inflightPgvectorCheck = null;
      }
    })();
  }

  return inflightPgvectorCheck;
}

function findWebPublicRoots(): string[] {
  const candidates = [
    path.resolve(process.cwd(), "../../apps/web/public"),
    path.resolve(process.cwd(), "apps/web/public"),
    path.resolve(import.meta.dirname, "../../../../apps/web/public"),
  ];
  return Array.from(new Set(candidates)).filter((dir) => existsSync(dir));
}

function inferMimeFromFilename(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function isSvgAsset(url: string, mimeType?: string | null): boolean {
  return (
    Boolean(mimeType?.toLowerCase().includes("svg")) || url.trim().toLowerCase().endsWith(".svg")
  );
}

function parseImageDataUrl(dataUrl: string): { bytes: Buffer; mimeType: string } {
  const match = dataUrl.trim().match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match || !match[1] || !match[2]) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "imageDataUrl must be a valid base64-encoded image data URL",
    );
  }
  const mimeType = match[1].toLowerCase();
  const bytes = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (bytes.length === 0 || bytes.length > MAX_DATA_URL_BYTES) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Image data URL must decode to 1..${MAX_DATA_URL_BYTES} bytes`,
    );
  }
  return { bytes, mimeType };
}

export async function resolveImageBytes(input: {
  imageDataUrl?: string;
  imageUrl?: string;
  imageBytes?: Buffer;
  imageMimeType?: string;
  caller?: typeof users.$inferSelect | null;
}): Promise<{ bytes: Buffer; mimeType: string }> {
  if (input.imageBytes && input.imageBytes.length > 0) {
    if (input.imageBytes.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Uploaded image exceeds 10 MB cap");
    }
    return {
      bytes: input.imageBytes,
      mimeType: input.imageMimeType || "image/png",
    };
  }

  if (input.imageDataUrl) {
    return parseImageDataUrl(input.imageDataUrl);
  }

  if (!input.imageUrl) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Either imageDataUrl, imageUrl, or multipart image file is required",
    );
  }

  const trimmedUrl = input.imageUrl.trim();

  // 1. Platform uploaded file (/api/uploads/files/<key>) -> fail-closed & bounded read
  if (trimmedUrl.startsWith("/api/uploads/files/")) {
    const rawKey = trimmedUrl.slice("/api/uploads/files/".length);
    const safeKey = normalizeStorageKey(rawKey);
    const [assetRow] = await db
      .select({
        projectId: uploadedAssets.projectId,
        uploaderId: uploadedAssets.uploaderId,
        publicUrl: uploadedAssets.publicUrl,
        scanStatus: uploadedAssets.scanStatus,
        mimeType: uploadedAssets.mimeType,
        sizeBytes: uploadedAssets.sizeBytes,
        scanDetailJson: uploadedAssets.scanDetailJson,
      })
      .from(uploadedAssets)
      .where(eq(uploadedAssets.storageKey, safeKey))
      .limit(1);

    if (!assetRow || assetRow.scanStatus !== "CLEAN") {
      throw new AppError(
        403,
        ApiErrorCode.UNSAFE_LINK,
        "Unscanned, missing, or blocked upload cannot be searched",
      );
    }

    const baseMime = (assetRow.mimeType || "").split(";")[0]!.trim().toLowerCase();
    const detail = (assetRow.scanDetailJson ?? {}) as { purpose?: string };
    const strippedKey = safeKey.replace(/^(?:quarantine|clean)\//, "");
    const hasImageKeyPrefix =
      strippedKey.startsWith("cover_image/") || strippedKey.startsWith("media_screenshot/");
    if (
      !baseMime.startsWith("image/") ||
      (detail.purpose !== undefined &&
        detail.purpose !== "COVER_IMAGE" &&
        detail.purpose !== "MEDIA_SCREENSHOT") ||
      !hasImageKeyPrefix
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Uploaded asset is not an image eligible for visual search",
      );
    }

    const fileRouteUrl = `/api/uploads/files/${safeKey}`;
    const candidateUrls =
      assetRow.publicUrl && assetRow.publicUrl !== fileRouteUrl
        ? [fileRouteUrl, assetRow.publicUrl]
        : [fileRouteUrl];

    const linkedReleases = await db
      .select()
      .from(releaseAssets)
      .where(inArray(releaseAssets.url, candidateUrls));

    if (linkedReleases.some((r) => r.trustTier === "BLOCKED")) {
      throw new AppError(403, ApiErrorCode.UNSAFE_LINK, "Release asset is blocked");
    }

    const projectIds = Array.from(
      new Set(
        [assetRow.projectId, ...linkedReleases.map((r) => r.projectId)].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    );
    const linkedProjects =
      projectIds.length > 0
        ? await db.select().from(projects).where(inArray(projects.id, projectIds))
        : [];
    const projectById = new Map(linkedProjects.map((p) => [p.id, p]));
    const caller = input.caller ?? null;

    for (const proj of linkedProjects) {
      if (proj.discoveryStatus === "FROZEN" || proj.discoveryStatus === "BANNED") {
        throw new AppError(
          403,
          ApiErrorCode.PROJECT_FROZEN,
          `Upload access blocked: project is ${proj.discoveryStatus}`,
        );
      }
      if (proj.discoveryStatus === "SUSPECTED_PARASITE") {
        throw new AppError(
          403,
          ApiErrorCode.PARASITE_DETECTED,
          "Upload access blocked: project is under provenance review",
        );
      }
      if (proj.discoveryStatus !== "PUBLIC") {
        const isCreatorOrMod = Boolean(
          caller && (caller.id === proj.creatorId || caller.isModerator),
        );
        if (!isCreatorOrMod) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Access to non-public project upload is restricted to the creator or moderator",
          );
        }
      }
    }

    const gatedReleases = linkedReleases.filter((r) => r.isGated && r.unlockStatus === "GATED");
    if (gatedReleases.length > 0) {
      const now = new Date();
      for (const gatedAsset of gatedReleases) {
        const proj = projectById.get(gatedAsset.projectId);
        const isCreatorOrMod = Boolean(
          caller && proj && (caller.id === proj.creatorId || caller.isModerator),
        );
        if (isCreatorOrMod) continue;

        let patronAuthorized = false;
        if (caller) {
          const [activeSub] = await db
            .select({
              grantsGatedBuilds: projectTiers.grantsGatedBuilds,
              grantsPrivateBranch: projectTiers.grantsPrivateBranch,
            })
            .from(subscriptions)
            .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
            .where(
              and(
                eq(subscriptions.projectId, gatedAsset.projectId),
                eq(subscriptions.subscriberId, caller.id),
                eq(subscriptions.status, "ACTIVE"),
                gt(subscriptions.expiresAt, now),
              ),
            )
            .limit(1);

          if (activeSub) {
            patronAuthorized =
              gatedAsset.kind === "DEV_BRANCH"
                ? activeSub.grantsPrivateBranch
                : activeSub.grantsGatedBuilds;
          }
        }
        if (!patronAuthorized) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            "Active patron subscription is required to search gated release assets",
          );
        }
      }
    }

    if (assetRow.sizeBytes <= 0 || assetRow.sizeBytes > MAX_VISUAL_IMAGE_BYTES) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Uploaded image exceeds 10 MB size limit",
      );
    }

    const storage = getStorageAdapter();
    const obj = await storage.getObjectStream(safeKey);
    if (!obj) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Uploaded image not found");
    }
    if (obj.buffer.length === 0 || obj.buffer.length > MAX_VISUAL_IMAGE_BYTES) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Uploaded image exceeds 10 MB size limit",
      );
    }
    return {
      bytes: obj.buffer,
      mimeType: assetRow.mimeType || obj.contentType,
    };
  }

  // 2. Local static /covers/* or /media/* asset -> canonical containment & 10 MB cap check
  if (trimmedUrl.startsWith("/covers/") || trimmedUrl.startsWith("/media/")) {
    if (trimmedUrl.includes("..") || trimmedUrl.includes("\\") || trimmedUrl.includes("\0")) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid local media path");
    }
    const relPath = trimmedUrl.replace(/^\/+/, "");
    const roots = findWebPublicRoots();
    for (const root of roots) {
      const canonicalRoot = await realpath(root);
      const candidate = path.resolve(canonicalRoot, relPath);
      const prefix = canonicalRoot.endsWith(path.sep)
        ? canonicalRoot
        : `${canonicalRoot}${path.sep}`;
      if (!candidate.startsWith(prefix) || !existsSync(candidate)) {
        continue;
      }
      const canonicalFile = await realpath(candidate);
      if (!canonicalFile.startsWith(prefix)) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Path traversal rejected");
      }
      const fileStat = await stat(canonicalFile);
      if (fileStat.size <= 0 || fileStat.size > MAX_VISUAL_IMAGE_BYTES) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Local media image exceeds 10 MB size limit",
        );
      }
      const bytes = await readFile(canonicalFile);
      if (bytes.length === 0 || bytes.length > MAX_VISUAL_IMAGE_BYTES) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Local media image exceeds 10 MB size limit",
        );
      }
      return {
        bytes,
        mimeType: inferMimeFromFilename(canonicalFile),
      };
    }
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Local media asset not found: ${trimmedUrl}`);
  }

  // 3. External http(s):// URL -> strict ssrfSafeFetch with 10 MB byte cap & 10s timeout
  let response;
  try {
    response = await ssrfSafeFetch(trimmedUrl, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      err instanceof Error ? err.message : "Failed to fetch external image safely",
    );
  }

  if (!response.ok) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `External image fetch returned HTTP ${response.status}`,
    );
  }

  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (contentLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Remote image exceeds 10 MB size limit");
  }

  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  if (reader) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_REMOTE_IMAGE_BYTES) {
          await reader.cancel().catch(() => undefined);
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Remote image stream exceeds 10 MB size limit",
          );
        }
        chunks.push(value);
      }
    }
  } else {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Remote image exceeds 10 MB cap");
    }
    chunks.push(buf);
  }

  const bytes = Buffer.concat(chunks);
  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  return { bytes, mimeType };
}

function toDiscoveryCard(
  project: typeof projects.$inferSelect,
  creator?: typeof users.$inferSelect,
  meta?: { coverMediaUrl: string | null; hasSandbox: boolean },
): DiscoveryProjectCard {
  return {
    id: project.id,
    slug: project.slug,
    title: project.title,
    description: project.description,
    engine: project.engine,
    language: project.language,
    genre: project.genre,
    discoveryStatus: project.discoveryStatus,
    listingBondStatus: project.listingBondStatus,
    discoveryScore: project.discoveryScore,
    verifiedPlaytimeSeconds: project.verifiedPlaytimeSeconds,
    activePatronsCount: project.activePatronsCount,
    totalRaisedUsdc: project.totalRaisedUsdc,
    githubCommits30d: project.githubCommits30d,
    coverMediaUrl: meta?.coverMediaUrl ?? null,
    hasSandbox: Boolean(
      meta?.hasSandbox || (project.forkplayJson as { sandbox?: unknown } | null)?.sandbox,
    ),
    ...(creator
      ? {
          creator: {
            id: creator.id,
            displayName: creator.displayName,
            githubLogin: creator.githubLogin,
            avatarUrl: creator.avatarUrl,
          },
        }
      : {}),
  };
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.replace("#", "").trim();
  if (clean.length !== 6) return null;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
  return [r, g, b];
}

function computeMatchedPalette(
  queryPalette: readonly string[],
  targetPalette: readonly string[],
): string[] {
  if (targetPalette.length === 0) return [];
  if (queryPalette.length === 0) return targetPalette.slice(0, 3);

  const scored = targetPalette.map((targetHex) => {
    const tRgb = parseHexRgb(targetHex);
    if (!tRgb) return { hex: targetHex, dist: 999 };
    let minDist = 999;
    for (const qHex of queryPalette) {
      const qRgb = parseHexRgb(qHex);
      if (!qRgb) continue;
      const dist = Math.hypot(tRgb[0] - qRgb[0], tRgb[1] - qRgb[1], tRgb[2] - qRgb[2]);
      if (dist < minDist) minDist = dist;
    }
    return { hex: targetHex, dist: minDist };
  });

  scored.sort((a, b) => a.dist - b.dist);
  return scored.slice(0, 4).map((s) => s.hex);
}

function buildVisualExplanation(params: {
  similarity: number;
  matchedPalette: readonly string[];
  styleTags: readonly string[];
  pgvectorActive: boolean;
  model: string;
  crossModalFused?: boolean;
}): string {
  const pct = Math.round(params.similarity * 100);
  const parts: string[] = [`${pct}% visual match`];
  if (params.crossModalFused) {
    parts.push("CLIP/SigLIP image+text");
  } else if (params.model !== VISUAL_EMBEDDING_MODEL) {
    parts.push(params.model);
  }
  if (params.matchedPalette.length > 0) {
    parts.push(`Palette ${params.matchedPalette.slice(0, 2).join(", ")}`);
  }
  if (params.styleTags.length > 0) {
    parts.push(`Style: ${params.styleTags.slice(0, 3).join(", ")}`);
  }
  if (params.pgvectorActive) {
    parts.push("pgvector HNSW");
  }
  return parts.join(" · ");
}

function computeQueryTextBoost(
  query: string | undefined,
  project: typeof projects.$inferSelect,
  styleTags: readonly string[],
): number {
  if (!query || !query.trim()) return 0;
  const tokens = query
    .toLowerCase()
    .split(/[^a-zа-яё0-9]+/i)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;

  const haystack = [
    project.title,
    project.slug,
    project.description,
    project.genre ?? "",
    project.engine,
    ...styleTags,
  ]
    .join(" ")
    .toLowerCase();

  let hits = 0;
  for (const tok of tokens) {
    if (haystack.includes(tok)) hits += 1;
  }
  return Math.min(0.12, (hits / tokens.length) * 0.12);
}

/**
 * Raster-first COVER selection:
 * 1. Raster COVER media (.jpg, .png, .webp)
 * 2. Raster SCREENSHOT media
 * 3. Local static /covers/<slug>.{jpg,png,webp}
 * 4. SVG COVER media (rasterized via pure-Python PIL.ImageDraw when neural-local is active)
 * 5. SVG SCREENSHOT media
 */
export async function resolveProjectPrimaryImage(
  executor: DbExecutor,
  project: typeof projects.$inferSelect,
): Promise<{ mediaId: string | null; imageUrl: string | null }> {
  const mediaRows = await executor
    .select()
    .from(projectMedia)
    .where(eq(projectMedia.projectId, project.id))
    .orderBy(asc(projectMedia.sortOrder), asc(projectMedia.createdAt));

  const rasterCover = mediaRows.find((m) => m.kind === "COVER" && !isSvgAsset(m.url, m.mimeType));
  if (rasterCover) {
    return { mediaId: rasterCover.id, imageUrl: rasterCover.url };
  }

  const rasterShot = mediaRows.find(
    (m) => m.kind === "SCREENSHOT" && !isSvgAsset(m.url, m.mimeType),
  );
  if (rasterShot) {
    return { mediaId: rasterShot.id, imageUrl: rasterShot.url };
  }

  const roots = findWebPublicRoots();
  for (const ext of ["jpg", "jpeg", "png", "webp"]) {
    for (const root of roots) {
      const candidate = path.resolve(root, "covers", `${project.slug}.${ext}`);
      if (existsSync(candidate)) {
        return { mediaId: null, imageUrl: `/covers/${project.slug}.${ext}` };
      }
    }
  }

  const anyCover = mediaRows.find((m) => m.kind === "COVER");
  if (anyCover) {
    return { mediaId: anyCover.id, imageUrl: anyCover.url };
  }

  const anyShot = mediaRows.find((m) => m.kind === "SCREENSHOT");
  if (anyShot) {
    return { mediaId: anyShot.id, imageUrl: anyShot.url };
  }

  return { mediaId: null, imageUrl: null };
}

interface ComputedVisualPayload {
  vector: number[];
  model: string;
  dim: number;
  provider: string;
  modality: "IMAGE" | "TEXT" | "MULTIMODAL";
  palette: string[];
  styleTags: string[];
}

async function computeVisualEmbeddingForProvider(
  bytes: Buffer,
  mimeType: string,
): Promise<ComputedVisualPayload> {
  validateSvgSafety(bytes, mimeType);
  const provider = env.VISUAL_EMBEDDING_PROVIDER;

  if (provider === "neural-local") {
    const res = await embedImageNeural(bytes, mimeType);
    return {
      vector: res.vector,
      model: res.model,
      dim: res.dim,
      provider: "neural-local",
      modality: "IMAGE",
      palette: res.palette,
      styleTags: res.styleTags,
    };
  }

  if (provider === "gemini" || provider === "gemini-vision") {
    const res = await embedImageGemini(bytes, mimeType);
    return {
      vector: res.vector,
      model: res.model,
      dim: res.dim,
      provider: "gemini",
      modality: "IMAGE",
      palette: res.palette,
      styleTags: res.styleTags,
    };
  }

  if (provider === "openai-vision") {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      env.EMBEDDING_API_KEY.trim()
        ? "openai-vision visual embeddings are not supported by OpenAI Embeddings API; configure neural-local, gemini, or local-grid"
        : "openai-vision requires EMBEDDING_API_KEY and is not supported for visual image embeddings",
    );
  }

  const local = computeVisualEmbeddingFromBytes(bytes, mimeType);
  return {
    vector: local.vector,
    model: VISUAL_EMBEDDING_MODEL,
    dim: VISUAL_EMBEDDING_DIM,
    provider: "local-grid",
    modality: "IMAGE",
    palette: local.palette,
    styleTags: local.styleTags,
  };
}

async function computeCrossModalTextIfAvailable(
  text: string,
  visualProvider: string,
): Promise<{ vector: number[]; model: string; dim: number } | null> {
  if (visualProvider === "neural-local") {
    const res = await embedCrossModalTextNeural(text);
    return { vector: res.vector, model: res.model, dim: res.dim };
  }
  if (visualProvider === "gemini" || visualProvider === "gemini-vision") {
    const res = await embedCrossModalTextGemini(text);
    return { vector: res.vector, model: res.model, dim: res.dim };
  }
  return null;
}

async function syncVisualPgvectorColumn(
  projectId: string,
  vector: readonly number[],
): Promise<void> {
  if (!(await hasPgvectorSupport())) return;
  const vecLiteral = `[${vector.join(",")}]`;
  const dim = vector.length;
  const vec64 = dim === 64 ? vecLiteral : null;
  const vec512 = dim === 512 ? vecLiteral : null;
  const vec768 = dim === 768 ? vecLiteral : null;

  try {
    await pgSql`
      UPDATE project_visual_embeddings
      SET
        embedding_pgvec = ${vec64}::vector,
        clip_pgvec_512 = ${vec512}::vector,
        clip_pgvec_768 = ${vec768}::vector
      WHERE project_id = ${projectId}::uuid
    `;
  } catch {
    // Non-fatal if column isn't present in an older migration state
  }
}

export async function upsertProjectVisualEmbedding(
  executor: DbExecutor,
  projectId: string,
  override?: {
    mediaId?: string | null;
    imageUrl?: string;
    imageDataUrl?: string;
    bytes?: Buffer;
    mimeType?: string;
    caller?: typeof users.$inferSelect | null;
  },
): Promise<typeof projectVisualEmbeddings.$inferSelect | null> {
  const [project] = await executor
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) return null;

  let mediaId: string | null = override?.mediaId ?? null;
  let bytes: Buffer | null = override?.bytes ?? null;
  let mimeType = override?.mimeType ?? "image/jpeg";

  if (!bytes) {
    if (override?.imageDataUrl || override?.imageUrl) {
      const resolved = await resolveImageBytes({
        imageDataUrl: override.imageDataUrl,
        imageUrl: override.imageUrl,
        caller: override.caller,
      });
      bytes = resolved.bytes;
      mimeType = resolved.mimeType;
    } else {
      const primary = await resolveProjectPrimaryImage(executor, project);
      mediaId = primary.mediaId;
      if (!primary.imageUrl) {
        return null;
      }
      const resolved = await resolveImageBytes({
        imageUrl: primary.imageUrl,
        caller: override?.caller,
      });
      bytes = resolved.bytes;
      mimeType = resolved.mimeType;
    }
  }

  const emb = await computeVisualEmbeddingForProvider(bytes, mimeType);
  let clipTextAlignmentScore = 0;

  if (emb.provider === "neural-local" || emb.provider === "gemini") {
    try {
      const [embRow] = await executor
        .select({
          clipModel: projectEmbeddings.clipModel,
          clipTextVector: projectEmbeddings.clipTextVector,
        })
        .from(projectEmbeddings)
        .where(eq(projectEmbeddings.projectId, project.id))
        .limit(1);

      if (
        embRow?.clipTextVector &&
        embRow.clipModel === emb.model &&
        embRow.clipTextVector.length === emb.dim
      ) {
        clipTextAlignmentScore = Math.max(
          0,
          cosineSimilarityVectors(emb.vector, embRow.clipTextVector),
        );
      } else {
        const clipSummary = [project.title, project.genre ?? "", project.description.slice(0, 200)]
          .filter(Boolean)
          .join(" ");
        const clipRes = await computeCrossModalTextIfAvailable(
          clipSummary,
          env.VISUAL_EMBEDDING_PROVIDER,
        );
        if (clipRes && clipRes.dim === emb.dim) {
          clipTextAlignmentScore = Math.max(0, cosineSimilarityVectors(emb.vector, clipRes.vector));
        }
      }
    } catch {
      clipTextAlignmentScore = 0;
    }
  }

  const contentHash = createHash("sha256")
    .update(
      JSON.stringify({
        provider: emb.provider,
        model: emb.model,
        dim: emb.dim,
        vector: emb.vector,
      }),
    )
    .digest("hex");

  const [upserted] = await executor
    .insert(projectVisualEmbeddings)
    .values({
      projectId: project.id,
      mediaId,
      embeddingModel: emb.model,
      embeddingDim: emb.dim,
      embeddingVector: emb.vector,
      provider: emb.provider,
      modality: emb.modality,
      clipTextAlignmentScore,
      paletteJson: emb.palette,
      styleTagsJson: emb.styleTags,
      contentHash,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: projectVisualEmbeddings.projectId,
      set: {
        mediaId,
        embeddingModel: emb.model,
        embeddingDim: emb.dim,
        embeddingVector: emb.vector,
        provider: emb.provider,
        modality: emb.modality,
        clipTextAlignmentScore,
        paletteJson: emb.palette,
        styleTagsJson: emb.styleTags,
        contentHash,
        updatedAt: new Date(),
      },
    })
    .returning();

  await syncVisualPgvectorColumn(project.id, emb.vector);

  return upserted ?? null;
}

export async function visualSearchProjects(params: {
  imageDataUrl?: string;
  imageUrl?: string;
  imageBytes?: Buffer;
  imageMimeType?: string;
  query?: string;
  limit?: number;
  caller?: typeof users.$inferSelect | null;
}): Promise<VisualSearchResponse> {
  const limit = Math.max(1, Math.min(24, params.limit ?? 12));
  const resolved = await resolveImageBytes({
    imageDataUrl: params.imageDataUrl,
    imageUrl: params.imageUrl,
    imageBytes: params.imageBytes,
    imageMimeType: params.imageMimeType,
    caller: params.caller,
  });

  const queryEmb = await computeVisualEmbeddingForProvider(resolved.bytes, resolved.mimeType);
  let queryVector = queryEmb.vector;
  let crossModalFused = false;

  if (
    params.query?.trim() &&
    (queryEmb.provider === "neural-local" || queryEmb.provider === "gemini")
  ) {
    const clipText = await computeCrossModalTextIfAvailable(
      params.query.trim(),
      env.VISUAL_EMBEDDING_PROVIDER,
    );
    if (clipText && clipText.vector.length === queryEmb.vector.length) {
      queryVector = l2NormalizeVector(
        queryEmb.vector.map((v, idx) => 0.75 * v + 0.25 * (clipText.vector[idx] ?? 0)),
      );
      crossModalFused = true;
    }
  }

  const pgvectorActive = await hasPgvectorSupport();

  const hnswSimByProjectId = new Map<string, number>();
  if (pgvectorActive) {
    try {
      const vecLiteral = `[${queryVector.join(",")}]`;
      const topK = Math.max(limit * 4, 80);
      const vecRows =
        queryEmb.dim === 768
          ? await pgSql<Array<{ project_id: string; sim: number }>>`
              SELECT
                pve.project_id,
                GREATEST(0, LEAST(1, 1 - (pve.clip_pgvec_768 <=> ${vecLiteral}::vector))) AS sim
              FROM project_visual_embeddings pve
              JOIN projects p ON p.id = pve.project_id
              WHERE p.discovery_status = 'PUBLIC'
                AND pve.embedding_model = ${queryEmb.model}
                AND pve.embedding_dim = ${queryEmb.dim}
                AND pve.clip_pgvec_768 IS NOT NULL
              ORDER BY pve.clip_pgvec_768 <=> ${vecLiteral}::vector ASC
              LIMIT ${topK}
            `
          : queryEmb.dim === 512
            ? await pgSql<Array<{ project_id: string; sim: number }>>`
                SELECT
                  pve.project_id,
                  GREATEST(0, LEAST(1, 1 - (pve.clip_pgvec_512 <=> ${vecLiteral}::vector))) AS sim
                FROM project_visual_embeddings pve
                JOIN projects p ON p.id = pve.project_id
                WHERE p.discovery_status = 'PUBLIC'
                  AND pve.embedding_model = ${queryEmb.model}
                  AND pve.embedding_dim = ${queryEmb.dim}
                  AND pve.clip_pgvec_512 IS NOT NULL
                ORDER BY pve.clip_pgvec_512 <=> ${vecLiteral}::vector ASC
                LIMIT ${topK}
              `
            : queryEmb.dim === 64
              ? await pgSql<Array<{ project_id: string; sim: number }>>`
                  SELECT
                    pve.project_id,
                    GREATEST(0, LEAST(1, 1 - (pve.embedding_pgvec <=> ${vecLiteral}::vector))) AS sim
                  FROM project_visual_embeddings pve
                  JOIN projects p ON p.id = pve.project_id
                  WHERE p.discovery_status = 'PUBLIC'
                    AND pve.embedding_model = ${queryEmb.model}
                    AND pve.embedding_dim = ${queryEmb.dim}
                    AND pve.embedding_pgvec IS NOT NULL
                  ORDER BY pve.embedding_pgvec <=> ${vecLiteral}::vector ASC
                  LIMIT ${topK}
                `
              : [];

      for (const vr of vecRows) {
        hnswSimByProjectId.set(vr.project_id, Number(vr.sim));
      }
    } catch {
      // Fallback cleanly to TypeScript cosine similarity
    }
  }

  const hnswCandidateIds = Array.from(hnswSimByProjectId.keys());
  const baseVisualConditions = [
    eq(projects.discoveryStatus, "PUBLIC"),
    eq(projectVisualEmbeddings.embeddingModel, queryEmb.model),
    eq(projectVisualEmbeddings.embeddingDim, queryEmb.dim),
  ];

  const publicRows =
    hnswCandidateIds.length > 0
      ? await db
          .select({
            project: projects,
            creator: users,
            visual: projectVisualEmbeddings,
          })
          .from(projects)
          .innerJoin(users, eq(projects.creatorId, users.id))
          .innerJoin(projectVisualEmbeddings, eq(projects.id, projectVisualEmbeddings.projectId))
          .where(and(...baseVisualConditions, inArray(projects.id, hnswCandidateIds)))
      : await db
          .select({
            project: projects,
            creator: users,
            visual: projectVisualEmbeddings,
          })
          .from(projects)
          .innerJoin(users, eq(projects.creatorId, users.id))
          .innerJoin(projectVisualEmbeddings, eq(projects.id, projectVisualEmbeddings.projectId))
          .where(and(...baseVisualConditions))
          .orderBy(desc(projects.discoveryScore), desc(projects.updatedAt))
          .limit(2000);

  if (publicRows.length === 0) {
    return {
      provider: queryEmb.provider,
      pgvectorActive,
      queryPalette: queryEmb.palette,
      results: [],
    };
  }

  const publicIds = publicRows.map((r) => r.project.id);
  const cardMetaMap = await loadProjectCardMetaMap(publicIds);
  const mediaRows =
    publicIds.length > 0
      ? await db
          .select()
          .from(projectMedia)
          .where(inArray(projectMedia.projectId, publicIds))
          .orderBy(asc(projectMedia.sortOrder), asc(projectMedia.createdAt))
      : [];

  const primaryMediaUrlByProjectId = new Map<string, string>();
  for (const m of mediaRows) {
    if (
      !primaryMediaUrlByProjectId.has(m.projectId) &&
      (m.kind === "COVER" || m.kind === "SCREENSHOT") &&
      !isSvgAsset(m.url, m.mimeType)
    ) {
      primaryMediaUrlByProjectId.set(m.projectId, m.url);
    }
  }
  const webPublicRoots = findWebPublicRoots();
  for (const row of publicRows) {
    if (!primaryMediaUrlByProjectId.has(row.project.id)) {
      for (const ext of ["jpg", "jpeg", "png", "webp"]) {
        const hasCover = webPublicRoots.some((root) =>
          existsSync(path.resolve(root, "covers", `${row.project.slug}.${ext}`)),
        );
        if (hasCover) {
          primaryMediaUrlByProjectId.set(row.project.id, `/covers/${row.project.slug}.${ext}`);
          break;
        }
      }
    }
  }
  for (const m of mediaRows) {
    if (
      !primaryMediaUrlByProjectId.has(m.projectId) &&
      (m.kind === "COVER" || m.kind === "SCREENSHOT")
    ) {
      primaryMediaUrlByProjectId.set(m.projectId, m.url);
    }
  }

  const scoredResults: VisualSearchResult[] = [];
  for (const row of publicRows) {
    if (!row.visual) continue;
    if (row.visual.embeddingModel !== queryEmb.model || row.visual.embeddingDim !== queryEmb.dim) {
      continue;
    }

    const baseSim =
      pgvectorActive && hnswSimByProjectId.has(row.project.id)
        ? hnswSimByProjectId.get(row.project.id)!
        : queryEmb.dim === 64
          ? visualCosineSimilarity(queryVector, row.visual.embeddingVector)
          : Math.max(0, cosineSimilarityVectors(queryVector, row.visual.embeddingVector));

    const textBoost = crossModalFused
      ? 0
      : computeQueryTextBoost(params.query, row.project, row.visual.styleTagsJson);
    const visualSimilarity = Math.max(0, Math.min(1, Number((baseSim + textBoost).toFixed(4))));
    const matchedPalette = computeMatchedPalette(queryEmb.palette, row.visual.paletteJson);

    scoredResults.push({
      project: toDiscoveryCard(row.project, row.creator, cardMetaMap.get(row.project.id)),
      visualSimilarity,
      matchedPalette,
      matchedMediaUrl: primaryMediaUrlByProjectId.get(row.project.id) ?? null,
      explanation: buildVisualExplanation({
        similarity: visualSimilarity,
        matchedPalette,
        styleTags: row.visual.styleTagsJson,
        pgvectorActive: pgvectorActive && hnswSimByProjectId.has(row.project.id),
        model: queryEmb.model,
        crossModalFused,
      }),
    });
  }

  scoredResults.sort((a, b) => {
    if (b.visualSimilarity !== a.visualSimilarity) {
      return b.visualSimilarity - a.visualSimilarity;
    }
    return b.project.discoveryScore - a.project.discoveryScore;
  });

  return {
    provider: queryEmb.provider,
    pgvectorActive,
    queryPalette: queryEmb.palette,
    results: scoredResults.slice(0, limit),
  };
}

function getExpectedVisualProviderKey(): string {
  const configured = env.VISUAL_EMBEDDING_PROVIDER;
  if (configured === "gemini" || configured === "gemini-vision") {
    return "gemini";
  }
  return configured;
}

function recordBackfillFailureCooldown(projectId: string, now: number): void {
  if (failedBackfillCooldown.size >= MAX_BACKFILL_COOLDOWN_ENTRIES) {
    for (const [id, until] of failedBackfillCooldown.entries()) {
      if (until <= now) {
        failedBackfillCooldown.delete(id);
      }
    }
    if (failedBackfillCooldown.size >= MAX_BACKFILL_COOLDOWN_ENTRIES) {
      const oldestKey = failedBackfillCooldown.keys().next().value;
      if (oldestKey !== undefined) {
        failedBackfillCooldown.delete(oldestKey);
      }
    }
  }
  failedBackfillCooldown.set(projectId, now + BACKFILL_COOLDOWN_MS);
}

export async function runVisualEmbeddingBackfillBatch(limit = 50): Promise<{
  processed: number;
  indexed: number;
  failed: number;
}> {
  const targetProvider = getExpectedVisualProviderKey();
  if (targetProvider === "gemini" && !resolveGeminiApiKey()) {
    return { processed: 0, indexed: 0, failed: 0 };
  }
  if (targetProvider === "openai-vision") {
    return { processed: 0, indexed: 0, failed: 0 };
  }

  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const candidates = await db
    .select({
      projectId: projects.id,
    })
    .from(projects)
    .leftJoin(projectVisualEmbeddings, eq(projects.id, projectVisualEmbeddings.projectId))
    .where(
      and(
        eq(projects.discoveryStatus, "PUBLIC"),
        or(
          isNull(projectVisualEmbeddings.projectId),
          ne(projectVisualEmbeddings.provider, targetProvider),
        ),
      ),
    )
    .orderBy(desc(projects.discoveryScore), desc(projects.updatedAt))
    .limit(Math.max(safeLimit * 5, 200));

  const now = Date.now();
  let processed = 0;
  let indexed = 0;
  let failed = 0;

  for (const cand of candidates) {
    if (processed >= safeLimit) break;
    const cooldownUntil = failedBackfillCooldown.get(cand.projectId);
    if (cooldownUntil !== undefined && cooldownUntil > now) {
      continue;
    }

    processed += 1;
    try {
      const updated = await upsertProjectVisualEmbedding(db, cand.projectId);
      if (updated) {
        indexed += 1;
        failedBackfillCooldown.delete(cand.projectId);
      } else {
        recordBackfillFailureCooldown(cand.projectId, now);
      }
    } catch {
      failed += 1;
      recordBackfillFailureCooldown(cand.projectId, now);
    }
  }

  return { processed, indexed, failed };
}
