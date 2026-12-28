import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ApiErrorCode } from "@forkplay/shared";
import { computeVisualEmbeddingFromBytes } from "@forkplay/provenance";
import { env } from "../config/env.js";
import { AppError } from "../utils/errors.js";

export interface NeuralTextResult {
  vector: number[];
  model: string;
  dim: number;
  device: string;
  runtimeMs: number;
}

export interface NeuralImageResult {
  vector: number[];
  model: string;
  dim: number;
  device: string;
  runtimeMs: number;
  width: number;
  height: number;
  palette: string[];
  styleTags: string[];
}

export interface NeuralWorkerHealthInfo {
  ok: boolean;
  device: string;
  cudaAvailable: boolean;
  textModel: string;
  textDim: number;
  visionModel: string;
  visionDim: number;
}

export const STARTUP_TIMEOUT_MS = 150_000;
export const REQUEST_TIMEOUT_MS = 20_000;
export const MAX_QUEUE_DEPTH = 16;
const MAX_RESTARTS = 3;
const MAX_SVG_BYTES = 6 * 1024 * 1024;
const GEMINI_OUTPUT_DIM = 768;

export function l2NormalizeVector(vec: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  if (!Number.isFinite(sumSq) || sumSq <= 1e-12) {
    throw new AppError(
      500,
      ApiErrorCode.INTERNAL_ERROR,
      "Embedding vector has zero norm and cannot be L2-normalized",
    );
  }
  const inv = 1 / Math.sqrt(sumSq);
  return vec.map((v) => Number(((v ?? 0) * inv).toFixed(7)));
}

export function cosineSimilarityVectors(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, Number((dot / denom).toFixed(6))));
}

export function assertValidUnitVector(vec: readonly number[], label = "embedding"): void {
  if (vec.length === 0) {
    throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, `${label} vector is empty`);
  }
  let sumSq = 0;
  for (const v of vec) {
    if (!Number.isFinite(v)) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, `${label} contains non-finite value`);
    }
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (Math.abs(norm - 1.0) > 1e-2) {
    throw new AppError(
      500,
      ApiErrorCode.INTERNAL_ERROR,
      `${label} failed L2 unit norm check (norm=${norm.toFixed(6)})`,
    );
  }
}

export function validateSvgSafety(bytes: Buffer, mimeType?: string): void {
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf8").toLowerCase();
  const isSvg = Boolean(mimeType?.toLowerCase().includes("svg")) || head.includes("<svg");
  if (!isSvg) return;

  if (bytes.length === 0 || bytes.length > MAX_SVG_BYTES) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `SVG image size must be between 1 and ${MAX_SVG_BYTES} bytes`,
    );
  }

  const text = bytes.toString("utf8");
  const lower = text.toLowerCase();
  if (!lower.includes("<svg") || !lower.includes("</svg>")) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG payload");
  }
  const dangerousTagMatch = text.match(
    /<(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|object|embed)\b/i,
  );
  if (dangerousTagMatch) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Unsafe SVG tag rejected: ${dangerousTagMatch[0]}`,
    );
  }
  const dangerousDeclMatch = text.match(/<!(?:entity|doctype)\b/i);
  if (dangerousDeclMatch) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Unsafe SVG declaration rejected: ${dangerousDeclMatch[0]}`,
    );
  }
  if (/javascript\s*:/i.test(text) || /[\s"'/]on[a-z]+\s*=/i.test(text)) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Unsafe SVG script URI or event handler rejected",
    );
  }
}

