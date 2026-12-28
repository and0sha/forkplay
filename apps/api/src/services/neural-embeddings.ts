import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ApiErrorCode } from "@forkplay/shared";
import {
  checkSsrfSafety,
  computeVisualEmbeddingFromBytes,
  ssrfSafeFetch,
} from "@forkplay/provenance";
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
export const REQUEST_TIMEOUT_MS = 45_000;
export const MAX_QUEUE_DEPTH = 16;
const MAX_RESTARTS = 3;
const RESTART_RESET_UPTIME_MS = 60_000;
const MAX_SVG_BYTES = 6 * 1024 * 1024;
const MAX_SVG_ELEMENTS = 2_000;
const MAX_SVG_DEPTH = 32;
const GEMINI_OUTPUT_DIM = 768;

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "symbol",
  "title",
  "desc",
  "metadata",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "polyline",
  "path",
  "text",
  "tspan",
]);

const ALLOWED_SVG_ATTRIBUTES = new Set([
  "id",
  "class",
  "version",
  "viewbox",
  "preserveaspectratio",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "opacity",
  "transform",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientunits",
  "gradienttransform",
  "spreadmethod",
  "patternunits",
  "patterntransform",
  "clippathunits",
  "maskunits",
  "style",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "letter-spacing",
  "text-anchor",
  "dominant-baseline",
  "dx",
  "dy",
  "xml:space",
]);

const ALLOWED_SVG_XMLNS_URIS = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
  "http://www.w3.org/XML/1998/namespace",
]);

const XML_NAMED_ENTITIES: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
};

const STRICT_XML_STANDARD_ENTITIES = new Set(["lt", "gt", "amp", "quot", "apos"]);

export function decodeSvgEntitiesIteratively(input: string): {
  decoded: string;
  hasUndeclaredEntity: boolean;
} {
  let current = input;
  let hasUndeclaredEntity = false;

  for (let pass = 0; pass < 6; pass += 1) {
    const next = current
      .replace(/&#x0*([0-9a-fA-F]{1,8});?/gi, (_m, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&#0*(\d{1,8});?/g, (_m, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&([a-zA-Z_][a-zA-Z0-9._-]*);/g, (_m, name: string) => {
        const lower = name.toLowerCase();
        if (lower in XML_NAMED_ENTITIES) {
          if (!STRICT_XML_STANDARD_ENTITIES.has(lower)) {
            hasUndeclaredEntity = true;
          }
          return XML_NAMED_ENTITIES[lower]!;
        }
        hasUndeclaredEntity = true;
        return "";
      });

    if (next === current) break;
    current = next;
  }

  return { decoded: current, hasUndeclaredEntity };
}

function skipXmlPrologue(text: string): number {
  let idx = 0;
  if (text.charCodeAt(0) === 0xfeff) {
    idx = 1;
  }
  while (idx < text.length) {
    // Skip whitespace
    while (idx < text.length && /\s/.test(text[idx]!)) {
      idx += 1;
    }
    if (text.startsWith("<!--", idx)) {
      const endComment = text.indexOf("-->", idx + 4);
      if (endComment === -1) return idx;
      idx = endComment + 3;
      continue;
    }
    if (text.startsWith("<?", idx)) {
      const endPi = text.indexOf("?>", idx + 2);
      if (endPi === -1) return idx;
      idx = endPi + 2;
      continue;
    }
    break;
  }
  return idx;
}

function isSvgPayload(bytes: Buffer, mimeType?: string): boolean {
  if (mimeType?.toLowerCase().includes("svg")) {
    return true;
  }
  if (bytes.length === 0) return false;

  // Quick check: raster images (PNG/JPEG/GIF/WEBP) never start with BOM/whitespace + '<'
  let start = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (
    start < bytes.length &&
    (bytes[start] === 0x20 ||
      bytes[start] === 0x09 ||
      bytes[start] === 0x0a ||
      bytes[start] === 0x0d)
  ) {
    start += 1;
  }
  if (start >= bytes.length || bytes[start] !== 0x3c /* '<' */) {
    return false;
  }

  const text = bytes.toString("utf8");
  const pos = skipXmlPrologue(text);
  const rest = text.slice(pos);
  if (/^<!(?:doctype|entity)\b/i.test(rest) && /<(?:[a-zA-Z0-9_-]+:)?svg\b/i.test(rest)) {
    return true;
  }
  return /^<(?:[a-zA-Z0-9_-]+:)?svg(?:\s|>|\/|$)/i.test(rest);
}

