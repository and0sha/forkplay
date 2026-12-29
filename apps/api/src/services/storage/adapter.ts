import { createHash, createHmac, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { ApiErrorCode, type StorageBackend, type UploadPurpose } from "@forkplay/shared";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/errors.js";

export interface PutObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  purpose?: UploadPurpose;
}

export interface PutObjectResult {
  storageBackend: StorageBackend;
  storageKey: string;
  publicUrl: string;
}

export interface CopyObjectInput {
  sourceKey: string;
  destinationKey: string;
  contentType: string;
  contentDisposition?: string;
  purpose?: UploadPurpose;
  ifMatchEtag?: string;
}

export interface GetObjectResult {
  buffer: Buffer;
  stream: Readable;
  contentType: string;
  sizeBytes: number;
  etag?: string;
}

export interface PresignUploadInput {
  key: string;
  contentType: string;
  sizeBytes: number;
  purpose?: UploadPurpose;
  contentDisposition?: string;
  expiresInSeconds?: number;
}

export interface PresignUploadResult {
  storageBackend: StorageBackend;
  storageKey: string;
  uploadUrl: string;
  method: "PUT" | "POST";
  headers: Record<string, string>;
  publicUrl: string;
}

export interface StorageAdapter {
  readonly backend: StorageBackend;
  putObject(input: PutObjectInput): Promise<PutObjectResult>;
  copyObject?(input: CopyObjectInput): Promise<PutObjectResult>;
  getObjectStream(key: string): Promise<GetObjectResult | null>;
  deleteObject(key: string): Promise<void>;
  createPresignedUploadUrl(input: PresignUploadInput): Promise<PresignUploadResult>;
}

const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;
export const ATTACHMENT_PURPOSES = new Set<UploadPurpose>([
  "BUILD_BINARY",
  "SOURCE_ARCHIVE",
  "SANDBOX_BUNDLE",
]);

const ATTACHMENT_KEY_PREFIXES = Array.from(ATTACHMENT_PURPOSES).map((p) => `${p.toLowerCase()}/`);

export function isPrivateStorageKey(safeKey: string, purpose?: UploadPurpose): boolean {
  if (purpose && ATTACHMENT_PURPOSES.has(purpose)) {
    return true;
  }
  if (safeKey.startsWith("quarantine/")) {
    return true;
  }
  const stripped = safeKey.replace(/^(?:quarantine|clean)\//, "");
  return ATTACHMENT_KEY_PREFIXES.some((prefix) => stripped.startsWith(prefix));
}

export const INLINE_SAFE_MEDIA_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
]);

export function resolveS3ContentDisposition(
  contentType: string,
  purpose?: UploadPurpose,
  explicitDisposition?: string,
): string | undefined {
  const baseMime = contentType.split(";")[0]!.trim().toLowerCase();
  if ((purpose && ATTACHMENT_PURPOSES.has(purpose)) || !INLINE_SAFE_MEDIA_MIMES.has(baseMime)) {
    return "attachment";
  }
  return explicitDisposition;
}

function assertSafeHeaderValue(raw: string, label: string): string {
  const trimmed = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `${label} contains invalid control characters`,
    );
  }
  return trimmed;
}

/**
 * Normalizes and validates a storage key against path traversal, null bytes,
 * backslash injection, and absolute paths.
 */
export function normalizeStorageKey(rawKey: string): string {
  let decoded = rawKey;
  try {
    decoded = decodeURIComponent(rawKey);
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed storage key encoding");
  }

  if (
    !decoded ||
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.startsWith("/") ||
    /^[a-zA-Z]:/.test(decoded)
  ) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid storage key");
  }

  const trimmed = decoded.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 500) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Storage key length out of bounds");
  }

  const segments = trimmed.split("/");
  if (segments.length === 0 || segments.length > 8) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid storage key path depth");
  }

  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !SAFE_SEGMENT_REGEX.test(seg)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Storage key contains invalid path segment",
      );
    }
    if (seg.endsWith(".meta.json")) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Reserved storage metadata key");
    }
  }

  return segments.join("/");
}

