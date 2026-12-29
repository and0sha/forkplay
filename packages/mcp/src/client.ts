import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isIP, isIPv4 } from "node:net";
import path from "node:path";
import {
  buildBountyPrSigningMessage,
  DirectUploadJsonRequestSchema,
  ForkPlayManifestSchema,
  type BountyStatus,
  type CoAuthorSplit,
  type ForkPlayManifest,
  type RegisterForkRequest,
  type SourceFileSnapshot,
  type SubmitBountyPrRequest,
  type UploadedAssetSummary,
  type UploadPurpose,
} from "@forkplay/shared";
import {
  compareFingerprints,
  fingerprintCodebase,
  type CodebaseFingerprint,
  type ProvenanceComparisonResult,
} from "@forkplay/provenance";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export const DEFAULT_API_BASE_URL = "http://127.0.0.1:3001";
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const SIWE_NONCE_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_SOURCE_TOTAL_BYTES = 10 * 1024 * 1024;

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "169.254.169.254",
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number.parseInt(segment, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Hextets(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf("%");
  const ip = zoneIdx === -1 ? rawIp : rawIp.slice(0, zoneIdx);
  const dblIdx = ip.indexOf("::");
  if (dblIdx !== -1 && ip.indexOf("::", dblIdx + 2) !== -1) {
    return null;
  }

  const parseGroup = (group: string): number[] | null => {
    if (!group) return [];
    const tokens = group.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !isIPv4(tok)) return null;
        const octets = tok.split(".").map((n) => Number.parseInt(n, 10));
        out.push(((octets[0]! << 8) | octets[1]!) >>> 0);
        out.push(((octets[2]! << 8) | octets[3]!) >>> 0);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (dblIdx === -1) {
    const hextets = parseGroup(ip);
    return hextets && hextets.length === 8 ? hextets : null;
  }

  const left = parseGroup(ip.slice(0, dblIdx));
  const right = parseGroup(ip.slice(dblIdx + 2));
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const h = expandIpv6Hextets(ip);
  if (!h) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const allZeroPrefix = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  // :: (unspecified) and ::1 (loopback) and ::/96
  if (allZeroPrefix) {
    if ((h6 === 0 && h7 === 0) || (h6 === 0 && h7 === 1)) return true;
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const ipv4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isPrivateOrReservedIpv4(ipv4);
  }
  // 64:ff9b::/96 (NAT64)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }
  // 2001::/32 (Teredo) and 2002::/16 (6to4)
  if ((h0 === 0x2001 && h1 === 0x0000) || h0 === 0x2002) return true;
  // fc00::/7 (ULA)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local) and fec0::/10 (site-local)
  if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((h0 & 0xff00) === 0xff00) return true;
  return false;
}

export function validateApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("apiBaseUrl cannot be empty.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid apiBaseUrl: "${rawUrl}"`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("Refusing apiBaseUrl with embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Refusing apiBaseUrl with query string or fragment.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol "${parsed.protocol}" in apiBaseUrl.`);
  }

  const rawHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!rawHost) {
    throw new Error("apiBaseUrl is missing a hostname.");
  }
  if (METADATA_HOSTNAMES.has(rawHost)) {
    throw new Error(`Refusing metadata/internal hostname in apiBaseUrl: "${rawHost}".`);
  }

  const isProd = process.env.NODE_ENV === "production";
  const isDevLocalHost = rawHost === "localhost" || rawHost === "127.0.0.1" || rawHost === "::1";

  if (parsed.protocol === "http:") {
    if (isProd) {
      throw new Error("Refusing insecure http:// apiBaseUrl in production; https:// is required.");
    }
    if (!isDevLocalHost) {
      throw new Error(
        `Refusing non-local http:// apiBaseUrl ("${rawHost}"); use https:// or http://localhost / http://127.0.0.1 in development.`,
      );
    }
  } else {
    if (isProd && isDevLocalHost) {
      throw new Error(`Refusing local/loopback apiBaseUrl ("${rawHost}") in production.`);
    }
    if (!isDevLocalHost) {
      const ipKind = isIP(rawHost);
      if (ipKind === 4 && isPrivateOrReservedIpv4(rawHost)) {
        throw new Error(`Refusing private or reserved IPv4 address in apiBaseUrl: "${rawHost}".`);
      }
      if (ipKind === 6 && isPrivateOrReservedIpv6(rawHost)) {
        throw new Error(`Refusing private or reserved IPv6 address in apiBaseUrl: "${rawHost}".`);
      }
      if (
        ipKind === 0 &&
        (!rawHost.includes(".") || rawHost.endsWith(".local") || rawHost.endsWith(".internal"))
      ) {
        throw new Error(`Refusing internal or single-label hostname in apiBaseUrl: "${rawHost}".`);
      }
    }
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

const CODE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".rs",
  ".cpp",
  ".cc",
  ".cxx",
  ".c",
  ".h",
  ".hpp",
  ".gd",
  ".cs",
  ".py",
  ".go",
  ".lua",
  ".glsl",
  ".wgsl",
  ".sol",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  ".git",
  ".next",
  ".turbo",
  "coverage",
  "vendor",
  ".forkplay-uploads",
  "out",
  "cache",
]);

