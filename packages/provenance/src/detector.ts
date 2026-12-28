export const WINNOWING_K = 25;
export const WINNOWING_W = 16;
export const MAX_TOKENS_PER_FILE = 50_000;
export const MAX_NORMALIZED_CHARS_PER_FILE = 500_000;

export const DEFAULT_PARASITE_JACCARD_HARD = 0.45;
export const DEFAULT_PARASITE_JACCARD_COMBO = 0.25;
export const DEFAULT_PARASITE_SIMHASH_DISTANCE = 12;

const ROLLING_HASH_BASE = 16777619;

export interface SourceFileInput {
  path: string;
  content: string;
}

export interface CodebaseFingerprint {
  simhash64: string;
  winnowingHashes: string[];
  fileCount: number;
}

export interface CompareOptions {
  hasUpstream?: boolean;
  jaccardHardThreshold?: number;
  jaccardComboThreshold?: number;
  simhashMaxDistance?: number;
  maxSampleHashes?: number;
}

export interface ProvenanceComparisonResult {
  jaccardScore: number;
  simhashDistance: number;
  matchedFileCount: number;
  sampleMatchedHashes: string[];
  isSuspectedParasite: boolean;
}

const FNV1A_32_OFFSET = 0x811c9dc5;
const FNV1A_32_PRIME = 0x01000193;

const FNV1A_64_OFFSET = 0xcbf29ce484222325n;
const FNV1A_64_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

const HASH_ONLY_COMMENT_EXTENSIONS = new Set([
  ".py",
  ".sh",
  ".bash",
  ".zsh",
  ".yml",
  ".yaml",
  ".rb",
  ".toml",
]);

const DASH_ONLY_COMMENT_EXTENSIONS = new Set([".lua", ".hs"]);

interface CommentSyntaxOptions {
  cStyleLine: boolean;
  cStyleBlock: boolean;
  hashLine: boolean;
  dashLine: boolean;
}

function getFileExtension(filePath?: string): string {
  if (!filePath) return "";
  const normalized = filePath.trim().toLowerCase();
  if (!normalized) return "";
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const lastDot = base.lastIndexOf(".");
  if (lastDot < 0) return "";
  return base.slice(lastDot);
}

function resolveCommentSyntax(filePath?: string): CommentSyntaxOptions {
  const ext = getFileExtension(filePath);
  if (HASH_ONLY_COMMENT_EXTENSIONS.has(ext)) {
    return { cStyleLine: false, cStyleBlock: false, hashLine: true, dashLine: false };
  }
  if (ext === ".gd") {
    return { cStyleLine: true, cStyleBlock: true, hashLine: true, dashLine: false };
  }
  if (DASH_ONLY_COMMENT_EXTENSIONS.has(ext)) {
    return { cStyleLine: false, cStyleBlock: false, hashLine: false, dashLine: true };
  }
  if (ext === ".sql") {
    return { cStyleLine: false, cStyleBlock: true, hashLine: false, dashLine: true };
  }
  return { cStyleLine: true, cStyleBlock: true, hashLine: false, dashLine: false };
}

/**
 * Strips single-line and block comments in an extension-aware manner across common
 * game/engine languages while preserving string literals, Rust lifetimes (`'a`, `'static`),
 * JS/TS private fields (`#private`), Rust attributes (`#[derive(...)]`), and decrement operators (`i--`).
 * Defaults to JS/C-style (`//` and `/* ... *\/`) when `filePath` is omitted or unknown.
 */
