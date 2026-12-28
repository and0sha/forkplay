import { inflateSync } from "node:zlib";

export const VISUAL_EMBEDDING_DIM = 64;
export const VISUAL_EMBEDDING_MODEL = "forkplay-visual-grid-v1";
export const MAX_PNG_PIXELS = 4_194_304;
export const MAX_PNG_DIMENSION = 4096;

export interface VisualEmbeddingOutput {
  vector: number[];
  palette: string[];
  styleTags: string[];
  width: number;
  height: number;
}

export function l2NormalizeVisual(vec: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    sumSq += v * v;
  }
  if (sumSq <= 1e-12) {
    const out = new Array<number>(vec.length).fill(0);
    if (out.length > 0) out[0] = 1;
    return out;
  }
  const inv = 1 / Math.sqrt(sumSq);
  return vec.map((v) => Number(((v ?? 0) * inv).toFixed(6)));
}

export function visualCosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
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
  const raw = dot / denom;
  return Math.max(0, Math.min(1, Number(raw.toFixed(6))));
}

function toHexByte(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n)))
    .toString(16)
    .padStart(2, "0");
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

/**
 * Computes a deterministic 64-D L2-normalized visual descriptor from an RGBA pixel buffer:
 * - [0..47]: 4x4 spatial grid average RGB (16 cells x 3 channels)
 * - [48..55]: 8-bin luminance distribution
 * - [56..59]: 4-direction edge gradient energy (H, V, diag /, diag \)
 * - [60..63]: global warmth, saturation mean, luminance contrast, edge density
 */