export function sanitizeUploadFilename(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || "upload.bin";
}

export function buildStorageKey(purpose: UploadPurpose, filename: string): string {
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const safeName = sanitizeUploadFilename(filename);
  const key = `${purpose.toLowerCase()}/${ym}/${randomUUID()}-${safeName}`;
  return normalizeStorageKey(key);
}

function inferContentTypeFromKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

export class LocalDiskStorageAdapter implements StorageAdapter {
  public readonly backend: StorageBackend = "LOCAL";
  private readonly rootDir: string;

  constructor(rootDir: string = env.LOCAL_UPLOAD_DIR) {
    this.rootDir = path.resolve(rootDir);
  }

  private async resolveContainedPath(rawKey: string): Promise<{
    safeKey: string;
    filePath: string;
    metaPath: string;
  }> {
    const safeKey = normalizeStorageKey(rawKey);
    await mkdir(this.rootDir, { recursive: true });
    const canonicalRoot = await realpath(this.rootDir);

    const filePath = path.resolve(canonicalRoot, safeKey);
    const metaPath = `${filePath}.meta.json`;
    const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;

    if (!filePath.startsWith(prefix) || !metaPath.startsWith(prefix)) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Storage path escaped root directory");
    }

    return { safeKey, filePath, metaPath };
  }

  async putObject(input: PutObjectInput): Promise<PutObjectResult> {
    const { safeKey, filePath, metaPath } = await this.resolveContainedPath(input.key);
    const parentDir = path.dirname(filePath);
    await mkdir(parentDir, { recursive: true });

    const canonicalRoot = await realpath(this.rootDir);
    const canonicalParent = await realpath(parentDir);
    const prefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
    if (canonicalParent !== canonicalRoot && !canonicalParent.startsWith(prefix)) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Symlink escape detected");
    }

    await writeFile(filePath, input.body, { mode: 0o644 });
    await writeFile(
      metaPath,
      JSON.stringify({
        contentType: input.contentType,
        sizeBytes: input.body.length,
      }),
      "utf8",
    );

    return {
      storageBackend: "LOCAL",
      storageKey: safeKey,
      publicUrl: `/api/uploads/files/${safeKey}`,
    };
  }

  async getObjectStream(key: string): Promise<GetObjectResult | null> {
    const { safeKey, filePath, metaPath } = await this.resolveContainedPath(key);

    try {
      const stat = await lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return null;
      }
      const canonicalRoot = await realpath(this.rootDir);
      const canonicalFile = await realpath(filePath);
      const prefix = canonicalRoot.endsWith(path.sep)
        ? canonicalRoot
        : `${canonicalRoot}${path.sep}`;
      if (!canonicalFile.startsWith(prefix)) {
        return null;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return null;
      }
      throw err;
    }

    const buffer = await readFile(filePath);
    let contentType = inferContentTypeFromKey(safeKey);
    try {
      const metaRaw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(metaRaw) as { contentType?: string };
      if (typeof meta.contentType === "string" && meta.contentType.trim()) {
        contentType = meta.contentType.trim();
      }
    } catch {
      // Fallback to extension-inferred MIME type
    }

    return {
      buffer,
      stream: Readable.from(buffer),
      contentType,
      sizeBytes: buffer.length,
    };
  }

  async deleteObject(key: string): Promise<void> {
    const { filePath, metaPath } = await this.resolveContainedPath(key);
    await rm(filePath, { force: true });
    await rm(metaPath, { force: true });
  }

  async createPresignedUploadUrl(input: PresignUploadInput): Promise<PresignUploadResult> {
    const safeKey = normalizeStorageKey(input.key);
    return {
      storageBackend: "LOCAL",
      storageKey: safeKey,
      uploadUrl: "/api/uploads/direct",
      method: "POST",
      headers: {},
      publicUrl: `/api/uploads/files/${safeKey}`,
    };
  }
}