export function stripComments(source: string, filePath?: string): string {
  const syntax = resolveCommentSyntax(filePath);
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  const isLifetimeContext = (): boolean => {
    for (let k = out.length - 1; k >= 0; k -= 1) {
      const prev = out[k]!;
      if (prev === " " || prev === "\t") continue;
      return prev === "&" || prev === "<";
    }
    return false;
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1] : "";

    // Backtick template literal (multi-line allowed)
    if (ch === "`") {
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i]!;
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          i += 1;
          out.push(source[i]!);
          i += 1;
          continue;
        }
        i += 1;
        if (c === "`") {
          break;
        }
      }
      continue;
    }

    // Double-quoted string literal (single-line unless escaped)
    if (ch === '"') {
      out.push(ch);
      i += 1;
      while (i < len) {
        const c = source[i]!;
        if (c === "\n") {
          break;
        }
        out.push(c);
        if (c === "\\" && i + 1 < len) {
          i += 1;
          out.push(source[i]!);
          i += 1;
          continue;
        }
        i += 1;
        if (c === '"') {
          break;
        }
      }
      continue;
    }

    // Single-quoted char/string literal vs Rust lifetime ('a, 'static, '_)
    if (ch === "'") {
      // Escaped char literal: '\n', '\x7f', '\u{1F600}', etc.
      if (next === "\\") {
        let j = i + 2;
        if (j < len && source[j] !== "\n") {
          j += 1;
          while (j < len && source[j] !== "\n" && source[j] !== "'" && j - i <= 12) {
            j += 1;
          }
          if (j < len && source[j] === "'") {
            out.push(source.slice(i, j + 1));
            i = j + 1;
            continue;
          }
        }
      }

      // Single unescaped char literal: 'x'
      if (i + 2 < len && next !== "\n" && next !== "'" && source[i + 2] === "'") {
        out.push(source.slice(i, i + 3));
        i += 3;
        continue;
      }

      // Rust lifetime check (e.g. &'a, <'a, 'static)
      if (isLifetimeContext() && /[A-Za-z_]/.test(next ?? "")) {
        out.push(ch);
        i += 1;
        continue;
      }

      // Same-line single-quoted string literal (only if closing ' exists on this line)
      let closeIdx = -1;
      for (let j = i + 1; j < len && source[j] !== "\n"; j += 1) {
        if (source[j] === "\\") {
          j += 1;
          continue;
        }
        if (source[j] === "'") {
          closeIdx = j;
          break;
        }
      }

      if (closeIdx !== -1) {
        out.push(source.slice(i, closeIdx + 1));
        i = closeIdx + 1;
        continue;
      }

      // Unclosed apostrophe / Rust lifetime: treat as plain token
      out.push(ch);
      i += 1;
      continue;
    }

    // C-style line comment: //
    if (syntax.cStyleLine && ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // C-style block comment: /* ... */
    if (syntax.cStyleBlock && ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i = i + 1 < len ? i + 2 : len;
      out.push(" ");
      continue;
    }

    // SQL / Lua / Haskell single-line comment: --
    if (syntax.dashLine && ch === "-" && next === "-") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    // Hash comment (# ...) in Python / Shell / YAML / Ruby / TOML / GDScript
    if (syntax.hashLine && ch === "#") {
      i += 1;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/**
 * Strips comments and whitespace for formatting-invariant k-gram Winnowing.
 */
export function normalizeForWinnowing(content: string, filePath?: string): string {
  return stripComments(content, filePath).replace(/\s+/g, "");
}

/**
 * Computes 32-bit FNV-1a hash over a string slice.
 */
export function fnv1a32(input: string, start = 0, length = input.length - start): number {
  let hash = FNV1A_32_OFFSET;
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV1A_32_PRIME);
  }
  return hash >>> 0;
}

/**
 * Computes 64-bit FNV-1a hash over a token or shingle.
 */
export function fnv1a64(input: string): bigint {
  let hash = FNV1A_64_OFFSET;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * FNV1A_64_PRIME) & MASK_64;
  }
  return hash;
}

