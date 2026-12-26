import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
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

const DEFAULT_API_BASE_URL = "http://127.0.0.1:3001";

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

export async function collectLocalSourceFiles(
  targetDir: string,
  options: { maxFiles?: number; maxFileBytes?: number } = {},
): Promise<SourceFileSnapshot[]> {
  const maxFiles = options.maxFiles ?? 120;
  const maxFileBytes = options.maxFileBytes ?? 250_000;
  const root = path.resolve(targetDir);
  const collected: SourceFileSnapshot[] = [];

  async function walk(currentDir: string): Promise<void> {
    if (collected.length >= maxFiles) return;
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collected.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith(".")) {
          continue;
        }
        await walk(path.join(currentDir, entry.name));
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_FILE_EXTENSIONS.has(ext)) continue;
        const fullPath = path.join(currentDir, entry.name);
        const info = await stat(fullPath);
        if (info.size <= 0 || info.size > maxFileBytes) continue;
        const content = await readFile(fullPath, "utf8");
        const relPath = path.relative(root, fullPath).split(path.sep).join("/");
        collected.push({ path: relPath, content });
      }
    }
  }

  await walk(root);
  return collected;
}

export async function readLocalManifest(manifestPath: string): Promise<ForkPlayManifest> {
  const raw = await readFile(manifestPath, "utf8");
  const json = JSON.parse(raw) as unknown;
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

export class ForkPlayApiClient {
  public readonly apiBaseUrl: string;
  private token: string | null;
  private readonly cookies = new Map<string, string>();
  private readonly fetchFn: typeof fetch;

  constructor(options: ForkPlayClientOptions = {}) {
    const rawBase =
      options.apiBaseUrl?.trim() || process.env.FORKPLAY_API_URL?.trim() || DEFAULT_API_BASE_URL;
    this.apiBaseUrl = rawBase.replace(/\/+$/, "");
    this.token = options.token?.trim() || process.env.FORKPLAY_TOKEN?.trim() || null;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  getToken(): string | null {
    return this.token;
  }

  private captureSetCookies(res: Response): void {
    const headersWithSetCookie = res.headers as Headers & {
      getSetCookie?: () => string[];
    };
    const setCookies: string[] =
      typeof headersWithSetCookie.getSetCookie === "function"
        ? headersWithSetCookie.getSetCookie()
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];

    for (const raw of setCookies) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const val = firstPart.slice(eqIdx + 1).trim();
      if (val.length === 0) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }

  private buildCookieHeader(): string | null {
    if (this.cookies.size === 0) return null;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async requestJson<T>(endpoint: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && typeof init.body === "string" && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (this.token && !headers.has("authorization")) {
      headers.set("authorization", `Bearer ${this.token}`);
    }
    const cookieHeader = this.buildCookieHeader();
    if (cookieHeader && !headers.has("cookie")) {
      headers.set("cookie", cookieHeader);
    }

    const url = endpoint.startsWith("http")
      ? endpoint
      : `${this.apiBaseUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;

    const res = await this.fetchFn(url, {
      ...init,
      headers,
    });
    this.captureSetCookies(res);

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
    let chainId = options.chainId;
    let domain = options.domain;
    let uri = options.uri;

    if (!chainId || !domain || !uri) {
      try {
        const health = await this.requestJson<{
          chain?: { chainId?: number };
          branding?: { domain?: string };
        }>("/api/health");
        chainId = chainId ?? health.chain?.chainId ?? 31337;
        const defaultDomain =
          typeof health.branding?.domain === "string" && health.branding.domain.length > 0
            ? health.branding.domain
            : "localhost:3000";
        domain = domain ?? defaultDomain;
        uri = uri ?? `http://${domain}`;
      } catch {
        chainId = chainId ?? 31337;
        domain = domain ?? "localhost:3000";
        uri = uri ?? "http://localhost:3000";
      }
    }

    const nonceRes = await this.requestJson<{ nonce: string; issuedAt: string }>(
      "/api/auth/siwe/nonce",
      { method: "POST" },
    );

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
  }): Promise<{ asset: UploadedAssetSummary; sha256: string }> {
    const absPath = path.resolve(params.filePath);
    const bytes = await readFile(absPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const filename = path.basename(absPath);
    const mimeType = params.mimeType ?? inferMimeType(absPath);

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
      });
      return { asset: res.asset, sha256 };
    }

    const form = new FormData();
    form.append("file", new Blob([bytes], { type: mimeType }), filename);
    form.append("purpose", params.purpose);
    if (params.projectSlug) {
      form.append("projectSlug", params.projectSlug);
    }

    const headers = new Headers();
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const cookieHeader = this.buildCookieHeader();
    if (cookieHeader) headers.set("cookie", cookieHeader);

    const res = await this.fetchFn(`${this.apiBaseUrl}/api/uploads/direct`, {
      method: "POST",
      headers,
      body: form,
    });
    this.captureSetCookies(res);
    const text = await res.text();
    const parsed = text
      ? (JSON.parse(text) as {
          asset?: UploadedAssetSummary;
          error?: { code?: string; message?: string };
        })
      : {};
    if (!res.ok || !parsed.asset) {
      throw new ForkPlayHttpError(
        res.status,
        parsed.error?.code || `HTTP_${res.status}`,
        parsed.error?.message || `Upload failed (${res.status})`,
      );
    }
    return { asset: parsed.asset, sha256 };
  }
}

export async function runLocalWinnowingCheck(params: {
  targetDir: string;
  parentSlug?: string;
  apiClient: ForkPlayApiClient;
}): Promise<LocalWinnowingCheckOutcome> {
  const absDir = path.resolve(params.targetDir);
  const files = await collectLocalSourceFiles(absDir);
  const localFingerprint = fingerprintCodebase(files);

  let manifest: ForkPlayManifest | null = null;
  let manifestError: string | null = null;
  const manifestPath = path.join(absDir, "forkplay.json");

  if (existsSync(manifestPath)) {
    try {
      manifest = await readLocalManifest(manifestPath);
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