export interface S3R2Config {
  endpoint: string;
  bucket: string;
  privateBucket?: string;
  privateEndpoint?: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeS3Key(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function toAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function getSigningKey(secretKey: string, dateStamp: string, region: string, service = "s3") {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

export class S3R2StorageAdapter implements StorageAdapter {
  public readonly backend: StorageBackend = "S3_R2";
  private readonly endpointUrl: URL;
  private readonly privateEndpointUrl: URL;
  private readonly bucket: string;
  private readonly privateBucket: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly publicBaseUrl: string;

  constructor(config: S3R2Config) {
    if (
      !config.endpoint.trim() ||
      !config.bucket.trim() ||
      !config.accessKeyId.trim() ||
      !config.secretAccessKey.trim()
    ) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "S3/R2 storage selected but endpoint, bucket, or credentials are missing",
      );
    }
    this.endpointUrl = new URL(config.endpoint.trim().replace(/\/+$/, ""));
    this.privateEndpointUrl = config.privateEndpoint?.trim()
      ? new URL(config.privateEndpoint.trim().replace(/\/+$/, ""))
      : this.endpointUrl;
    this.bucket = config.bucket.trim();
    this.privateBucket = config.privateBucket?.trim() || this.bucket;
    this.region = config.region.trim() || "auto";
    this.accessKeyId = config.accessKeyId.trim();
    this.secretAccessKey = config.secretAccessKey.trim();
    this.publicBaseUrl = (config.publicBaseUrl ?? "").trim().replace(/\/+$/, "");
  }

  private resolveTarget(
    safeKey: string,
    purpose?: UploadPurpose,
  ): { bucket: string; endpointUrl: URL; isPrivate: boolean } {
    const isPrivate = isPrivateStorageKey(safeKey, purpose);
    return {
      bucket: isPrivate ? this.privateBucket : this.bucket,
      endpointUrl: isPrivate ? this.privateEndpointUrl : this.endpointUrl,
      isPrivate,
    };
  }

  private buildObjectEndpoint(
    safeKey: string,
    purpose?: UploadPurpose,
  ): { url: URL; canonicalUri: string; host: string; bucket: string; isPrivate: boolean } {
    const target = this.resolveTarget(safeKey, purpose);
    const basePath = target.endpointUrl.pathname.replace(/\/+$/, "");
    const encodedKey = encodeS3Key(safeKey);
    const canonicalUri = `${basePath}/${encodeURIComponent(target.bucket)}/${encodedKey}`;
    const url = new URL(target.endpointUrl.origin + canonicalUri);
    return {
      url,
      canonicalUri,
      host: target.endpointUrl.host,
      bucket: target.bucket,
      isPrivate: target.isPrivate,
    };
  }

  public buildPublicUrl(safeKey: string, purpose?: UploadPurpose): string {
    if (isPrivateStorageKey(safeKey, purpose)) {
      return `/api/uploads/files/${safeKey}`;
    }
    const encodedKey = encodeS3Key(safeKey);
    if (this.publicBaseUrl) {
      return `${this.publicBaseUrl}/${encodedKey}`;
    }
    return this.buildObjectEndpoint(safeKey, purpose).url.toString();
  }

  private signHeaders(params: {
    method: "GET" | "PUT" | "DELETE";
    canonicalUri: string;
    host?: string;
    payloadHash: string;
    contentType?: string;
    contentDisposition?: string;
    extraHeaders?: Record<string, string>;
    now?: Date;
  }): Record<string, string> {
    const now = params.now ?? new Date();
    const { amzDate, dateStamp } = toAmzDate(now);
    const host = params.host ?? this.endpointUrl.host;

    const headerMap: Record<string, string> = {
      host,
      "x-amz-content-sha256": params.payloadHash,
      "x-amz-date": amzDate,
    };
    const safeContentType = params.contentType
      ? assertSafeHeaderValue(params.contentType, "contentType")
      : undefined;
    if (safeContentType) {
      headerMap["content-type"] = safeContentType;
    }
    const safeDisposition = params.contentDisposition
      ? assertSafeHeaderValue(params.contentDisposition, "contentDisposition")
      : undefined;
    if (safeDisposition) {
      headerMap["content-disposition"] = safeDisposition;
    }
    const safeExtraHeaders: Record<string, string> = {};
    if (params.extraHeaders) {
      for (const [rawKey, rawVal] of Object.entries(params.extraHeaders)) {
        const lowerKey = rawKey.trim().toLowerCase();
        const safeVal = assertSafeHeaderValue(rawVal, lowerKey);
        headerMap[lowerKey] = safeVal;
        safeExtraHeaders[lowerKey] = safeVal;
      }
    }

    const sortedKeys = Object.keys(headerMap).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");

    const canonicalRequest = [
      params.method,
      params.canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      params.payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = getSigningKey(this.secretAccessKey, dateStamp, this.region, "s3");
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const out: Record<string, string> = {
      "x-amz-content-sha256": params.payloadHash,
      "x-amz-date": amzDate,
      ...safeExtraHeaders,
      Authorization: authorization,
    };
    if (safeContentType) {
      out["Content-Type"] = safeContentType;
    }
    if (safeDisposition) {
      out["Content-Disposition"] = safeDisposition;
    }
    return out;
  }

  async putObject(input: PutObjectInput): Promise<PutObjectResult> {
    const safeKey = normalizeStorageKey(input.key);
    const { url, canonicalUri, host } = this.buildObjectEndpoint(safeKey, input.purpose);
    const payloadHash = sha256Hex(input.body);
    const contentDisposition = resolveS3ContentDisposition(input.contentType, input.purpose);
    const headers = this.signHeaders({
      method: "PUT",
      canonicalUri,
      host,
      payloadHash,
      contentType: input.contentType,
      contentDisposition,
    });

    const res = await fetch(url, {
      method: "PUT",
      headers,
      body: new Uint8Array(input.body),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `S3/R2 upload failed (${res.status}): ${errBody.slice(0, 200)}`,
      );
    }

    return {
      storageBackend: "S3_R2",
      storageKey: safeKey,
      publicUrl: this.buildPublicUrl(safeKey, input.purpose),
    };
  }

  async copyObject(input: CopyObjectInput): Promise<PutObjectResult> {
    const safeSourceKey = normalizeStorageKey(input.sourceKey);
    const safeDestKey = normalizeStorageKey(input.destinationKey);
    const sourceTarget = this.resolveTarget(safeSourceKey, input.purpose);
    const { url, canonicalUri, host } = this.buildObjectEndpoint(safeDestKey, input.purpose);
    const copySource = `/${encodeURIComponent(sourceTarget.bucket)}/${encodeS3Key(safeSourceKey)}`;
    const safeContentType = assertSafeHeaderValue(input.contentType, "contentType");
    const contentDisposition = resolveS3ContentDisposition(
      safeContentType,
      input.purpose,
      input.contentDisposition,
    );
    const payloadHash = sha256Hex("");
    const extraHeaders: Record<string, string> = {
      "x-amz-copy-source": copySource,
      "x-amz-metadata-directive": "REPLACE",
    };
    if (input.ifMatchEtag) {
      extraHeaders["x-amz-copy-source-if-match"] = input.ifMatchEtag;
    }
    const headers = this.signHeaders({
      method: "PUT",
      canonicalUri,
      host,
      payloadHash,
      contentType: safeContentType,
      contentDisposition,
      extraHeaders,
    });

    const res = await fetch(url, {
      method: "PUT",
      headers,
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        `S3/R2 copyObject failed (${res.status}): ${errBody.slice(0, 200)}`,
      );
    }

    return {
      storageBackend: "S3_R2",
      storageKey: safeDestKey,
      publicUrl: this.buildPublicUrl(safeDestKey, input.purpose),
    };
  }

  async getObjectStream(key: string): Promise<GetObjectResult | null> {
    const safeKey = normalizeStorageKey(key);
    const { url, canonicalUri, host } = this.buildObjectEndpoint(safeKey);
    const payloadHash = sha256Hex("");
    const headers = this.signHeaders({
      method: "GET",
      canonicalUri,
      host,
      payloadHash,
    });

    const res = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(30_000),
    });

    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new AppError(502, ApiErrorCode.INTERNAL_ERROR, `S3/R2 fetch failed (${res.status})`);
    }

    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    const contentType = res.headers.get("content-type") || inferContentTypeFromKey(safeKey);
    const etag = res.headers.get("etag") ?? undefined;

