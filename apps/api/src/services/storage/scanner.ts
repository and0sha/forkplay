import { createHash } from "node:crypto";
import { Socket } from "node:net";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { DANGEROUS_EXECUTABLE_EXTENSIONS } from "@forkplay/provenance";
import type { UploadPurpose } from "@forkplay/shared";
import { env } from "../../config/env.js";
import { validateSvgSafety } from "../neural-embeddings.js";

// EICAR standard anti-virus test signature
const EICAR_SIGNATURE = Buffer.from(
  "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
  "ascii",
);

const EXTRA_BLOCKED_EXTENSIONS = [".com", ".pif", ".sys", ".drv", ".cpl", ".ocx"] as const;

export interface MalwareScanInput {
  bytes: Buffer;
  filename: string;
  mimeType: string;
  purpose: UploadPurpose;
  maxUploadBytes?: number;
  clamavHost?: string;
  clamavPort?: number;
  virusTotalApiKey?: string;
}

export interface MalwareScanResult {
  status: "CLEAN" | "INFECTED" | "FAILED";
  sha256: string;
  sizeBytes: number;
  engine: string;
  reasons: string[];
  details: Record<string, unknown>;
  detectedMimeType?: string;
}

export function isDangerousFilename(filename: string, purpose: UploadPurpose): string | null {
  const clean = filename
    .trim()
    .toLowerCase()
    .replace(/\0.*$/, "")
    .replace(/[.\s/;]+$/, "");
  const allDangerous = [...DANGEROUS_EXECUTABLE_EXTENSIONS, ...EXTRA_BLOCKED_EXTENSIONS];
  for (const ext of allDangerous) {
    if (ext === ".sh" && purpose === "SOURCE_ARCHIVE") {
      continue;
    }
    if (clean.endsWith(ext)) {
      return ext;
    }
  }
  return null;
}

function detectBinaryMagic(bytes: Buffer): string | null {
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) {
    // Check if PE header offset exists or reject raw MZ executable header
    if (bytes.length >= 64) {
      const peOffset = bytes.readUInt32LE(60);
      if (
        peOffset >= 64 &&
        peOffset + 4 <= bytes.length &&
        bytes[peOffset] === 0x50 &&
        bytes[peOffset + 1] === 0x45 &&
        bytes[peOffset + 2] === 0x00 &&
        bytes[peOffset + 3] === 0x00
      ) {
        return "PE/COFF Windows executable (MZ/PE)";
      }
    }
    return "DOS/PE executable header (MZ)";
  }

  if (
    bytes.length >= 4 &&
    bytes[0] === 0x7f &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4c &&
    bytes[3] === 0x46
  ) {
    return "ELF binary executable";
  }

  if (bytes.length >= 4) {
    const magicBE = bytes.readUInt32BE(0);
    if (
      magicBE === 0xfeedface ||
      magicBE === 0xfeedfacf ||
      magicBE === 0xcefaedfe ||
      magicBE === 0xcffaedfe
    ) {
      return "Mach-O native executable";
    }
    if (magicBE === 0xcafebabe && bytes.length >= 8) {
      const nfat = bytes.readUInt32BE(4);
      if (nfat >= 1 && nfat <= 20) {
        return "Mach-O universal binary";
      }
    }
  }

  return null;
}

function decodeSvgEntities(input: string): string {
  const namedMap: Record<string, string> = {
    colon: ":",
    tab: "\t",
    newline: "\n",
    apos: "'",
    quot: '"',
    lt: "<",
    gt: ">",
    amp: "&",
  };

  const decodePass = (str: string) =>
    str
      .replace(/&#x0*([0-9a-fA-F]{1,8});?/gi, (_m, hex: string) => {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&#0*(\d{1,8});?/g, (_m, dec: string) => {
        const cp = Number.parseInt(dec, 10);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&(colon|tab|newline|apos|quot|lt|gt|amp);/gi, (m, name: string) => {
        return namedMap[name.toLowerCase()] ?? m;
      });

  // Three passes catch multi-encoded entities (e.g. &amp;#0000106;)
  return decodePass(decodePass(decodePass(input)));
}

const IMAGE_ALLOWED_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
]);

const VIDEO_ALLOWED_MIMES = new Set(["video/mp4", "video/webm"]);

function normalizeDeclaredMediaMime(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() || "";
  if (base === "image/jpg") return "image/jpeg";
  if (base === "video/quicktime") return "video/mp4";
  return base;
}

