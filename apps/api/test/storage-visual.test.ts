import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { closeDb } from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { authRoutes } from "../src/routes/auth.js";
import { uploadRoutes } from "../src/routes/uploads.js";
import { visualSearchRoutes } from "../src/routes/visual-search.js";
import {
  getStorageAdapter,
  LocalDiskStorageAdapter,
  S3R2StorageAdapter,
} from "../src/services/storage/adapter.js";
import { MalwareScanner } from "../src/services/storage/scanner.js";
import { sendError } from "../src/utils/errors.js";

// Valid 1x1 PNG buffer
const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/**
 * Builds a minimal uncompressed (STORE) ZIP archive in memory so we can test
 * clean ZIPs, zip-slip path traversal (`../evil.txt`), and dangerous entries (`.exe`).
 */
function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // method 0 (STORE)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const cdEntry = Buffer.alloc(46 + nameBuf.length);
    cdEntry.writeUInt32LE(0x02014b50, 0);
    cdEntry.writeUInt16LE(20, 4);
    cdEntry.writeUInt16LE(20, 6);
    cdEntry.writeUInt16LE(0, 8);
    cdEntry.writeUInt16LE(0, 10);
    cdEntry.writeUInt16LE(0, 12);
    cdEntry.writeUInt16LE(0, 14);
    cdEntry.writeUInt32LE(0, 16);
    cdEntry.writeUInt32LE(entry.data.length, 20);
    cdEntry.writeUInt32LE(entry.data.length, 24);
    cdEntry.writeUInt16LE(nameBuf.length, 28);
    cdEntry.writeUInt16LE(0, 30);
    cdEntry.writeUInt16LE(0, 32);
    cdEntry.writeUInt16LE(0, 34);
    cdEntry.writeUInt16LE(0, 36);
    cdEntry.writeUInt32LE(0, 38);
    cdEntry.writeUInt32LE(offset, 42);
    nameBuf.copy(cdEntry, 46);

    localParts.push(localHeader, entry.data);
    cdParts.push(cdEntry);
    offset += localHeader.length + entry.data.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

