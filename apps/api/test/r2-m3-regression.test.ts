import { createPublicKey, randomUUID, verify } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { eq, inArray, like, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp, isSensitiveRateLimitRequest } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  closeDb,
  cloudSaves,
  db,
  notificationChannelConfigs,
  projectEmbeddings,
  projectMedia,
  projects,
  projectTiers,
  releaseAssets,
  splitConfigs,
  splitRecipients,
  subscriptions,
  uploadedAssets,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { findSimilarProjects } from "../src/services/semantic-search.js";
import {
  clearSandboxZipCache,
  extractZipEntriesSafe,
  getCachedSandboxZipEntries,
  normalizeSandboxAssetPath,
} from "../src/services/sandbox-builds.js";
import { S3R2StorageAdapter } from "../src/services/storage/adapter.js";
import { isDangerousFilename, MalwareScanner } from "../src/services/storage/scanner.js";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const DEV_MANIFEST_SPKI_B64 = "MCowBQYDK2VwAyEA9Ibyj00rDaxXK7PTlyenntsU2Ynd8OknhzJWGhi/03Y=";

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(entry.data.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, entry.data);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("Round 2 — Milestone M3 Security Perimeter Regressions", () => {
  let app: FastifyInstance;
  const createdStorageFiles: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    for (const key of createdStorageFiles) {
      await rm(path.resolve(env.LOCAL_UPLOAD_DIR, key), { force: true }).catch(() => undefined);
    }
    const testProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        or(
          like(projects.slug, "r2m3-%"),
          like(projects.slug, "r2-quota-%"),
          like(projects.slug, "r2-pending-%"),
        ),
      );
    const projIds = testProjects.map((p) => p.id);
    if (projIds.length > 0) {
      await db.delete(cloudSaves).where(inArray(cloudSaves.projectId, projIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, projIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, projIds));
      await db.delete(releaseAssets).where(inArray(releaseAssets.projectId, projIds));
      await db.delete(projectMedia).where(inArray(projectMedia.projectId, projIds));
      await db.delete(projectEmbeddings).where(inArray(projectEmbeddings.projectId, projIds));
      await db.delete(uploadedAssets).where(inArray(uploadedAssets.projectId, projIds));
      await db.delete(splitRecipients).where(inArray(splitRecipients.recipientProjectId, projIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, projIds));
      await db.delete(projects).where(inArray(projects.id, projIds));
    }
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
    return res.json() as { token: string; user: { id: string; githubLogin: string | null } };
  }

  it("R2-HIGH-01: enforces S3 quarantine -> clean copyObject move, rejects FAILED /complete, and routes S3 releases through /api/uploads/files/*", async () => {
    const alice = await devLogin("nora-reef");
    const eve = await devLogin("eve-shadow");
    const slug = `r2m3-s3-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "S3 Quarantine Test",
        description: "Verifying quarantine->clean copyObject and gated release proxy.",
        engine: "HTML5",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projectId = createRes.json().project.id as string;
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));

    const s3Objects = new Map<
      string,
      { body: Buffer; contentType: string; disposition?: string }
    >();
    const copyHeadersSeen: Array<Record<string, string>> = [];
    const putHeadersSeen: Array<Record<string, string>> = [];

    const origBackend = env.STORAGE_BACKEND;
    const origEndpoint = env.S3_ENDPOINT;
    const origBucket = env.S3_BUCKET;
    const origKeyId = env.S3_ACCESS_KEY_ID;
    const origSecret = env.S3_SECRET_ACCESS_KEY;
    const origPubBase = env.S3_PUBLIC_BASE_URL;

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(urlStr);
        const prefix = `/${env.S3_BUCKET}/`;
        if (!parsed.pathname.startsWith(prefix)) {
          throw new Error(`Unexpected fetch URL in mock S3 test: ${urlStr}`);
        }
        const key = decodeURIComponent(parsed.pathname.slice(prefix.length));
        const method = (init?.method ?? "GET").toUpperCase();
        const hdrs = new Headers(init?.headers);

        if (method === "PUT") {
          const copySource = hdrs.get("x-amz-copy-source");
          if (copySource) {
            const srcPath = decodeURIComponent(copySource).replace(/^\/+/, "");
            const srcKey = srcPath.slice(env.S3_BUCKET.length + 1);
            const srcObj = s3Objects.get(srcKey);
            if (!srcObj) return new Response("Not Found", { status: 404 });
            const ct = hdrs.get("content-type") ?? srcObj.contentType;
            const disp = hdrs.get("content-disposition") ?? undefined;
            copyHeadersSeen.push({
              "x-amz-copy-source": copySource,
              "x-amz-metadata-directive": hdrs.get("x-amz-metadata-directive") ?? "",
              "content-type": ct,
              "content-disposition": disp ?? "",
            });
            s3Objects.set(key, { body: srcObj.body, contentType: ct, disposition: disp });
            return new Response("", { status: 200 });
          }
          const ct = hdrs.get("content-type") ?? "application/octet-stream";
          const disp = hdrs.get("content-disposition") ?? undefined;
          const rawBody = init?.body;
          const bodyBuf = Buffer.isBuffer(rawBody)
            ? rawBody
            : rawBody instanceof Uint8Array
              ? Buffer.from(rawBody)
              : rawBody instanceof ArrayBuffer
                ? Buffer.from(new Uint8Array(rawBody))
                : typeof rawBody === "string"
                  ? Buffer.from(rawBody)
                  : Buffer.alloc(0);
          putHeadersSeen.push({
            "content-type": ct,
            "content-disposition": disp ?? "",
          });
          s3Objects.set(key, { body: bodyBuf, contentType: ct, disposition: disp });
          return new Response("", { status: 200 });
        }

        if (method === "GET") {
          const obj = s3Objects.get(key);
          if (!obj) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(obj.body), {
            status: 200,
            headers: { "content-type": obj.contentType },
          });
        }

        if (method === "DELETE") {
          s3Objects.delete(key);
          return new Response("", { status: 204 });
        }

        return new Response("Method Not Allowed", { status: 405 });
      });

    try {
      env.STORAGE_BACKEND = "s3";
      env.S3_ENDPOINT = "https://mock-r2.forkplay.test";
      env.S3_BUCKET = "forkplay-test-bucket";
      env.S3_ACCESS_KEY_ID = "AKIATEST";
      env.S3_SECRET_ACCESS_KEY = "test-secret-123456";
      env.S3_PUBLIC_BASE_URL = "https://cdn.forkplay.test";

      const buildZip = buildStoredZip([
        { name: "main.py", data: Buffer.from("print('ok')\n", "utf8") },
      ]);

      const presignRes = await app.inject({
        method: "POST",
        url: "/api/uploads/presign",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          filename: "s3-game.zip",
          mimeType: "application/zip",
          sizeBytes: buildZip.length,
          purpose: "BUILD_BINARY",
          projectSlug: slug,
        },
      });
      expect(presignRes.statusCode).toBe(200);
      const presigned = presignRes.json() as {
        assetId: string;
        storageKey: string;
        publicUrl: string;
      };
      expect(presigned.storageKey.startsWith("quarantine/")).toBe(true);
      expect(presigned.publicUrl.startsWith("/api/uploads/files/clean/")).toBe(true);

      // Put object directly into mock quarantine bucket
      s3Objects.set(presigned.storageKey, { body: buildZip, contentType: "application/zip" });

      const completeRes = await app.inject({
        method: "POST",
        url: `/api/uploads/presign/${presigned.assetId}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(completeRes.statusCode).toBe(200);
      const completed = completeRes.json().asset as {
        storageKey: string;
        publicUrl: string;
        scanStatus: string;
      };
      expect(completed.scanStatus).toBe("CLEAN");
      expect(completed.storageKey.startsWith("clean/")).toBe(true);
      expect(completed.publicUrl).toBe(`/api/uploads/files/${completed.storageKey}`);
      expect(s3Objects.has(presigned.storageKey)).toBe(false);
      expect(s3Objects.has(completed.storageKey)).toBe(true);
      expect(copyHeadersSeen).toHaveLength(0);
      expect(putHeadersSeen).toHaveLength(1);
      expect(putHeadersSeen[0]?.["content-disposition"]).toBe("attachment");
      expect(s3Objects.get(completed.storageKey)?.body.equals(buildZip)).toBe(true);

      // Attach as gated release -> release_assets.url MUST be /api/uploads/files/<cleanKey>
      const relRes = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/releases`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          versionTag: "v1.0.0",
          title: "S3 Gated Build",
          kind: "BUILD_BINARY",
          uploadedAssetId: presigned.assetId,
          isGated: true,
        },
      });
      expect(relRes.statusCode).toBe(201);
      expect(relRes.json().asset.url).toBe(`/api/uploads/files/${completed.storageKey}`);
      expect(relRes.json().asset.url).not.toContain("cdn.forkplay.test");

      // Non-patron cannot download S3 gated asset via /api/uploads/files/*
      const blockedFetch = await app.inject({
        method: "GET",
        url: `/api/uploads/files/${completed.storageKey}`,
        headers: { authorization: `Bearer ${eve.token}` },
      });
      expect(blockedFetch.statusCode).toBe(403);

      // Creator fetch streams from mock S3
      const okFetch = await app.inject({
        method: "GET",
        url: `/api/uploads/files/${completed.storageKey}`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(okFetch.statusCode).toBe(200);
      expect(okFetch.rawPayload.equals(buildZip)).toBe(true);

      // Reject /complete from FAILED status
      const missingPresign = await app.inject({
        method: "POST",
        url: "/api/uploads/presign",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          filename: "missing.zip",
          mimeType: "application/zip",
          sizeBytes: 100,
          purpose: "BUILD_BINARY",
          projectSlug: slug,
        },
      });
      const missingId = missingPresign.json().assetId as string;
      // First complete fails 404 and marks FAILED
      const firstFail = await app.inject({
        method: "POST",
        url: `/api/uploads/presign/${missingId}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(firstFail.statusCode).toBe(404);
      // Second complete from FAILED MUST reject 400
      const retryFailed = await app.inject({
        method: "POST",
        url: `/api/uploads/presign/${missingId}/complete`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(retryFailed.statusCode).toBe(400);
    } finally {
      fetchSpy.mockRestore();
      env.STORAGE_BACKEND = origBackend;
      env.S3_ENDPOINT = origEndpoint;
      env.S3_BUCKET = origBucket;
      env.S3_ACCESS_KEY_ID = origKeyId;
      env.S3_SECRET_ACCESS_KEY = origSecret;
      env.S3_PUBLIC_BASE_URL = origPubBase;
    }
  });

  it("R2-HIGH-02: blocks text/html MIME spoofing, forces S3 attachment outside INLINE_SAFE_MEDIA_MIMES, and blocks SVG bypass vectors", async () => {
    const alice = await devLogin("nora-reef");
    const scanner = new MalwareScanner();

    // 1. text/html rejected on /api/uploads/direct and /presign
    const htmlUpload = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "cover.png",
        mimeType: "text/html",
        dataBase64: VALID_1X1_PNG.toString("base64"),
        purpose: "COVER_IMAGE",
      },
    });
    expect(htmlUpload.statusCode).toBe(400);

    // 2. PNG bytes claiming image/jpeg rejected by magic-byte/declared-MIME match
    const mismatchUpload = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "wrong-ext.jpg",
        mimeType: "image/jpeg",
        dataBase64: VALID_1X1_PNG.toString("base64"),
        purpose: "COVER_IMAGE",
      },
    });
    expect(mismatchUpload.statusCode).toBe(422);

    // 3. S3R2StorageAdapter forces Content-Disposition: attachment on image/svg+xml and text/plain
    const s3 = new S3R2StorageAdapter({
      endpoint: "https://mock.r2.test",
      bucket: "bkt",
      region: "auto",
      accessKeyId: "AKIA",
      secretAccessKey: "secret123",
    });
    const svgPresign = await s3.createPresignedUploadUrl({
      key: "cover_image/2026-12/test.svg",
      contentType: "image/svg+xml",
      sizeBytes: 256,
      purpose: "COVER_IMAGE",
    });
    expect(svgPresign.headers["Content-Disposition"]).toBe("attachment");

    // 4. SVG bypass vectors rejected as INFECTED
    const bypassSvgs = [
      '<?xml version="1.0"?><?xml-stylesheet href="https://evil.test/x.xsl" type="text/xsl"?><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="1s"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animateMotion path="M 0 0 L 10 10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:application/xhtml+xml,<html/>"><rect width="10" height="10"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="data:text/xml,<x/>"><rect width="10" height="10"/></a></svg>',
    ];
    for (const svg of bypassSvgs) {
      const scanRes = await scanner.scan({
        bytes: Buffer.from(svg, "utf8"),
        filename: "bypass.svg",
        mimeType: "image/svg+xml",
        purpose: "COVER_IMAGE",
      });
      expect(scanRes.status).toBe("INFECTED");
    }
  });

  it("R2-HIGH-03: rejects fake empty EOCD embedded in ZIP comment and trailing dot/space executable filenames", async () => {
    const scanner = new MalwareScanner();

    // Real ZIP containing payload.exe
    const realZip = buildStoredZip([
      { name: "payload.exe", data: Buffer.from("not-safe", "utf8") },
    ]);
    // Append a fake empty EOCD inside the real EOCD's 22-byte comment
    const fakeEmptyEocd = Buffer.alloc(22, 0);
    fakeEmptyEocd.writeUInt32LE(0x06054b50, 0);
    // Patch real EOCD commentLen at realZip.length - 2 to 22
    const patchedZip = Buffer.concat([realZip, fakeEmptyEocd]);
    patchedZip.writeUInt16LE(22, realZip.length - 2);

    const scanFakeEocd = await scanner.scan({
      bytes: patchedZip,
      filename: "smuggled.zip",
      mimeType: "application/zip",
      purpose: "SANDBOX_BUNDLE",
    });
    expect(scanFakeEocd.status).toBe("INFECTED");
    expect(() => extractZipEntriesSafe(patchedZip)).toThrow(/EOCD/i);

    // Trailing dot/space/slash executable names blocked across both scanner and sandbox ZIP extraction
    expect(isDangerousFilename("payload.exe.", "BUILD_BINARY")).toBe(".exe");
    expect(isDangerousFilename("payload.exe ", "BUILD_BINARY")).toBe(".exe");
    expect(isDangerousFilename("payload.exe/", "BUILD_BINARY")).toBe(".exe");
    expect(() => normalizeSandboxAssetPath("game/payload.exe.")).toThrow(/Dangerous executable/i);

    const trailingSlashExeZip = buildStoredZip([{ name: "payload.exe/", data: Buffer.alloc(0) }]);
    const slashScan = await scanner.scan({
      bytes: trailingSlashExeZip,
      filename: "slash-exe.zip",
      mimeType: "application/zip",
      purpose: "SANDBOX_BUNDLE",
    });
    expect(slashScan.status).toBe("INFECTED");
    expect(() => extractZipEntriesSafe(trailingSlashExeZip)).toThrow(/Dangerous executable/i);

    // Normal directory entry like assets/ remains skipped cleanly
    const normalDirZip = buildStoredZip([
      { name: "assets/", data: Buffer.alloc(0) },
      { name: "index.html", data: Buffer.from("<html></html>", "utf8") },
    ]);
    const normalExtracted = extractZipEntriesSafe(normalDirZip);
    expect(normalExtracted.has("assets/")).toBe(false);
    expect(normalExtracted.get("index.html")?.toString("utf8")).toBe("<html></html>");
  });

  it("R2-HIGH-04 & R2-MED-04: allows desktop-scoped token on /api/uploads/files/* (with X-Release-Access-Token) and hides PENDING_BOND on /access", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `r2-pending-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Pending Bond Release Probe",
        description: "Testing desktop token download and PENDING_BOND visibility.",
        engine: "Python",
        language: "Python",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projectId = createRes.json().project.id as string;

    const buildZip = buildStoredZip([
      { name: "main.py", data: Buffer.from("print('hello')\n", "utf8") },
    ]);
    const uploadRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "desktop-build.zip",
        mimeType: "application/zip",
        dataBase64: buildZip.toString("base64"),
        purpose: "BUILD_BINARY",
        projectSlug: slug,
      },
    });
    expect(uploadRes.statusCode).toBe(201);
    const assetKey = uploadRes.json().asset.storageKey as string;
    const assetUrl = uploadRes.json().asset.publicUrl as string;
    createdStorageFiles.push(assetKey);

    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        versionTag: "v1.0.0",
        title: "Gated Desktop Build",
        kind: "BUILD_BINARY",
        uploadedAssetId: uploadRes.json().asset.id,
        isGated: true,
      },
    });
    expect(releaseRes.statusCode).toBe(201);
    const releaseAssetId = releaseRes.json().asset.id as string;

    // R2-MED-04: PENDING_BOND hidden from non-creator on /api/releases/:assetId/access
    await db
      .update(projects)
      .set({ discoveryStatus: "PENDING_BOND" })
      .where(eq(projects.id, projectId));
    const pendingNonCreator = await app.inject({
      method: "GET",
      url: `/api/releases/${releaseAssetId}/access`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(pendingNonCreator.statusCode).toBe(404);

    // Publish and grant patron tier to bob
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));
    const [tier] = await db
      .insert(projectTiers)
      .values({
        projectId,
        name: "Native Patron",
        description: "Allows gated builds",
        priceUsdc: "5.000000",
        grantsGatedBuilds: true,
        grantsPrivateBranch: false,
      })
      .returning();
    await db.insert(subscriptions).values({
      projectId,
      tierId: tier!.id,
      subscriberId: bob.user.id,
      paymentRail: "FIAT_ADAPTER",
      amountUsdc: "5.000000",
      status: "ACTIVE",
      startedAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    // Issue desktop token for bob
    const loginBob = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "sol-whale" },
    });
    const setCookies = loginBob.headers["set-cookie"];
    const cookieList = Array.isArray(setCookies) ? setCookies : [String(setCookies)];
    const sessionCookie = cookieList.find((c) => c.startsWith("forkplay_session="))!.split(";")[0]!;
    const csrfCookie = cookieList.find((c) => c.startsWith("forkplay_csrf="))!.split(";")[0]!;
    const csrfToken = csrfCookie.slice("forkplay_csrf=".length);

    const dtRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        "x-csrf-token": csrfToken,
        origin: "http://localhost:3000",
      },
    });
    expect(dtRes.statusCode).toBe(200);
    const desktopToken = dtRes.json().token as string;

    // Desktop token fetches /api/releases/:id/access -> gets accessToken -> downloads /api/uploads/files/*
    const accessRes = await app.inject({
      method: "GET",
      url: `/api/releases/${releaseAssetId}/access`,
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(accessRes.statusCode).toBe(200);
    const accessToken = accessRes.json().accessToken as string;

    const dlRes = await app.inject({
      method: "GET",
      url: assetUrl,
      headers: {
        authorization: `Bearer ${desktopToken}`,
        "x-release-access-token": accessToken,
      },
    });
    expect(dlRes.statusCode).toBe(200);
    expect(dlRes.rawPayload.equals(buildZip)).toBe(true);

    // Desktop token still blocked on general endpoints
    const blockedRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${desktopToken}` },
      payload: {},
    });
    expect(blockedRes.statusCode).toBe(403);
  });

  it("R2-HIGH-05 & R2-MED-06: verifies Ed25519 manifest signing, fail-closed missing nativeLaunch, and verifiedRepo trustTier", async () => {
    const alice = await devLogin("nora-reef");

    // 1. Signed native-manifest & release access for eyes-of-a-squirrel
    const manifestRes = await app.inject({
      method: "GET",
      url: "/api/projects/eyes-of-a-squirrel/native-manifest",
    });
    expect(manifestRes.statusCode).toBe(200);
    const mJson = manifestRes.json() as {
      manifestPayload: string;
      manifestSignature: string;
      releaseAsset: { id: string };
    };
    expect(mJson.manifestPayload).toBeTruthy();
    expect(mJson.manifestSignature).toBeTruthy();

    const pubKey = createPublicKey({
      key: Buffer.from(DEV_MANIFEST_SPKI_B64, "base64"),
      format: "der",
      type: "spki",
    });
    expect(
      verify(
        null,
        Buffer.from(mJson.manifestPayload, "utf8"),
        pubKey,
        Buffer.from(mJson.manifestSignature, "base64"),
      ),
    ).toBe(true);

    // 2. R2-MED-06: verifiedRepo grants TRUSTED_OFFICIAL to GitHub release matching verified owner/repo
    const slug = `r2m3-verified-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Verified Repo Release Test",
        description: "Testing verifiedRepo forwarding in releases.ts",
        engine: "Rust/wgpu",
        language: "Rust",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projId = createRes.json().project.id as string;

    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC", githubRepoVerified: true })
      .where(eq(projects.id, projId));

    const ghReleaseRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        versionTag: "v1.0.0",
        title: "Verified GitHub Release",
        kind: "BUILD_BINARY",
        url: `https://github.com/nora-reef/${slug}/releases/download/v1.0.0/game.tar.gz`,
        sha256: "b".repeat(64),
      },
    });
    expect(ghReleaseRes.statusCode).toBe(201);
    expect(ghReleaseRes.json().asset.trustTier).toBe("TRUSTED_OFFICIAL");

    // Without forkplayJson.nativeLaunch, signing fails closed (manifestPayload/manifestSignature are null)
    const unsignedAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${ghReleaseRes.json().asset.id}/access`,
    });
    expect(unsignedAccess.statusCode).toBe(200);
    expect(unsignedAccess.json().manifestPayload).toBeNull();
    expect(unsignedAccess.json().manifestSignature).toBeNull();
  });

  it("R2-MED-02 & R2-MED-07: enforces visual search visibility/mediaId/SSRF guards, rate-limit buckets, and notification cooldown", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `r2m3-vis-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Visual Authz Probe",
        description: "Testing visual search DRAFT/gated upload guard and mediaId ownership.",
        engine: "HTML5",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);

    const imgUpload = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "secret-cover.png",
        mimeType: "image/png",
        dataBase64: VALID_1X1_PNG.toString("base64"),
        purpose: "COVER_IMAGE",
        projectSlug: slug,
      },
    });
    expect(imgUpload.statusCode).toBe(201);
    const imgUrl = imgUpload.json().asset.publicUrl as string;
    createdStorageFiles.push(imgUpload.json().asset.storageKey as string);

    // DRAFT project upload rejected in visual search for non-creator (403)
    const unauthVisSearch = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { imageUrl: imgUrl, limit: 3 },
    });
    expect(unauthVisSearch.statusCode).toBe(403);

    // Foreign mediaId paired with imageUrl rejected with 404
    const foreignMediaRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/visual-index`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        mediaId: randomUUID(),
        imageUrl: "/covers/coral-drift.jpg",
      },
    });
    expect(foreignMediaRes.statusCode).toBe(404);

    // Sensitive rate-limit bucket classification
    expect(isSensitiveRateLimitRequest("POST", "/api/projects/coral-drift/visual-index")).toBe(
      true,
    );
    expect(
      isSensitiveRateLimitRequest("POST", "/api/projects/coral-drift/embeddings/reindex"),
    ).toBe(true);
    expect(isSensitiveRateLimitRequest("PUT", "/api/notifications/channels")).toBe(true);

    // R2-MED-07: notification verification send cooldown (>3 per 15 min -> 429)
    try {
      for (let i = 0; i < 3; i += 1) {
        const okCh = await app.inject({
          method: "PUT",
          url: "/api/notifications/channels",
          headers: { authorization: `Bearer ${bob.token}` },
          payload: {
            channel: "EMAIL",
            endpointOrTarget: `sol-${i}-${randomUUID().slice(0, 6)}@example.test`,
            enabled: true,
          },
        });
        expect(okCh.statusCode).toBe(200);
      }
      const fourthCh = await app.inject({
        method: "PUT",
        url: "/api/notifications/channels",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          channel: "EMAIL",
          endpointOrTarget: `sol-4-${randomUUID().slice(0, 6)}@example.test`,
          enabled: true,
        },
      });
      expect(fourthCh.statusCode).toBe(429);
      expect(fourthCh.json().error.code).toBe("RATE_LIMITED");
    } finally {
      await db
        .delete(notificationChannelConfigs)
        .where(eq(notificationChannelConfigs.userId, bob.user.id));
    }
  });

  it("R2-MED-03 & R2-MED-17: aligns 64 MiB sandbox ZIP cap, singleflight cache, concurrent cloud save quota lock, and recursive CTE similar lookup", async () => {
    const alice = await devLogin("nora-reef");

    // 1. Sandbox ZIP > 64 MiB default cap rejected cleanly
    const bigZeroPayload = Buffer.alloc(65 * 1024 * 1024, 0x41);
    const bigCompressed = deflateRawSync(bigZeroPayload);
    const nameBuf = Buffer.from("huge.txt", "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(bigCompressed.length, 18);
    lh.writeUInt32LE(bigZeroPayload.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(0x031e, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(bigCompressed.length, 20);
    ch.writeUInt32LE(bigZeroPayload.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 8);
    eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(46 + nameBuf.length, 12);
    eocd.writeUInt32LE(30 + nameBuf.length + bigCompressed.length, 16);
    const zip65mb = Buffer.concat([lh, nameBuf, bigCompressed, ch, nameBuf, eocd]);
    expect(() => extractZipEntriesSafe(zip65mb)).toThrow(/67108864/);

    // 2. Singleflight coalesces concurrent getCachedSandboxZipEntries calls
    clearSandboxZipCache();
    const smallZip = buildStoredZip([
      { name: "index.html", data: Buffer.from("<html><body>sf</body></html>", "utf8") },
    ]);
    const sfKey = `r2-sf-${randomUUID()}.zip`;
    createdStorageFiles.push(sfKey);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const fullSfPath = path.resolve(env.LOCAL_UPLOAD_DIR, sfKey);
    await mkdir(path.dirname(fullSfPath), { recursive: true });
    await writeFile(fullSfPath, smallZip);

    const ts = new Date();
    const [m1, m2] = await Promise.all([
      getCachedSandboxZipEntries({
        projectId: randomUUID(),
        updatedAt: ts,
        bundleStorageKey: sfKey,
      }),
      getCachedSandboxZipEntries({
        projectId: "00000000-0000-0000-0000-000000000999",
        updatedAt: ts,
        bundleStorageKey: sfKey,
      }),
    ]);
    expect(m1?.get("index.html")?.toString("utf8")).toContain("sf");
    expect(m2?.get("index.html")?.toString("utf8")).toContain("sf");

    // 3. Concurrent cloud save PUTs cannot bypass 16-slot quota thanks to pg_advisory_xact_lock
    const quotaSlug = `r2-quota-${randomUUID().slice(0, 8)}`;
    const qProjRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: quotaSlug,
        title: "Concurrent Quota Project",
        description: "Testing advisory lock on concurrent cloud saves",
        engine: "HTML5",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: quotaSlug,
      },
    });
    expect(qProjRes.statusCode).toBe(201);
    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC" })
      .where(eq(projects.slug, quotaSlug));

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        app.inject({
          method: "PUT",
          url: `/api/projects/${quotaSlug}/saves/slot_${i}`,
          headers: { authorization: `Bearer ${alice.token}` },
          payload: { state: { idx: i } },
        }),
      ),
    );
    const createdCount = results.filter((r) => r.statusCode === 200).length;
    const rejectedCount = results.filter((r) => r.statusCode === 429).length;
    expect(createdCount).toBe(16);
    expect(rejectedCount).toBe(4);

    // 4. R2-MED-17: findSimilarProjects hides PENDING_BOND from anonymous and uses recursive CTE cleanly
    await db
      .update(projects)
      .set({ discoveryStatus: "PENDING_BOND" })
      .where(eq(projects.slug, quotaSlug));
    await expect(findSimilarProjects({ slug: quotaSlug, limit: 4 })).rejects.toMatchObject({
      statusCode: 404,
    });
    const simPublic = await findSimilarProjects({ slug: "juniwick-planets", limit: 5 });
    expect(
      simPublic.results.some(
        (r) => r.project.slug === "whale-slam" && r.lineageRelation === "PARENT",
      ),
    ).toBe(true);
    expect(
      simPublic.results.some(
        (r) => r.project.slug === "coral-drift" && r.lineageRelation === "ANCESTOR",
      ),
    ).toBe(true);
  });
});
