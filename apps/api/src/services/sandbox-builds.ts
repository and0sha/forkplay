import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { inflateRaw, inflateRawSync } from "node:zlib";
import { ApiErrorCode, type SandboxRuntimeType } from "@forkplay/shared";
import { DANGEROUS_EXECUTABLE_EXTENSIONS } from "@forkplay/provenance";
import { env } from "../config/env.js";
import { AppError } from "../utils/errors.js";

const inflateRawAsync = promisify(inflateRaw);

export const MAX_SANDBOX_ZIP_ENTRIES = 200;

const EXTRA_BLOCKED_EXTENSIONS = [
  ".com",
  ".pif",
  ".sys",
  ".vbs",
  ".vbe",
  ".wsf",
  ".wsh",
  ".hta",
  ".cpl",
  ".reg",
  ".inf",
  ".jar",
] as const;

const ALL_BLOCKED_SANDBOX_EXTENSIONS = Array.from(
  new Set([...DANGEROUS_EXECUTABLE_EXTENSIONS, ...EXTRA_BLOCKED_EXTENSIONS]),
);

export interface BuiltinSandboxBuildSpec {
  runtimeType: SandboxRuntimeType;
  entryFile: string;
  inlineHtml: string;
  filesJson: Record<string, string>;
  allowPointerLock: boolean;
  allowAudio: boolean;
  sdkVersion: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".txt": "text/plain; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
};

export function resolveSandboxAssetContentType(assetPath: string): string {
  const ext = path.posix.extname(assetPath.toLowerCase());
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function normalizeSandboxAssetPath(
  rawPath: string,
  options?: { decodeUri?: boolean },
): string {
  const shouldDecodeUri = options?.decodeUri ?? true;
  let decoded = rawPath;
  if (shouldDecodeUri) {
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed sandbox asset path");
    }
  }

  if (decoded.includes("\0") || decoded.includes("\\")) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid characters in asset path");
  }

  let trimmed = decoded.trim();
  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Drive prefixes are forbidden in sandbox asset paths",
    );
  }

  while (trimmed.startsWith("./")) {
    trimmed = trimmed.slice(2);
  }
  while (trimmed.startsWith("/")) {
    trimmed = trimmed.slice(1);
  }

  if (/^[a-zA-Z]:/.test(trimmed)) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Drive prefixes are forbidden in sandbox asset paths",
    );
  }

  if (!trimmed) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Empty sandbox asset path");
  }

  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Path traversal is forbidden in sandbox asset paths",
      );
    }
  }

  const normalized = segments.join("/");
  const lower = normalized.toLowerCase().replace(/[.\s/;]+$/, "");
  for (const dangerousExt of ALL_BLOCKED_SANDBOX_EXTENSIONS) {
    if (lower.endsWith(dangerousExt)) {
      throw new AppError(
        400,
        ApiErrorCode.UNSAFE_LINK,
        `Dangerous executable file (${dangerousExt}) is not permitted in sandbox bundles`,
      );
    }
  }

  return normalized;
}

const SANDBOX_ZIP_CACHE_MAX_ENTRIES = 32;
const SANDBOX_ZIP_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const SANDBOX_ZIP_CACHE_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

interface ParsedZipMetaEntry {
  normalizedName: string;
  compressionMethod: number;
  uncompressedSize: number;
  payload: Buffer;
}