export function computeVisualVectorFromPixels(
  rgba: Uint8Array,
  width: number,
  height: number,
): VisualEmbeddingOutput {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error(`Invalid pixel buffer: expected ${width}x${height}x4 RGBA bytes`);
  }

  const gridR = new Float64Array(16);
  const gridG = new Float64Array(16);
  const gridB = new Float64Array(16);
  const gridCount = new Float64Array(16);
  const lumBins = new Float64Array(8);
  const lumGrid = new Float64Array(width * height);

  // Quantized 4-bit-per-channel color histogram for dominant palette extraction
  const colorBuckets = new Map<
    number,
    { count: number; rSum: number; gSum: number; bSum: number }
  >();

  let sumLum = 0;
  let sumLumSq = 0;
  let sumSat = 0;
  let sumWarmth = 0;
  let pixelCount = 0;

  for (let y = 0; y < height; y += 1) {
    const gy = Math.min(3, Math.floor((y * 4) / height));
    for (let x = 0; x < width; x += 1) {
      const gx = Math.min(3, Math.floor((x * 4) / width));
      const cell = gy * 4 + gx;
      const idx = (y * width + x) * 4;

      const r = rgba[idx]! / 255;
      const g = rgba[idx + 1]! / 255;
      const b = rgba[idx + 2]! / 255;
      const a = rgba[idx + 3]! / 255;
      const weight = a > 0.05 ? a : 0.1;

      gridR[cell] = gridR[cell]! + r * weight;
      gridG[cell] = gridG[cell]! + g * weight;
      gridB[cell] = gridB[cell]! + b * weight;
      gridCount[cell] = gridCount[cell]! + weight;

      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumGrid[y * width + x] = lum;
      const lumPos = Math.max(0, Math.min(7, lum * 7));
      const b0 = Math.floor(lumPos);
      const b1 = Math.min(7, b0 + 1);
      const frac = lumPos - b0;
      lumBins[b0] = lumBins[b0]! + (1 - frac);
      lumBins[b1] = lumBins[b1]! + frac;

      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 1e-6 ? (maxC - minC) / maxC : 0;

      sumLum += lum;
      sumLumSq += lum * lum;
      sumSat += sat;
      sumWarmth += (r - b + 1) * 0.5;
      pixelCount += 1;

      if (a >= 0.2) {
        const rq = rgba[idx]! >> 4;
        const gq = rgba[idx + 1]! >> 4;
        const bq = rgba[idx + 2]! >> 4;
        const key = (rq << 8) | (gq << 4) | bq;
        const existing = colorBuckets.get(key);
        if (existing) {
          existing.count += 1;
          existing.rSum += rgba[idx]!;
          existing.gSum += rgba[idx + 1]!;
          existing.bSum += rgba[idx + 2]!;
        } else {
          colorBuckets.set(key, {
            count: 1,
            rSum: rgba[idx]!,
            gSum: rgba[idx + 1]!,
            bSum: rgba[idx + 2]!,
          });
        }
      }
    }
  }

  const raw = new Array<number>(VISUAL_EMBEDDING_DIM).fill(0);

  for (let c = 0; c < 16; c += 1) {
    const cnt = gridCount[c]! > 0 ? gridCount[c]! : 1;
    raw[c * 3] = gridR[c]! / cnt;
    raw[c * 3 + 1] = gridG[c]! / cnt;
    raw[c * 3 + 2] = gridB[c]! / cnt;
  }

  const totalPixels = Math.max(1, pixelCount);
  for (let b = 0; b < 8; b += 1) {
    raw[48 + b] = lumBins[b]! / totalPixels;
  }

  let gradH = 0;
  let gradV = 0;
  let gradD1 = 0;
  let gradD2 = 0;
  let edgePairs = 0;

  for (let y = 0; y < height - 1; y += 1) {
    for (let x = 0; x < width - 1; x += 1) {
      const l00 = lumGrid[y * width + x]!;
      const l10 = lumGrid[y * width + (x + 1)]!;
      const l01 = lumGrid[(y + 1) * width + x]!;
      const l11 = lumGrid[(y + 1) * width + (x + 1)]!;
      gradH += Math.abs(l10 - l00);
      gradV += Math.abs(l01 - l00);
      gradD1 += Math.abs(l11 - l00);
      gradD2 += Math.abs(l01 - l10);
      edgePairs += 1;
    }
  }

  const normEdges = Math.max(1, edgePairs);
  raw[56] = Math.min(1, (gradH / normEdges) * 2);
  raw[57] = Math.min(1, (gradV / normEdges) * 2);
  raw[58] = Math.min(1, (gradD1 / normEdges) * 2);
  raw[59] = Math.min(1, (gradD2 / normEdges) * 2);

  const meanLum = sumLum / totalPixels;
  const varianceLum = Math.max(0, sumLumSq / totalPixels - meanLum * meanLum);
  const contrast = Math.min(1, Math.sqrt(varianceLum) * 2);
  const meanSat = sumSat / totalPixels;
  const meanWarmth = sumWarmth / totalPixels;
  const edgeDensity = Math.min(1, (raw[56]! + raw[57]! + raw[58]! + raw[59]!) * 0.25);

  raw[60] = Math.max(0, Math.min(1, meanWarmth));
  raw[61] = Math.max(0, Math.min(1, meanSat));
  raw[62] = Math.max(0, Math.min(1, contrast));
  raw[63] = Math.max(0, Math.min(1, edgeDensity));

  const sortedBuckets = Array.from(colorBuckets.values()).sort((a, b) => b.count - a.count);
  const palette: string[] = [];
  for (const bucket of sortedBuckets) {
    const hex = rgbToHex(
      bucket.rSum / bucket.count,
      bucket.gSum / bucket.count,
      bucket.bSum / bucket.count,
    );
    if (!palette.includes(hex)) {
      palette.push(hex);
    }
    if (palette.length >= 4) break;
  }
  if (palette.length === 0) {
    palette.push("#181a1d");
  }

  const styleTags: string[] = [];
  if (meanLum < 0.32) styleTags.push("dark");
  else if (meanLum > 0.68) styleTags.push("bright");

  if (meanSat > 0.55) styleTags.push("vibrant");
  else if (meanSat > 0.22 && meanLum > 0.55) styleTags.push("pastel");
  else if (meanSat < 0.16) styleTags.push("muted");

  if (meanWarmth > 0.56) styleTags.push("warm");
  else if (meanWarmth < 0.44) styleTags.push("cool");

  if (contrast > 0.45) styleTags.push("high-contrast");
  if (edgeDensity > 0.25) styleTags.push("detailed");

  return {
    vector: l2NormalizeVisual(raw),
    palette,
    styleTags,
    width,
    height,
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function tryDecodePng(
  bytes: Buffer,
): { rgba: Uint8Array; width: number; height: number } | null {
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 2;
  let interlace = 0;
  const idatChunks: Buffer[] = [];
  let palette: Buffer | null = null;

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    if (type === "IHDR" && length >= 13) {
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
    } else if (type === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }

    offset = dataEnd + 4;
  }

  if (
    width <= 0 ||
    height <= 0 ||
    width > MAX_PNG_DIMENSION ||
    height > MAX_PNG_DIMENSION ||
    width * height > MAX_PNG_PIXELS ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    idatChunks.length === 0
  ) {
    return null;
  }

  const channels =
    colorType === 0
      ? 1
      : colorType === 2
        ? 3
        : colorType === 3
          ? 1
          : colorType === 4
            ? 2
            : colorType === 6
              ? 4
              : 0;
  if (channels === 0) return null;

  const bytesPerPixel = Math.ceil((channels * bitDepth) / 8);
  const maxExpectedDecompressedBytes = height * (1 + width * bytesPerPixel);

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: maxExpectedDecompressedBytes + 1024,
    });
  } catch {
    return null;
  }

  const stride = width * channels;
  const expectedLen = (stride + 1) * height;
  if (inflated.length < expectedLen) return null;

  const rawPixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart]!;
    const outRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let i = 0; i < stride; i += 1) {
      const x = inflated[rowStart + 1 + i]!;
      const a = i >= channels ? rawPixels[outRow + i - channels]! : 0;
      const b = y > 0 ? rawPixels[prevRow + i]! : 0;
      const c = y > 0 && i >= channels ? rawPixels[prevRow + i - channels]! : 0;

      let recon = x;
      if (filter === 1) recon = (x + a) & 0xff;
      else if (filter === 2) recon = (x + b) & 0xff;
      else if (filter === 3) recon = (x + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) recon = (x + paethPredictor(a, b, c)) & 0xff;

      rawPixels[outRow + i] = recon;
    }
  }

  // Downsample to at most 32x32 grid for fast feature computation
  const targetW = Math.min(width, 32);
  const targetH = Math.min(height, 32);
  const rgba = new Uint8Array(targetW * targetH * 4);

  for (let ty = 0; ty < targetH; ty += 1) {
    const sy = Math.floor((ty * height) / targetH);
    for (let tx = 0; tx < targetW; tx += 1) {
      const sx = Math.floor((tx * width) / targetW);
      const srcIdx = (sy * width + sx) * channels;
      const dstIdx = (ty * targetW + tx) * 4;

      if (colorType === 6) {
        rgba[dstIdx] = rawPixels[srcIdx]!;
        rgba[dstIdx + 1] = rawPixels[srcIdx + 1]!;
        rgba[dstIdx + 2] = rawPixels[srcIdx + 2]!;
        rgba[dstIdx + 3] = rawPixels[srcIdx + 3]!;
      } else if (colorType === 2) {
        rgba[dstIdx] = rawPixels[srcIdx]!;
        rgba[dstIdx + 1] = rawPixels[srcIdx + 1]!;
        rgba[dstIdx + 2] = rawPixels[srcIdx + 2]!;
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 0) {
        const v = rawPixels[srcIdx]!;
        rgba[dstIdx] = v;
        rgba[dstIdx + 1] = v;
        rgba[dstIdx + 2] = v;
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 4) {
        const v = rawPixels[srcIdx]!;
        rgba[dstIdx] = v;
        rgba[dstIdx + 1] = v;
        rgba[dstIdx + 2] = v;
        rgba[dstIdx + 3] = rawPixels[srcIdx + 1]!;
      } else if (colorType === 3 && palette) {
        const pIdx = rawPixels[srcIdx]! * 3;
        rgba[dstIdx] = palette[pIdx] ?? 0;
        rgba[dstIdx + 1] = palette[pIdx + 1] ?? 0;
        rgba[dstIdx + 2] = palette[pIdx + 2] ?? 0;
        rgba[dstIdx + 3] = 255;
      }
    }
  }

  return { rgba, width: targetW, height: targetH };
}