function looksLikeSvgBytes(bytes: Buffer): boolean {
  const head = bytes.subarray(0, Math.min(bytes.length, 1024)).toString("utf8").trimStart();
  return /^<(?:svg|\?xml|!doctype\s+svg)/i.test(head) && /<svg[\s>]/i.test(bytes.toString("utf8"));
}

function detectBinaryMediaMagicMime(bytes: Buffer): string | null {
  // PNG
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }

  // JPEG
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP (RIFF....WEBP)
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }

  // MP4 / MOV (....ftyp)
  if (bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp") {
    return "video/mp4";
  }

  // WebM / Matroska (EBML 0x1A45DFA3)
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "video/webm";
  }

  return null;
}

function validateMediaMagic(
  bytes: Buffer,
  mimeType: string,
  filename: string,
  purpose: UploadPurpose,
): { detectedMimeType: string | null; error: string | null } {
  const declaredMime = normalizeDeclaredMediaMime(mimeType);
  const lowerName = filename.toLowerCase();

  if (declaredMime === "text/html" || declaredMime === "application/xhtml+xml") {
    return {
      detectedMimeType: null,
      error: `Unsafe HTML/XHTML MIME type rejected for media upload (${mimeType})`,
    };
  }

  const allowedSet = purpose === "MEDIA_VIDEO" ? VIDEO_ALLOWED_MIMES : IMAGE_ALLOWED_MIMES;

  // SVG check (scan full buffer up to maxUploadBytes; strict XML allowlist + SMIL/PI/data-URI checks)
  if (declaredMime === "image/svg+xml" || lowerName.endsWith(".svg") || looksLikeSvgBytes(bytes)) {
    if (!allowedSet.has("image/svg+xml")) {
      return {
        detectedMimeType: null,
        error: `SVG is not permitted for upload purpose ${purpose}`,
      };
    }
    if (declaredMime !== "image/svg+xml") {
      return {
        detectedMimeType: null,
        error: `Declared MIME type (${mimeType}) does not match detected SVG payload`,
      };
    }

    const text = bytes.toString("utf8");
    if (!/<svg[\s>]/i.test(text)) {
      return { detectedMimeType: null, error: "Invalid SVG file (missing <svg> root)" };
    }

    const decoded = decodeSvgEntities(text);
    const unsafeDirectiveOrTagRegex =
      /<!(?:ENTITY|DOCTYPE)\b|<\?xml-stylesheet\b|<(?:[a-zA-Z0-9_-]+:)?(?:script|foreignObject|iframe|embed|object|use|animate(?:Transform|Motion)?|set|image)\b|\bsrcdoc\s*=|\bon[a-z]+\s*=/i;

    if (unsafeDirectiveOrTagRegex.test(text) || unsafeDirectiveOrTagRegex.test(decoded)) {
      return {
        detectedMimeType: null,
        error: "Unsafe active script, entity/doctype, or embedded element detected in SVG",
      };
    }

    // Strip ASCII control characters and whitespace so obfuscated URIs (e.g. java\tscript:) are caught
    // eslint-disable-next-line no-control-regex
    const compactRaw = text.replace(/[\u0000-\u0020]+/g, "");
    // eslint-disable-next-line no-control-regex
    const compactDecoded = decoded.replace(/[\u0000-\u0020]+/g, "");
    const unsafeUriRegex =
      /(?:javascript|vbscript):|data:(?:text\/html|application\/xhtml\+xml|text\/xml|image\/svg\+xml)/i;
    if (unsafeUriRegex.test(compactRaw) || unsafeUriRegex.test(compactDecoded)) {
      return {
        detectedMimeType: null,
        error: "Unsafe script or SVG data URI scheme detected in SVG",
      };
    }

    try {
      validateSvgSafety(bytes, "image/svg+xml");
    } catch (err) {
      return {
        detectedMimeType: null,
        error: err instanceof Error ? err.message : "Unsafe SVG payload rejected",
      };
    }

    return { detectedMimeType: "image/svg+xml", error: null };
  }

  const detectedMime = detectBinaryMediaMagicMime(bytes);
  if (!detectedMime) {
    return {
      detectedMimeType: null,
      error: `File bytes do not match an allowed image/video format (${mimeType})`,
    };
  }

  if (!allowedSet.has(detectedMime)) {
    return {
      detectedMimeType: null,
      error: `Detected media format (${detectedMime}) is not allowed for purpose ${purpose}`,
    };
  }

  if (declaredMime !== detectedMime) {
    return {
      detectedMimeType: null,
      error: `Declared MIME type (${mimeType}) does not match detected file format (${detectedMime})`,
    };
  }

  return { detectedMimeType: detectedMime, error: null };
}