function resolveWorkerScriptPath(): string {
  const candidates = [
    path.resolve(import.meta.dirname, "../../python/neural_embedder.py"),
    path.resolve(process.cwd(), "python/neural_embedder.py"),
    path.resolve(process.cwd(), "apps/api/python/neural_embedder.py"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new AppError(
    500,
    ApiErrorCode.INTERNAL_ERROR,
    `Neural embedder script not found (checked: ${candidates.join(", ")})`,
  );
}

const NEURAL_WORKER_PASSTHROUGH_ENV_KEYS = [
  "PATH",
  "SYSTEMROOT",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HF_HOME",
  "TORCH_HOME",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
  "TF_ENABLE_ONEDNN_OPTS",
  "USE_TF",
  "TRANSFORMERS_NO_TF",
  "USE_TORCH",
  "HF_HUB_DISABLE_SYMLINKS_WARNING",
  "USERNAME",
  "USER",
  "TORCHINDUCTOR_CACHE_DIR",
  "NEURAL_TEXT_MODEL",
  "NEURAL_VISION_MODEL",
  "CUDA_VISIBLE_DEVICES",
] as const;

function readEnvCaseInsensitive(
  sourceEnv: Record<string, string | undefined>,
  canonicalKey: string,
): string | undefined {
  if (typeof sourceEnv[canonicalKey] === "string") {
    return sourceEnv[canonicalKey];
  }
  const upper = canonicalKey.toUpperCase();
  for (const [key, val] of Object.entries(sourceEnv)) {
    if (key.toUpperCase() === upper && typeof val === "string") {
      return val;
    }
  }
  return undefined;
}

export function buildNeuralWorkerEnv(
  sourceEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const safeEnv: Record<string, string> = {};

  for (const key of NEURAL_WORKER_PASSTHROUGH_ENV_KEYS) {
    const val = readEnvCaseInsensitive(sourceEnv, key);
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }

  const fallbackUser = safeEnv.USERNAME || safeEnv.USER || os.userInfo().username || "forkplay";

  safeEnv.PYTHONUTF8 = "1";
  safeEnv.PYTHONIOENCODING = "utf-8";
  safeEnv.TF_ENABLE_ONEDNN_OPTS = "0";
  safeEnv.USE_TF = "0";
  safeEnv.TRANSFORMERS_NO_TF = "1";
  safeEnv.USE_TORCH = "1";
  safeEnv.HF_HUB_DISABLE_SYMLINKS_WARNING = "1";
  safeEnv.USERNAME = safeEnv.USERNAME || fallbackUser;
  safeEnv.USER = safeEnv.USER || fallbackUser;
  safeEnv.TORCHINDUCTOR_CACHE_DIR =
    safeEnv.TORCHINDUCTOR_CACHE_DIR || path.join(os.tmpdir(), "torchinductor_forkplay");
  safeEnv.NEURAL_TEXT_MODEL = safeEnv.NEURAL_TEXT_MODEL || env.NEURAL_TEXT_MODEL;
  safeEnv.NEURAL_VISION_MODEL = safeEnv.NEURAL_VISION_MODEL || env.NEURAL_VISION_MODEL;

  return safeEnv;
}

interface PendingRpc {
  proc: ChildProcessWithoutNullStreams;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface NeuralWorkerClientOptions {
  scriptPath?: string;
  pythonBin?: string;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxQueueDepth?: number;
  maxRestarts?: number;
}

export class NeuralWorkerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<NeuralWorkerHealthInfo> | null = null;
  private pending = new Map<string, PendingRpc>();
  private requestQueue: Promise<unknown> = Promise.resolve();
  private queuedCount = 0;
  private nextId = 1;
  private restartCount = 0;
  private shuttingDown = false;
  private cachedHealth: NeuralWorkerHealthInfo | null = null;
  private lastReadyAt = 0;
  private stderrTail: string[] = [];
  private activeRl: ReturnType<typeof createInterface> | null = null;

  private readonly customScriptPath?: string;
  private readonly customPythonBin?: string;
  private readonly startupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxQueueDepth: number;
  private readonly maxRestarts: number;

  constructor(options: NeuralWorkerClientOptions = {}) {
    this.customScriptPath = options.scriptPath;
    this.customPythonBin = options.pythonBin;
    this.startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxQueueDepth = options.maxQueueDepth ?? MAX_QUEUE_DEPTH;
    this.maxRestarts = options.maxRestarts ?? MAX_RESTARTS;
  }

  getQueueDepth(): number {
    return this.queuedCount;
  }

  getWorkerPid(): number | null {
    return this.proc && !this.proc.killed ? (this.proc.pid ?? null) : null;
  }

  private async ensureStarted(): Promise<NeuralWorkerHealthInfo> {
    if (this.proc && this.cachedHealth && !this.proc.killed) {
      return this.cachedHealth;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    if (this.restartCount > this.maxRestarts) {
      throw new AppError(
        503,
        ApiErrorCode.INTERNAL_ERROR,
        `Neural worker exceeded maximum restart attempts (${this.maxRestarts})`,
      );
    }

    this.shuttingDown = false;
    const scriptPath = this.customScriptPath ?? resolveWorkerScriptPath();
    const pythonBin = this.customPythonBin ?? (env.NEURAL_PYTHON_BIN.trim() || "python");

    this.startPromise = new Promise<NeuralWorkerHealthInfo>((resolve, reject) => {
      const child = spawn(pythonBin, [scriptPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: buildNeuralWorkerEnv(process.env),
      });

      this.proc = child;
      this.stderrTail = [];

      let settledReady = false;
      let countedExit = false;
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      this.activeRl = rl;

      const startupTimer = setTimeout(() => {
        if (!settledReady) {
          settledReady = true;
          try {
            rl.close();
          } catch {
            // ignore
          }
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          if (this.proc === child) {
            this.cleanupProcess();
          }
          reject(
            new AppError(
              503,
              ApiErrorCode.INTERNAL_ERROR,
              `Neural worker startup timed out after ${this.startupTimeoutMs}ms`,
            ),
          );
        }
      }, this.startupTimeoutMs);

      child.stderr.on("data", (chunk: Buffer) => {
        const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
        for (const line of lines) {
          this.stderrTail.push(line);
          if (this.stderrTail.length > 20) this.stderrTail.shift();
        }
      });

      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: {
          id?: string;
          ok?: boolean;
          result?: unknown;
          error?: { code?: string; message?: string };
        };
        try {
          msg = JSON.parse(trimmed) as typeof msg;
        } catch {
          return;
        }

        if (msg.id === "__ready__") {
          clearTimeout(startupTimer);
          if (!settledReady) {
            settledReady = true;
            if (msg.ok && msg.result) {
              this.cachedHealth = msg.result as NeuralWorkerHealthInfo;
              this.lastReadyAt = Date.now();
              this.restartCount = 0;
              resolve(this.cachedHealth);
            } else {
              if (this.proc === child) {
                this.cleanupProcess();
              }
              reject(
                new AppError(
                  503,
                  ApiErrorCode.INTERNAL_ERROR,
                  msg.error?.message || "Neural worker failed to initialize",
                ),
              );
            }
          }
          return;
        }

        const reqId = msg.id ? String(msg.id) : "";
        const pendingReq = this.pending.get(reqId);
        if (!pendingReq || pendingReq.proc !== child) return;
        this.pending.delete(reqId);
        clearTimeout(pendingReq.timer);

        if (msg.ok) {
          pendingReq.resolve(msg.result);
        } else {
          const code =
            msg.error?.code === "VALIDATION_ERROR"
              ? ApiErrorCode.VALIDATION_ERROR
              : ApiErrorCode.INTERNAL_ERROR;
          const status = code === ApiErrorCode.VALIDATION_ERROR ? 400 : 500;
          pendingReq.reject(
            new AppError(status, code, msg.error?.message || "Neural worker inference error"),
          );
        }
      });

      child.on("error", (err) => {
        clearTimeout(startupTimer);
        if (!settledReady) {
          settledReady = true;
          if (this.proc === child) {
            this.cleanupProcess();
          }
          reject(
            new AppError(
              503,
              ApiErrorCode.INTERNAL_ERROR,
              `Failed to spawn neural worker (${pythonBin}): ${err.message}`,
            ),
          );
        }
      });

      child.on("exit", (code, signal) => {
        clearTimeout(startupTimer);
        try {
          rl.close();
        } catch {
          // ignore
        }
        const tail = this.stderrTail.slice(-20).join(" | ");
        const exitMsg = `Neural worker exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`;
        if (!this.shuttingDown && !countedExit) {
          countedExit = true;
          this.restartCount += 1;
        }
        if (!settledReady) {
          settledReady = true;
          if (this.proc === child) {
            this.cleanupProcess();
          }
          reject(new AppError(503, ApiErrorCode.INTERNAL_ERROR, exitMsg));
          return;
        }
        for (const [id, item] of this.pending.entries()) {
          if (item.proc !== child) continue;
          clearTimeout(item.timer);
          item.reject(new AppError(503, ApiErrorCode.INTERNAL_ERROR, exitMsg));
          this.pending.delete(id);
        }
        if (this.proc === child) {
          this.cleanupProcess();
        }
      });
    });

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private cleanupProcess(): void {
    if (this.activeRl) {
      try {
        this.activeRl.close();
      } catch {
        // ignore
      }
      this.activeRl = null;
    }
    this.proc = null;
    this.cachedHealth = null;
  }

  private killAndRespawn(targetProc: ChildProcessWithoutNullStreams, reason: string): void {
    for (const [id, item] of this.pending.entries()) {
      if (item.proc !== targetProc) continue;
      clearTimeout(item.timer);
      item.reject(new AppError(503, ApiErrorCode.INTERNAL_ERROR, reason));
      this.pending.delete(id);
    }

    if (this.proc === targetProc) {
      this.cleanupProcess();
    }

    try {
      targetProc.kill("SIGKILL");
    } catch {
      // ignore
    }

    if (!this.shuttingDown && this.restartCount < this.maxRestarts) {
      void this.ensureStarted().catch(() => undefined);
    }
  }

  async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (this.queuedCount >= this.maxQueueDepth) {
      throw new AppError(
        503,
        ApiErrorCode.INTERNAL_ERROR,
        `Neural worker queue depth limit (${this.maxQueueDepth}) exceeded; try again shortly`,
      );
    }

    this.queuedCount += 1;
    const enqueuedAt = Date.now();
    const wasWarmAtEnqueue = Boolean(this.proc && this.cachedHealth && !this.proc.killed);

    const task = this.requestQueue.then(async () => {
      if (this.shuttingDown) {
        throw new AppError(503, ApiErrorCode.INTERNAL_ERROR, "Neural worker shutting down");
      }

      await this.ensureStarted();
      const proc = this.proc;
      if (!proc || proc.killed || !proc.stdin.writable) {
        throw new AppError(503, ApiErrorCode.INTERNAL_ERROR, "Neural worker stdin is unavailable");
      }

      const effectiveStartAt = wasWarmAtEnqueue
        ? enqueuedAt
        : Math.max(enqueuedAt, this.lastReadyAt);
      const deadlineAt = effectiveStartAt + this.requestTimeoutMs;
      const remainingMs = deadlineAt - Date.now();

      if (remainingMs <= 0) {
        throw new AppError(
          504,
          ApiErrorCode.INTERNAL_ERROR,
          `Neural worker request "${method}" exceeded wall-clock deadline (${this.requestTimeoutMs}ms) in queue`,
        );
      }

      const id = String(this.nextId++);
      return await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          const timeoutErr = new AppError(
            504,
            ApiErrorCode.INTERNAL_ERROR,
            `Neural worker request "${method}" timed out after ${this.requestTimeoutMs}ms`,
          );
          reject(timeoutErr);
          this.killAndRespawn(proc, `Neural worker killed after "${method}" timeout`);
        }, remainingMs);

        this.pending.set(id, {
          proc,
          resolve: (val) => resolve(val as T),
          reject,
          timer,
        });

        try {
          proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`, "utf8");
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(
            new AppError(
              503,
              ApiErrorCode.INTERNAL_ERROR,
              `Failed writing to neural worker: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        }
      });
    });

    this.requestQueue = task.catch(() => undefined);
    try {
      return await task;
    } finally {
      this.queuedCount = Math.max(0, this.queuedCount - 1);
    }
  }

  getCachedHealth(): NeuralWorkerHealthInfo | null {
    return this.cachedHealth;
  }

  async probeHealth(): Promise<NeuralWorkerHealthInfo> {
    return this.ensureStarted();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const proc = this.proc;
    const pendingStart = this.startPromise;
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new AppError(503, ApiErrorCode.INTERNAL_ERROR, "Neural worker shutting down"));
      this.pending.delete(id);
    }

    if (proc) {
      try {
        if (proc.stdin.writable) {
          proc.stdin.write(
            `${JSON.stringify({ id: "shutdown", method: "shutdown", params: {} })}\n`,
          );
          proc.stdin.end();
        }
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 500);
        proc.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
    }
    this.cleanupProcess();
    this.restartCount = 0;
  }
}