function parseZipMetaForSandbox(
  zipBuffer: Buffer,
  options?: { maxEntries?: number; maxTotalBytes?: number },
): { metaEntries: ParsedZipMetaEntry[]; maxTotalBytes: number } {
  const maxEntries = options?.maxEntries ?? MAX_SANDBOX_ZIP_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? SANDBOX_ZIP_CACHE_MAX_BUNDLE_BYTES;

  if (zipBuffer.length < 22) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid ZIP archive (too small)");
  }

  // Locate End of Central Directory (0x06054b50) with exact comment-length boundary check
  const minOffset = Math.max(0, zipBuffer.length - 65_557);
  let eocdOffset = -1;
  let signatureCount = 0;
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      signatureCount += 1;
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length && eocdOffset === -1) {
        eocdOffset = i;
      }
    }
  }

  if (signatureCount > 1) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Corrupt ZIP archive (multiple EOCD signatures)",
    );
  }

  if (eocdOffset === -1) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid ZIP archive (missing EOCD)");
  }

  const entryCount = zipBuffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Sandbox ZIP exceeds maximum ${maxEntries} entries (found ${entryCount})`,
    );
  }

  if (centralDirOffset + centralDirSize > eocdOffset) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Corrupt ZIP archive (central directory out of bounds)",
    );
  }

  if (
    entryCount === 0 &&
    (zipBuffer.length > 22 || centralDirOffset !== 0 || centralDirSize !== 0)
  ) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Unexpected bytes in empty ZIP archive");
  }

  const metaEntries: ParsedZipMetaEntry[] = [];
  let cursor = centralDirOffset;
  let minLocalOffset = Number.POSITIVE_INFINITY;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Truncated ZIP central directory");
    }
    if (zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid ZIP central directory entry");
    }

    const compressionMethod = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > centralDirOffset + centralDirSize) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Truncated ZIP entry metadata");
    }

    if (localHeaderOffset < minLocalOffset) {
      minLocalOffset = localHeaderOffset;
    }

    const rawName = zipBuffer.subarray(nameStart, nameEnd).toString("utf8");
    cursor = nameEnd + extraLen + commentLen;

    // Reject POSIX symlinks (S_IFLNK = 0o120000)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new AppError(400, ApiErrorCode.UNSAFE_LINK, "Symlinks are forbidden in sandbox ZIPs");
    }

    if (rawName.endsWith("/")) {
      const dirCandidate = rawName.replace(/[.\s/;]+$/, "");
      normalizeSandboxAssetPath(dirCandidate, { decodeUri: false });
      if (compressedSize !== 0 || uncompressedSize !== 0) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `ZIP directory entry "${rawName}" must not contain payload bytes`,
        );
      }
      continue;
    }

    const normalizedName = normalizeSandboxAssetPath(rawName, { decodeUri: false });

    if (localHeaderOffset + 30 > zipBuffer.length) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Corrupt ZIP local header offset");
    }
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid ZIP local file signature");
    }

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > zipBuffer.length) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Truncated ZIP compressed payload");
    }

    metaEntries.push({
      normalizedName,
      compressionMethod,
      uncompressedSize,
      payload: zipBuffer.subarray(dataStart, dataEnd),
    });
  }

  if (entryCount > 0 && minLocalOffset !== 0) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Unexpected preamble bytes before ZIP local file header",
    );
  }

  return { metaEntries, maxTotalBytes };
}

export function extractZipEntriesSafe(
  zipBuffer: Buffer,
  options?: { maxEntries?: number; maxTotalBytes?: number },
): Map<string, Buffer> {
  const { metaEntries, maxTotalBytes } = parseZipMetaForSandbox(zipBuffer, options);
  const files = new Map<string, Buffer>();
  let totalUncompressedBytes = 0;

  for (const entry of metaEntries) {
    if (
      entry.uncompressedSize > maxTotalBytes ||
      totalUncompressedBytes + entry.uncompressedSize > maxTotalBytes
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Sandbox ZIP exceeds uncompressed byte limit (${maxTotalBytes} bytes)`,
      );
    }

    let content: Buffer;
    if (entry.compressionMethod === 0) {
      content = Buffer.from(entry.payload);
    } else if (entry.compressionMethod === 8) {
      const remaining = maxTotalBytes - totalUncompressedBytes;
      try {
        content = inflateRawSync(entry.payload, { maxOutputLength: remaining });
      } catch {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Failed to extract ZIP entry "${entry.normalizedName}" or entry exceeded size limit`,
        );
      }
    } else {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Unsupported ZIP compression method (${entry.compressionMethod}) for "${entry.normalizedName}"`,
      );
    }

    totalUncompressedBytes += content.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Sandbox ZIP exceeds uncompressed byte limit (${maxTotalBytes} bytes)`,
      );
    }

    files.set(entry.normalizedName, content);
  }

  return files;
}

export async function extractZipEntriesSafeAsync(
  zipBuffer: Buffer,
  options?: { maxEntries?: number; maxTotalBytes?: number },
): Promise<Map<string, Buffer>> {
  const { metaEntries, maxTotalBytes } = parseZipMetaForSandbox(zipBuffer, options);
  const files = new Map<string, Buffer>();
  let totalUncompressedBytes = 0;

  for (const entry of metaEntries) {
    if (
      entry.uncompressedSize > maxTotalBytes ||
      totalUncompressedBytes + entry.uncompressedSize > maxTotalBytes
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Sandbox ZIP exceeds uncompressed byte limit (${maxTotalBytes} bytes)`,
      );
    }

    let content: Buffer;
    if (entry.compressionMethod === 0) {
      content = Buffer.from(entry.payload);
    } else if (entry.compressionMethod === 8) {
      const remaining = maxTotalBytes - totalUncompressedBytes;
      try {
        content = await inflateRawAsync(entry.payload, { maxOutputLength: remaining });
      } catch {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Failed to extract ZIP entry "${entry.normalizedName}" or entry exceeded size limit`,
        );
      }
    } else {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Unsupported ZIP compression method (${entry.compressionMethod}) for "${entry.normalizedName}"`,
      );
    }

    totalUncompressedBytes += content.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Sandbox ZIP exceeds uncompressed byte limit (${maxTotalBytes} bytes)`,
      );
    }

    files.set(entry.normalizedName, content);
  }

  return files;
}

interface SandboxZipCacheEntry {
  entries: Map<string, Buffer>;
  totalBytes: number;
}

const sandboxZipCache = new Map<string, SandboxZipCacheEntry>();
const inFlightZipExtracts = new Map<string, Promise<Map<string, Buffer> | null>>();
let sandboxZipCacheBytes = 0;

export function clearSandboxZipCache(): void {
  sandboxZipCache.clear();
  inFlightZipExtracts.clear();
  sandboxZipCacheBytes = 0;
}

function setSandboxZipCacheEntry(key: string, entries: Map<string, Buffer>): void {
  let entryBytes = 0;
  for (const buf of entries.values()) {
    entryBytes += buf.length;
  }
  if (entryBytes > SANDBOX_ZIP_CACHE_MAX_BUNDLE_BYTES) {
    return;
  }

  const existing = sandboxZipCache.get(key);
  if (existing) {
    sandboxZipCacheBytes -= existing.totalBytes;
    sandboxZipCache.delete(key);
  }

  while (
    sandboxZipCache.size >= SANDBOX_ZIP_CACHE_MAX_ENTRIES ||
    sandboxZipCacheBytes + entryBytes > SANDBOX_ZIP_CACHE_MAX_BYTES
  ) {
    const oldestKey = sandboxZipCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = sandboxZipCache.get(oldestKey);
    if (evicted) {
      sandboxZipCacheBytes -= evicted.totalBytes;
    }
    sandboxZipCache.delete(oldestKey);
  }

  sandboxZipCache.set(key, { entries, totalBytes: entryBytes });
  sandboxZipCacheBytes += entryBytes;
}

export async function getCachedSandboxZipEntries(params: {
  projectId: string;
  updatedAt: Date;
  bundleStorageKey: string;
}): Promise<Map<string, Buffer> | null> {
  const cacheKey = `${params.projectId}:${params.updatedAt.toISOString()}:${params.bundleStorageKey}`;
  const cached = sandboxZipCache.get(cacheKey);
  if (cached) {
    sandboxZipCache.delete(cacheKey);
    sandboxZipCache.set(cacheKey, cached);
    return cached.entries;
  }

  const existingInFlight = inFlightZipExtracts.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async () => {
    const zipBuf = await readSandboxBundleBuffer(params.bundleStorageKey);
    if (!zipBuf) {
      return null;
    }

    const entries = await extractZipEntriesSafeAsync(zipBuf);
    setSandboxZipCacheEntry(cacheKey, entries);
    return entries;
  })();

  inFlightZipExtracts.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inFlightZipExtracts.delete(cacheKey);
  }
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

async function readS3BundleBuffer(key: string): Promise<Buffer | null> {
  if (
    env.STORAGE_BACKEND !== "s3" ||
    !env.S3_ENDPOINT ||
    !env.S3_BUCKET ||
    !env.S3_ACCESS_KEY_ID ||
    !env.S3_SECRET_ACCESS_KEY
  ) {
    return null;
  }

  const endpoint = new URL(env.S3_ENDPOINT);
  const encodedKey = key
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const canonicalUri = `${basePath}/${encodeURIComponent(env.S3_BUCKET)}/${encodedKey}`;
  const targetUrl = `${endpoint.origin}${canonicalUri}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = env.S3_REGION || "auto";
  const payloadHash = sha256Hex("");

  const canonicalHeaders = `host:${endpoint.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    "GET",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${env.S3_SECRET_ACCESS_KEY}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${env.S3_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(targetUrl, {
    method: "GET",
    headers: {
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: authorization,
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    return null;
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}

export async function readSandboxBundleBuffer(bundleStorageKey: string): Promise<Buffer | null> {
  const cleanKey = normalizeSandboxAssetPath(bundleStorageKey, { decodeUri: false });

  if (env.STORAGE_BACKEND === "s3") {
    return readS3BundleBuffer(cleanKey);
  }

  const uploadRoot = path.resolve(env.LOCAL_UPLOAD_DIR);
  const candidate = path.resolve(uploadRoot, cleanKey);
  if (candidate !== uploadRoot && !candidate.startsWith(uploadRoot + path.sep)) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid bundle storage key path");
  }

  let st;
  try {
    st = await lstat(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return null;
    }
    throw err;
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      "Symlinks and non-regular files are forbidden in sandbox bundle storage",
    );
  }

  const realRoot = await realpath(uploadRoot);
  const realCandidate = await realpath(candidate);
  if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      "Sandbox bundle path resolves outside upload root",
    );
  }

  try {
    return await readFile(realCandidate);
  } catch {
    return null;
  }
}

const SANDBOX_PREVIEW_TTL_SECONDS = 300;
const SANDBOX_PREVIEW_PREFIX = "sbxp";

export interface SandboxPreviewTokenPayload {
  projectId: string;
  slug: string;
  sub: string;
  exp: number;
}

export function createSandboxPreviewToken(params: {
  projectId: string;
  slug: string;
  userId: string;
  ttlSeconds?: number;
}): string {
  const exp = Math.floor(Date.now() / 1000) + (params.ttlSeconds ?? SANDBOX_PREVIEW_TTL_SECONDS);
  const payload: SandboxPreviewTokenPayload = {
    projectId: params.projectId,
    slug: params.slug,
    sub: params.userId,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = createHmac("sha256", env.SESSION_SECRET)
    .update(`${SANDBOX_PREVIEW_PREFIX}:${encoded}`)
    .digest("base64url");
  return `${SANDBOX_PREVIEW_PREFIX}.${encoded}.${sig}`;
}

export function verifySandboxPreviewToken(
  token: string,
  expectedProjectId: string,
  expectedSlug: string,
): SandboxPreviewTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== SANDBOX_PREVIEW_PREFIX) {
    return null;
  }
  const [, encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return null;
  }

  const expectedSig = createHmac("sha256", env.SESSION_SECRET)
    .update(`${SANDBOX_PREVIEW_PREFIX}:${encoded}`)
    .digest("base64url");
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as SandboxPreviewTokenPayload;
    if (
      !parsed ||
      parsed.projectId !== expectedProjectId ||
      parsed.slug !== expectedSlug ||
      typeof parsed.sub !== "string" ||
      !parsed.sub ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function appendPreviewTokenToHtmlAssets(html: string, previewToken: string): string {
  const encodedToken = encodeURIComponent(previewToken);
  return html.replace(
    /((?:src|href|data)\s*=\s*["'])(?:\.\/)?(assets\/[^"'?#]+)(\?[^"']*)?(["'])/gi,
    (_full, prefix: string, assetPath: string, query: string | undefined, quote: string) => {
      const q = query ?? "";
      if (q.includes("previewToken=")) {
        return `${prefix}${assetPath}${q}${quote}`;
      }
      const sep = q ? "&" : "?";
      return `${prefix}${assetPath}${q}${sep}previewToken=${encodedToken}${quote}`;
    },
  );
}

export function injectForkPlayBridge(
  html: string,
  slug: string,
  sdkVersion = "2.0",
  previewToken?: string,
): string {
  const preparedHtml = previewToken ? appendPreviewTokenToHtmlAssets(html, previewToken) : html;
  if (preparedHtml.includes("__forkplay_bridge_injected__")) {
    return preparedHtml;
  }

  const previewForwarderSnippet = previewToken
    ? `
  (function(){
    var pt = ${JSON.stringify(previewToken)};
    var encPt = encodeURIComponent(pt);
    function attachToken(u){
      if (typeof u !== "string") return u;
      var trimmed = u.trim();
      var prefixMatch = /^(?:\\.\\/)?assets\\//.test(trimmed) || trimmed.indexOf("/api/sandbox/" + encodeURIComponent(slug) + "/assets/") === 0;
      if (!prefixMatch || trimmed.indexOf("previewToken=") !== -1) return u;
      return trimmed + (trimmed.indexOf("?") === -1 ? "?" : "&") + "previewToken=" + encPt;
    }
    if (typeof window.fetch === "function") {
      var origFetch = window.fetch.bind(window);
      window.fetch = function(input, init){
        if (typeof input === "string") {
          return origFetch(attachToken(input), init);
        }
        return origFetch(input, init);
      };
    }
    if (typeof window.XMLHttpRequest === "function" && window.XMLHttpRequest.prototype && window.XMLHttpRequest.prototype.open) {
      var origOpen = window.XMLHttpRequest.prototype.open;
      window.XMLHttpRequest.prototype.open = function(method, url){
        var args = Array.prototype.slice.call(arguments);
        if (typeof url === "string") args[1] = attachToken(url);
        return origOpen.apply(this, args);
      };
    }
  })();`
    : "";

  const bridgeScript = `<script data-forkplay-sdk="${sdkVersion}">