interface ZipEntryInspection {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  externalAttr: number;
  localHeaderOffset: number;
}

function inspectZipEocd(bytes: Buffer): { eocdOffset: number; signatureCount: number } {
  if (bytes.length < 22) return { eocdOffset: -1, signatureCount: 0 };
  const minStart = Math.max(0, bytes.length - 65_557);
  let validEocdOffset = -1;
  let signatureCount = 0;
  for (let i = bytes.length - 22; i >= minStart; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      signatureCount += 1;
      const commentLen = bytes.readUInt16LE(i + 20);
      if (i + 22 + commentLen === bytes.length && validEocdOffset === -1) {
        validEocdOffset = i;
      }
    }
  }
  return { eocdOffset: validEocdOffset, signatureCount };
}

export function findZipEocdOffset(bytes: Buffer): number {
  return inspectZipEocd(bytes).eocdOffset;
}

function isZipBuffer(bytes: Buffer, filename: string, mimeType: string): boolean {
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  ) {
    return true;
  }
  if (inspectZipEocd(bytes).signatureCount > 0) {
    return true;
  }
  const lower = filename.toLowerCase();
  return lower.endsWith(".zip") || mimeType.toLowerCase().includes("zip");
}

function parseZipEntries(bytes: Buffer): {
  entries: ZipEntryInspection[];
  malformedReason?: string;
} {
  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backwards within last 66KB
  const { eocdOffset, signatureCount } = inspectZipEocd(bytes);

  if (signatureCount > 1) {
    return {
      entries: [],
      malformedReason: "Multiple ZIP EOCD signatures detected in archive tail",
    };
  }
  if (signatureCount > 0 && eocdOffset === -1) {
    return { entries: [], malformedReason: "Invalid ZIP EOCD comment length" };
  }

  const entries: ZipEntryInspection[] = [];

  if (eocdOffset !== -1 && eocdOffset + 22 <= bytes.length) {
    const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
    const cdSize = bytes.readUInt32LE(eocdOffset + 12);
    const cdOffset = bytes.readUInt32LE(eocdOffset + 16);

    if (cdOffset + cdSize > eocdOffset) {
      return { entries, malformedReason: "Corrupt ZIP central directory bounds" };
    }

    if (totalEntries === 0 && (bytes.length > 22 || cdOffset !== 0 || cdSize !== 0)) {
      return { entries, malformedReason: "Unexpected bytes in empty ZIP archive" };
    }

    let cursor = cdOffset;
    let minLocalOffset = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < totalEntries && cursor + 46 <= cdOffset + cdSize; idx += 1) {
      if (bytes.readUInt32LE(cursor) !== 0x02014b50) {
        return { entries, malformedReason: "Invalid ZIP central directory header" };
      }
      const compressionMethod = bytes.readUInt16LE(cursor + 10);
      const compressedSize = bytes.readUInt32LE(cursor + 20);
      const uncompressedSize = bytes.readUInt32LE(cursor + 24);
      const nameLen = bytes.readUInt16LE(cursor + 28);
      const extraLen = bytes.readUInt16LE(cursor + 30);
      const commentLen = bytes.readUInt16LE(cursor + 32);
      const externalAttr = bytes.readUInt32LE(cursor + 38);
      const localHeaderOffset = bytes.readUInt32LE(cursor + 42);

      const nameStart = cursor + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > cdOffset + cdSize) {
        return { entries, malformedReason: "Truncated ZIP filename entry" };
      }

      if (localHeaderOffset < minLocalOffset) {
        minLocalOffset = localHeaderOffset;
      }

      const name = bytes.toString("utf8", nameStart, nameEnd);
      entries.push({
        name,
        compressedSize,
        uncompressedSize,
        compressionMethod,
        externalAttr,
        localHeaderOffset,
      });

      cursor = nameEnd + extraLen + commentLen;
    }

    if (entries.length !== totalEntries) {
      return { entries, malformedReason: "Truncated ZIP central directory entries" };
    }

    if (entries.length > 0 && minLocalOffset !== 0) {
      return { entries, malformedReason: "Unexpected preamble bytes before ZIP local file header" };
    }

    return { entries };
  }

  // Fallback: scan local file headers (0x04034b50) starting strictly at offset 0
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    if (bytes.readUInt32LE(offset) !== 0x04034b50) break;
    const compressionMethod = bytes.readUInt16LE(offset + 8);
    const compressedSize = bytes.readUInt32LE(offset + 18);
    const uncompressedSize = bytes.readUInt32LE(offset + 22);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) {
      return { entries, malformedReason: "Truncated ZIP local file header" };
    }
    const name = bytes.toString("utf8", nameStart, nameEnd);
    entries.push({
      name,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      externalAttr: 0,
      localHeaderOffset: offset,
    });
    offset = nameEnd + extraLen + compressedSize;
  }

  if (entries.length === 0) {
    return { entries, malformedReason: "Empty or malformed ZIP archive" };
  }
  return { entries };
}