const workerClient = new NeuralWorkerClient();

export async function embedTextNeural(text: string): Promise<NeuralTextResult> {
  const res = await workerClient.call<{
    vectors: number[][];
    model: string;
    dim: number;
    device: string;
    runtimeMs: number;
  }>("embed_text", { texts: [text] });

  const raw = res.vectors?.[0];
  if (!raw || raw.length === 0) {
    throw new AppError(
      500,
      ApiErrorCode.INTERNAL_ERROR,
      "Neural worker returned empty text vector",
    );
  }
  const vector = l2NormalizeVector(raw);
  assertValidUnitVector(vector, "neural-text");
  return {
    vector,
    model: res.model,
    dim: vector.length,
    device: res.device,
    runtimeMs: res.runtimeMs,
  };
}

export async function embedCrossModalTextNeural(text: string): Promise<NeuralTextResult> {
  const res = await workerClient.call<{
    vectors: number[][];
    model: string;
    dim: number;
    device: string;
    runtimeMs: number;
  }>("embed_clip_text", { texts: [text] });

  const raw = res.vectors?.[0];
  if (!raw || raw.length === 0) {
    throw new AppError(
      500,
      ApiErrorCode.INTERNAL_ERROR,
      "Neural worker returned empty cross-modal text vector",
    );
  }
  const vector = l2NormalizeVector(raw);
  assertValidUnitVector(vector, "neural-clip-text");
  return {
    vector,
    model: res.model,
    dim: vector.length,
    device: res.device,
    runtimeMs: res.runtimeMs,
  };
}