function winnowNormalizedString(
  rawNormalized: string,
  k = WINNOWING_K,
  w = WINNOWING_W,
  prefix = "",
): string[] {
  if (rawNormalized.length === 0) {
    return [];
  }

  const normalized =
    rawNormalized.length > MAX_NORMALIZED_CHARS_PER_FILE
      ? rawNormalized.slice(0, MAX_NORMALIZED_CHARS_PER_FILE)
      : rawNormalized;

  if (normalized.length < k) {
    return [`${prefix}${fnv1a32(normalized).toString(16).padStart(8, "0")}`];
  }

  const numKgrams = normalized.length - k + 1;
  const hashes = new Uint32Array(numKgrams);

  let pow = 1;
  for (let i = 1; i < k; i += 1) {
    pow = Math.imul(pow, ROLLING_HASH_BASE) >>> 0;
  }

  let rolling = 0;
  for (let i = 0; i < k; i += 1) {
    rolling = (Math.imul(rolling, ROLLING_HASH_BASE) + normalized.charCodeAt(i)) >>> 0;
  }
  hashes[0] = rolling;

  for (let i = 1; i < numKgrams; i += 1) {
    const outTerm = Math.imul(normalized.charCodeAt(i - 1), pow) >>> 0;
    const withoutOut = (rolling - outTerm) >>> 0;
    rolling = (Math.imul(withoutOut, ROLLING_HASH_BASE) + normalized.charCodeAt(i + k - 1)) >>> 0;
    hashes[i] = rolling;
  }

  const selected = new Set<string>();

  if (numKgrams < w) {
    let minVal = hashes[0]!;
    for (let i = 1; i < numKgrams; i += 1) {
      if (hashes[i]! <= minVal) {
        minVal = hashes[i]!;
      }
    }
    selected.add(`${prefix}${minVal.toString(16).padStart(8, "0")}`);
    return Array.from(selected);
  }

  // O(N) sliding-window monotonic deque with rightmost minimum tie-breaking
  const deque = new Int32Array(numKgrams);
  let head = 0;
  let tail = 0;
  let lastSelectedIdx = -1;

  for (let i = 0; i < numKgrams; i += 1) {
    const currentHash = hashes[i]!;
    while (tail > head && hashes[deque[tail - 1]!]! >= currentHash) {
      tail -= 1;
    }
    deque[tail] = i;
    tail += 1;

    if (deque[head]! <= i - w) {
      head += 1;
    }

    if (i >= w - 1) {
      const minIdx = deque[head]!;
      if (minIdx !== lastSelectedIdx) {
        selected.add(`${prefix}${hashes[minIdx]!.toString(16).padStart(8, "0")}`);
        lastSelectedIdx = minIdx;
      }
    }
  }

  return Array.from(selected);
}

/**
 * Computes Winnowing fingerprints (k = 25, w = 16 by default) for a single file's content.
 */
export function computeFileWinnowingHashes(
  content: string,
  k = WINNOWING_K,
  w = WINNOWING_W,
  filePath?: string,
): string[] {
  return winnowNormalizedString(normalizeForWinnowing(content, filePath), k, w);
}

/**
 * Normalizes source code structurally by replacing non-keyword identifiers with `$`
 * while preserving language keywords, numeric literals, operators, and punctuation.
 */
export function normalizeStructuralForWinnowing(content: string, filePath?: string): string {
  const stripped = stripComments(content, filePath);
  const tokens = stripped.match(/[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?[fFlLuU]*|[^\sA-Za-z0-9_]/g);
  if (!tokens || tokens.length === 0) {
    return "";
  }
  return tokens
    .map((token) => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
        return CODE_KEYWORDS.has(token) ? token : "$";
      }
      return token;
    })
    .join("");
}

/**
 * Computes identifier-normalized structural Winnowing fingerprints (`s:<hex>`).
 */
export function computeStructuralWinnowingHashes(
  content: string,
  k = WINNOWING_K,
  w = WINNOWING_W,
  filePath?: string,
): string[] {
  return winnowNormalizedString(normalizeStructuralForWinnowing(content, filePath), k, w, "s:");
}

/**
 * Extracts code tokens (identifiers, numbers, punctuation/operators) after comment stripping.
 */
function tokenizeForSimHash(content: string, filePath?: string): string[] {
  const stripped = stripComments(content, filePath);
  const matches = stripped.match(/[A-Za-z_][A-Za-z0-9_]*|\d+|[^\sA-Za-z0-9_]/g);
  return matches ?? [];
}

const CODE_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "return",
  "void",
  "int",
  "float",
  "double",
  "bool",
  "char",
  "const",
  "let",
  "var",
  "function",
  "fn",
  "pub",
  "struct",
  "class",
  "interface",
  "type",
  "enum",
  "export",
  "import",
  "from",
  "true",
  "false",
  "null",
  "nullptr",
  "undefined",
  "new",
  "this",
  "self",
  "match",
  "impl",
  "trait",
  "async",
  "await",
  "def",
  "elif",
]);

function toStructuralToken(token: string): string {
  if (/^\d+$/.test(token)) return "$NUM";
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
    return CODE_KEYWORDS.has(token) ? token : "$ID";
  }
  return token;
}

function addShingleWeight(weights: Int32Array, feature: string, weight: number): void {
  const hash = fnv1a64(feature);
  for (let b = 0; b < 64; b += 1) {
    if (((hash >> BigInt(b)) & 1n) === 1n) {
      weights[b] = weights[b]! + weight;
    } else {
      weights[b] = weights[b]! - weight;
    }
  }
}