function hasZipSlipPath(entryName: string): boolean {
  if (!entryName || entryName.includes("\0") || entryName.includes("\\")) {
    return true;
  }
  if (entryName.startsWith("/") || /^[a-zA-Z]:/.test(entryName)) {
    return true;
  }
  const normalized = path.posix.normalize(entryName);
  if (normalized === ".." || normalized.startsWith("../") || entryName.split("/").includes("..")) {
    return true;
  }
  return false;
}

function inspectZipArchive(
  bytes: Buffer,
  purpose: UploadPurpose,
  maxBytes: number,
): { issues: string[]; entryCount: number; totalUncompressed: number } {
  const issues: string[] = [];
  const { entries, malformedReason } = parseZipEntries(bytes);
  if (malformedReason) {
    issues.push(malformedReason);
    return { issues, entryCount: entries.length, totalUncompressed: 0 };
  }

  const maxEntries = purpose === "SANDBOX_BUNDLE" ? 200 : 500;
  if (entries.length > maxEntries) {
    issues.push(`ZIP archive exceeds maximum entry limit (${entries.length} > ${maxEntries})`);
    return { issues, entryCount: entries.length, totalUncompressed: 0 };
  }

  let totalUncompressed = 0;
  const maxTotalUncompressed = maxBytes * 4;

  for (const entry of entries) {
    // Reject POSIX symlinks (S_IFLNK = 0o120000)
    const unixMode = (entry.externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      issues.push(`Symlink entry forbidden in ZIP archive: ${entry.name}`);
      continue;
    }

    if (hasZipSlipPath(entry.name)) {
      issues.push(`Zip-slip path traversal entry detected: ${entry.name}`);
      continue;
    }

    const dangerousExt = isDangerousFilename(entry.name, purpose);
    if (dangerousExt) {
      issues.push(`ZIP archive contains blocked executable entry (${dangerousExt}): ${entry.name}`);
      continue;
    }

    const remainingBudget = maxTotalUncompressed - totalUncompressed;
    if (remainingBudget <= 0) {
      issues.push("ZIP archive uncompressed size exceeds zip-bomb safety ceiling");
      break;
    }

    if (
      entry.localHeaderOffset + 30 > bytes.length ||
      bytes.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50
    ) {
      issues.push(`ZIP entry has invalid local file header: ${entry.name}`);
      break;
    }

    const localCompressedSize = bytes.readUInt32LE(entry.localHeaderOffset + 18);
    const effectiveCompressedSize = entry.compressedSize || localCompressedSize;
    const localNameLen = bytes.readUInt16LE(entry.localHeaderOffset + 26);
    const localExtraLen = bytes.readUInt16LE(entry.localHeaderOffset + 28);
    const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + effectiveCompressedSize;

    if (dataEnd > bytes.length) {
      issues.push(`ZIP entry exceeds archive bounds: ${entry.name}`);
      break;
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    const entryScanLimit = Math.min(remainingBudget, maxBytes);
    let entryBytes: Buffer | null = null;

    if (entry.compressionMethod === 0) {
      if (compressedSlice.length > entryScanLimit) {
        issues.push(`ZIP entry exceeds zip-bomb safety ceiling: ${entry.name}`);
        break;
      }
      entryBytes = compressedSlice;
    } else if (entry.compressionMethod === 8) {
      try {
        // Pass remainingBudget + 1 (capped at entryScanLimit + 1) so spoofed headers cannot hide zip-bombs
        const inflateLimit = Math.min(remainingBudget + 1, entryScanLimit + 1);
        const inflated = inflateRawSync(compressedSlice, { maxOutputLength: inflateLimit });
        if (inflated.length > entryScanLimit) {
          issues.push(
            `ZIP archive uncompressed size exceeds zip-bomb safety ceiling: ${entry.name}`,
          );
          break;
        }
        entryBytes = inflated;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          issues.push(
            `ZIP archive uncompressed size exceeds zip-bomb safety ceiling: ${entry.name}`,
          );
        } else {
          issues.push(`ZIP archive contains unreadable compressed entry: ${entry.name}`);
        }
        break;
      }
    } else {
      issues.push(
        `Unsupported ZIP compression method (${entry.compressionMethod}) in entry: ${entry.name}`,
      );
      break;
    }

    if (entryBytes) {
      totalUncompressed += entryBytes.length;
      if (totalUncompressed > maxTotalUncompressed) {
        issues.push("ZIP archive uncompressed size exceeds zip-bomb safety ceiling");
        break;
      }

      if (
        effectiveCompressedSize > 0 &&
        entryBytes.length > 10 * 1024 * 1024 &&
        entryBytes.length / effectiveCompressedSize > 100
      ) {
        issues.push(`Suspicious compression ratio in ZIP entry: ${entry.name}`);
        break;
      }

      if (entryBytes.includes(EICAR_SIGNATURE)) {
        issues.push(`EICAR malware signature found inside ZIP entry: ${entry.name}`);
      }
      const magicHit = detectBinaryMagic(entryBytes);
      if (magicHit) {
        issues.push(`${magicHit} found inside ZIP entry: ${entry.name}`);
      }
    }
  }

  return { issues, entryCount: entries.length, totalUncompressed };
}