export async function embedImageNeural(
  bytes: Buffer,
  mimeType?: string,
): Promise<NeuralImageResult> {
  validateSvgSafety(bytes, mimeType);
  const res = await workerClient.call<{
    vector: number[];
    model: string;
    dim: number;
    device: string;
    runtimeMs: number;
    width: number;
    height: number;
    palette?: string[];
    styleTags?: string[];
  }>("embed_image", {
    imageBase64: bytes.toString("base64"),
    mimeType: mimeType || "image/png",
  });

  if (!res.vector || res.vector.length === 0) {
    throw new AppError(
      500,
      ApiErrorCode.INTERNAL_ERROR,
      "Neural worker returned empty image vector",
    );
  }
  const vector = l2NormalizeVector(res.vector);
  assertValidUnitVector(vector, "neural-image");
  return {
    vector,
    model: res.model,
    dim: vector.length,
    device: res.device,
    runtimeMs: res.runtimeMs,
    width: res.width,
    height: res.height,
    palette: res.palette ?? ["#181a1d"],
    styleTags: res.styleTags ?? [],
  };
}

export function resolveGeminiApiKey(): string {
  return env.GEMINI_API_KEY.trim() || env.EMBEDDING_API_KEY.trim();
}

function resolveGeminiBaseUrl(): string {
  return (env.EMBEDDING_BASE_URL.trim() || "https://generativelanguage.googleapis.com").replace(
    /\/+$/,
    "",
  );
}