    return {
      buffer,
      stream: Readable.from(buffer),
      contentType,
      sizeBytes: buffer.length,
      ...(etag ? { etag } : {}),
    };
  }

  async deleteObject(key: string): Promise<void> {
    const safeKey = normalizeStorageKey(key);
    const { url, canonicalUri, host } = this.buildObjectEndpoint(safeKey);
    const payloadHash = sha256Hex("");
    const headers = this.signHeaders({
      method: "DELETE",
      canonicalUri,
      host,
      payloadHash,
    });

    await fetch(url, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
  }

  async createPresignedUploadUrl(input: PresignUploadInput): Promise<PresignUploadResult> {
    const safeKey = normalizeStorageKey(input.key);
    const safeContentType = assertSafeHeaderValue(input.contentType, "contentType");
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "sizeBytes must be a positive integer",
      );
    }
    const contentLength = String(input.sizeBytes);
    const rawDisposition = resolveS3ContentDisposition(
      safeContentType,
      input.purpose,
      input.contentDisposition,
    );
    const safeDisposition = rawDisposition
      ? assertSafeHeaderValue(rawDisposition, "contentDisposition")
      : undefined;

    const { url, canonicalUri, host } = this.buildObjectEndpoint(safeKey, input.purpose);
    const expires = Math.max(60, Math.min(3600, input.expiresInSeconds ?? 600));
    const { amzDate, dateStamp } = toAmzDate(new Date());
    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;

    const signedHeaderMap: Record<string, string> = {
      "content-length": contentLength,
      "content-type": safeContentType,
      host,
    };
    if (safeDisposition) {
      signedHeaderMap["content-disposition"] = safeDisposition;
    }

    const sortedHeaderKeys = Object.keys(signedHeaderMap).sort();
    const signedHeaders = sortedHeaderKeys.join(";");
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${signedHeaderMap[k]}\n`).join("");

    const queryPairs: Array<[string, string]> = [
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${this.accessKeyId}/${credentialScope}`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", signedHeaders],
    ].sort((a, b) => a[0]!.localeCompare(b[0]!)) as Array<[string, string]>;

    const canonicalQueryString = queryPairs
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&");

    const canonicalRequest = [
      "PUT",
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      "UNSIGNED-PAYLOAD",
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = getSigningKey(this.secretAccessKey, dateStamp, this.region, "s3");
    const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

    const signedUrl = `${url.origin}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;

    const headers: Record<string, string> = {
      "Content-Type": safeContentType,
      "Content-Length": contentLength,
    };
    if (safeDisposition) {
      headers["Content-Disposition"] = safeDisposition;
    }

    return {
      storageBackend: "S3_R2",
      storageKey: safeKey,
      uploadUrl: signedUrl,
      method: "PUT",
      headers,
      publicUrl: this.buildPublicUrl(safeKey, input.purpose),
    };
  }
}

export function getStorageAdapter(): StorageAdapter {
  if (env.STORAGE_BACKEND === "s3") {
    return new S3R2StorageAdapter({
      endpoint: env.S3_ENDPOINT,
      bucket: env.S3_BUCKET,
      privateBucket: env.S3_PRIVATE_BUCKET,
      privateEndpoint: env.S3_PRIVATE_ENDPOINT,
      region: env.S3_REGION,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      publicBaseUrl: env.S3_PUBLIC_BASE_URL,
    });
  }
  return new LocalDiskStorageAdapter(env.LOCAL_UPLOAD_DIR);
}