async function scanWithClamAv(
  bytes: Buffer,
  host: string,
  port: number,
): Promise<{ ok: boolean; infected: boolean; detail: string }> {
  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const chunks: Buffer[] = [];

    const finish = (res: { ok: boolean; infected: boolean; detail: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(res);
    };

    socket.setTimeout(10_000);
    socket.on("timeout", () => finish({ ok: false, infected: false, detail: "ClamAV timeout" }));
    socket.on("error", (err) =>
      finish({ ok: false, infected: false, detail: `ClamAV error: ${err.message}` }),
    );
    socket.on("data", (data) => chunks.push(data));
    socket.on("end", () => {
      const response = Buffer.concat(chunks).toString("utf8").replace(/\0/g, "").trim();
      if (/FOUND$/i.test(response)) {
        finish({ ok: true, infected: true, detail: response });
      } else if (/OK$/i.test(response)) {
        finish({ ok: true, infected: false, detail: response });
      } else {
        finish({ ok: false, infected: false, detail: response || "Unexpected ClamAV response" });
      }
    });

    socket.connect(port, host, () => {
      socket.write(Buffer.from("zINSTREAM\0", "ascii"));
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
        const lenPrefix = Buffer.allocUnsafe(4);
        lenPrefix.writeUInt32BE(slice.length, 0);
        socket.write(lenPrefix);
        socket.write(slice);
      }
      socket.write(Buffer.alloc(4, 0));
    });
  });
}