/* __forkplay_bridge_injected__ */
(function(){
  if (window.ForkPlay) return;
  var slug = ${JSON.stringify(slug)};
  var version = ${JSON.stringify(sdkVersion)};${previewForwarderSnippet}
  var reqSeq = 0;
  var pending = Object.create(null);
  var pendingCount = 0;
  var MAX_PENDING = 32;
  var msgListeners = [];
  var peerListeners = [];

  function emit(msg){
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(msg, "*");
      }
    } catch (_) {}
  }

  window.addEventListener("message", function(event){
    if (!window.parent || event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== "object" || data.source !== "forkplay-host") return;

    if (data.type === "SDK_RPC_RESPONSE" && typeof data.requestId === "string") {
      var entry = pending[data.requestId];
      if (!entry) return;
      delete pending[data.requestId];
      pendingCount = Math.max(0, pendingCount - 1);
      clearTimeout(entry.timer);
      if (data.ok) {
        entry.resolve(data.result);
      } else {
        entry.reject(new Error(data.error || "SDK RPC failed"));
      }
      return;
    }

    if (data.type === "SDK_NET_EVENT") {
      if (data.event === "message") {
        for (var i = 0; i < msgListeners.length; i++) {
          try { msgListeners[i](data.data); } catch (_) {}
        }
      } else if (data.event === "peerChange") {
        for (var j = 0; j < peerListeners.length; j++) {
          try { peerListeners[j](data.data); } catch (_) {}
        }
      }
    }
  });

  function rpc(method, params){
    return new Promise(function(resolve, reject){
      if (!window.parent || window.parent === window) {
        reject(new Error("ForkPlay host bridge unavailable"));
        return;
      }
      if (pendingCount >= MAX_PENDING) {
        reject(new Error("Too many pending ForkPlay SDK requests"));
        return;
      }
      reqSeq += 1;
      var requestId = "fp_" + reqSeq;
      var timer = setTimeout(function(){
        if (pending[requestId]) {
          delete pending[requestId];
          pendingCount = Math.max(0, pendingCount - 1);
          reject(new Error("ForkPlay SDK request timed out: " + method));
        }
      }, 20000);
      pending[requestId] = { resolve: resolve, reject: reject, timer: timer };
      pendingCount += 1;
      emit({
        source: "forkplay-game",
        type: "SDK_RPC_REQUEST",
        requestId: requestId,
        method: method,
        params: params && typeof params === "object" ? params : {}
      });
    });
  }

  var lobby = Object.freeze({
    listRooms: function(opts){
      return rpc("lobby.listRooms", opts && typeof opts === "object" ? opts : {});
    },
    createRoom: function(opts){
      return rpc("lobby.createRoom", opts && typeof opts === "object" ? opts : {});
    },
    joinRoom: function(roomCode, opts){
      var payload = opts && typeof opts === "object" ? Object.assign({}, opts) : {};
      payload.roomCode = String(roomCode || "");
      return rpc("lobby.joinRoom", payload);
    },
    leaveRoom: function(){
      return rpc("lobby.leaveRoom", {});
    }
  });

  var net = Object.freeze({
    send: function(type, payload, targetPeerId){
      return rpc("net.send", {
        type: String(type || "GAME_EVENT"),
        payload: payload,
        targetPeerId: targetPeerId ? String(targetPeerId) : undefined
      });
    },
    onMessage: function(cb){
      if (typeof cb !== "function") return function(){};
      msgListeners.push(cb);
      return function(){
        var idx = msgListeners.indexOf(cb);
        if (idx >= 0) msgListeners.splice(idx, 1);
      };
    },
    onPeerChange: function(cb){
      if (typeof cb !== "function") return function(){};
      peerListeners.push(cb);
      return function(){
        var idx = peerListeners.indexOf(cb);
        if (idx >= 0) peerListeners.splice(idx, 1);
      };
    }
  });

  window.ForkPlay = Object.freeze({
    sdkVersion: version,
    projectSlug: slug,
    ready: function(){
      emit({ source: "forkplay-game", type: "GAME_READY" });
    },
    submitScore: function(boardKey, score, metadata){
      var numeric = Number(score);
      if (!Number.isFinite(numeric)) return;
      emit({
        source: "forkplay-game",
        type: "SCORE_SUBMIT",
        payload: {
          boardKey: String(boardKey || "score"),
          score: numeric,
          metadata: metadata && typeof metadata === "object" ? metadata : {}
        }
      });
    },
    unlockAchievement: function(code){
      if (!code) return;
      emit({
        source: "forkplay-game",
        type: "ACHIEVEMENT_UNLOCK",
        payload: { code: String(code) }
      });
    },
    saveState: function(slotKey, state, opts){
      return rpc("saveState", {
        slotKey: String(slotKey || "autosave"),
        state: state && typeof state === "object" ? state : {},
        expectedRevision: opts && typeof opts === "object" ? opts.expectedRevision : undefined,
        schemaVersion: opts && typeof opts === "object" ? opts.schemaVersion : undefined,
        playtimeSeconds: opts && typeof opts === "object" ? opts.playtimeSeconds : undefined
      });
    },
    loadState: function(slotKey, opts){
      return rpc("loadState", {
        slotKey: String(slotKey || "autosave"),
        inheritFromParent: opts && typeof opts === "object" ? Boolean(opts.inheritFromParent) : false
      });
    },
    listSaves: function(){
      return rpc("listSaves", {});
    },
    migrateSave: function(sourceProjectSlug, sourceSlotKey, targetSlotKey){
      return rpc("migrateSave", {
        sourceProjectSlug: String(sourceProjectSlug || ""),
        sourceSlotKey: String(sourceSlotKey || "autosave"),
        targetSlotKey: targetSlotKey ? String(targetSlotKey) : undefined
      });
    },
    saveGhost: function(boardKey, replay){
      var payload = replay && typeof replay === "object" ? Object.assign({}, replay) : {};
      payload.boardKey = String(boardKey || "default");
      return rpc("saveGhost", payload);
    },
    loadGhosts: function(boardKey, opts){
      return rpc("loadGhosts", {
        boardKey: String(boardKey || "default"),
        scope: opts && typeof opts === "object" && opts.scope === "local" ? "local" : "lineage",
        limit: opts && typeof opts === "object" ? opts.limit : undefined
      });
    },
    lobby: lobby,
    net: net
  });
})();
</script>`;

  const maskedHtml = preparedHtml.replace(
    /<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*$/gi,
    (match) => " ".repeat(match.length),
  );

  const headCloseMatch = /<\/head>/i.exec(maskedHtml);
  if (headCloseMatch) {
    const idx = headCloseMatch.index;
    return `${preparedHtml.slice(0, idx)}${bridgeScript}\n${preparedHtml.slice(idx)}`;
  }

  const bodyOpenMatch = /<body[^>]*>/i.exec(maskedHtml);
  if (bodyOpenMatch) {
    const endIdx = bodyOpenMatch.index + bodyOpenMatch[0].length;
    return `${preparedHtml.slice(0, endIdx)}\n${bridgeScript}${preparedHtml.slice(endIdx)}`;
  }

  return `${bridgeScript}\n${preparedHtml}`;
}

function tryExtractOrigin(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

export function buildSandboxCspHeader(params: {
  slug: string;
  runtimeType: SandboxRuntimeType;
  requestOrigin?: string;
  allowPointerLock?: boolean;
}): string {
  const webOrigins = new Set<string>();
  const apiOrigins = new Set<string>();

  const configuredWeb = tryExtractOrigin(env.WEB_PUBLIC_URL);
  const configuredApi = tryExtractOrigin(env.API_PUBLIC_URL);
  const configuredSandbox = tryExtractOrigin(env.SANDBOX_PUBLIC_URL);
  if (configuredWeb) webOrigins.add(configuredWeb);
  if (configuredApi) apiOrigins.add(configuredApi);
  if (configuredSandbox) apiOrigins.add(configuredSandbox);

  for (const origin of env.CORS_ORIGIN.split(",")) {
    const parsed = tryExtractOrigin(origin);
    if (parsed) webOrigins.add(parsed);
  }

  if (env.NODE_ENV !== "production") {
    webOrigins.add("http://localhost:3000");
    webOrigins.add("http://127.0.0.1:3000");
    apiOrigins.add("http://localhost:3001");
    apiOrigins.add("http://127.0.0.1:3001");
    const reqOrigin = tryExtractOrigin(params.requestOrigin);
    if (reqOrigin) apiOrigins.add(reqOrigin);
  }

  const allOrigins = Array.from(new Set([...webOrigins, ...apiOrigins]));
  const assetBases = allOrigins
    .map((origin) => `${origin}/api/sandbox/${encodeURIComponent(params.slug)}/`)
    .join(" ");

  const pyodideOrigin =
    params.runtimeType === "PYTHON_PYODIDE" ? tryExtractOrigin(env.PYODIDE_CDN_URL) : null;
  const pyodideToken = pyodideOrigin ? ` ${pyodideOrigin}` : "";
  const connectSrc = pyodideOrigin ? pyodideOrigin : "'none'";
  const frameAncestors = ["'self'", ...Array.from(webOrigins)].join(" ");
  const sandboxDirective = params.allowPointerLock
    ? "sandbox allow-scripts allow-pointer-lock"
    : "sandbox allow-scripts";

  return [
    sandboxDirective,
    `default-src ${assetBases} blob: data:`,
    `script-src ${assetBases} 'unsafe-inline' 'wasm-unsafe-eval' blob:${pyodideToken}`,
    `style-src ${assetBases} 'unsafe-inline'`,
    `img-src ${assetBases} data: blob:`,
    `media-src ${assetBases} data: blob:`,
    `connect-src ${connectSrc}`,
    `frame-ancestors ${frameAncestors}`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join("; ");
}

// ==============================================================================
// 4 Self-Contained Offline-Safe Interactive Mini-Games
// (Zero external CDN/network requests; emit GAME_READY, SCORE_SUBMIT, ACHIEVEMENT_UNLOCK)
// ==============================================================================

const COMMON_SHELL_CSS = `
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: #101316; color: #f4f4f0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  canvas { display: block; width: 100%; height: 100%; touch-action: none; }
  .hud {
    position: fixed; top: 10px; left: 10px; right: 10px;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    pointer-events: none; z-index: 10;
  }
  .pill {
    pointer-events: auto;
    background: rgba(24, 26, 29, 0.84);
    border: 1px solid rgba(255, 255, 255, 0.2);
    border-radius: 8px; padding: 6px 10px; font-size: 12px; font-weight: 700;
    color: #d4e8da; letter-spacing: 0.04em;
    display: inline-flex; align-items: center; gap: 8px;
  }
  .btn {
    pointer-events: auto; cursor: pointer;
    background: #c93b00; color: #fff; border: 0; border-radius: 6px;
    padding: 5px 10px; font: inherit; font-size: 11px; font-weight: 700;
    text-transform: uppercase;
  }
  .btn:hover { background: #e04606; }
  .hint {
    position: fixed; bottom: 10px; left: 50%; transform: translateX(-50%);
    background: rgba(24, 26, 29, 0.76); border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px; padding: 5px 12px; font-size: 11px; color: #e6e6df;
    pointer-events: none; white-space: nowrap; z-index: 10;
  }
`;

function buildCoralDriftHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Coral Drift</title>
<style>${COMMON_SHELL_CSS}</style>
</head>
<body>
<div class="hud">
  <div class="pill"><span>CORAL DRIFT</span><span id="score">PEARLS: 0</span></div>
  <div class="pill"><span id="badge">REEF GLIDE</span><button class="btn" id="resetBtn" type="button">Reset</button></div>
</div>
<div class="hint">Move mouse / WASD / Arrows to swim through coral &amp; collect light pearls</div>
<canvas id="gl"></canvas>
<canvas id="view" style="position:fixed;inset:0;width:100%;height:100%;"></canvas>
<script>
(function(){
  var glCanvas = document.getElementById("gl");
  var canvas = document.getElementById("view");
  var ctx = canvas.getContext("2d");
  var scoreEl = document.getElementById("score");
  var badgeEl = document.getElementById("badge");
  var w = 0, h = 0, t = 0;

  var gl = glCanvas.getContext("webgl2");
  var glProg = null, uTimeLoc = null, uResLoc = null;
  if (gl) {
    try {
      var vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, "#version 300 es\\nin vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}");
      gl.compileShader(vs);
      var fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, "#version 300 es\\nprecision mediump float;uniform float u_t;uniform vec2 u_r;out vec4 o;void main(){vec2 uv=gl_FragCoord.xy/u_r;float w=sin(uv.x*14.0+u_t*1.6)*cos(uv.y*11.0-u_t*1.1);float c=smoothstep(0.25,0.95,0.5+0.5*w)*0.22;vec3 col=mix(vec3(0.02,0.14,0.22),vec3(0.04,0.39,0.45),1.0-uv.y)+vec3(0.25,0.85,0.78)*c;o=vec4(col,1.0);}");
      gl.compileShader(fs);
      glProg = gl.createProgram();
      gl.attachShader(glProg, vs); gl.attachShader(glProg, fs);
      gl.linkProgram(glProg);
      var buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
      var loc = gl.getAttribLocation(glProg, "p");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      uTimeLoc = gl.getUniformLocation(glProg, "u_t");
      uResLoc = gl.getUniformLocation(glProg, "u_r");
    } catch (_) { gl = null; }
  }

  var turtle = { x: 0.3, y: 0.5, vx: 0, vy: 0, angle: 0 };
  var target = { x: null, y: null };
  var keys = {};
  var pearls = [];
  var fish = [];
  var pearlsCollected = 0;
  var unlockedFirst = false, unlockedFive = false;

  function resize(){
    w = canvas.width = glCanvas.width = Math.max(320, window.innerWidth);
    h = canvas.height = glCanvas.height = Math.max(240, window.innerHeight);
    if (gl) gl.viewport(0, 0, w, h);
  }
  function spawnPearl(){
    pearls.push({ x: 0.14 + Math.random()*0.74, y: 0.18 + Math.random()*0.62, pulse: Math.random()*6.28 });
  }
  function reset(){
    turtle.x = 0.28; turtle.y = 0.52; turtle.vx = 0; turtle.vy = 0;
    pearls = []; pearlsCollected = 0;
    for (var i=0;i<5;i++) spawnPearl();
    fish = [];
    for (var j=0;j<14;j++) fish.push({ x: Math.random(), y: 0.15 + Math.random()*0.65, spd: 0.05 + Math.random()*0.07, sz: 4 + Math.random()*5 });
    scoreEl.textContent = "PEARLS: 0";
  }

  window.addEventListener("resize", resize);
  window.addEventListener("keydown", function(e){ keys[e.key.toLowerCase()] = true; });
  window.addEventListener("keyup", function(e){ keys[e.key.toLowerCase()] = false; });
  canvas.addEventListener("pointermove", function(e){
    var r = canvas.getBoundingClientRect();
    target.x = (e.clientX - r.left) / r.width;
    target.y = (e.clientY - r.top) / r.height;
  });
  canvas.addEventListener("pointerdown", function(e){
    var r = canvas.getBoundingClientRect();
    target.x = (e.clientX - r.left) / r.width;
    target.y = (e.clientY - r.top) / r.height;
  });
  document.getElementById("resetBtn").addEventListener("click", reset);

  resize();
  reset();
  if (window.ForkPlay) window.ForkPlay.ready();

  var last = performance.now();
  function frame(now){
    var dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    t += dt;

    if (gl && glProg) {
      gl.useProgram(glProg);
      gl.uniform1f(uTimeLoc, t);
      gl.uniform2f(uResLoc, w, h);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      ctx.clearRect(0, 0, w, h);
    } else {
      var bg = ctx.createLinearGradient(0, 0, 0, h);
      bg.addColorStop(0, "#084c61");
      bg.addColorStop(1, "#041c24");
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);
    }

    // Input steering
    var ax = 0, ay = 0;
    if (keys["arrowleft"] || keys["a"]) ax -= 1;
    if (keys["arrowright"] || keys["d"]) ax += 1;
    if (keys["arrowup"] || keys["w"]) ay -= 1;
    if (keys["arrowdown"] || keys["s"]) ay += 1;
    if (ax !== 0 || ay !== 0) {
      target.x = null;
      turtle.vx += ax * 0.9 * dt;
      turtle.vy += ay * 0.9 * dt;
    } else if (target.x !== null) {
      turtle.vx += (target.x - turtle.x) * 2.2 * dt;
      turtle.vy += (target.y - turtle.y) * 2.2 * dt;
    }
    turtle.vx *= 0.92; turtle.vy *= 0.92;
    turtle.x = Math.max(0.05, Math.min(0.95, turtle.x + turtle.vx * dt));
    turtle.y = Math.max(0.1, Math.min(0.86, turtle.y + turtle.vy * dt));
    if (Math.hypot(turtle.vx, turtle.vy) > 0.01) turtle.angle = Math.atan2(turtle.vy, turtle.vx);

    // Caustic ribbons
    ctx.strokeStyle = "rgba(126, 249, 232, 0.16)";
    ctx.lineWidth = 2;
    for (var rIdx = 0; rIdx < 3; rIdx++) {
      ctx.beginPath();
      for (var sx = 0; sx <= w; sx += 28) {
        var sy = h * (0.18 + rIdx * 0.15) + Math.sin(sx * 0.012 + t * 1.5 + rIdx) * 18;
        if (sx === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
      }
      ctx.stroke();
    }

    // Coral pillars
    var corals = [
      { x: 0.12, w: 48, h: 110, c: "#ff6b4a" },
      { x: 0.24, w: 36, h: 85, c: "#ff9f68" },
      { x: 0.78, w: 52, h: 120, c: "#ff5500" },
      { x: 0.89, w: 40, h: 90, c: "#ffd166" }
    ];
    for (var cIdx = 0; cIdx < corals.length; cIdx++) {
      var co = corals[cIdx];
      ctx.fillStyle = co.c;
      ctx.beginPath();
      ctx.roundRect(co.x * w, h - co.h, co.w, co.h + 12, 18);
      ctx.fill();
    }

    // Fish shoal
    ctx.fillStyle = "rgba(202, 240, 248, 0.75)";
    for (var fIdx = 0; fIdx < fish.length; fIdx++) {
      var f = fish[fIdx];
      f.x = (f.x + f.spd * dt) % 1.08;
      var fx = (f.x - 0.04) * w;
      var fy = f.y * h + Math.sin(t * 2.5 + fIdx) * 6;
      ctx.beginPath();
      ctx.ellipse(fx, fy, f.sz * 1.7, f.sz * 0.8, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Pearls & collision
    for (var pIdx = pearls.length - 1; pIdx >= 0; pIdx--) {
      var p = pearls[pIdx];
      p.pulse += dt * 3;
      var px = p.x * w, py = p.y * h;
      ctx.strokeStyle = "rgba(126, 249, 232, 0.65)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 14 + Math.sin(p.pulse) * 3, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = "#e0fbfc";
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.fill();

      if (Math.hypot(px - turtle.x * w, py - turtle.y * h) < 34) {
        pearls.splice(pIdx, 1);
        spawnPearl();
        pearlsCollected += 1;
        scoreEl.textContent = "PEARLS: " + pearlsCollected;
        if (window.ForkPlay) {
          window.ForkPlay.submitScore("pearls", pearlsCollected);
          if (!unlockedFirst) {
            unlockedFirst = true;
            badgeEl.textContent = "FIRST DIVE!";
            window.ForkPlay.unlockAchievement("first-dive");
          }
          if (pearlsCollected >= 5 && !unlockedFive) {
            unlockedFive = true;
            badgeEl.textContent = "REEF DRIFTER!";
            window.ForkPlay.unlockAchievement("reef-drifter");
          }
        }
      }
    }

    // Sea turtle
    ctx.save();
    ctx.translate(turtle.x * w, turtle.y * h);
    ctx.rotate(turtle.angle);
    var flap = Math.sin(t * 7) * 0.35;
    ctx.fillStyle = "#086375";
    ctx.beginPath(); ctx.ellipse(-4, -22, 16, 7, -0.5 + flap, 0, Math.PI*2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(-4, 22, 16, 7, 0.5 - flap, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = "#1dd3b0";
    ctx.strokeStyle = "#affc41";
    ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.ellipse(0, 0, 24, 16, 0, 0, Math.PI*2); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.arc(26, 0, 9, 0, Math.PI*2); ctx.fill();
    ctx.fillStyle = "#112418";
    ctx.beginPath(); ctx.arc(29, -3, 2.2, 0, Math.PI*2); ctx.fill();
    ctx.restore();

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;
}

function buildWhaleSlamHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Whale Slam</title>
<style>${COMMON_SHELL_CSS}</style>
</head>
<body>
<div class="hud">
  <div class="pill"><span>WHALE SLAM</span><span id="dist">0 m</span></div>
  <div class="pill"><span id="combo">SLAM READY</span><button class="btn" id="resetBtn" type="button">Reset</button></div>
</div>
<div class="hint">Hold SPACE / Click to dive deep, release to breach &amp; slam the ocean</div>
<canvas id="view"></canvas>
<script>
(function(){
  var canvas = document.getElementById("view");
  var ctx = canvas.getContext("2d");
  var distEl = document.getElementById("dist");
  var comboEl = document.getElementById("combo");
  var w = 0, h = 0, t = 0;

  var whale = { y: 0.62, vy: 0, angle: 0 };
  var holding = false;
  var distance = 0;
  var bestSlam = 0;
  var speed = 170;
  var particles = [];
  var rings = [];
  var unlockedSlam = false;
  var wasAboveWater = false;

  function resize(){
    w = canvas.width = Math.max(320, window.innerWidth);
    h = canvas.height = Math.max(240, window.innerHeight);
  }
  function reset(){
    whale.y = 0.62; whale.vy = 0; whale.angle = 0;
    distance = 0; bestSlam = 0; speed = 170;
    particles = []; rings = []; wasAboveWater = false;
    distEl.textContent = "0 m";
    comboEl.textContent = "SLAM READY";
  }

  window.addEventListener("resize", resize);
  window.addEventListener("keydown", function(e){
    if (e.code === "Space" || e.key === "ArrowDown") { e.preventDefault(); holding = true; }
  });
  window.addEventListener("keyup", function(e){
    if (e.code === "Space" || e.key === "ArrowDown") holding = false;
  });
  canvas.addEventListener("pointerdown", function(){ holding = true; });
  window.addEventListener("pointerup", function(){ holding = false; });
  document.getElementById("resetBtn").addEventListener("click", reset);

  resize();
  reset();
  if (window.ForkPlay) window.ForkPlay.ready();

  var last = performance.now();
  function frame(now){
    var dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    t += dt;

    var waterLine = 0.60;
    var inWater = whale.y >= waterLine;
    if (inWater) {
      if (wasAboveWater && whale.vy > 0.25) {
        var impact = Math.round(whale.vy * 140);
        speed = Math.min(460, speed + impact * 0.45);
        bestSlam += Math.max(10, impact);
        comboEl.textContent = "SPLASH +" + impact + "m/s";
        for (var p = 0; p < 18; p++) {
          particles.push({
            x: w * 0.34,
            y: h * waterLine,
            vx: (Math.random() - 0.5) * 260,
            vy: -80 - Math.random() * 240,
            life: 0.75 + Math.random() * 0.4
          });
        }
        rings.push({ x: w * 0.34, y: h * waterLine, r: 10, alpha: 1 });
        if (window.ForkPlay) {
          window.ForkPlay.submitScore("distance-m", Math.round(distance));
          if (!unlockedSlam) {
            unlockedSlam = true;
            window.ForkPlay.unlockAchievement("tidal-slam");
          }
        }
      }
      wasAboveWater = false;
      var targetVy = holding ? 0.85 : -0.78;
      whale.vy += (targetVy - whale.vy) * Math.min(1, dt * 5.2);
    } else {
      wasAboveWater = true;
      whale.vy += (holding ? 1.85 : 1.05) * dt;
    }

    whale.y = Math.max(0.12, Math.min(0.90, whale.y + whale.vy * dt));
    whale.angle = Math.atan2(whale.vy, 0.9);
    speed = Math.max(150, speed * (1 - 0.14 * dt));
    distance += (speed * dt) * 0.18;
    distEl.textContent = Math.round(distance) + " m";

    // Sky gradient
    var sky = ctx.createLinearGradient(0, 0, 0, h * waterLine);
    sky.addColorStop(0, "#2b193d");
    sky.addColorStop(0.55, "#c93b00");
    sky.addColorStop(1, "#ffd166");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h * waterLine);

    // Sun
    ctx.fillStyle = "#ffd400";
    ctx.beginPath();
    ctx.arc(w * 0.76, h * 0.32, Math.min(w, h) * 0.11, 0, Math.PI * 2);
    ctx.fill();

    // Sea
    var sea = ctx.createLinearGradient(0, h * waterLine, 0, h);
    sea.addColorStop(0, "#0f4c5c");
    sea.addColorStop(1, "#061a22");
    ctx.fillStyle = sea;
    ctx.fillRect(0, h * waterLine, w, h * (1 - waterLine));

    // Animated wave crest
    ctx.fillStyle = "#1b7a8c";
    ctx.beginPath();
    ctx.moveTo(0, h * waterLine);
    for (var x = 0; x <= w; x += 24) {
      var wy = h * waterLine + Math.sin(x * 0.02 + t * 4.5 + distance * 0.25) * 9;
      ctx.lineTo(x, wy);
    }
    ctx.lineTo(w, h * waterLine + 24);
    ctx.lineTo(0, h * waterLine + 24);
    ctx.closePath();
    ctx.fill();

    // Shockwave rings
    for (var r = rings.length - 1; r >= 0; r--) {
      var rg = rings[r];
      rg.r += 220 * dt;
      rg.alpha -= 1.4 * dt;
      if (rg.alpha <= 0) { rings.splice(r, 1); continue; }
      ctx.strokeStyle = "rgba(212, 232, 218, " + rg.alpha + ")";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.ellipse(rg.x, rg.y, rg.r, rg.r * 0.25, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Whale
    ctx.save();
    ctx.translate(w * 0.34, h * whale.y);
    ctx.rotate(whale.angle);
    ctx.fillStyle = "#233d4d";
    ctx.strokeStyle = "#f4f4f0";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.ellipse(0, 0, 44, 21, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // Tail fluke
    ctx.beginPath();
    ctx.moveTo(-40, 0);
    ctx.lineTo(-64, -18);
    ctx.lineTo(-56, 0);
    ctx.lineTo(-64, 18);
    ctx.closePath();
    ctx.fill();
    // Belly
    ctx.fillStyle = "#d4e8da";
    ctx.beginPath();
    ctx.ellipse(6, 9, 28, 8, 0, 0, Math.PI);
    ctx.fill();
    ctx.fillStyle = "#ffd400";
    ctx.beginPath();
    ctx.arc(24, -4, 3.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Splash particles
    ctx.fillStyle = "#e0fbfc";
    for (var i = particles.length - 1; i >= 0; i--) {
      var pt = particles[i];
      pt.vy += 520 * dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
      pt.life -= dt;
      if (pt.life <= 0) { particles.splice(i, 1); continue; }
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;
}

function buildJuniwickPlanetsHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Juniwick Planets</title>
<style>
  ${COMMON_SHELL_CSS}
  .toolbar {
    position: fixed; bottom: 42px; left: 50%; transform: translateX(-50%);
    display: flex; gap: 6px; z-index: 10;
  }
  .tool {
    cursor: pointer; border: 1px solid rgba(255,255,255,0.28);
    background: rgba(25,22,43,0.86); color: #fff1e6;
    border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 11px; font-weight: 700;
  }
  .tool.active { background: #c93b00; border-color: #ffd400; color: #fff; }
</style>
</head>
<body>
<div class="hud">
  <div class="pill"><span>JUNIWICK PLANETS</span><span id="count">BIOMES: 2</span></div>
  <div class="pill"><span id="badge">ORBITAL BUILDER</span><button class="btn" id="resetBtn" type="button">Reset</button></div>
</div>
<div class="toolbar">
  <button class="tool active" data-kind="cottage" type="button">Cottage</button>
  <button class="tool" data-kind="tree" type="button">Sakura</button>
  <button class="tool" data-kind="beacon" type="button">Beacon</button>
</div>
<div class="hint">Drag to spin planet · Click planet surface to place cottages &amp; sakura trees</div>
<canvas id="view"></canvas>
<script>
(function(){
  var canvas = document.getElementById("view");
  var ctx = canvas.getContext("2d");
  var countEl = document.getElementById("count");
  var badgeEl = document.getElementById("badge");
  var w = 0, h = 0, rotY = 0.4, rotX = 0.25, t = 0;
  var selectedKind = "cottage";
  var dragging = false, downX = 0, downY = 0, moved = false;
  var items = [];
  var unlockedArchitect = false;

  function resize(){
    w = canvas.width = Math.max(320, window.innerWidth);
    h = canvas.height = Math.max(240, window.innerHeight);
  }
  function reset(){
    items = [
      { lat: 0.25, lon: 0.3, kind: "cottage" },
      { lat: -0.2, lon: 1.4, kind: "tree" }
    ];
    countEl.textContent = "BIOMES: " + items.length;
  }

  var toolBtns = document.querySelectorAll(".tool");
  for (var i = 0; i < toolBtns.length; i++) {
    toolBtns[i].addEventListener("click", function(e){
      selectedKind = e.currentTarget.getAttribute("data-kind") || "cottage";
      for (var j = 0; j < toolBtns.length; j++) toolBtns[j].classList.remove("active");
      e.currentTarget.classList.add("active");
    });
  }

  canvas.addEventListener("pointerdown", function(e){
    dragging = true; moved = false; downX = e.clientX; downY = e.clientY;
  });
  window.addEventListener("pointermove", function(e){
    if (!dragging) return;
    var dx = e.clientX - downX, dy = e.clientY - downY;
    if (Math.abs(dx) + Math.abs(dy) > 4) moved = true;
    rotY += dx * 0.008;
    rotX = Math.max(-1.1, Math.min(1.1, rotX + dy * 0.006));
    downX = e.clientX; downY = e.clientY;
  });
  window.addEventListener("pointerup", function(e){
    if (!dragging) return;
    dragging = false;
    if (!moved) {
      var rect = canvas.getBoundingClientRect();
      var cx = rect.width * 0.5, cy = rect.height * 0.48;
      var radius = Math.min(rect.width, rect.height) * 0.27;
      var nx = (e.clientX - rect.left - cx) / radius;
      var ny = (e.clientY - rect.top - cy) / radius;
      if (nx * nx + ny * ny <= 0.96) {
        var lat = Math.asin(Math.max(-0.95, Math.min(0.95, -ny)));
        var lon = Math.atan2(nx, Math.sqrt(Math.max(0.01, 1 - nx*nx - ny*ny))) - rotY;
        items.push({ lat: lat, lon: lon, kind: selectedKind });
        countEl.textContent = "BIOMES: " + items.length;
        if (window.ForkPlay) {
          window.ForkPlay.submitScore("biomes-built", items.length);
          if (!unlockedArchitect && items.length >= 3) {
            unlockedArchitect = true;
            badgeEl.textContent = "PLANET ARCHITECT!";
            window.ForkPlay.unlockAchievement("planet-architect");
          }
        }
      }
    }
  });
  document.getElementById("resetBtn").addEventListener("click", reset);
  window.addEventListener("resize", resize);

  resize();
  reset();
  if (window.ForkPlay) window.ForkPlay.ready();

  var last = performance.now();
  function frame(now){
    var dt = Math.min(0.05, (now - last) / 1000);
    last = now; t += dt;
    if (!dragging) rotY += dt * 0.22;

    var bg = ctx.createRadialGradient(w*0.5, h*0.45, 20, w*0.5, h*0.5, Math.max(w, h)*0.75);
    bg.addColorStop(0, "#3a2f5c");
    bg.addColorStop(1, "#161326");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Stars
    ctx.fillStyle = "#fff1b8";
    for (var s = 0; s < 26; s++) {
      var sx = ((s * 173) % 100) / 100 * w;
      var sy = ((s * 97) % 100) / 100 * h;
      ctx.fillRect(sx, sy, 2.2, 2.2);
    }

    var cx = w * 0.5, cy = h * 0.48;
    var radius = Math.min(w, h) * 0.27;

    // Back ring
    ctx.strokeStyle = "rgba(255, 175, 204, 0.35)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.ellipse(cx, cy, radius * 1.55, radius * 0.42, -0.22, Math.PI, Math.PI * 2);
    ctx.stroke();

    // Planet sphere
    var sphere = ctx.createRadialGradient(cx - radius * 0.32, cy - radius * 0.32, radius * 0.1, cx, cy, radius);
    sphere.addColorStop(0, "#b8f2e6");
    sphere.addColorStop(0.55, "#7bdff2");
    sphere.addColorStop(1, "#4ea8de");
    ctx.fillStyle = sphere;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();

    // Orbiting moon
    var moonX = cx + Math.cos(t * 0.9) * radius * 1.6;
    var moonY = cy + Math.sin(t * 0.9) * radius * 0.45;
    ctx.fillStyle = "#ffd6a5";
    ctx.beginPath(); ctx.arc(moonX, moonY, Math.max(10, radius * 0.14), 0, Math.PI * 2); ctx.fill();

    // Project placed surface structures
    var projected = [];
    for (var idx = 0; idx < items.length; idx++) {
      var it = items[idx];
      var a = it.lon + rotY;
      var x3 = Math.cos(it.lat) * Math.sin(a);
      var y3 = -Math.sin(it.lat);
      var z3 = Math.cos(it.lat) * Math.cos(a);
      var yr = y3 * Math.cos(rotX) - z3 * Math.sin(rotX);
      var zr = y3 * Math.sin(rotX) + z3 * Math.cos(rotX);
      if (zr > -0.1) {
        projected.push({
          sx: cx + x3 * radius,
          sy: cy + yr * radius,
          z: zr,
          kind: it.kind
        });
      }
    }
    projected.sort(function(a, b){ return a.z - b.z; });

    for (var p = 0; p < projected.length; p++) {
      var pr = projected[p];
      ctx.save();
      ctx.translate(pr.sx, pr.sy);
      if (pr.kind === "cottage") {
        ctx.fillStyle = "#fff1e6";
        ctx.fillRect(-9, -10, 18, 12);
        ctx.fillStyle = "#ff5500";
        ctx.beginPath(); ctx.moveTo(-12, -10); ctx.lineTo(0, -22); ctx.lineTo(12, -10); ctx.closePath(); ctx.fill();
      } else if (pr.kind === "tree") {
        ctx.fillStyle = "#7f5539"; ctx.fillRect(-2, -10, 4, 10);
        ctx.fillStyle = "#ffafcc"; ctx.beginPath(); ctx.arc(0, -16, 10, 0, Math.PI*2); ctx.fill();
      } else {
        ctx.fillStyle = "#ffd400"; ctx.fillRect(-3, -18, 6, 18);
        ctx.fillStyle = "#7ef9e8"; ctx.beginPath(); ctx.arc(0, -20, 6, 0, Math.PI*2); ctx.fill();
      }
      ctx.restore();
    }

    // Front ring arc
    ctx.strokeStyle = "rgba(255, 175, 204, 0.55)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.ellipse(cx, cy, radius * 1.55, radius * 0.42, -0.22, 0, Math.PI);
    ctx.stroke();

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;
}

function buildEyesOfASquirrelHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Eyes of a Squirrel</title>
<style>${COMMON_SHELL_CSS}</style>
</head>
<body>
<div class="hud">
  <div class="pill"><span>EYES OF A SQUIRREL</span><span id="acorns">ACORNS: 0</span></div>
  <div class="pill"><span id="badge">CANOPY FPV</span><button class="btn" id="resetBtn" type="button">Reset</button></div>
</div>
<div class="hint">WASD / Arrows to sprint · Q / E or Drag to look · SPACE to leap</div>
<canvas id="view"></canvas>
<script>
(function(){
  var canvas = document.getElementById("view");
  var ctx = canvas.getContext("2d");
  var acornsEl = document.getElementById("acorns");
  var badgeEl = document.getElementById("badge");
  var w = 0, h = 0, t = 0;

  var player = { x: 0, z: 0, y: 0, vy: 0, yaw: 0, grounded: true };
  var keys = {};
  var branches = [
    { x: 0, z: 0, w: 3.5, l: 7 },
    { x: 2.2, z: 6.5, w: 2.8, l: 6 },
    { x: -1.8, z: 12.5, w: 3.0, l: 6 },
    { x: 1.5, z: 18.5, w: 3.4, l: 6.5 },
    { x: 0, z: 25.0, w: 4.0, l: 7 }
  ];
  var acorns = [];
  var leaves = [];
  var score = 0;
  var unlockedLeaper = false;

  function resize(){
    w = canvas.width = Math.max(320, window.innerWidth);
    h = canvas.height = Math.max(240, window.innerHeight);
  }
  function reset(){
    player.x = 0; player.z = 0; player.y = 0; player.vy = 0; player.yaw = 0; player.grounded = true;
    score = 0;
    acorns = [
      { x: 0, z: 3.2, got: false },
      { x: 2.2, z: 7.5, got: false },
      { x: -1.8, z: 13.5, got: false },
      { x: 1.5, z: 19.5, got: false },
      { x: 0, z: 26.0, got: false }
    ];
    leaves = [];
    for (var i = 0; i < 16; i++) {
      leaves.push({ x: Math.random(), y: Math.random(), sp: 0.08 + Math.random() * 0.12 });
    }
    acornsEl.textContent = "ACORNS: 0";
  }

  var dragging = false, lastX = 0;
  canvas.addEventListener("pointerdown", function(e){ dragging = true; lastX = e.clientX; });
  window.addEventListener("pointermove", function(e){
    if (!dragging) return;
    player.yaw += (e.clientX - lastX) * 0.005;
    lastX = e.clientX;
  });
  window.addEventListener("pointerup", function(){ dragging = false; });
  window.addEventListener("keydown", function(e){
    keys[e.key.toLowerCase()] = true;
    if (e.code === "Space" && player.grounded) {
      e.preventDefault();
      player.vy = 5.4;
      player.grounded = false;
    }
  });
  window.addEventListener("keyup", function(e){ keys[e.key.toLowerCase()] = false; });
  document.getElementById("resetBtn").addEventListener("click", reset);
  window.addEventListener("resize", resize);

  resize();
  reset();
  if (window.ForkPlay) window.ForkPlay.ready();

  function project(wx, wy, wz){
    var dx = wx - player.x;
    var dz = wz - player.z;
    var cos = Math.cos(-player.yaw), sin = Math.sin(-player.yaw);
    var rx = dx * cos - dz * sin;
    var rz = dx * sin + dz * cos;
    if (rz < 0.35) return null;
    var scale = (h * 0.78) / rz;
    return {
      x: w * 0.5 + rx * scale,
      y: h * 0.52 - (wy - player.y - 1.1) * scale,
      s: scale,
      z: rz
    };
  }

  var last = performance.now();
  function frame(now){
    var dt = Math.min(0.05, (now - last) / 1000);
    last = now; t += dt;

    if (keys["q"] || keys["arrowleft"]) player.yaw -= 1.8 * dt;
    if (keys["e"] || keys["arrowright"]) player.yaw += 1.8 * dt;
    var fwd = (keys["w"] || keys["arrowup"] ? 1 : 0) - (keys["s"] || keys["arrowdown"] ? 1 : 0);
    var strafe = (keys["d"] ? 1 : 0) - (keys["a"] ? 1 : 0);
    var spd = 5.5;
    player.x += (Math.sin(player.yaw) * fwd + Math.cos(player.yaw) * strafe) * spd * dt;
    player.z += (Math.cos(player.yaw) * fwd - Math.sin(player.yaw) * strafe) * spd * dt;

    player.vy -= 12.5 * dt;
    player.y += player.vy * dt;
    if (player.y <= 0) { player.y = 0; player.vy = 0; player.grounded = true; }
    if (player.z > 29) player.z = 0;

    // Sky
    var sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#ffd166");
    sky.addColorStop(0.55, "#f4a261");
    sky.addColorStop(1, "#4a250b");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);

    // Canopy foliage silhouettes
    ctx.fillStyle = "rgba(201, 59, 0, 0.55)";
    for (var c = 0; c < 6; c++) {
      var cx = ((c * 0.22) - player.yaw * 0.15) * w;
      ctx.beginPath(); ctx.arc(cx, h * 0.16 + (c % 2) * 28, 76, 0, Math.PI * 2); ctx.fill();
    }

    // Branches
    for (var b = 0; b < branches.length; b++) {
      var br = branches[b];
      var p1 = project(br.x - br.w * 0.5, 0, br.z);
      var p2 = project(br.x + br.w * 0.5, 0, br.z);
      var p3 = project(br.x + br.w * 0.5, 0, br.z + br.l);
      var p4 = project(br.x - br.w * 0.5, 0, br.z + br.l);
      if (p1 && p2 && p3 && p4) {
        ctx.fillStyle = "#6c4325";
        ctx.strokeStyle = "#3d2310";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y);
        ctx.lineTo(p3.x, p3.y); ctx.lineTo(p4.x, p4.y);
        ctx.closePath();
        ctx.fill(); ctx.stroke();
      }
    }

    // Acorns
    for (var a = 0; a < acorns.length; a++) {
      var ac = acorns[a];
      if (ac.got) continue;
      if (Math.hypot(ac.x - player.x, ac.z - player.z) < 1.75) {
        ac.got = true;
        score += 1;
        acornsEl.textContent = "ACORNS: " + score;
        if (window.ForkPlay) {
          window.ForkPlay.submitScore("acorns", score);
          if (!unlockedLeaper) {
            unlockedLeaper = true;
            badgeEl.textContent = "CANOPY LEAPER!";
            window.ForkPlay.unlockAchievement("canopy-leaper");
          }
        }
        continue;
      }
      var pa = project(ac.x, 0.7 + Math.sin(t * 4 + a) * 0.14, ac.z);
      if (pa) {
        var r = Math.max(6, Math.min(28, pa.s * 0.25));
        ctx.fillStyle = "#ffd400";
        ctx.beginPath(); ctx.ellipse(pa.x, pa.y, r * 0.85, r, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#5a351b";
        ctx.beginPath(); ctx.ellipse(pa.x, pa.y - r * 0.55, r * 0.95, r * 0.45, 0, Math.PI, Math.PI * 2); ctx.fill();
      }
    }

    // Falling leaves
    ctx.fillStyle = "#c93b00";
    for (var l = 0; l < leaves.length; l++) {
      var lf = leaves[l];
      lf.y = (lf.y + lf.sp * dt) % 1;
      ctx.beginPath();
      ctx.ellipse((lf.x * w + Math.sin(t * 2 + l) * 14), lf.y * h, 5, 3, t + l, 0, Math.PI * 2);
      ctx.fill();
    }

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
</script>
</body>
</html>`;
}