export interface ForkPlayClientOptions {
  apiBaseUrl?: string;
  token?: string;
  fetchFn?: typeof fetch;
}

export interface BountySummaryItem {
  id: string;
  projectId: string;
  title: string;
  description: string;
  githubIssueOwner: string;
  githubIssueRepo: string;
  githubIssueNumber: number;
  deadline: string;
  status: BountyStatus;
  totalEscrowedUsdc: string;
  submissionsCount?: number;
  project?: {
    id: string;
    slug: string;
    title: string;
    engine: string;
  };
}

export interface AgentContextPayload {
  project: {
    id: string;
    slug: string;
    title: string;
    engine: string;
    language: string;
    githubOwner: string;
    githubRepo: string;
    defaultMinUpstreamBps: number;
  };
  forkplayJson: ForkPlayManifest;
  projectManifest: ForkPlayManifest;
  forkManifestTemplate: ForkPlayManifest;
  systemPrompt: string;
  cliSnippet: string;
  openBounties: BountySummaryItem[];
  protocolEndpoints: Record<string, string>;
}

export interface ProjectFingerprintPayload {
  slug: string;
  simhash64: string;
  winnowingHashes: string[];
  fileCount: number;
}

export interface PreRegistrationMatch {
  matchedProjectId: string;
  matchedProjectSlug: string;
  matchedProjectTitle: string;
  jaccardScore: number;
  simhashDistance: number;
  matchedFileCount: number;
  sampleMatchedHashes: string[];
  isSuspectedParasite: boolean;
}

export interface PreRegistrationCheckResponse {
  simhash64: string;
  fileCount: number;
  parentSlug: string | null;
  hasUpstreamDeclaration: boolean;
  isSuspectedParasite: boolean;
  highestMatch: PreRegistrationMatch | null;
  matches: PreRegistrationMatch[];
}

export interface LocalWinnowingCheckOutcome {
  targetDir: string;
  fileCount: number;
  localFingerprint: CodebaseFingerprint;
  manifest: ForkPlayManifest | null;
  manifestError: string | null;
  resolvedParentSlug: string | null;
  checkResult: PreRegistrationCheckResponse;
}

export interface SignedBountyPrResult {
  bountyId: string;
  prNumber: number;
  prAuthorWallet: `0x${string}`;
  message: string;
  signature: Hex;
  submitted: boolean;
  submissionResponse?: unknown;
}

export class ForkPlayHttpError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ForkPlayHttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function inferMimeType(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "application/gzip";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  return "application/octet-stream";
}

const UPLOAD_SECRET_FILENAME_PATTERNS: RegExp[] = [
  /^\.env(?:$|\.)/i,
  /\.env$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|secret)$/i,
  /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts)(?:\.|$)/i,
  /^(?:credentials|secrets|service-account)(?:\.|$)/i,
  /^\.(?:npmrc|pypirc|netrc|htpasswd|git-credentials|bash_history|zsh_history)$/i,
  /^(?:shadow|passwd|htpasswd)$/i,
];

const UPLOAD_PURPOSE_ALLOWED_EXTENSIONS: Record<UploadPurpose, readonly string[]> = {
  BUILD_BINARY: [".zip", ".tar.gz", ".tgz", ".exe", ".bin", ".appimage", ".dmg", ".pck", ".wasm"],
  SANDBOX_BUNDLE: [".zip"],
  COVER_IMAGE: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
  MEDIA_SCREENSHOT: [".png", ".jpg", ".jpeg", ".webp", ".gif"],
  MEDIA_VIDEO: [".mp4", ".webm"],
  SOURCE_ARCHIVE: [".zip", ".tar.gz", ".tgz", ".tar"],
};