/**
 * Computes a 64-bit SimHash over lexical tokens, 2-token shingles, and
 * identifier-normalized 3-token structural shingles across all source files.
 */
export function computeSimHash64(files: readonly SourceFileInput[]): string {
  const weights = new Int32Array(64);
  let hasTokens = false;

  for (const file of files) {
    const tokens = tokenizeForSimHash(file.content, file.path);
    if (tokens.length === 0) {
      continue;
    }

    hasTokens = true;
    const limit = Math.min(tokens.length, MAX_TOKENS_PER_FILE);

    // 1-token lexical features (resilient to local identifier renames)
    for (let i = 0; i < limit; i += 1) {
      addShingleWeight(weights, `t1:${tokens[i]}`, 1);
    }

    // 2-token lexical shingles
    for (let i = 0; i <= limit - 2; i += 1) {
      addShingleWeight(weights, `t2:${tokens[i]} ${tokens[i + 1]}`, 1);
    }

    // 3-token structural shingles (keywords/operators preserved, identifiers -> $ID)
    if (limit >= 3) {
      let s0 = toStructuralToken(tokens[0]!);
      let s1 = toStructuralToken(tokens[1]!);
      for (let i = 2; i < limit; i += 1) {
        const s2 = toStructuralToken(tokens[i]!);
        addShingleWeight(weights, `s3:${s0} ${s1} ${s2}`, 2);
        s0 = s1;
        s1 = s2;
      }
    }
  }

  if (!hasTokens) {
    return "0000000000000000";
  }

  let simhash = 0n;
  for (let b = 0; b < 64; b += 1) {
    if (weights[b]! > 0) {
      simhash |= 1n << BigInt(b);
    }
  }

  return simhash.toString(16).padStart(16, "0");
}

/**
 * Computes Hamming distance (0..64) between two 16-char hex 64-bit SimHash strings.
 */
export function simhashHammingDistance(simhashA: string, simhashB: string): number {
  const a = BigInt(`0x${simhashA || "0"}`);
  const b = BigInt(`0x${simhashB || "0"}`);
  let diff = a ^ b;
  let distance = 0;
  while (diff > 0n) {
    diff &= diff - 1n;
    distance += 1;
  }
  return distance;
}

/**
 * Splits a 64-bit hex SimHash into 4 x 16-bit LSH band buckets for indexed candidate pre-filtering.
 */
export function extractSimHashBuckets(simhash64: string): string[] {
  const normalized = (simhash64 || "0")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "")
    .padStart(16, "0")
    .slice(-16);
  return [
    `0:${normalized.slice(0, 4)}`,
    `1:${normalized.slice(4, 8)}`,
    `2:${normalized.slice(8, 12)}`,
    `3:${normalized.slice(12, 16)}`,
  ];
}

const STRUCTURAL_HASH_PREFIX = "s:";

/**
 * Generates a persisted provenance fingerprint for a codebase.
 */
export function fingerprintCodebase(files: readonly SourceFileInput[]): CodebaseFingerprint {
  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path));
  const hashSet = new Set<string>();

  for (const file of sortedFiles) {
    for (const h of computeFileWinnowingHashes(file.content, WINNOWING_K, WINNOWING_W, file.path)) {
      hashSet.add(h);
    }
    for (const h of computeStructuralWinnowingHashes(
      file.content,
      WINNOWING_K,
      WINNOWING_W,
      file.path,
    )) {
      hashSet.add(h);
    }
  }

  return {
    simhash64: computeSimHash64(sortedFiles),
    winnowingHashes: Array.from(hashSet).sort(),
    fileCount: sortedFiles.length,
  };
}

interface HashSetOverlap {
  matched: string[];
  jaccard: number;
  containment: number;
  minSetSize: number;
}

function computeHashSetOverlap(candSet: Set<string>, refSet: Set<string>): HashSetOverlap {
  const matched: string[] = [];
  for (const hash of candSet) {
    if (refSet.has(hash)) {
      matched.push(hash);
    }
  }
  const unionSize = candSet.size + refSet.size - matched.length;
  const minSetSize = Math.min(candSet.size, refSet.size);
  const jaccard = unionSize === 0 ? 0 : matched.length / unionSize;
  const containment = minSetSize === 0 ? 0 : matched.length / minSetSize;
  return { matched, jaccard, containment, minSetSize };
}

