import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import { eq, inArray, like, or } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import {
  closeDb,
  db,
  projects,
  projectVisualEmbeddings,
  splitConfigs,
  splitRecipients,
  uploadedAssets,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { authRoutes } from "../src/routes/auth.js";
import { healthRoutes } from "../src/routes/health.js";
import { mediaRoutes } from "../src/routes/media.js";
import { projectRoutes } from "../src/routes/projects.js";
import { sandboxRoutes } from "../src/routes/sandbox.js";
import {
  buildSandboxCspHeader,
  extractZipEntriesSafe,
  injectForkPlayBridge,
  normalizeSandboxAssetPath,
} from "../src/services/sandbox-builds.js";
import { sendError } from "../src/utils/errors.js";

function buildTestZipBuffer(
  entries: Array<{ name: string; data: Buffer; deflate?: boolean }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.deflate ? 8 : 0;
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, compressed);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function buildTestServer(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true, credentials: true });
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cookie);
  app.setErrorHandler((err, request, reply) => sendError(reply, err, request));

  await app.register(authRoutes);
  await app.register(healthRoutes);
  await app.register(projectRoutes);
  await app.register(sandboxRoutes);
  await app.register(mediaRoutes);
  await app.ready();
  return app;
}

describe("Milestone 2 — Browser Sandbox, 4 Playable Builds & Multimedia Gallery", () => {
  let app: FastifyInstance;
  const createdStorageFiles: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildTestServer();
  });

  afterAll(async () => {
    for (const filePath of createdStorageFiles) {
      await rm(filePath, { force: true }).catch(() => {});
    }
    const testProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        or(
          like(projects.slug, "draft-sbx-%"),
          like(projects.slug, "custom-sbx-%"),
          like(projects.slug, "media-test-%"),
        ),
      );
    const projIds = testProjects.map((p) => p.id);
    if (projIds.length > 0) {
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
    return res.json() as {
      token: string;
      user: { id: string; walletAddress: string | null; githubLogin: string | null };
    };
  }

  it("serves all 4 showcase mini-games with opaque-origin CSP, CORP cross-origin, no X-Frame-Options, bridge, and zero external URLs", async () => {
    const showcaseSlugs = ["coral-drift", "whale-slam", "juniwick-planets", "eyes-of-a-squirrel"];

    for (const slug of showcaseSlugs) {
      const infoRes = await app.inject({
        method: "GET",
        url: `/api/projects/${slug}/sandbox`,
      });
      expect(infoRes.statusCode).toBe(200);
      const infoBody = infoRes.json() as {
        sandbox: { projectSlug: string; launchUrl: string; cspMode: string };
      };
      expect(infoBody.sandbox.projectSlug).toBe(slug);
      expect(infoBody.sandbox.launchUrl).toBe(`/api/sandbox/${slug}/index.html`);
      expect(infoBody.sandbox.cspMode).toBe("strict-opaque");

      const htmlRes = await app.inject({
        method: "GET",
        url: `/api/sandbox/${slug}/index.html`,
      });
      expect(htmlRes.statusCode).toBe(200);
      expect(htmlRes.headers["content-type"]).toContain("text/html");
      expect(htmlRes.headers["x-frame-options"]).toBeUndefined();
      expect(htmlRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
      expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");

      const csp = String(htmlRes.headers["content-security-policy"] ?? "");
      if (slug === "eyes-of-a-squirrel") {
        expect(csp.startsWith("sandbox allow-scripts allow-pointer-lock;")).toBe(true);
      } else {
        expect(csp.startsWith("sandbox allow-scripts;")).toBe(true);
        expect(csp).not.toContain("allow-pointer-lock");
      }
      expect(csp).not.toContain("allow-same-origin");
      expect(csp).not.toContain("allow-popups");
      expect(csp).not.toContain("allow-top-navigation");
      expect(csp).not.toContain("allow-forms");
      expect(String(htmlRes.headers["vary"] ?? "")).toContain("Origin");
      expect(htmlRes.headers["set-cookie"]).toBeUndefined();
      expect(csp).toContain(`/api/sandbox/${slug}/`);
      expect(csp).toContain("http://localhost:3000/api/sandbox/");
      expect(csp).toContain("http://localhost:3001/api/sandbox/");
      expect(csp).toContain("connect-src 'none'");
      expect(csp).not.toContain("default-src 'self'");
      expect(csp).not.toContain("script-src 'self'");

      const html = htmlRes.body;
      expect(html).toContain("window.ForkPlay");
      expect(html).toContain("GAME_READY");
      expect(html).toContain("SCORE_SUBMIT");
      expect(html).toContain("ACHIEVEMENT_UNLOCK");
      expect(html).not.toMatch(/https?:\/\//i);
    }
  });

  it("blocks SUSPECTED_PARASITE (coral-reef-rip), FROZEN, and unauthorized DRAFT projects on sandbox & media routes", async () => {
    const parasitePaths = [
      "/api/sandbox/coral-reef-rip/index.html",
      "/api/sandbox/coral-reef-rip/assets/main.js",
      "/api/projects/coral-reef-rip/sandbox",
      "/api/projects/coral-reef-rip/media",
    ];
    for (const url of parasitePaths) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(403);
    }

    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const draftSlug = `draft-sbx-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: draftSlug,
        title: "Draft Sandbox Probe",
        description: "Testing draft and frozen gating on sandbox and media.",
        engine: "HTML5",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: draftSlug,
      },
    });
    expect(createRes.statusCode).toBe(201);

    // Guest and non-creator get 404 on DRAFT
    expect(
      (await app.inject({ method: "GET", url: `/api/projects/${draftSlug}/sandbox` })).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${draftSlug}/media`,
          headers: { authorization: `Bearer ${bob.token}` },
        })
      ).statusCode,
    ).toBe(404);

    // Creator can access own DRAFT
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${draftSlug}/media`,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(200);

    // Freeze project and verify 403 even for creator
    await db
      .update(projects)
      .set({ discoveryStatus: "FROZEN" })
      .where(eq(projects.slug, draftSlug));

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${draftSlug}/sandbox`,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/projects/${draftSlug}/media`,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(403);
  });

  it("supports creator PUT /sandbox with multi-file assetsJson and safe ZIP bundle extraction", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `custom-sbx-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Custom Sandbox Build",
        description: "Multi-file HTML5 game with ZIP bundle extraction.",
        engine: "Canvas",
        language: "JavaScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projectId = createRes.json().project.id as string;

    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));

    // Non-creator cannot update sandbox
    const forbiddenRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${slug}/sandbox`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        runtimeType: "HTML5",
        inlineHtml: "<html><body>hi</body></html>",
      },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    // Reject dangerous executable in filesJson
    const exeRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${slug}/sandbox`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        runtimeType: "HTML5",
        inlineHtml: "<html><body>hi</body></html>",
        filesJson: { "bin/payload.exe": "MZ" },
      },
    });
    expect(exeRes.statusCode).toBe(400);

    // Store a clean ZIP bundle in LOCAL_UPLOAD_DIR + uploaded_assets
    const zipBuffer = buildTestZipBuffer([
      {
        name: "index.html",
        data: Buffer.from(
          '<!doctype html><html><head><title>ZipGame</title></head><body><script src="assets/game.js"></script></body></html>',
          "utf8",
        ),
        deflate: true,
      },
      {
        name: "game.js",
        data: Buffer.from("window.ForkPlay && window.ForkPlay.ready();", "utf8"),
        deflate: true,
      },
    ]);

    const storageKey = `sandbox-test-${randomUUID()}.zip`;
    const uploadRoot = path.resolve(env.LOCAL_UPLOAD_DIR);
    await mkdir(uploadRoot, { recursive: true });
    const fullDiskPath = path.join(uploadRoot, storageKey);
    await writeFile(fullDiskPath, zipBuffer);
    createdStorageFiles.push(fullDiskPath);

    await db.insert(uploadedAssets).values({
      uploaderId: alice.user.id,
      projectId,
      storageBackend: "LOCAL",
      storageKey,
      publicUrl: `/api/uploads/files/${storageKey}`,
      originalFilename: "bundle.zip",
      mimeType: "application/zip",
      sizeBytes: zipBuffer.length,
      sha256: createHash("sha256").update(zipBuffer).digest("hex"),
      scanStatus: "CLEAN",
      scanEngine: "heuristic",
    });

    const putZipRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${slug}/sandbox`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        runtimeType: "HTML5",
        entryFile: "index.html",
        bundleStorageKey: storageKey,
      },
    });
    expect(putZipRes.statusCode).toBe(200);

    const htmlRes = await app.inject({
      method: "GET",
      url: `/api/sandbox/${slug}/index.html`,
    });
    expect(htmlRes.statusCode).toBe(200);
    expect(htmlRes.body).toContain("ZipGame");
    expect(htmlRes.body).toContain("window.ForkPlay");

    const jsRes = await app.inject({
      method: "GET",
      url: `/api/sandbox/${slug}/assets/game.js`,
    });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.headers["content-type"]).toContain("application/javascript");
    expect(jsRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(jsRes.headers["x-frame-options"]).toBeUndefined();
    expect(jsRes.body).toContain("window.ForkPlay.ready()");

    // Path traversal blocked
    const traversalRes = await app.inject({
      method: "GET",
      url: `/api/sandbox/${slug}/assets/%2e%2e%2fsecret.txt`,
    });
    expect(traversalRes.statusCode).toBe(400);
  });

  it("enforces zip-slip, max 200 entries, max uncompressed byte limit, and path normalization", () => {
    expect(() => normalizeSandboxAssetPath("../etc/passwd")).toThrow();
    expect(() => normalizeSandboxAssetPath("foo/..\\bar.js")).toThrow();
    expect(() => normalizeSandboxAssetPath("bad.exe")).toThrow();
    expect(normalizeSandboxAssetPath("./sub/main.js")).toBe("sub/main.js");

    const zipSlip = buildTestZipBuffer([{ name: "../escape.txt", data: Buffer.from("nope") }]);
    expect(() => extractZipEntriesSafe(zipSlip)).toThrow(/Path traversal/);

    const tooManyEntries = buildTestZipBuffer(
      Array.from({ length: 201 }, (_, i) => ({
        name: `f${i}.txt`,
        data: Buffer.from("x"),
      })),
    );
    expect(() => extractZipEntriesSafe(tooManyEntries)).toThrow(/200 entries/);

    const hugeZip = buildTestZipBuffer([
      { name: "big.bin", data: Buffer.alloc(4096, 65), deflate: true },
    ]);
    expect(() => extractZipEntriesSafe(hugeZip, { maxTotalBytes: 1024 })).toThrow(/limit/);

    const injected = injectForkPlayBridge("<html><head></head><body></body></html>", "demo");
    expect(injected.indexOf("window.ForkPlay")).toBeGreaterThan(-1);
    // Idempotent bridge injection
    expect(injectForkPlayBridge(injected, "demo")).toBe(injected);

    // Regression: reject Windows drive prefixes and extra blocked executable extensions
    expect(() => normalizeSandboxAssetPath("C:evil.js")).toThrow(/Drive prefixes/);
    expect(() => normalizeSandboxAssetPath("D:/evil.js")).toThrow(/Drive prefixes/);
    expect(() => normalizeSandboxAssetPath("/C:evil.js")).toThrow(/Drive prefixes/);
    expect(() => normalizeSandboxAssetPath("payload.com")).toThrow(/Dangerous executable/);
    expect(() => normalizeSandboxAssetPath("shortcut.pif")).toThrow(/Dangerous executable/);
    expect(() => normalizeSandboxAssetPath("driver.sys")).toThrow(/Dangerous executable/);
    expect(() => normalizeSandboxAssetPath("macro.vbe")).toThrow(/Dangerous executable/);
    expect(() => normalizeSandboxAssetPath("panel.cpl")).toThrow(/Dangerous executable/);

    // Regression: raw ZIP entry containing '%' (100%working.html) must not fail URI decoding
    const percentZip = buildTestZipBuffer([
      { name: "100%working.html", data: Buffer.from("<html><body>ok</body></html>", "utf8") },
    ]);
    const extractedPercent = extractZipEntriesSafe(percentZip);
    expect(extractedPercent.get("100%working.html")?.toString("utf8")).toBe(
      "<html><body>ok</body></html>",
    );

    // Regression: </head> inside inline <script> string literal must not corrupt script or split head prematurely
    const trickyHtml =
      "<html><head><script>var s='</head>';</script></head><body><div>hi</div></body></html>";
    const trickyInjected = injectForkPlayBridge(trickyHtml, "tricky-demo");
    expect(trickyInjected).toContain("<script>var s='</head>';</script>");
    const realHeadCloseIdx = trickyInjected.lastIndexOf("</head>");
    const bridgeIdx = trickyInjected.indexOf("__forkplay_bridge_injected__");
    const inlineScriptEndIdx = trickyInjected.indexOf("var s='</head>';</script>");
    expect(bridgeIdx).toBeGreaterThan(inlineScriptEndIdx);
    expect(bridgeIdx).toBeLessThan(realHeadCloseIdx);
  });

  it("supports project media CRUD, creator-only auth, and automatic visual embedding indexing", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `media-test-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Media Gallery Probe",
        description: "Testing screenshot/GIF/video CRUD and visual indexing.",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projectId = createRes.json().project.id as string;

    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));

    // Non-creator cannot post media
    const forbidden = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/media`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        kind: "SCREENSHOT",
        url: "/media/coral-drift-preview.svg",
        mimeType: "image/svg+xml",
      },
    });
    expect(forbidden.statusCode).toBe(403);

    // Creator adds screenshot + video
    const shotRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/media`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        kind: "SCREENSHOT",
        url: "/media/coral-drift-preview.svg",
        mimeType: "image/svg+xml",
        caption: "Underwater Caustics",
        sortOrder: 1,
      },
    });
    expect(shotRes.statusCode).toBe(201);
    const shotId = shotRes.json().media.id as string;

    const coverRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/media`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        kind: "COVER",
        url: "/media/whale-slam-preview.svg",
        mimeType: "image/svg+xml",
        caption: "Primary Cover",
        sortOrder: 0,
      },
    });
    expect(coverRes.statusCode).toBe(201);

    // Visual embedding should be indexed automatically from local SVG
    const [visRow] = await db
      .select()
      .from(projectVisualEmbeddings)
      .where(eq(projectVisualEmbeddings.projectId, projectId))
      .limit(1);
    expect(visRow).toBeDefined();
    expect(visRow?.embeddingVector.length).toBe(64);

    // GET lists sorted by sortOrder ASC
    const listRes = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}/media`,
    });
    expect(listRes.statusCode).toBe(200);
    const mediaList = listRes.json().media as Array<{ id: string; kind: string }>;
    expect(mediaList).toHaveLength(2);
    expect(mediaList[0]?.kind).toBe("COVER");
    expect(mediaList[1]?.id).toBe(shotId);

    // Non-creator cannot delete
    const delForbidden = await app.inject({
      method: "DELETE",
      url: `/api/projects/${slug}/media/${shotId}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(delForbidden.statusCode).toBe(403);

    // Creator deletes
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/projects/${slug}/media/${shotId}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
  });

  it("enforces CSP sandbox isolation, ignores ambient session cookies on /api/sandbox/:slug/*, and scopes DRAFT previewTokens", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "nora-reef" },
    });
    expect(loginRes.statusCode).toBe(200);
    const alice = loginRes.json() as { token: string; user: { id: string } };
    const setCookieHeader = loginRes.headers["set-cookie"];
    const cookieVal = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
    const sessionCookie = cookieVal!.split(";")[0]!;

    const draftSlug = `draft-sbx-iso-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: draftSlug,
        title: "Draft Isolation Probe",
        description: "Verifying sandbox CSP and previewToken scoping on DRAFT.",
        engine: "HTML5",
        language: "JavaScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: draftSlug,
      },
    });
    expect(createRes.statusCode).toBe(201);

    const putRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${draftSlug}/sandbox`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        runtimeType: "HTML5",
        allowPointerLock: true,
        inlineHtml:
          '<!doctype html><html><head><title>Draft</title></head><body><script src="assets/boot.js"></script></body></html>',
        filesJson: {
          "boot.js": "window.ForkPlay && window.ForkPlay.ready();",
        },
      },
    });
    expect(putRes.statusCode).toBe(200);
    const launchUrl = putRes.json().sandbox.launchUrl as string;
    expect(launchUrl).toContain(`/api/sandbox/${draftSlug}/index.html?previewToken=`);
    const previewToken = new URL(`http://localhost${launchUrl}`).searchParams.get("previewToken")!;
    expect(previewToken).toBeTruthy();

    // Ambient forkplay_session cookie MUST NOT grant access to /api/sandbox/:slug/*
    const cookieOnlyHtml = await app.inject({
      method: "GET",
      url: `/api/sandbox/${draftSlug}/index.html`,
      headers: { cookie: sessionCookie },
    });
    expect(cookieOnlyHtml.statusCode).toBe(404);

    const cookieOnlyAsset = await app.inject({
      method: "GET",
      url: `/api/sandbox/${draftSlug}/assets/boot.js`,
      headers: { cookie: sessionCookie },
    });
    expect(cookieOnlyAsset.statusCode).toBe(404);

    // Valid scoped previewToken grants access and propagates into relative assets/ links
    const previewHtml = await app.inject({
      method: "GET",
      url: launchUrl,
    });
    expect(previewHtml.statusCode).toBe(200);
    expect(previewHtml.headers["set-cookie"]).toBeUndefined();
    expect(String(previewHtml.headers["vary"] ?? "")).toContain("Origin");
    const csp = String(previewHtml.headers["content-security-policy"] ?? "");
    expect(csp.startsWith("sandbox allow-scripts allow-pointer-lock;")).toBe(true);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("allow-popups");
    expect(csp).not.toContain("allow-top-navigation");
    expect(csp).not.toContain("allow-forms");
    expect(previewHtml.body).toContain(
      `assets/boot.js?previewToken=${encodeURIComponent(previewToken)}`,
    );

    const previewAsset = await app.inject({
      method: "GET",
      url: `/api/sandbox/${draftSlug}/assets/boot.js?previewToken=${encodeURIComponent(previewToken)}`,
    });
    expect(previewAsset.statusCode).toBe(200);
    expect(previewAsset.body).toContain("window.ForkPlay.ready()");

    // previewToken MUST NEVER grant general API access
    const apiMeWithPreview = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${previewToken}` },
    });
    expect(apiMeWithPreview.statusCode).toBe(200);
    expect(apiMeWithPreview.json().user).toBeNull();

    const apiDesktopTokenWithPreview = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: { authorization: `Bearer ${previewToken}` },
    });
    expect(apiDesktopTokenWithPreview.statusCode).toBe(401);
  });

  it("R2-HIGH-17: includes SANDBOX_PUBLIC_URL in production buildSandboxCspHeader and exposes it in /api/health", async () => {
    const prevNodeEnv = env.NODE_ENV;
    const prevSandboxUrl = env.SANDBOX_PUBLIC_URL;
    try {
      env.NODE_ENV = "production";
      env.SANDBOX_PUBLIC_URL = "https://sandbox.forkplay.example/play";

      const prodCsp = buildSandboxCspHeader({
        slug: "coral-drift",
        runtimeType: "HTML5",
      });
      expect(prodCsp).toContain("https://sandbox.forkplay.example/api/sandbox/coral-drift/");
      expect(prodCsp).toContain("default-src ");
      expect(prodCsp).toContain("script-src ");
      expect(prodCsp).toContain("style-src ");
      expect(prodCsp).toContain("img-src ");
      expect(prodCsp).toContain("media-src ");

      const healthRes = await app.inject({
        method: "GET",
        url: "/api/health",
      });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json().features.sandboxPublicUrl).toBe(
        "https://sandbox.forkplay.example/play",
      );
      expect(healthRes.json().sandboxPublicUrl).toBe("https://sandbox.forkplay.example/play");
    } finally {
      env.NODE_ENV = prevNodeEnv;
      env.SANDBOX_PUBLIC_URL = prevSandboxUrl;
    }
  });
});