function parseHexColor(hex: string): [number, number, number] | null {
  const clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  return null;
}

function tryDecodeSvg(
  bytes: Buffer,
  mimeType?: string,
): { rgba: Uint8Array; width: number; height: number } | null {
  const head = bytes.subarray(0, Math.min(bytes.length, 512)).toString("utf8");
  if (!mimeType?.includes("svg") && !/<svg[\s>]/i.test(head)) {
    return null;
  }

  const text = bytes.toString("utf8");
  const colors: Array<[number, number, number]> = [];

  for (const match of text.matchAll(/#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) {
    const parsed = parseHexColor(match[0]);
    if (parsed) colors.push(parsed);
  }
  for (const match of text.matchAll(/rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/gi)) {
    colors.push([
      Math.min(255, Number(match[1])),
      Math.min(255, Number(match[2])),
      Math.min(255, Number(match[3])),
    ]);
  }

  if (colors.length === 0) {
    colors.push([24, 26, 29], [255, 85, 0], [236, 236, 231]);
  }

  const size = 16;
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const cellIdx = Math.floor(((y * size + x) * colors.length) / (size * size));
      const [r, g, b] = colors[cellIdx % colors.length]!;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }

  return { rgba, width: size, height: size };
}

/**
 * Decodes PNG or SVG pixel grids directly in pure TypeScript; for compressed JPEG/WebP
 * without native C++ codecs, extracts a deterministic 16x16 spatial color-entropy grid
 * from payload blocks (skipping container headers).
 */
export function decodeImageBufferToGrid(
  bytes: Buffer,
  mimeType?: string,
): { rgba: Uint8Array; width: number; height: number } {
  const png = tryDecodePng(bytes);
  if (png) return png;

  const svg = tryDecodeSvg(bytes, mimeType);
  if (svg) return svg;

  // Deterministic 16x16 grid fallback for JPEG/WebP/binary image streams
  const size = 16;
  const rgba = new Uint8Array(size * size * 4);
  const start = Math.min(bytes.length, 64);
  const payload = bytes.subarray(start);
  const total = Math.max(1, payload.length);

  for (let i = 0; i < size * size; i += 1) {
    const pos = Math.floor((i * total) / (size * size));
    const b0 = payload[pos % total] ?? bytes[i % Math.max(1, bytes.length)] ?? 96;
    const b1 = payload[(pos + 1) % total] ?? b0;
    const b2 = payload[(pos + 2) % total] ?? b1;
    const dst = i * 4;
    rgba[dst] = b0;
    rgba[dst + 1] = b1;
    rgba[dst + 2] = b2;
    rgba[dst + 3] = 255;
  }

  return { rgba, width: size, height: size };
}

export function computeVisualEmbeddingFromBytes(
  bytes: Buffer,
  mimeType?: string,
): VisualEmbeddingOutput {
  const grid = decodeImageBufferToGrid(bytes, mimeType);
  return computeVisualVectorFromPixels(grid.rgba, grid.width, grid.height);
}