async function assertSafeUploadFileTarget(
  rawFilePath: string,
  safePath: string,
  workspaceRoot: string,
  purpose: UploadPurpose,
): Promise<void> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const realRoot = await realpath(resolvedRoot);
  const rawRel = path.relative(resolvedRoot, path.resolve(resolvedRoot, rawFilePath));
  const realRel = path.relative(realRoot, safePath);

  for (const rel of [rawRel, realRel]) {
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    for (const seg of segments) {
      if (seg.startsWith(".")) {
        throw new Error(
          `Access denied: hidden files and dotfiles ("${seg}") cannot be uploaded via scan_upload_file.`,
        );
      }
      if (UPLOAD_SECRET_FILENAME_PATTERNS.some((pattern) => pattern.test(seg))) {
        throw new Error(
          `Access denied: sensitive credential or key file ("${seg}") cannot be uploaded via scan_upload_file.`,
        );
      }
    }
  }

  const baseNameLower = path.basename(safePath).toLowerCase();
  if (UPLOAD_SECRET_FILENAME_PATTERNS.some((pattern) => pattern.test(baseNameLower))) {
    throw new Error(
      `Access denied: sensitive credential or key file ("${path.basename(safePath)}") cannot be uploaded via scan_upload_file.`,
    );
  }

  const allowedExts = UPLOAD_PURPOSE_ALLOWED_EXTENSIONS[purpose];
  const extMatch = allowedExts.some((ext) => baseNameLower.endsWith(ext));
  if (!extMatch) {
    throw new Error(
      `Access denied: file extension for "${path.basename(safePath)}" is not allowed for upload purpose "${purpose}" (allowed: ${allowedExts.join(", ")}).`,
    );
  }
}

export interface ResolveSafeWorkspacePathOptions {
  expectedType?: "file" | "dir" | "any";
  maxBytes?: number;
}

export async function resolveSafeWorkspacePath(
  targetPath: string,
  workspaceRoot: string = process.cwd(),
  options: ResolveSafeWorkspacePathOptions = {},
): Promise<string> {
  if (
    typeof targetPath !== "string" ||
    targetPath.trim().length === 0 ||
    targetPath.includes("\0")
  ) {
    throw new Error("Invalid file or directory path.");
  }
  if (
    typeof workspaceRoot !== "string" ||
    workspaceRoot.trim().length === 0 ||
    workspaceRoot.includes("\0")
  ) {
    throw new Error("Invalid workspaceRoot.");
  }

  const resolvedRootInput = path.resolve(workspaceRoot);
  const rootLstat = await lstat(resolvedRootInput);
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(`Workspace root must be a regular directory: "${workspaceRoot}".`);
  }
  const realRoot = await realpath(resolvedRootInput);

  const candidatePath = path.resolve(resolvedRootInput, targetPath);
  const normInputRoot =
    process.platform === "win32" ? resolvedRootInput.toLowerCase() : resolvedRootInput;
  const normCandidate = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
  const lexicalRel = path.relative(normInputRoot, normCandidate);
  if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
    throw new Error(`Access denied: path "${targetPath}" escapes workspace root.`);
  }

  if (lexicalRel.length > 0) {
    const rawRel = path.relative(resolvedRootInput, candidatePath);
    const segments = rawRel.split(path.sep).filter(Boolean);
    let cursor = resolvedRootInput;
    for (const seg of segments) {
      cursor = path.join(cursor, seg);
      const segStat = await lstat(cursor);
      if (segStat.isSymbolicLink()) {
        throw new Error(`Access denied: symbolic links are not permitted ("${cursor}").`);
      }
    }
  }

  const targetStat = await lstat(candidatePath);
  if (targetStat.isSymbolicLink()) {
    throw new Error(`Access denied: symbolic links are not permitted ("${targetPath}").`);
  }

  const expectedType = options.expectedType ?? "any";
  if (expectedType === "file" && !targetStat.isFile()) {
    throw new Error(`Access denied: expected a regular file at "${targetPath}".`);
  }
  if (expectedType === "dir" && !targetStat.isDirectory()) {
    throw new Error(`Access denied: expected a directory at "${targetPath}".`);
  }
  if (expectedType === "any" && !targetStat.isFile() && !targetStat.isDirectory()) {
    throw new Error(`Access denied: unsupported filesystem entry type at "${targetPath}".`);
  }

  if (options.maxBytes !== undefined && targetStat.isFile() && targetStat.size > options.maxBytes) {
    throw new Error(
      `Access denied: file "${targetPath}" (${targetStat.size} bytes) exceeds size cap (${options.maxBytes} bytes).`,
    );
  }

  const realTarget = await realpath(candidatePath);
  const normRealRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normRealTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const realRel = path.relative(normRealRoot, normRealTarget);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new Error(`Access denied: resolved path "${targetPath}" escapes workspace root.`);
  }

  return realTarget;
}