function stripAsciiControlAndWhitespace(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code > 0x20 && code !== 0x7f) {
      out += input[i]!;
    }
  }
  return out;
}

export function decodeCssEscapesIteratively(input: string): string {
  let current = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = current
      .replace(/\\(?:\r\n|[\r\n\f])/g, "")
      .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return "\uFFFD";
        }
        return String.fromCodePoint(cp);
      })
      .replace(/\\([^\r\n\f])/g, "$1");
    if (next === current) break;
    current = next;
  }
  return current;
}

function assertSafeSvgAttributeValue(attrName: string, rawVal: string): void {
  if (rawVal.includes("<")) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG attribute value");
  }
  const { decoded, hasUndeclaredEntity } = decodeSvgEntitiesIteratively(rawVal);
  if (hasUndeclaredEntity) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Unsafe SVG entity reference in attribute: ${attrName}`,
    );
  }

  const attrLower = attrName.toLowerCase();
  if (attrLower === "xmlns" || attrLower.startsWith("xmlns:")) {
    const uri = decoded.trim();
    if (!ALLOWED_SVG_XMLNS_URIS.has(uri)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Unsafe SVG namespace URI rejected in ${attrName}`,
      );
    }
    return;
  }

  const cssDecodedFromRaw = decodeCssEscapesIteratively(rawVal);
  const cssDecodedFromEntities = decodeCssEscapesIteratively(decoded);
  const nestedEntityAfterCss = decodeSvgEntitiesIteratively(cssDecodedFromEntities).decoded;

  // Strip ASCII control chars & whitespace to catch obfuscated URIs (e.g. java\tscript:, &#x6a;avascript:, \75rl(\68\74\74\70\73...))
  const candidates = [
    stripAsciiControlAndWhitespace(rawVal).toLowerCase(),
    stripAsciiControlAndWhitespace(decoded).toLowerCase(),
    stripAsciiControlAndWhitespace(cssDecodedFromRaw).toLowerCase(),
    stripAsciiControlAndWhitespace(cssDecodedFromEntities).toLowerCase(),
    stripAsciiControlAndWhitespace(nestedEntityAfterCss).toLowerCase(),
  ];

  for (const candidate of candidates) {
    if (
      /(?:javascript|vbscript|data):/i.test(candidate) ||
      /(?:https?|file|ftp|ws|wss):/i.test(candidate) ||
      candidate.includes("//") ||
      candidate.includes("expression(") ||
      candidate.includes("@import") ||
      candidate.includes("-moz-binding") ||
      candidate.includes("behavior:")
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Unsafe SVG script URI or external reference rejected",
      );
    }

    // Check url(...) references — only local fragment references url(#id) are permitted
    const urlRefs = candidate.matchAll(/url\(([^)]*)\)/gi);
    for (const match of urlRefs) {
      const target = (match[1] ?? "").replace(/^['"]|['"]$/g, "").trim();
      if (!target.startsWith("#")) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Unsafe external or non-fragment SVG url() reference rejected",
        );
      }
    }
  }
}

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
  if (!isSvgPayload(bytes, mimeType)) return;

  if (bytes.length === 0 || bytes.length > MAX_SVG_BYTES) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `SVG image size must be between 1 and ${MAX_SVG_BYTES} bytes`,
    );
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed UTF-8 SVG payload");
  }

  if (text.includes("\0")) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG payload (null byte)");
  }

  let pos = 0;
  if (text.charCodeAt(0) === 0xfeff) {
    pos = 1;
  }

  const stack: string[] = [];
  let seenRootSvg = false;
  let rootClosed = false;
  let elementCount = 0;

  while (pos < text.length) {
    const ltIdx = text.indexOf("<", pos);
    const textChunk = ltIdx === -1 ? text.slice(pos) : text.slice(pos, ltIdx);

    if (textChunk.length > 0) {
      if (stack.length === 0 && textChunk.trim().length > 0) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG payload");
      }
      const decodedText = decodeSvgEntitiesIteratively(textChunk);
      if (decodedText.hasUndeclaredEntity) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Unsafe SVG undeclared entity reference rejected",
        );
      }
    }

    if (ltIdx === -1) break;
    pos = ltIdx;

    if (text.startsWith("<!--", pos)) {
      const endComment = text.indexOf("-->", pos + 4);
      if (endComment === -1) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG XML comment");
      }
      pos = endComment + 3;
      continue;
    }

    if (text.startsWith("<?", pos)) {
      const endPi = text.indexOf("?>", pos + 2);
      if (endPi === -1) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Malformed SVG processing instruction",
        );
      }
      const piBody = text.slice(pos + 2, endPi);
      if (seenRootSvg || !/^xml(?:\s|$)/i.test(piBody.trim())) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Unsafe SVG processing instruction rejected",
        );
      }
      pos = endPi + 2;
      continue;
    }

    if (text.startsWith("<![CDATA[", pos)) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Unsafe SVG CDATA section rejected");
    }

    if (text.startsWith("<!", pos)) {
      const declMatch = text.slice(pos, pos + 32).match(/^<!([a-zA-Z0-9_-]+)/);
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Unsafe SVG declaration rejected: <!${declMatch?.[1] ?? ""}`,
      );
    }

    if (text.startsWith("</", pos)) {
      const closeMatch = text.slice(pos).match(/^<\/([a-zA-Z_][a-zA-Z0-9_.:-]*)\s*>/);
      if (!closeMatch || !closeMatch[1]) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG closing tag");
      }
      const rawTag = closeMatch[1];
      const localTag = (rawTag.includes(":") ? rawTag.split(":").pop()! : rawTag).toLowerCase();
      const top = stack.pop();
      if (!top || top !== localTag) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG element nesting");
      }
      if (stack.length === 0) {
        rootClosed = true;
      }
      pos += closeMatch[0].length;
      continue;
    }

    // Opening or self-closing tag
    if (rootClosed) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Malformed SVG payload (trailing elements after root)",
      );
    }

    const tagNameMatch = text.slice(pos).match(/^<([a-zA-Z_][a-zA-Z0-9_.:-]*)(?=[\s/>])/);
    if (!tagNameMatch || !tagNameMatch[1]) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG opening tag");
    }
    const rawTag = tagNameMatch[1];
    const localTag = (rawTag.includes(":") ? rawTag.split(":").pop()! : rawTag).toLowerCase();

    if (!seenRootSvg) {
      if (localTag !== "svg") {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG root element");
      }
      seenRootSvg = true;
    }

    if (!ALLOWED_SVG_TAGS.has(localTag)) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Unsafe SVG tag rejected: <${rawTag}>`,
      );
    }

    elementCount += 1;
    if (elementCount > MAX_SVG_ELEMENTS || stack.length + 1 > MAX_SVG_DEPTH) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "SVG complexity exceeds depth or element limit",
      );
    }

    pos += tagNameMatch[0].length;
    const seenAttrs = new Set<string>();
    let selfClosing = false;

    while (pos < text.length) {
      while (pos < text.length && /\s/.test(text[pos]!)) {
        pos += 1;
      }
      if (pos >= text.length) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed unclosed SVG tag");
      }
      if (text.startsWith("/>", pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (text[pos] === ">") {
        pos += 1;
        break;
      }

      const attrMatch = text.slice(pos).match(/^([a-zA-Z_][a-zA-Z0-9_.:-]*)\s*=\s*(['"])/);
      if (!attrMatch || !attrMatch[1] || !attrMatch[2]) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG attribute syntax");
      }
      const attrName = attrMatch[1];
      const quoteChar = attrMatch[2];
      pos += attrMatch[0].length;

      const closeQuoteIdx = text.indexOf(quoteChar, pos);
      if (closeQuoteIdx === -1) {
        throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Unterminated SVG attribute value");
      }
      const attrVal = text.slice(pos, closeQuoteIdx);
      pos = closeQuoteIdx + 1;

      const attrLower = attrName.toLowerCase();
      if (seenAttrs.has(attrLower)) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Duplicate SVG attribute rejected: ${attrName}`,
        );
      }
      seenAttrs.add(attrLower);

      const localAttr = attrLower.includes(":")
        ? attrLower.split(":").slice(1).join(":")
        : attrLower;
      if (localAttr.startsWith("on")) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Unsafe SVG script URI or event handler rejected: ${attrName}`,
        );
      }

      const isXmlnsAttr = attrLower === "xmlns" || /^xmlns:[a-z0-9_-]+$/.test(attrLower);
      if (!isXmlnsAttr && !ALLOWED_SVG_ATTRIBUTES.has(attrLower)) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Unsafe SVG attribute rejected: ${attrName}`,
        );
      }

      assertSafeSvgAttributeValue(attrName, attrVal);
    }

    if (selfClosing) {
      if (stack.length === 0) {
        rootClosed = true;
      }
    } else {
      stack.push(localTag);
    }
  }

  if (!seenRootSvg || !rootClosed || stack.length !== 0) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Malformed SVG payload");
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

const isolatedPythonSupportCache = new Map<string, boolean>();

function resolvePythonSpawnArgs(pythonBin: string, scriptPath: string): string[] {
  const binName = path.basename(pythonBin).toLowerCase();
  if (!binName.includes("python")) {
    return [scriptPath];
  }
  let supportsIsolated = isolatedPythonSupportCache.get(pythonBin);
  if (supportsIsolated === undefined) {
    try {
      const probe = spawnSync(pythonBin, ["-I", "-c", "import numpy"], {
        stdio: "ignore",
        timeout: 10_000,
        env: buildNeuralWorkerEnv(process.env),
      });
      supportsIsolated = probe.status === 0;
    } catch {
      supportsIsolated = false;
    }
    isolatedPythonSupportCache.set(pythonBin, supportsIsolated);
  }
  return supportsIsolated ? ["-I", scriptPath] : ["-P", "-E", scriptPath];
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
  private countedProcesses = new WeakSet<ChildProcessWithoutNullStreams>();
  private stableResetTimer: NodeJS.Timeout | null = null;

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
    const spawnArgs = resolvePythonSpawnArgs(pythonBin, scriptPath);

    this.startPromise = (async () => {
      if (this.restartCount > 0) {
        const backoffMs = Math.min(5_000, 25 * 2 ** (this.restartCount - 1));
        await new Promise((r) => setTimeout(r, backoffMs));
      }
      if (this.shuttingDown) {
        throw new AppError(503, ApiErrorCode.INTERNAL_ERROR, "Neural worker shutting down");
      }

      return new Promise<NeuralWorkerHealthInfo>((resolve, reject) => {
        const child = spawn(pythonBin, spawnArgs, {
          stdio: ["pipe", "pipe", "pipe"],
          env: buildNeuralWorkerEnv(process.env),
        });

        this.proc = child;
        this.stderrTail = [];

        child.stdin.on("error", (err) => {
          if (this.proc === child) {
            this.cleanupProcess();
          }
          for (const [id, item] of this.pending.entries()) {
            if (item.proc !== child) continue;
            clearTimeout(item.timer);
            item.reject(
              new AppError(
                503,
                ApiErrorCode.INTERNAL_ERROR,
                `Neural worker stdin error: ${err.message}`,
              ),
            );
            this.pending.delete(id);
          }
        });

        let settledReady = false;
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
                if (this.stableResetTimer) {
                  clearTimeout(this.stableResetTimer);
                }
                this.stableResetTimer = setTimeout(() => {
                  if (this.proc === child && !child.killed && !this.shuttingDown) {
                    this.restartCount = 0;
                  }
                }, RESTART_RESET_UPTIME_MS);
                if (typeof this.stableResetTimer.unref === "function") {
                  this.stableResetTimer.unref();
                }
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
          if (this.stableResetTimer) {
            clearTimeout(this.stableResetTimer);
            this.stableResetTimer = null;
          }
          try {
            rl.close();
          } catch {
            // ignore
          }
          const tail = this.stderrTail.slice(-20).join(" | ");
          const exitMsg = `Neural worker exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`;
          if (!this.shuttingDown && !this.countedProcesses.has(child)) {
            this.countedProcesses.add(child);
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
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private cleanupProcess(): void {
    if (this.stableResetTimer) {
      clearTimeout(this.stableResetTimer);
      this.stableResetTimer = null;
    }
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

    if (!this.shuttingDown && !this.countedProcesses.has(targetProc)) {
      this.countedProcesses.add(targetProc);
      this.restartCount += 1;
    }

    try {
      targetProc.kill("SIGKILL");
    } catch {
      // ignore
    }

    if (!this.shuttingDown && this.restartCount <= this.maxRestarts) {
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

function isLocalLoopbackHostname(hostname: string): boolean {
  const clean = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

export function validateEmbeddingBaseUrl(rawUrl: string, defaultBaseUrl: string): string {
  const candidate = rawUrl.trim() || defaultBaseUrl;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AppError(400, ApiErrorCode.UNSAFE_LINK, "Invalid external embedding base URL");
  }

  if (parsed.username || parsed.password) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      "External embedding base URL must not contain credentials",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      "External embedding base URL must not contain query or hash components",
    );
  }

  const isProd = env.NODE_ENV === "production";
  if (isProd && parsed.protocol !== "https:") {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      "External embedding base URL must use HTTPS in production",
    );
  }

  if (!isProd && isLocalLoopbackHostname(parsed.hostname)) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError(
        400,
        ApiErrorCode.UNSAFE_LINK,
        "External embedding base URL must use http or https",
      );
    }
    return parsed.toString().replace(/\/+$/, "");
  }

  const ssrf = checkSsrfSafety(parsed.toString(), { requireHttps: isProd });
  if (!ssrf.ok || !ssrf.parsed) {
    throw new AppError(
      400,
      ApiErrorCode.UNSAFE_LINK,
      ssrf.reason ?? "External embedding base URL blocked by SSRF policy",
    );
  }

  return ssrf.parsed.toString().replace(/\/+$/, "");
}

export async function safeExternalApiFetch(
  targetUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    throw new AppError(400, ApiErrorCode.UNSAFE_LINK, "Invalid external API URL");
  }

  const isProd = env.NODE_ENV === "production";
  if (!isProd && isLocalLoopbackHostname(parsed.hostname)) {
    return fetch(parsed.toString(), {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
      redirect: "error",
    });
  }

  return ssrfSafeFetch(parsed.toString(), {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
    requireHttps: isProd,
    redirect: "error",
  });
}

function resolveGeminiBaseUrl(): string {
  return validateEmbeddingBaseUrl(
    env.EMBEDDING_BASE_URL,
    "https://generativelanguage.googleapis.com",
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
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(params.model)}:embedContent`;

  const startedAt = performance.now();
  let res: Awaited<ReturnType<typeof safeExternalApiFetch>>;
  try {
    res = await safeExternalApiFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        content: { parts: params.parts },
        outputDimensionality: GEMINI_OUTPUT_DIM,
      }),
      signal: AbortSignal.timeout(12_000),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, ApiErrorCode.INTERNAL_ERROR, "Gemini embedding API request failed");
  }

  if (!res.ok) {
    throw new AppError(
      res.status >= 400 && res.status < 500 ? res.status : 502,
      res.status === 401 || res.status === 403
        ? ApiErrorCode.INVALID_SIGNATURE
        : ApiErrorCode.INTERNAL_ERROR,
      `Gemini embedding API returned HTTP ${res.status}`,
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