function buildDeflatedZip(
  entries: Array<{ name: string; data: Buffer; spoofUncompressedSize?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const compressed = deflateRawSync(entry.data);
    const headerUncompressed = entry.spoofUncompressedSize ?? entry.data.length;
    const nameBuf = Buffer.from(entry.name, "utf8");

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // method 8 (DEFLATE)
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(headerUncompressed, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    const cdEntry = Buffer.alloc(46 + nameBuf.length);
    cdEntry.writeUInt32LE(0x02014b50, 0);
    cdEntry.writeUInt16LE(20, 4);
    cdEntry.writeUInt16LE(20, 6);
    cdEntry.writeUInt16LE(0, 8);
    cdEntry.writeUInt16LE(8, 10);
    cdEntry.writeUInt16LE(0, 12);
    cdEntry.writeUInt16LE(0, 14);
    cdEntry.writeUInt32LE(0, 16);
    cdEntry.writeUInt32LE(compressed.length, 20);
    cdEntry.writeUInt32LE(headerUncompressed, 24);
    cdEntry.writeUInt16LE(nameBuf.length, 28);
    cdEntry.writeUInt16LE(0, 30);
    cdEntry.writeUInt16LE(0, 32);
    cdEntry.writeUInt16LE(0, 34);
    cdEntry.writeUInt16LE(0, 36);
    cdEntry.writeUInt32LE(0, 38);
    cdEntry.writeUInt32LE(offset, 42);
    nameBuf.copy(cdEntry, 46);

    localParts.push(localHeader, compressed);
    cdParts.push(cdEntry);
    offset += localHeader.length + compressed.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}

function buildMultipartPayload(params: {
  boundary: string;
  fields?: Record<string, string>;
  file: { fieldName: string; filename: string; mimeType: string; data: Buffer };
}): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(params.fields ?? {})) {
    parts.push(
      Buffer.from(
        `--${params.boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${params.boundary}\r\nContent-Disposition: form-data; name="${params.file.fieldName}"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.mimeType}\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(params.file.data);
  parts.push(Buffer.from(`\r\n--${params.boundary}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

describe("Object Storage, AV Scanner & Dual-Mode Visual Search", () => {
  let app: FastifyInstance;
  let tempStorageDir: string;
  const createdStorageKeys: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    tempStorageDir = await mkdtemp(path.join(tmpdir(), "forkplay-storage-test-"));

    app = Fastify({ logger: false, bodyLimit: 10 * 1024 * 1024 });
    await app.register(cookie);
    await app.register(multipart, {
      limits: {
        fileSize: env.MAX_UPLOAD_BYTES,
        files: 1,
      },
    });
    app.setErrorHandler((err, request, reply) => {
      return sendError(reply, err, request);
    });
    await app.register(authRoutes);
    await app.register(uploadRoutes);
    await app.register(visualSearchRoutes);
    await app.ready();
  });

  afterAll(async () => {
    const adapter = getStorageAdapter();
    for (const key of createdStorageKeys) {
      await adapter.deleteObject(key).catch(() => undefined);
    }
    await rm(tempStorageDir, { recursive: true, force: true }).catch(() => undefined);
    await app.close();
    await closeDb();
  });

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { token: string; user: { id: string } };
  }

  it("protects LocalDiskStorageAdapter against path traversal and generates valid S3/R2 SigV4 presigned URLs", async () => {
    const localAdapter = new LocalDiskStorageAdapter(tempStorageDir);

    const putRes = await localAdapter.putObject({
      key: "cover_image/2026-12/sample.png",
      body: VALID_1X1_PNG,
      contentType: "image/png",
    });
    expect(putRes.storageBackend).toBe("LOCAL");
    expect(putRes.publicUrl).toBe("/api/uploads/files/cover_image/2026-12/sample.png");

    const fetched = await localAdapter.getObjectStream(putRes.storageKey);
    expect(fetched?.buffer.equals(VALID_1X1_PNG)).toBe(true);
    expect(fetched?.contentType).toBe("image/png");

    await expect(
      localAdapter.putObject({
        key: "../../etc/passwd",
        body: Buffer.from("nope"),
        contentType: "text/plain",
      }),
    ).rejects.toThrow();

    await expect(localAdapter.getObjectStream("..\\..\\windows\\win.ini")).rejects.toThrow();

    const s3 = new S3R2StorageAdapter({
      endpoint: "https://example-account.r2.cloudflarestorage.com",
      bucket: "forkplay-assets",
      privateBucket: "forkplay-private-assets",
      region: "auto",
      accessKeyId: "AKIAEXAMPLEKEY",
      secretAccessKey: "examplesecretkey1234567890",
      publicBaseUrl: "https://cdn.forkplay.example",
    });

    const presignedPrivate = await s3.createPresignedUploadUrl({
      key: "quarantine/build_binary/2026-12/coral-build.zip",
      contentType: "application/zip",
      sizeBytes: 1024,
      purpose: "BUILD_BINARY",
    });
    expect(presignedPrivate.storageBackend).toBe("S3_R2");
    expect(presignedPrivate.method).toBe("PUT");
    expect(presignedPrivate.uploadUrl).toContain("forkplay-private-assets");
    expect(presignedPrivate.uploadUrl).toContain("X-Amz-Algorithm=AWS4-HMAC-SHA256");
    expect(presignedPrivate.uploadUrl).toContain("X-Amz-Signature=");
    expect(presignedPrivate.publicUrl).toBe(
      "/api/uploads/files/quarantine/build_binary/2026-12/coral-build.zip",
    );

    const presignedPublic = await s3.createPresignedUploadUrl({
      key: "clean/cover_image/2026-12/coral-cover.png",
      contentType: "image/png",
      sizeBytes: 1024,
      purpose: "COVER_IMAGE",
    });
    expect(presignedPublic.uploadUrl).toContain("/forkplay-assets/");
    expect(presignedPublic.publicUrl).toBe(
      "https://cdn.forkplay.example/clean/cover_image/2026-12/coral-cover.png",
    );
  });

  it("handles clean multipart & JSON base64 uploads with automatic SHA-256 and safe serving headers", async () => {
    const alice = await devLogin("nora-reef");

    // 1. Multipart PNG image upload
    const pngSha256 = createHash("sha256").update(VALID_1X1_PNG).digest("hex");
    const boundary = "----ForkPlayTestBoundary123";
    const multipartBody = buildMultipartPayload({
      boundary,
      fields: {
        purpose: "COVER_IMAGE",
        projectSlug: "coral-drift",
      },
      file: {
        fieldName: "file",
        filename: "reef-cover.png",
        mimeType: "image/png",
        data: VALID_1X1_PNG,
      },
    });

    const uploadImgRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: {
        authorization: `Bearer ${alice.token}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: multipartBody,
    });
    expect(uploadImgRes.statusCode).toBe(201);
    const imgAsset = uploadImgRes.json().asset as {
      id: string;
      storageKey: string;
      publicUrl: string;
      sha256: string;
      scanStatus: string;
    };
    createdStorageKeys.push(imgAsset.storageKey);

    expect(imgAsset.sha256).toBe(pngSha256);
    expect(imgAsset.scanStatus).toBe("CLEAN");
    expect(imgAsset.publicUrl).toBe(`/api/uploads/files/${imgAsset.storageKey}`);

    const serveImgRes = await app.inject({
      method: "GET",
      url: imgAsset.publicUrl,
    });
    expect(serveImgRes.statusCode).toBe(200);
    expect(serveImgRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(serveImgRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(serveImgRes.headers["cache-control"]).toContain("immutable");
    expect(serveImgRes.headers["content-disposition"]).toBeUndefined();

    // 2. JSON base64 clean ZIP archive upload
    const cleanZip = buildStoredZip([
      { name: "index.html", data: Buffer.from("<html><body>Coral Drift</body></html>", "utf8") },
      { name: "game.js", data: Buffer.from("console.log('ready');", "utf8") },
    ]);
    const zipSha256 = createHash("sha256").update(cleanZip).digest("hex");

    const uploadZipRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "coral-drift-html5.zip",
        mimeType: "application/zip",
        dataBase64: cleanZip.toString("base64"),
        purpose: "SANDBOX_BUNDLE",
        projectSlug: "coral-drift",
      },
    });
    expect(uploadZipRes.statusCode).toBe(201);
    const zipAsset = uploadZipRes.json().asset as {
      storageKey: string;
      publicUrl: string;
      sha256: string;
      scanStatus: string;
    };
    createdStorageKeys.push(zipAsset.storageKey);
    expect(zipAsset.sha256).toBe(zipSha256);
    expect(zipAsset.scanStatus).toBe("CLEAN");

    const serveZipRes = await app.inject({
      method: "GET",
      url: zipAsset.publicUrl,
    });
    expect(serveZipRes.statusCode).toBe(200);
    expect(serveZipRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(serveZipRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(serveZipRes.headers["content-disposition"]).toContain("attachment");

    // 3. Presign endpoint
    const presignRes = await app.inject({
      method: "POST",
      url: "/api/uploads/presign",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "demo-build.zip",
        mimeType: "application/zip",
        sizeBytes: 4096,
        purpose: "BUILD_BINARY",
        projectSlug: "coral-drift",
      },
    });
    expect(presignRes.statusCode).toBe(200);
    expect(presignRes.json().storageBackend).toBe("LOCAL");
    expect(presignRes.json().uploadUrl).toBe("/api/uploads/direct");
  });

  it("rejects EICAR, PE (MZ) executables, ELF binaries, and zip-slip / malicious ZIP archives", async () => {
    const alice = await devLogin("nora-reef");
    const scanner = new MalwareScanner();

    // 1. EICAR test signature via HTTP
    const eicarBytes = Buffer.from(
      "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
      "ascii",
    );
    const eicarRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "readme.txt",
        mimeType: "text/plain",
        dataBase64: eicarBytes.toString("base64"),
        purpose: "SOURCE_ARCHIVE",
      },
    });
    expect(eicarRes.statusCode).toBe(422);
    expect(eicarRes.json().error.code).toBe("UNSAFE_LINK");

    // 2. PE executable (MZ magic bytes) disguised as .zip
    const peBytes = Buffer.alloc(128, 0);
    peBytes[0] = 0x4d; // 'M'
    peBytes[1] = 0x5a; // 'Z'
    peBytes.writeUInt32LE(64, 60);
    peBytes.write("PE\0\0", 64, "ascii");

    const peRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "disguised-build.zip",
        mimeType: "application/zip",
        dataBase64: peBytes.toString("base64"),
        purpose: "BUILD_BINARY",
      },
    });
    expect(peRes.statusCode).toBe(422);
    expect(peRes.json().error.code).toBe("UNSAFE_LINK");

    // 3. Zip-slip path traversal inside ZIP
    const zipSlipArchive = buildStoredZip([
      { name: "../../evil-overwrite.txt", data: Buffer.from("pwned", "utf8") },
    ]);
    const zipSlipRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "zipslip.zip",
        mimeType: "application/zip",
        dataBase64: zipSlipArchive.toString("base64"),
        purpose: "SANDBOX_BUNDLE",
      },
    });
    expect(zipSlipRes.statusCode).toBe(422);
    expect(zipSlipRes.json().error.code).toBe("UNSAFE_LINK");

    // 4. Executable .exe inside ZIP
    const exeInZip = buildStoredZip([{ name: "payload.exe", data: Buffer.from("dummy", "utf8") }]);
    const exeZipScan = await scanner.scan({
      bytes: exeInZip,
      filename: "bundle.zip",
      mimeType: "application/zip",
      purpose: "BUILD_BINARY",
    });
    expect(exeZipScan.status).toBe("INFECTED");

    // 5. ELF binary direct scanner check
    const elfScan = await scanner.scan({
      bytes: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
      filename: "game-linux",
      mimeType: "application/octet-stream",
      purpose: "BUILD_BINARY",
    });
    expect(elfScan.status).toBe("INFECTED");

    // 6. Deflated > 1 MB ZIP entry containing EICAR at the tail -> INFECTED
    const paddedEicar = Buffer.concat([Buffer.alloc(1_200_000, 0x41), eicarBytes]);
    const bigDeflatedEicarZip = buildDeflatedZip([
      { name: "assets/large-level.json", data: paddedEicar },
    ]);
    const bigEicarScan = await scanner.scan({
      bytes: bigDeflatedEicarZip,
      filename: "large-level.zip",
      mimeType: "application/zip",
      purpose: "SANDBOX_BUNDLE",
    });
    expect(bigEicarScan.status).toBe("INFECTED");
    expect(bigEicarScan.reasons.some((r) => r.includes("EICAR"))).toBe(true);

    // 7. Deflated ZIP with spoofed uncompressedSize=10 exceeding zip-bomb budget -> INFECTED
    const spoofedBombZip = buildDeflatedZip([
      {
        name: "bomb.txt",
        data: Buffer.alloc(300_000, 0x00),
        spoofUncompressedSize: 10,
      },
    ]);
    const bombScan = await scanner.scan({
      bytes: spoofedBombZip,
      filename: "spoofed-bomb.zip",
      mimeType: "application/zip",
      purpose: "BUILD_BINARY",
      maxUploadBytes: 64 * 1024,
    });
    expect(bombScan.status).toBe("INFECTED");
    expect(bombScan.reasons.some((r) => r.toLowerCase().includes("zip-bomb"))).toBe(true);

    // 8. SVG XSS bypass vectors: >256KB tail <script>, entity-encoded URI, <foreignObject>/<iframe srcdoc>
    const largeTailScriptSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${"A".repeat(300_000)} --><script>alert(1)</script></svg>`,
      "utf8",
    );
    const tailSvgScan = await scanner.scan({
      bytes: largeTailScriptSvg,
      filename: "tail.svg",
      mimeType: "image/svg+xml",
      purpose: "COVER_IMAGE",
    });
    expect(tailSvgScan.status).toBe("INFECTED");

    const entityUriSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg"><a href="&#x6a;ava&tab;script&colon;alert(1)"><rect width="10" height="10"/></a></svg>`,
      "utf8",
    );
    const entitySvgScan = await scanner.scan({
      bytes: entityUriSvg,
      filename: "entity.svg",
      mimeType: "image/svg+xml",
      purpose: "MEDIA_SCREENSHOT",
    });
    expect(entitySvgScan.status).toBe("INFECTED");

    const foreignObjSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><iframe srcdoc="<script>alert(1)</script>"></iframe></foreignObject></svg>`,
      "utf8",
    );
    const foreignSvgScan = await scanner.scan({
      bytes: foreignObjSvg,
      filename: "frame.svg",
      mimeType: "image/svg+xml",
      purpose: "COVER_IMAGE",
    });
    expect(foreignSvgScan.status).toBe("INFECTED");

    const cleanSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#ff5500"/></svg>`,
      "utf8",
    );
    const cleanSvgScan = await scanner.scan({
      bytes: cleanSvg,
      filename: "clean.svg",
      mimeType: "image/svg+xml",
      purpose: "COVER_IMAGE",
    });
    expect(cleanSvgScan.status).toBe("CLEAN");
  });

  it("executes visual similarity search matching showcase covers and strictly excludes coral-reef-rip", async () => {
    const alice = await devLogin("nora-reef");

    // Reindex coral-drift explicitly via API
    const reindexRes = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/visual-index",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { imageUrl: "/covers/coral-drift.jpg" },
    });
    expect(reindexRes.statusCode).toBe(200);
    expect(reindexRes.json().visualEmbedding.embeddingDim).toBe(64);

    // Search using /covers/coral-drift.jpg
    const searchByCoverRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: {
        imageUrl: "/covers/coral-drift.jpg",
        limit: 10,
      },
    });
    expect(searchByCoverRes.statusCode).toBe(200);
    const body = searchByCoverRes.json() as {
      provider: string;
      pgvectorActive: boolean;
      queryPalette: string[];
      results: Array<{
        project: { slug: string; discoveryStatus: string };
        visualSimilarity: number;
        matchedPalette: string[];
        matchedMediaUrl: string | null;
        explanation: string;
      }>;
    };

    expect(body.queryPalette.length).toBeGreaterThanOrEqual(1);
    expect(body.results.length).toBeGreaterThanOrEqual(3);
    expect(body.results[0]!.project.slug).toBe("coral-drift");
    expect(body.results[0]!.visualSimilarity).toBeGreaterThan(0.95);
    expect(body.results.every((r) => r.project.discoveryStatus === "PUBLIC")).toBe(true);
    expect(body.results.some((r) => r.project.slug === "coral-reef-rip")).toBe(false);

    // Search using multipart image upload + query hint
    const boundary = "----ForkPlayVisualBoundary";
    const multipartVisual = buildMultipartPayload({
      boundary,
      fields: { query: "coral reef", limit: "4" },
      file: {
        fieldName: "file",
        filename: "screenshot.png",
        mimeType: "image/png",
        data: VALID_1X1_PNG,
      },
    });
    const multipartSearchRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      payload: multipartVisual,
    });
    expect(multipartSearchRes.statusCode).toBe(200);
    const multipartBody = multipartSearchRes.json();
    expect(
      multipartBody.results.every(
        (r: { project: { discoveryStatus: string } }) => r.project.discoveryStatus === "PUBLIC",
      ),
    ).toBe(true);
    expect(
      multipartBody.results.some(
        (r: { project: { slug: string } }) => r.project.slug === "coral-reef-rip",
      ),
    ).toBe(false);

    // Reject SSRF imageUrl in visual search
    const ssrfVisualRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: {
        imageUrl: "http://127.0.0.1:3001/api/health",
        limit: 4,
      },
    });
    expect(ssrfVisualRes.statusCode).toBe(400);
  });

  it("R2-LOW-01: accepts >2 MiB (2.5 MiB) JSON imageDataUrl on /api/search/visual and /visual-index", async () => {
    const alice = await devLogin("nora-reef");

    // Build a valid ~1.9 MB SVG -> ~2.53 MB base64 data URL (exceeds global 2 MiB Fastify bodyLimit)
    const commentPad = "A".repeat(1_900_000);
    const largeCleanSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><!-- ${commentPad} --><rect width="100" height="100" fill="#18a088"/></svg>`;
    const dataUrl = `data:image/svg+xml;base64,${Buffer.from(largeCleanSvg, "utf8").toString("base64")}`;
    expect(Buffer.byteLength(JSON.stringify({ imageDataUrl: dataUrl }))).toBeGreaterThan(
      2 * 1024 * 1024,
    );

    const searchRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: {
        imageDataUrl: dataUrl,
        limit: 3,
      },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().results.length).toBeGreaterThanOrEqual(1);

    const indexRes = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/visual-index",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        imageDataUrl: dataUrl,
      },
    });
    expect(indexRes.statusCode).toBe(200);
    expect(indexRes.json().visualEmbedding.projectId).toBeTruthy();

    // Restore coral-drift cover visual embedding for isolation
    await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/visual-index",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { imageUrl: "/covers/coral-drift.jpg" },
    });
  });
});