async function readFileBounded(safePath: string, maxBytes: number): Promise<Buffer> {
  const fh = await open(safePath, "r");
  try {
    const info = await fh.stat();
    if (!info.isFile()) {
      throw new Error(`Access denied: "${safePath}" is not a regular file.`);
    }
    if (info.size > maxBytes) {
      throw new Error(
        `Access denied: file "${safePath}" (${info.size} bytes) exceeds size cap (${maxBytes} bytes).`,
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(1, maxBytes + 1));
    const chunkBuf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(
          `Access denied: file "${safePath}" (${total} bytes) exceeds size cap (${maxBytes} bytes).`,
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await fh.close();
  }
}

export async function collectLocalSourceFiles(
  targetDir: string,
  options: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    workspaceRoot?: string;
  } = {},
): Promise<SourceFileSnapshot[]> {
  const maxFiles = options.maxFiles ?? 120;
  const maxFileBytes = options.maxFileBytes ?? 250_000;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_SOURCE_TOTAL_BYTES;
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const safeRoot = await resolveSafeWorkspacePath(targetDir, workspaceRoot, {
    expectedType: "dir",
  });
  const collected: SourceFileSnapshot[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<void> {
    if (collected.length >= maxFiles || totalBytes >= maxTotalBytes) return;
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collected.length >= maxFiles || totalBytes >= maxTotalBytes) break;
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Access denied: symbolic links are not permitted in workspace ("${fullPath}").`,
        );
      }

      if (entry.isDirectory()) {
        const safeSubDir = await resolveSafeWorkspacePath(fullPath, safeRoot, {
          expectedType: "dir",
        });
        await walk(safeSubDir);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_FILE_EXTENSIONS.has(ext)) continue;
        const safeFile = await resolveSafeWorkspacePath(fullPath, safeRoot, {
          expectedType: "file",
          maxBytes: maxFileBytes,
        });
        const info = await lstat(safeFile);
        if (info.size <= 0) continue;
        if (totalBytes + info.size > maxTotalBytes) {
          throw new Error(
            `Access denied: collected workspace sources exceed total size cap (${maxTotalBytes} bytes).`,
          );
        }
        const buf = await readFileBounded(safeFile, maxFileBytes);
        totalBytes += buf.byteLength;
        const relPath = path.relative(safeRoot, safeFile).split(path.sep).join("/");
        collected.push({ path: relPath, content: buf.toString("utf8") });
      }
    }
  }

  await walk(safeRoot);
  return collected;
}

export async function readLocalManifest(
  manifestPath: string,
  options: { workspaceRoot?: string; maxBytes?: number } = {},
): Promise<ForkPlayManifest> {
  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const maxBytes = options.maxBytes ?? MAX_MANIFEST_BYTES;
  const safePath = await resolveSafeWorkspacePath(manifestPath, workspaceRoot, {
    expectedType: "file",
    maxBytes,
  });
  const bytes = await readFileBounded(safePath, maxBytes);
  const json = JSON.parse(bytes.toString("utf8")) as unknown;
  return ForkPlayManifestSchema.parse(json);
}

export async function signBountyPrMessage(params: {
  bountyId: string;
  prNumber: number;
  privateKey: Hex;
}): Promise<{ prAuthorWallet: `0x${string}`; message: string; signature: Hex }> {
  const account = privateKeyToAccount(params.privateKey);
  const message = buildBountyPrSigningMessage(params.bountyId, params.prNumber, account.address);
  const signature = await account.signMessage({ message });
  return {
    prAuthorWallet: account.address,
    message,
    signature,
  };
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiresAt: number | null;
}

function normalizeCookieHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function defaultCookiePath(urlPath: string): string {
  if (!urlPath || !urlPath.startsWith("/")) return "/";
  const lastSlash = urlPath.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return urlPath.slice(0, lastSlash);
}

function cookieDomainMatches(
  requestHost: string,
  cookieDomain: string,
  hostOnly: boolean,
): boolean {
  const normReq = normalizeCookieHost(requestHost);
  if (!normReq || !cookieDomain) return false;
  if (hostOnly) {
    return normReq === cookieDomain;
  }
  if (normReq === cookieDomain) {
    return true;
  }
  if (isIP(normReq) !== 0 || isIP(cookieDomain) !== 0) {
    return false;
  }
  return normReq.endsWith(`.${cookieDomain}`);
}

function cookiePathMatches(requestPath: string, cookiePath: string): boolean {
  const normReqPath = requestPath || "/";
  if (normReqPath === cookiePath) return true;
  if (normReqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (normReqPath[cookiePath.length] === "/") return true;
  }
  return false;
}

function buildTimeoutSignal(callerSignal?: AbortSignal | null): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS);
  if (!callerSignal) {
    return timeoutSignal;
  }
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

export class ForkPlayApiClient {
  public readonly apiBaseUrl: string;
  private token: string | null;
  private readonly cookies = new Map<string, StoredCookie>();
  private readonly fetchFn: typeof fetch;

  constructor(options: ForkPlayClientOptions = {}) {
    const rawBase =
      options.apiBaseUrl?.trim() || process.env.FORKPLAY_API_URL?.trim() || DEFAULT_API_BASE_URL;
    this.apiBaseUrl = validateApiBaseUrl(rawBase);
    this.token = options.token?.trim() || process.env.FORKPLAY_TOKEN?.trim() || null;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  private captureSetCookies(res: Response, requestUrl: URL): void {
    const headersWithSetCookie = res.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const setCookies: string[] =
      typeof headersWithSetCookie.getSetCookie === "function"
        ? headersWithSetCookie.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];

    const requestHost = normalizeCookieHost(requestUrl.hostname);
    const isHttps = requestUrl.protocol === "https:";
    const now = Date.now();

    for (const raw of setCookies) {
      const segments = raw.split(";");
      const firstPart = segments[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (!name) continue;

      let domain = requestHost;
      let hostOnly = true;
      let cookiePath = defaultCookiePath(requestUrl.pathname);
      let secure = false;
      let maxAgeSec: number | null = null;
      let expiresAtAttr: number | null = null;
      let invalidDomainAttr = false;

      for (let i = 1; i < segments.length; i += 1) {
        const attr = segments[i]?.trim();
        if (!attr) continue;
        const attrEq = attr.indexOf("=");
        const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
        const attrVal = attrEq === -1 ? "" : attr.slice(attrEq + 1).trim();

        switch (attrName) {
          case "domain": {
            const normDomain = attrVal.replace(/^\.+/, "").replace(/\.$/, "").toLowerCase();
            if (
              !normDomain ||
              (!normDomain.includes(".") && normDomain !== "localhost" && isIP(normDomain) === 0)
            ) {
              invalidDomainAttr = true;
              break;
            }
            domain = normDomain;
            hostOnly = false;
            break;
          }
          case "path": {
            if (attrVal.startsWith("/")) {
              cookiePath = attrVal;
            }
            break;
          }
          case "secure": {
            secure = true;
            break;
          }
          case "max-age": {
            if (/^-?\d+$/.test(attrVal)) {
              maxAgeSec = Number.parseInt(attrVal, 10);
            }
            break;
          }
          case "expires": {
            const parsedMs = Date.parse(attrVal);
            if (Number.isFinite(parsedMs)) {
              expiresAtAttr = parsedMs;
            }
            break;
          }
          default:
            break;
        }
      }

      if (invalidDomainAttr) continue;
      if (!cookieDomainMatches(requestHost, domain, hostOnly)) continue;
      // Reject Secure cookies sent over non-HTTPS origins (RFC 6265bis)
      if (secure && !isHttps) continue;

      let expiresAt: number | null = null;
      if (maxAgeSec !== null) {
        expiresAt = maxAgeSec <= 0 ? 0 : now + maxAgeSec * 1000;
      } else if (expiresAtAttr !== null) {
        expiresAt = expiresAtAttr;
      }

      const key = `${domain}\0${cookiePath}\0${name}`;
      if ((expiresAt !== null && expiresAt <= now) || val.length === 0) {
        this.cookies.delete(key);
        continue;
      }

      this.cookies.set(key, {
        name,
        value: val,
        domain,
        hostOnly,
        path: cookiePath,
        secure,
        expiresAt,
      });
    }
  }

  private buildCookieHeader(targetUrl: URL): string | null {
    if (this.cookies.size === 0) return null;
    const now = Date.now();
    const requestHost = normalizeCookieHost(targetUrl.hostname);
    const requestPath = targetUrl.pathname || "/";
    const isHttps = targetUrl.protocol === "https:";
    const matched: StoredCookie[] = [];

    for (const [key, cookie] of this.cookies.entries()) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(key);
        continue;
      }
      if (cookie.secure && !isHttps) {
        continue;
      }
      if (!cookieDomainMatches(requestHost, cookie.domain, cookie.hostOnly)) {
        continue;
      }
      if (!cookiePathMatches(requestPath, cookie.path)) {
        continue;
      }
      matched.push(cookie);
    }

    if (matched.length === 0) return null;
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  async requestJson<T>(endpoint: string, init: RequestInit = {}): Promise<T> {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(endpoint) || endpoint.startsWith("//")) {
      throw new Error(
        `Refusing external or absolute URL endpoint in ForkPlayApiClient: ${endpoint}`,
      );
    }

    const url = `${this.apiBaseUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const parsedUrl = new URL(url);
    if (parsedUrl.origin !== new URL(this.apiBaseUrl).origin) {
      throw new Error(`Resolved request URL origin escaped apiBaseUrl: ${url}`);
    }

    const headers = new Headers(init.headers);
    if (init.body !== undefined && typeof init.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (this.token && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${this.token}`);
    }
    const cookieHeader = this.buildCookieHeader(parsedUrl);
    if (cookieHeader && !headers.has("cookie")) {
      headers.set("cookie", cookieHeader);
    }

    const res = await this.fetchFn(url, {
      ...init,
      headers,
      redirect: "error",
      signal: buildTimeoutSignal(init.signal),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new ForkPlayHttpError(
        res.status,
        "REDIRECT_BLOCKED",
        `Refusing HTTP redirect (${res.status}) calling ${endpoint}`,
      );
    }
    this.captureSetCookies(res, parsedUrl);

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const errObj =
        parsed &&
        typeof parsed === "object" &&
        "error" in parsed &&
        parsed.error &&
        typeof parsed.error === "object"
          ? (parsed.error as { code?: string; message?: string; details?: unknown })
          : null;
      throw new ForkPlayHttpError(
        res.status,
        errObj?.code || `HTTP_${res.status}`,
        errObj?.message || `HTTP ${res.status} calling ${endpoint}`,
        errObj?.details,
      );
    }

    return parsed as T;
  }

  async authenticateWithPrivateKey(
    privateKey: Hex,
    options: { domain?: string; uri?: string; chainId?: number } = {},
  ): Promise<{ token: string; walletAddress: string }> {
    const baseUrl = new URL(this.apiBaseUrl);
    const domain = baseUrl.host;
    const uri = baseUrl.origin;

    if (options.domain !== undefined && options.domain !== domain) {
      throw new Error(
        `SIWE domain mismatch: "${options.domain}" does not match apiBaseUrl host "${domain}".`,
      );
    }
    if (options.uri !== undefined) {
      let parsedOptUri: URL;
      try {
        parsedOptUri = new URL(options.uri);
      } catch {
        throw new Error(`Invalid SIWE uri option: "${options.uri}".`);
      }
      if (parsedOptUri.origin !== uri) {
        throw new Error(
          `SIWE uri mismatch: "${options.uri}" does not match apiBaseUrl origin "${uri}".`,
        );
      }
    }

    const envChainIdRaw = process.env.FORKPLAY_CHAIN_ID?.trim();
    let expectedEnvChainId: number | undefined;
    if (envChainIdRaw && envChainIdRaw.length > 0) {
      if (!/^\d+$/.test(envChainIdRaw)) {
        throw new Error(`Invalid FORKPLAY_CHAIN_ID environment variable: "${envChainIdRaw}".`);
      }
      const parsedEnvChainId = Number(envChainIdRaw);
      if (!Number.isSafeInteger(parsedEnvChainId) || parsedEnvChainId <= 0) {
        throw new Error(`Invalid FORKPLAY_CHAIN_ID environment variable: "${envChainIdRaw}".`);
      }
      expectedEnvChainId = parsedEnvChainId;
    }

    let chainId = options.chainId ?? expectedEnvChainId;
    if (chainId === undefined) {
      try {
        const health = await this.requestJson<{
          chain?: { chainId?: unknown };
        }>("/api/health");
        if (health.chain?.chainId !== undefined) {
          if (
            typeof health.chain.chainId !== "number" ||
            !Number.isInteger(health.chain.chainId) ||
            !Number.isSafeInteger(health.chain.chainId) ||
            health.chain.chainId <= 0
          ) {
            throw new Error(
              `Invalid chainId returned by /api/health: ${String(health.chain.chainId)}`,
            );
          }
          chainId = health.chain.chainId;
        } else {
          chainId = 31337;
        }
      } catch (err) {
        if (
          err instanceof Error &&
          err.message.startsWith("Invalid chainId returned by /api/health")
        ) {
          throw err;
        }
        chainId = 31337;
      }
    }

    if (
      typeof chainId !== "number" ||
      !Number.isInteger(chainId) ||
      !Number.isSafeInteger(chainId) ||
      chainId <= 0
    ) {
      throw new Error(`Invalid SIWE chainId: ${String(chainId)}.`);
    }

    if (expectedEnvChainId !== undefined && chainId !== expectedEnvChainId) {
      throw new Error(
        `SIWE chainId (${chainId}) does not match configured FORKPLAY_CHAIN_ID (${expectedEnvChainId}).`,
      );
    }

    const nonceRes = await this.requestJson<{ nonce: unknown; issuedAt?: string }>(
      "/api/auth/siwe/nonce",
      { method: "POST" },
    );

    if (typeof nonceRes.nonce !== "string" || !SIWE_NONCE_REGEX.test(nonceRes.nonce)) {
      throw new Error("Invalid SIWE nonce received from server.");
    }

    const account = privateKeyToAccount(privateKey);
    const message = [
      `${domain} wants you to sign in with your Ethereum account:`,
      account.address,
      "",
      "Sign in to ForkPlay",
      "",
      `URI: ${uri}`,
      "Version: 1",
      `Chain ID: ${chainId}`,
      `Nonce: ${nonceRes.nonce}`,
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");

    const signature = await account.signMessage({ message });

    const verifyRes = await this.requestJson<{
      token: string;
      user: { walletAddress?: string | null };
    }>("/api/auth/siwe/verify", {
      method: "POST",
      body: JSON.stringify({ message, signature }),
    });

    this.token = verifyRes.token;
    return {
      token: verifyRes.token,
      walletAddress: verifyRes.user.walletAddress ?? account.address.toLowerCase(),
    };
  }

  async listBounties(
    params: { projectSlug?: string; status?: BountyStatus } = {},
  ): Promise<{ bounties: BountySummaryItem[] }> {
    const qs = new URLSearchParams();
    if (params.projectSlug) qs.set("projectSlug", params.projectSlug);
    if (params.status) qs.set("status", params.status);
    const suffix = qs.toString();
    return this.requestJson<{ bounties: BountySummaryItem[] }>(
      `/api/bounties${suffix ? `?${suffix}` : ""}`,
    );
  }

  async getProjectContext(slug: string): Promise<AgentContextPayload> {
    return this.requestJson<AgentContextPayload>(
      `/api/projects/${encodeURIComponent(slug)}/agent-context`,
    );
  }

  async getProjectFingerprint(slug: string): Promise<ProjectFingerprintPayload> {
    return this.requestJson<ProjectFingerprintPayload>(
      `/api/projects/${encodeURIComponent(slug)}/fingerprint`,
    );
  }

  async checkLocalProvenance(params: {
    files: SourceFileSnapshot[];
    parentSlug?: string;
  }): Promise<PreRegistrationCheckResponse> {
    return this.requestJson<PreRegistrationCheckResponse>("/api/provenance/check-local", {
      method: "POST",
      body: JSON.stringify({
        files: params.files,
        ...(params.parentSlug ? { parentSlug: params.parentSlug } : {}),
      }),
    });
  }

  async submitBountyPr(
    bountyId: string,
    payload: SubmitBountyPrRequest,
  ): Promise<{ submission: unknown }> {
    return this.requestJson<{ submission: unknown }>(
      `/api/bounties/${encodeURIComponent(bountyId)}/submissions`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  }

  async registerFork(
    parentSlug: string,
    payload: RegisterForkRequest,
  ): Promise<{
    project: { id: string; slug: string; title: string };
    forkEdge: unknown;
    splitConfig: unknown;
    flattenedSplits: unknown[];
  }> {
    return this.requestJson(`/api/projects/${encodeURIComponent(parentSlug)}/forks`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  async uploadFileDirect(params: {
    filePath: string;
    purpose: UploadPurpose;
    projectSlug?: string;
    mimeType?: string;
    workspaceRoot?: string;
    signal?: AbortSignal;
    maxBytes?: number;
  }): Promise<{ asset: UploadedAssetSummary; sha256: string }> {
    const effectiveMaxBytes =
      params.maxBytes !== undefined
        ? Math.max(1, Math.min(params.maxBytes, MAX_UPLOAD_BYTES))
        : MAX_UPLOAD_BYTES;
    const workspaceRoot = params.workspaceRoot ?? process.cwd();
    const safePath = await resolveSafeWorkspacePath(params.filePath, workspaceRoot, {
      expectedType: "file",
      maxBytes: effectiveMaxBytes,
    });
    await assertSafeUploadFileTarget(params.filePath, safePath, workspaceRoot, params.purpose);
    const bytes = await readFileBounded(safePath, effectiveMaxBytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filename = path.basename(safePath);
    const mimeType = params.mimeType ?? inferMimeType(safePath);

    if (bytes.byteLength <= 9 * 1024 * 1024) {
      const payload = DirectUploadJsonRequestSchema.parse({
        filename,
        mimeType,
        dataBase64: bytes.toString("base64"),
        purpose: params.purpose,
        ...(params.projectSlug ? { projectSlug: params.projectSlug } : {}),
      });
      const res = await this.requestJson<{ asset: UploadedAssetSummary }>("/api/uploads/direct", {
        method: "POST",
        body: JSON.stringify(payload),
        signal: params.signal,
      });
      return { asset: res.asset, sha256 };
    }

    const uploadUrl = `${this.apiBaseUrl}/api/uploads/direct`;
    const parsedUploadUrl = new URL(uploadUrl);

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mimeType }), filename);
    form.append("purpose", params.purpose);
    if (params.projectSlug) {
      form.append("projectSlug", params.projectSlug);
    }

    const headers = new Headers();
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const cookieHeader = this.buildCookieHeader(parsedUploadUrl);
    if (cookieHeader) headers.set("cookie", cookieHeader);

    const res = await this.fetchFn(uploadUrl, {
      method: "POST",
      headers,
      body: form,
      redirect: "error",
      signal: buildTimeoutSignal(params.signal),
    });
    if (res.status >= 300 && res.status < 400) {
      throw new ForkPlayHttpError(
        res.status,
        "REDIRECT_BLOCKED",
        `Refusing HTTP redirect (${res.status}) during upload`,
      );
    }
    this.captureSetCookies(res, parsedUploadUrl);
    const text = await res.text();
    type UploadJsonResponse = {
      asset?: UploadedAssetSummary;
      error?: { code?: string; message?: string; details?: unknown };
    };
    let parsed: UploadJsonResponse | null = null;
    if (text) {
      try {
        const raw = JSON.parse(text) as unknown;
        if (raw && typeof raw === "object") {
          parsed = raw as UploadJsonResponse;
        }
      } catch {
        parsed = null;
      }
    }
    if (!res.ok || !parsed?.asset) {
      throw new ForkPlayHttpError(
        res.status,
        parsed?.error?.code || `HTTP_${res.status}`,
        parsed?.error?.message || `Upload failed (${res.status})`,
        parsed?.error?.details,
      );
    }
    return { asset: parsed.asset, sha256 };
  }
}

export async function runLocalWinnowingCheck(params: {
  targetDir: string;
  parentSlug?: string;
  apiClient: ForkPlayApiClient;
  workspaceRoot?: string;
}): Promise<LocalWinnowingCheckOutcome> {
  const workspaceRoot = params.workspaceRoot ?? process.cwd();
  const absDir = await resolveSafeWorkspacePath(params.targetDir, workspaceRoot, {
    expectedType: "dir",
  });
  const files = await collectLocalSourceFiles(absDir, { workspaceRoot });
  const localFingerprint = fingerprintCodebase(files);

  let manifest: ForkPlayManifest | null = null;
  let manifestError: string | null = null;
  const manifestPath = path.join(absDir, "forkplay.json");

  if (existsSync(manifestPath)) {
    try {
      manifest = await readLocalManifest(manifestPath, { workspaceRoot });
    } catch (err) {
      manifestError = err instanceof Error ? err.message : "Invalid forkplay.json";
    }
  }

  const resolvedParentSlug = params.parentSlug ?? manifest?.upstream?.parentSlug ?? null;

  let checkResult: PreRegistrationCheckResponse;
  try {
    checkResult = await params.apiClient.checkLocalProvenance({
      files,
      ...(resolvedParentSlug ? { parentSlug: resolvedParentSlug } : {}),
    });
  } catch (err) {
    // Graceful fallback if only GET /api/projects/:slug/fingerprint is available
    if (err instanceof ForkPlayHttpError && err.status === 404 && resolvedParentSlug) {
      const remoteFp = await params.apiClient.getProjectFingerprint(resolvedParentSlug);
      const cmp: ProvenanceComparisonResult = compareFingerprints(
        localFingerprint,
        {
          simhash64: remoteFp.simhash64,
          winnowingHashes: remoteFp.winnowingHashes,
          fileCount: remoteFp.fileCount,
        },
        { hasUpstream: Boolean(resolvedParentSlug) },
      );
      checkResult = {
        simhash64: localFingerprint.simhash64,
        fileCount: localFingerprint.fileCount,
        parentSlug: resolvedParentSlug,
        hasUpstreamDeclaration: Boolean(resolvedParentSlug),
        isSuspectedParasite: cmp.isSuspectedParasite,
        highestMatch:
          cmp.jaccardScore > 0
            ? {
                matchedProjectId: remoteFp.slug,
                matchedProjectSlug: remoteFp.slug,
                matchedProjectTitle: remoteFp.slug,
                jaccardScore: cmp.jaccardScore,
                simhashDistance: cmp.simhashDistance,
                matchedFileCount: cmp.matchedFileCount,
                sampleMatchedHashes: cmp.sampleMatchedHashes,
                isSuspectedParasite: cmp.isSuspectedParasite,
              }
            : null,
        matches: [],
      };
    } else {
      throw err;
    }
  }

  return {
    targetDir: absDir,
    fileCount: files.length,
    localFingerprint,
    manifest,
    manifestError,
    resolvedParentSlug,
    checkResult,
  };
}

export async function signAndOptionallySubmitBountyPr(params: {
  bountyId: string;
  prNumber: number;
  privateKey: Hex;
  prUrl?: string;
  aiAgentAssisted?: boolean;
  coAuthorsJson?: CoAuthorSplit[];
  submit?: boolean;
  apiClient: ForkPlayApiClient;
}): Promise<SignedBountyPrResult> {
  const signed = await signBountyPrMessage({
    bountyId: params.bountyId,
    prNumber: params.prNumber,
    privateKey: params.privateKey,
  });

  if (!params.submit) {
    return {
      bountyId: params.bountyId,
      prNumber: params.prNumber,
      prAuthorWallet: signed.prAuthorWallet,
      message: signed.message,
      signature: signed.signature,
      submitted: false,
    };
  }

  if (!params.prUrl) {
    throw new Error("prUrl is required when submit=true");
  }

  await params.apiClient.authenticateWithPrivateKey(params.privateKey);
  const submissionResponse = await params.apiClient.submitBountyPr(params.bountyId, {
    prNumber: params.prNumber,
    prUrl: params.prUrl,
    prAuthorWallet: signed.prAuthorWallet,
    signature: signed.signature,
    aiAgentAssisted: params.aiAgentAssisted ?? true,
    coAuthorsJson: params.coAuthorsJson ?? [],
  });

  return {
    bountyId: params.bountyId,
    prNumber: params.prNumber,
    prAuthorWallet: signed.prAuthorWallet,
    message: signed.message,
    signature: signed.signature,
    submitted: true,
    submissionResponse,
  };
}