export function getBuiltinShowcaseSandboxBuild(slug: string): BuiltinSandboxBuildSpec | null {
  switch (slug) {
    case "coral-drift":
      return {
        runtimeType: "WEBGL",
        entryFile: "index.html",
        inlineHtml: buildCoralDriftHtml(),
        filesJson: {},
        allowPointerLock: false,
        allowAudio: true,
        sdkVersion: "2.0",
      };
    case "whale-slam":
      return {
        runtimeType: "CANVAS",
        entryFile: "index.html",
        inlineHtml: buildWhaleSlamHtml(),
        filesJson: {},
        allowPointerLock: false,
        allowAudio: true,
        sdkVersion: "2.0",
      };
    case "juniwick-planets":
      return {
        runtimeType: "HTML5",
        entryFile: "index.html",
        inlineHtml: buildJuniwickPlanetsHtml(),
        filesJson: {},
        allowPointerLock: false,
        allowAudio: true,
        sdkVersion: "2.0",
      };
    case "eyes-of-a-squirrel":
      return {
        runtimeType: "CANVAS",
        entryFile: "index.html",
        inlineHtml: buildEyesOfASquirrelHtml(),
        filesJson: {},
        allowPointerLock: true,
        allowAudio: true,
        sdkVersion: "2.0",
      };
    default:
      return null;
  }
}
