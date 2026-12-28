import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { ForkPlayManifest } from "@forkplay/shared";
import {
  computeDeterministicForkDiff,
  computeVisualEmbeddingFromBytes,
  computeVisualVectorFromPixels,
  MAX_PNG_DIMENSION,
  MAX_PNG_PIXELS,
  tryDecodePng,
  VISUAL_EMBEDDING_DIM,
  visualCosineSimilarity,
} from "../src/index.js";

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildTestPng(
  width: number,
  height: number,
  fillRgba: [number, number, number, number],
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // None filter
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 4;
      raw[px] = fillRgba[0];
      raw[px + 1] = fillRgba[1];
      raw[px + 2] = fillRgba[2];
      raw[px + 3] = fillRgba[3];
    }
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("Visual Embeddings & Deterministic Fork Diff", () => {
  it("computes normalized 64-D visual vectors from RGBA pixels and ranks color-similar images higher", () => {
    const makeSolidRgba = (r: number, g: number, b: number) => {
      const buf = new Uint8Array(8 * 8 * 4);
      for (let i = 0; i < 64; i += 1) {
        buf[i * 4] = r;
        buf[i * 4 + 1] = g;
        buf[i * 4 + 2] = b;
        buf[i * 4 + 3] = 255;
      }
      return buf;
    };

    const oceanBlue = computeVisualVectorFromPixels(makeSolidRgba(16, 140, 220), 8, 8);
    const tealBlue = computeVisualVectorFromPixels(makeSolidRgba(24, 155, 210), 8, 8);
    const sunsetRed = computeVisualVectorFromPixels(makeSolidRgba(245, 70, 30), 8, 8);

    expect(oceanBlue.vector).toHaveLength(VISUAL_EMBEDDING_DIM);
    expect(oceanBlue.palette[0]).toMatch(/^#[0-9a-f]{6}$/);
    expect(oceanBlue.styleTags).toContain("cool");
    expect(sunsetRed.styleTags).toContain("warm");

    const norm = Math.sqrt(oceanBlue.vector.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 3);

    const simClose = visualCosineSimilarity(oceanBlue.vector, tealBlue.vector);
    const simFar = visualCosineSimilarity(oceanBlue.vector, sunsetRed.vector);
    expect(simClose).toBeGreaterThan(simFar);
    expect(simClose).toBeGreaterThan(0.95);
  });

  it("decodes valid PNG and SVG buffers cleanly without native dependencies", () => {
    const orangePng = buildTestPng(12, 12, [255, 85, 0, 255]);
    const greenPng = buildTestPng(12, 12, [20, 200, 90, 255]);

    const orangeEmb = computeVisualEmbeddingFromBytes(orangePng, "image/png");
    const orangeEmbRepeat = computeVisualEmbeddingFromBytes(orangePng, "image/png");
    const greenEmb = computeVisualEmbeddingFromBytes(greenPng, "image/png");

    expect(orangeEmb.vector).toEqual(orangeEmbRepeat.vector);
    expect(orangeEmb.palette[0]).toBe("#ff5500");
    expect(visualCosineSimilarity(orangeEmb.vector, greenEmb.vector)).toBeLessThan(0.9);

    const svgBuf = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect fill="#ff5500" width="64" height="64"/><circle fill="#181a1d" cx="32" cy="32" r="16"/></svg>`,
      "utf8",
    );
    const svgEmb = computeVisualEmbeddingFromBytes(svgBuf, "image/svg+xml");
    expect(svgEmb.vector).toHaveLength(VISUAL_EMBEDDING_DIM);
    expect(svgEmb.palette).toContain("#ff5500");

    // Arbitrary fallback bytes (JPEG-like) still yield deterministic 64-D unit vector
    const pseudoJpeg = Buffer.from([
      0xff,
      0xd8,
      0xff,
      0xe0,
      ...Array.from({ length: 200 }, (_, i) => i % 255),
    ]);
    const jpegEmb1 = computeVisualEmbeddingFromBytes(pseudoJpeg, "image/jpeg");
    const jpegEmb2 = computeVisualEmbeddingFromBytes(pseudoJpeg, "image/jpeg");
    expect(jpegEmb1.vector).toHaveLength(VISUAL_EMBEDDING_DIM);
    expect(jpegEmb1.vector).toEqual(jpegEmb2.vector);
  });

  it("computes deterministic fork-diff file deltas, modding hook changes, and summary", () => {
    const parentManifest: ForkPlayManifest = {
      schemaVersion: "1.0",
      slug: "coral-drift",
      title: "Coral Drift",
      engine: "Three.js",
      language: "TypeScript",
      buildFromScratch: true,
      license: "MIT",
      minUpstreamBps: 1500,
      agentContext: {
        entrypoint: "src/main.ts",
        buildCommand: "npm run build",
        testCommand: "npm test",
        architectureNotes: "Underwater reef simulator",
        moddingHooks: ["onFishSpawn", "onCausticsTick"],
      },
    };

    const childManifest: ForkPlayManifest = {
      ...parentManifest,
      slug: "coral-drift-turbo",
      title: "Coral Drift Turbo",
      agentContext: {
        ...parentManifest.agentContext,
        architectureNotes: "Added bioluminescent shaders and boost rings",
        moddingHooks: ["onFishSpawn", "onBoostRingEnter"],
      },
    };

    const diff = computeDeterministicForkDiff({
      parentTitle: "Coral Drift",
      childTitle: "Coral Drift Turbo",
      parentManifest,
      childManifest,
      parentFiles: [
        { path: "src/main.ts", content: "const speed = 1;\nconsole.log(speed);\n" },
        { path: "src/old.ts", content: "export const legacy = true;\n" },
      ],
      childFiles: [
        {
          path: "src/main.ts",
          content: "const speed = 2.5;\nconst turbo = true;\nconsole.log(speed);\n",
        },
        { path: "src/boost.ts", content: "export function boost() { return 2; }\n" },
      ],
      commits: [
        {
          sha: "abc1234",
          message: "feat: add turbo boost rings",
          author: "modder",
          committedAt: "2026-12-26T00:00:00Z",
        },
      ],
    });

    expect(diff.provider).toBe("deterministic-ast");
    expect(diff.changedFiles).toHaveLength(3);
    expect(diff.changedFiles.find((f) => f.path === "src/main.ts")?.status).toBe("modified");
    expect(diff.changedFiles.find((f) => f.path === "src/boost.ts")?.status).toBe("added");
    expect(diff.changedFiles.find((f) => f.path === "src/old.ts")?.status).toBe("removed");
    expect(diff.hookChanges.added).toEqual(["onBoostRingEnter"]);
    expect(diff.hookChanges.removed).toEqual(["onCausticsTick"]);
    expect(diff.hookChanges.preserved).toEqual(["onFishSpawn"]);
    expect(diff.summaryText).toContain("Changed 3 file(s)");
    expect(diff.summaryText).toContain("onBoostRingEnter");
    expect(diff.summaryText).toContain("feat: add turbo boost rings");
  });

  it("HIGH-07: rejects >4MP PNGs, >4096 dimensions, and zlib decompression bombs cleanly without OOM", () => {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const makeIhdr = (w: number, h: number) => {
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0);
      ihdr.writeUInt32BE(h, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      return ihdr;
    };

    // 1. >4MP pixel area (2049 x 2049 = 4,198,401 > 4,194,304) rejected before decompression
    expect(MAX_PNG_PIXELS).toBe(4_194_304);
    expect(MAX_PNG_DIMENSION).toBe(4096);
    const over4MpPng = Buffer.concat([
      sig,
      pngChunk("IHDR", makeIhdr(2049, 2049)),
      pngChunk("IDAT", deflateSync(Buffer.alloc(64))),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(tryDecodePng(over4MpPng)).toBeNull();
    expect(computeVisualEmbeddingFromBytes(over4MpPng, "image/png").vector).toHaveLength(
      VISUAL_EMBEDDING_DIM,
    );

    // 2. Single dimension > 4096 (4097 x 2) rejected before decompression
    const overWidthPng = Buffer.concat([
      sig,
      pngChunk("IHDR", makeIhdr(4097, 2)),
      pngChunk("IDAT", deflateSync(Buffer.alloc(64))),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(tryDecodePng(overWidthPng)).toBeNull();

    // 3. Decompression bomb: small 16x16 IHDR (expected = 16 * (1 + 16*4) = 1040 bytes)
    //    whose IDAT inflates to 8 MiB of zeros -> maxOutputLength aborts inflateSync cleanly
    const bombPayload = deflateSync(Buffer.alloc(8 * 1024 * 1024));
    const bombPng = Buffer.concat([
      sig,
      pngChunk("IHDR", makeIhdr(16, 16)),
      pngChunk("IDAT", bombPayload),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(tryDecodePng(bombPng)).toBeNull();
    const fallbackVec = computeVisualEmbeddingFromBytes(bombPng, "image/png");
    expect(fallbackVec.vector).toHaveLength(VISUAL_EMBEDDING_DIM);
  });
});