function evaluateSuspectedParasite(
  jaccardScore: number,
  simhashDistance: number,
  rawOverlap: HashSetOverlap,
  structOverlap: HashSetOverlap,
  options?: CompareOptions,
): boolean {
  if (options?.hasUpstream) {
    return false;
  }
  const hard = options?.jaccardHardThreshold ?? DEFAULT_PARASITE_JACCARD_HARD;
  const combo = options?.jaccardComboThreshold ?? DEFAULT_PARASITE_JACCARD_COMBO;
  const maxDist = options?.simhashMaxDistance ?? DEFAULT_PARASITE_SIMHASH_DISTANCE;

  if (jaccardScore >= hard || (jaccardScore >= combo && simhashDistance <= maxDist)) {
    return true;
  }

  const rawPartialCopy =
    rawOverlap.minSetSize >= 16 &&
    rawOverlap.matched.length >= 16 &&
    rawOverlap.containment >= 0.55;
  const structPartialCopy =
    structOverlap.minSetSize >= 16 &&
    structOverlap.matched.length >= 16 &&
    structOverlap.containment >= 0.55;

  return rawPartialCopy || structPartialCopy;
}

/**
 * Compares two precomputed codebase fingerprints.
 */
export function compareFingerprints(
  candidate: CodebaseFingerprint,
  reference: CodebaseFingerprint,
  options?: CompareOptions,
): ProvenanceComparisonResult {
  const candRaw = new Set<string>();
  const candStruct = new Set<string>();
  for (const h of candidate.winnowingHashes) {
    if (h.startsWith(STRUCTURAL_HASH_PREFIX)) {
      candStruct.add(h);
    } else {
      candRaw.add(h);
    }
  }

  const refRaw = new Set<string>();
  const refStruct = new Set<string>();
  for (const h of reference.winnowingHashes) {
    if (h.startsWith(STRUCTURAL_HASH_PREFIX)) {
      refStruct.add(h);
    } else {
      refRaw.add(h);
    }
  }

  const rawOverlap = computeHashSetOverlap(candRaw, refRaw);
  const structOverlap = computeHashSetOverlap(candStruct, refStruct);

  const jaccardScore = Number(Math.max(rawOverlap.jaccard, structOverlap.jaccard).toFixed(6));
  const simhashDistance = simhashHammingDistance(candidate.simhash64, reference.simhash64);

  const combinedMatched =
    rawOverlap.matched.length > 0 ? rawOverlap.matched : structOverlap.matched;
  const maxSample = options?.maxSampleHashes ?? 16;
  const minFileCount = Math.min(candidate.fileCount, reference.fileCount);
  const matchedFileCount =
    combinedMatched.length === 0 || minFileCount === 0
      ? 0
      : Math.max(1, Math.round(jaccardScore * minFileCount));

  return {
    jaccardScore,
    simhashDistance,
    matchedFileCount,
    sampleMatchedHashes: combinedMatched.slice(0, maxSample),
    isSuspectedParasite: evaluateSuspectedParasite(
      jaccardScore,
      simhashDistance,
      rawOverlap,
      structOverlap,
      options,
    ),
  };
}

/**
 * Fingerprints and compares candidate source files directly against reference source files,
 * returning exact per-file match counts alongside Jaccard and SimHash metrics.
 */
export function compareCodebases(
  candidateFiles: readonly SourceFileInput[],
  referenceFiles: readonly SourceFileInput[],
  options?: CompareOptions,
): ProvenanceComparisonResult {
  const candidateFp = fingerprintCodebase(candidateFiles);
  const referenceFp = fingerprintCodebase(referenceFiles);
  const baseComparison = compareFingerprints(candidateFp, referenceFp, options);

  const refHashes = new Set(referenceFp.winnowingHashes);
  let matchedFileCount = 0;

  for (const file of candidateFiles) {
    const rawHashes = computeFileWinnowingHashes(file.content, WINNOWING_K, WINNOWING_W, file.path);
    const structHashes = computeStructuralWinnowingHashes(
      file.content,
      WINNOWING_K,
      WINNOWING_W,
      file.path,
    );
    if (rawHashes.some((h) => refHashes.has(h)) || structHashes.some((h) => refHashes.has(h))) {
      matchedFileCount += 1;
    }
  }

  return {
    ...baseComparison,
    matchedFileCount,
  };
}