function resolveGeminiTextModel(): string {
  const configured = env.EMBEDDING_MODEL.trim();
  if (configured && (configured.includes("gemini") || configured.includes("embedding"))) {
    return configured;
  }
  return "gemini-embedding-001";
}

function resolveGeminiVisionModel(): string {
  const configured = env.NEURAL_VISION_MODEL.trim();
  if (configured && configured.startsWith("gemini-")) {
    return configured;
  }
  return "gemini-embedding-2-preview";
}

async function callGeminiEmbedContent(params: {
  model: string;
  parts: Array<{ text?: string; inlineData?: { mimeType: string; data: string } }>;
}): Promise<{ vector: number[]; model: string; runtimeMs: number }> {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    throw new AppError(
      501,
      ApiErrorCode.NOT_CONFIGURED,
      "Gemini embeddings requested but neither GEMINI_API_KEY nor EMBEDDING_API_KEY is configured",
    );
  }

  const baseUrl = resolveGeminiBaseUrl();
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(params.model)}:embedContent?key=${encodeURIComponent(apiKey)}`;

  const startedAt = performance.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: { parts: params.parts },
        outputDimensionality: GEMINI_OUTPUT_DIM,
      }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    throw new AppError(
      502,
      ApiErrorCode.INTERNAL_ERROR,
      `Gemini embedding request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new AppError(
      res.status >= 400 && res.status < 500 ? res.status : 502,
      res.status === 401 || res.status === 403
        ? ApiErrorCode.INVALID_SIGNATURE
        : ApiErrorCode.INTERNAL_ERROR,
      `Gemini embedding API returned HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`,
    );
  }

  const json = (await res.json()) as { embedding?: { values?: number[] } };
  const raw = json.embedding?.values;
  if (!Array.isArray(raw) || raw.length !== GEMINI_OUTPUT_DIM) {
    throw new AppError(
      502,
      ApiErrorCode.INTERNAL_ERROR,
      `Gemini embedding response expected ${GEMINI_OUTPUT_DIM} dimensions, got ${Array.isArray(raw) ? raw.length : "none"}`,
    );
  }

  const vector = l2NormalizeVector(raw);
  assertValidUnitVector(vector, "gemini");
  return {
    vector,
    model: params.model,
    runtimeMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

export async function embedTextGemini(text: string): Promise<NeuralTextResult> {
  const model = resolveGeminiTextModel();
  const res = await callGeminiEmbedContent({
    model,
    parts: [{ text }],
  });
  return {
    vector: res.vector,
    model: res.model,
    dim: res.vector.length,
    device: "gemini-api",
    runtimeMs: res.runtimeMs,
  };
}

export async function embedCrossModalTextGemini(text: string): Promise<NeuralTextResult> {
  const model = resolveGeminiVisionModel();
  const res = await callGeminiEmbedContent({
    model,
    parts: [{ text }],
  });
  return {
    vector: res.vector,
    model: res.model,
    dim: res.vector.length,
    device: "gemini-api",
    runtimeMs: res.runtimeMs,
  };
}

export async function embedImageGemini(
  bytes: Buffer,
  mimeType = "image/png",
): Promise<NeuralImageResult> {
  validateSvgSafety(bytes, mimeType);
  const cleanMime = mimeType.split(";")[0]?.trim() || "image/png";
  if (cleanMime.includes("svg")) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Gemini multimodal image embedding requires raster image bytes (PNG/JPEG/WebP)",
    );
  }
  const model = resolveGeminiVisionModel();
  const res = await callGeminiEmbedContent({
    model,
    parts: [
      {
        inlineData: {
          mimeType: cleanMime,
          data: bytes.toString("base64"),
        },
      },
    ],
  });
  const gridMeta = computeVisualEmbeddingFromBytes(bytes, cleanMime);
  return {
    vector: res.vector,
    model: res.model,
    dim: res.vector.length,
    device: "gemini-api",
    runtimeMs: res.runtimeMs,
    width: gridMeta.width,
    height: gridMeta.height,
    palette: gridMeta.palette,
    styleTags: gridMeta.styleTags,
  };
}