async function scanWithVirusTotal(
  sha256: string,
  apiKey: string,
): Promise<{ checked: boolean; infected: boolean; detail: string }> {
  try {
    const res = await fetch(`https://www.virustotal.com/api/v3/files/${sha256}`, {
      method: "GET",
      headers: {
        "x-apikey": apiKey,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(8_000),
    });

    if (res.status === 404) {
      return { checked: true, infected: false, detail: "Unknown hash on VirusTotal" };
    }
    if (!res.ok) {
      return { checked: false, infected: false, detail: `VirusTotal HTTP ${res.status}` };
    }

    const json = (await res.json()) as {
      data?: {
        attributes?: {
          last_analysis_stats?: {
            malicious?: number;
            suspicious?: number;
          };
        };
      };
    };
    const stats = json.data?.attributes?.last_analysis_stats;
    const malicious = Number(stats?.malicious ?? 0);
    const suspicious = Number(stats?.suspicious ?? 0);
    if (malicious > 0 || suspicious > 2) {
      return {
        checked: true,
        infected: true,
        detail: `VirusTotal flagged malicious=${malicious}, suspicious=${suspicious}`,
      };
    }

    return { checked: true, infected: false, detail: "VirusTotal clean" };
  } catch (err) {
    return {
      checked: false,
      infected: false,
      detail: err instanceof Error ? err.message : "VirusTotal unreachable",
    };
  }
}

export class MalwareScanner {
  async scan(input: MalwareScanInput): Promise<MalwareScanResult> {
    const maxBytes = input.maxUploadBytes ?? env.MAX_UPLOAD_BYTES;
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const sizeBytes = input.bytes.length;
    const reasons: string[] = [];
    const engines: string[] = ["heuristic"];
    const details: Record<string, unknown> = {};

    if (sizeBytes === 0) {
      reasons.push("Uploaded file is empty");
    } else if (sizeBytes > maxBytes) {
      reasons.push(`File size (${sizeBytes} bytes) exceeds maximum limit (${maxBytes} bytes)`);
    }

    const dangerousExt = isDangerousFilename(input.filename, input.purpose);
    if (dangerousExt) {
      reasons.push(`Executable or unsafe file extension blocked: ${dangerousExt}`);
    }

    if (input.bytes.includes(EICAR_SIGNATURE)) {
      reasons.push("EICAR antivirus test signature detected");
    }

    const binaryMagic = detectBinaryMagic(input.bytes);
    if (binaryMagic) {
      reasons.push(`Blocked executable binary signature: ${binaryMagic}`);
    }

    const declaredBaseMime = normalizeDeclaredMediaMime(input.mimeType);
    if (declaredBaseMime === "text/html" || declaredBaseMime === "application/xhtml+xml") {
      reasons.push(`Unsafe HTML/XHTML MIME type blocked: ${input.mimeType}`);
    }

    let detectedMimeType: string | undefined;
    if (
      input.purpose === "COVER_IMAGE" ||
      input.purpose === "MEDIA_SCREENSHOT" ||
      input.purpose === "MEDIA_VIDEO"
    ) {
      const mediaResult = validateMediaMagic(
        input.bytes,
        input.mimeType,
        input.filename,
        input.purpose,
      );
      if (mediaResult.error) {
        reasons.push(mediaResult.error);
      } else if (mediaResult.detectedMimeType) {
        detectedMimeType = mediaResult.detectedMimeType;
      }
    }

    if (isZipBuffer(input.bytes, input.filename, input.mimeType)) {
      if (!detectedMimeType) {
        detectedMimeType = "application/zip";
      }
      const zipResult = inspectZipArchive(input.bytes, input.purpose, maxBytes);
      details.zip = {
        entryCount: zipResult.entryCount,
        totalUncompressed: zipResult.totalUncompressed,
      };
      reasons.push(...zipResult.issues);
    }

    if (reasons.length > 0) {
      return {
        status: "INFECTED",
        sha256,
        sizeBytes,
        engine: engines.join("+"),
        reasons,
        details,
      };
    }

    const clamHost = (input.clamavHost ?? env.CLAMAV_HOST).trim();
    const clamPort = input.clamavPort ?? env.CLAMAV_PORT;
    if (clamHost) {
      engines.push("clamav");
      const clamRes = await scanWithClamAv(input.bytes, clamHost, clamPort);
      details.clamav = clamRes;
      if (clamRes.infected) {
        reasons.push(`ClamAV detected malware: ${clamRes.detail}`);
        return {
          status: "INFECTED",
          sha256,
          sizeBytes,
          engine: engines.join("+"),
          reasons,
          details,
        };
      }
      if (!clamRes.ok) {
        reasons.push(`ClamAV scan failed (fail-closed): ${clamRes.detail}`);
        return {
          status: "FAILED",
          sha256,
          sizeBytes,
          engine: engines.join("+"),
          reasons,
          details,
        };
      }
    }

    const vtKey = (input.virusTotalApiKey ?? env.VIRUSTOTAL_API_KEY).trim();
    if (vtKey) {
      engines.push("virustotal");
      const vtRes = await scanWithVirusTotal(sha256, vtKey);
      details.virusTotal = vtRes;
      if (vtRes.infected) {
        reasons.push(vtRes.detail);
        return {
          status: "INFECTED",
          sha256,
          sizeBytes,
          engine: engines.join("+"),
          reasons,
          details,
        };
      }
      if (!vtRes.checked) {
        reasons.push(`VirusTotal scan failed (fail-closed): ${vtRes.detail}`);
        return {
          status: "FAILED",
          sha256,
          sizeBytes,
          engine: engines.join("+"),
          reasons,
          details,
        };
      }
    }

    return {
      status: "CLEAN",
      sha256,
      sizeBytes,
      engine: engines.join("+"),
      reasons: [],
      details,
      detectedMimeType,
    };
  }
}

export const defaultMalwareScanner = new MalwareScanner();