export async function getNeuralWorkerHealth(options?: { probe?: boolean }): Promise<{
  status: "ready" | "unavailable" | "deterministic" | "cloud";
  textModel: string;
  visionModel: string;
  gpuAvailable: boolean;
  device: string | null;
}> {
  const provider = env.EMBEDDING_PROVIDER;
  const visualProvider = env.VISUAL_EMBEDDING_PROVIDER;

  if (provider === "hybrid-local" && visualProvider === "local-grid") {
    return {
      status: "deterministic",
      textModel: "forkplay-bilingual-concept-hash-v1",
      visionModel: "forkplay-visual-grid-v1",
      gpuAvailable: false,
      device: "cpu-ts",
    };
  }

  if (provider === "gemini" || visualProvider === "gemini" || visualProvider === "gemini-vision") {
    const configured = Boolean(resolveGeminiApiKey());
    return {
      status: configured ? "cloud" : "unavailable",
      textModel: resolveGeminiTextModel(),
      visionModel: resolveGeminiVisionModel(),
      gpuAvailable: false,
      device: configured ? "gemini-api" : null,
    };
  }

  if (provider === "neural-local" || visualProvider === "neural-local") {
    const cached = workerClient.getCachedHealth();
    if (cached) {
      return {
        status: "ready",
        textModel: cached.textModel,
        visionModel: cached.visionModel,
        gpuAvailable: cached.cudaAvailable,
        device: cached.device,
      };
    }
    if (options?.probe) {
      try {
        const probed = await workerClient.probeHealth();
        return {
          status: "ready",
          textModel: probed.textModel,
          visionModel: probed.visionModel,
          gpuAvailable: probed.cudaAvailable,
          device: probed.device,
        };
      } catch {
        return {
          status: "unavailable",
          textModel: env.NEURAL_TEXT_MODEL,
          visionModel: env.NEURAL_VISION_MODEL,
          gpuAvailable: false,
          device: null,
        };
      }
    }
    return {
      status: "unavailable",
      textModel: env.NEURAL_TEXT_MODEL,
      visionModel: env.NEURAL_VISION_MODEL,
      gpuAvailable: false,
      device: null,
    };
  }

  return {
    status: "cloud",
    textModel: env.EMBEDDING_MODEL.trim() || "text-embedding-3-small",
    visionModel: env.NEURAL_VISION_MODEL,
    gpuAvailable: false,
    device: provider,
  };
}

export async function shutdownNeuralWorker(): Promise<void> {
  await workerClient.shutdown();
}
