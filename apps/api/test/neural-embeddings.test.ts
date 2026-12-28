import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { env, loadEnv } from "../src/config/env.js";
import {
  closeDb,
  db,
  projectEmbeddings,
  projects,
  projectVisualEmbeddings,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import {
  embedImageGemini,
  embedTextGemini,
  NeuralWorkerClient,
  shutdownNeuralWorker,
  STARTUP_TIMEOUT_MS,
  validateSvgSafety,
} from "../src/services/neural-embeddings.js";
import {
  generateProviderEmbedding,
  upsertProjectEmbedding,
} from "../src/services/semantic-search.js";
import { upsertProjectVisualEmbedding } from "../src/services/visual-search.js";

describe("Milestone 1: Multimodal Neural Embeddings (BGE-M3 + SigLIP + Gemini)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  const origProvider = env.EMBEDDING_PROVIDER;
  const origVisualProvider = env.VISUAL_EMBEDDING_PROVIDER;
  const origGeminiKey = env.GEMINI_API_KEY;
  const origEmbeddingKey = env.EMBEDDING_API_KEY;
  const origBaseUrl = env.EMBEDDING_BASE_URL;
  const origModel = env.EMBEDDING_MODEL;
  const origVisionModel = env.NEURAL_VISION_MODEL;

  function restoreEnv(): void {
    env.EMBEDDING_PROVIDER = origProvider;
    env.VISUAL_EMBEDDING_PROVIDER = origVisualProvider;
    env.GEMINI_API_KEY = origGeminiKey;
    env.EMBEDDING_API_KEY = origEmbeddingKey;
    env.EMBEDDING_BASE_URL = origBaseUrl;
    env.EMBEDDING_MODEL = origModel;
    env.NEURAL_VISION_MODEL = origVisionModel;
  }

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    restoreEnv();
    await shutdownNeuralWorker().catch(() => undefined);

    // Restore deterministic test-default embeddings so subsequent Vitest suites stay isolated
    const publicProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.discoveryStatus, "PUBLIC"));
    for (const p of publicProjects) {
      await upsertProjectEmbedding(db, p.id, { force: true }).catch(() => undefined);
      await upsertProjectVisualEmbedding(db, p.id).catch(() => undefined);
    }

    await app.close();
    await closeDb();
  }, 60_000);

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { token: string; user: { id: string } };
  }

  it("preserves deterministic defaults in NODE_ENV=test while defaulting to neural-local in development/production", () => {
    const testDefaults = loadEnv({ NODE_ENV: "test" });
    expect(testDefaults.EMBEDDING_PROVIDER).toBe("hybrid-local");
    expect(testDefaults.VISUAL_EMBEDDING_PROVIDER).toBe("local-grid");

    const devDefaults = loadEnv({ NODE_ENV: "development" });
    expect(devDefaults.EMBEDDING_PROVIDER).toBe("neural-local");
    expect(devDefaults.VISUAL_EMBEDDING_PROVIDER).toBe("neural-local");

    const explicitNeural = loadEnv({
      NODE_ENV: "test",
      EMBEDDING_PROVIDER: "neural-local",
      VISUAL_EMBEDDING_PROVIDER: "neural-local",
    });
    expect(explicitNeural.EMBEDDING_PROVIDER).toBe("neural-local");
    expect(explicitNeural.VISUAL_EMBEDDING_PROVIDER).toBe("neural-local");
    expect(STARTUP_TIMEOUT_MS).toBeGreaterThanOrEqual(150_000);

    const geminiCfg = loadEnv({
      NODE_ENV: "test",
      EMBEDDING_PROVIDER: "gemini",
      GEMINI_API_KEY: "demo-key",
    });
    expect(geminiCfg.EMBEDDING_PROVIDER).toBe("gemini");
    expect(geminiCfg.GEMINI_API_KEY).toBe("demo-key");
  });

  it("fails with 501 NOT_CONFIGURED when gemini is unconfigured and sends outputDimensionality=768 to Gemini REST API", async () => {
    try {
      env.EMBEDDING_PROVIDER = "gemini";
      env.VISUAL_EMBEDDING_PROVIDER = "gemini";
      env.GEMINI_API_KEY = "";
      env.EMBEDDING_API_KEY = "";

      await expect(generateProviderEmbedding("coral reef")).rejects.toMatchObject({
        statusCode: 501,
        code: "NOT_CONFIGURED",
      });
      await expect(
        embedImageGemini(Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png"),
      ).rejects.toMatchObject({
        statusCode: 501,
        code: "NOT_CONFIGURED",
      });

      const recordedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
      let returnBadDim = false;

      const server: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          recordedRequests.push({ url: req.url || "", body: parsedBody });

          const dim = returnBadDim ? 512 : 768;
          const values = Array.from({ length: dim }, (_, idx) => (idx % 7) + 1);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ embedding: { values } }));
        });
      });

      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;

      try {
        env.GEMINI_API_KEY = "test-gemini-key";
        env.EMBEDDING_BASE_URL = `http://127.0.0.1:${port}`;
        env.EMBEDDING_MODEL = "gemini-embedding-001";
        env.NEURAL_VISION_MODEL = "gemini-embedding-2-preview";

        const textEmb = await embedTextGemini("underwater coral reef");
        expect(textEmb.dim).toBe(768);
        expect(textEmb.model).toBe("gemini-embedding-001");
        const textNorm = Math.sqrt(textEmb.vector.reduce((s, v) => s + v * v, 0));
        expect(Math.abs(textNorm - 1)).toBeLessThan(1e-4);

        const png1x1 = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        );
        const imgEmb = await embedImageGemini(png1x1, "image/png");
        expect(imgEmb.dim).toBe(768);
        expect(imgEmb.model).toBe("gemini-embedding-2-preview");
        const imgNorm = Math.sqrt(imgEmb.vector.reduce((s, v) => s + v * v, 0));
        expect(Math.abs(imgNorm - 1)).toBeLessThan(1e-4);

        expect(recordedRequests).toHaveLength(2);
        expect(recordedRequests[0]!.url).toContain("gemini-embedding-001:embedContent");
        expect(recordedRequests[0]!.body.outputDimensionality).toBe(768);
        expect(recordedRequests[1]!.url).toContain("gemini-embedding-2-preview:embedContent");
        expect(recordedRequests[1]!.body.outputDimensionality).toBe(768);

        returnBadDim = true;
        await expect(embedTextGemini("bad dimension check")).rejects.toMatchObject({
          statusCode: 502,
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      restoreEnv();
    }
  });

  it("runs real neural-local inference, rasterizes SVGs, reindexes catalog, and ranks EN/RU/JA + visual queries", async () => {
    try {
      env.EMBEDDING_PROVIDER = "neural-local";
      env.VISUAL_EMBEDDING_PROVIDER = "neural-local";

      const nora = await devLogin("nora-reef");
      const bob = await devLogin("sol-whale");
      const mod = await devLogin("forkplay-mod");

      // 1. Forbidden reindex by non-creator
      const forbidden = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/embeddings/reindex",
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(forbidden.statusCode).toBe(403);

      // 2. Creator reindexes coral-drift with real BGE-M3 + SigLIP/CLIP
      const singleReindex = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/embeddings/reindex",
        headers: { authorization: `Bearer ${nora.token}` },
        payload: { force: true },
      });
      if (singleReindex.statusCode !== 200) {
        throw new Error(
          `Expected 200 from reindex, got ${singleReindex.statusCode}: ${singleReindex.body}`,
        );
      }
      expect(singleReindex.statusCode).toBe(200);
      const singleBody = singleReindex.json();
      expect(singleBody.provider).toBe("neural-local");
      expect(singleBody.visualProvider).toBe("neural-local");
      expect(singleBody.textEmbedding.dim).toBeGreaterThanOrEqual(384);
      expect(singleBody.textEmbedding.clipDim).toBeGreaterThanOrEqual(512);
      expect(singleBody.visualEmbedding.dim).toBeGreaterThanOrEqual(512);
      expect(singleBody.visualEmbedding.modality).toBe("IMAGE");

      // Verify DB rows persisted multimodal columns accurately
      const [coralProj] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.slug, "coral-drift"))
        .limit(1);
      expect(coralProj).toBeDefined();

      const [embRow] = await db
        .select()
        .from(projectEmbeddings)
        .where(eq(projectEmbeddings.projectId, coralProj!.id))
        .limit(1);
      expect(embRow?.provider).toBe("neural-local");
      expect(embRow?.clipTextVector?.length).toBe(singleBody.textEmbedding.clipDim);

      const [visRow] = await db
        .select()
        .from(projectVisualEmbeddings)
        .where(eq(projectVisualEmbeddings.projectId, coralProj!.id))
        .limit(1);
      expect(visRow?.provider).toBe("neural-local");
      expect(visRow?.embeddingDim).toBe(singleBody.visualEmbedding.dim);

      // 2b. POST /api/projects/:slug/media triggers multimodal neural visual indexing
      const mediaPostRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/media",
        headers: { authorization: `Bearer ${nora.token}` },
        payload: {
          kind: "SCREENSHOT",
          url: "/covers/coral-drift.jpg",
          mimeType: "image/jpeg",
          caption: "Neural Media Hook Check",
          sortOrder: 99,
        },
      });
      expect(mediaPostRes.statusCode).toBe(201);
      const createdMediaId = mediaPostRes.json().media.id as string;
      const [visAfterMedia] = await db
        .select()
        .from(projectVisualEmbeddings)
        .where(eq(projectVisualEmbeddings.projectId, coralProj!.id))
        .limit(1);
      expect(visAfterMedia?.provider).toBe("neural-local");
      expect(visAfterMedia?.mediaId).toBe(createdMediaId);
      expect(visAfterMedia?.embeddingDim).toBeGreaterThanOrEqual(512);
      await app.inject({
        method: "DELETE",
        url: `/api/projects/coral-drift/media/${createdMediaId}`,
        headers: { authorization: `Bearer ${nora.token}` },
      });

      // 3. Moderator batch-reindexes all PUBLIC projects
      const batchRes = await app.inject({
        method: "POST",
        url: "/api/admin/embeddings/reindex",
        headers: { authorization: `Bearer ${mod.token}` },
      });
      expect(batchRes.statusCode).toBe(200);
      const batchBody = batchRes.json();
      expect(batchBody.indexed).toBeGreaterThanOrEqual(4);
      expect(batchBody.failed).toBe(0);

      // 4. Health reports active neural model metadata
      const healthRes = await app.inject({
        method: "GET",
        url: "/api/health",
      });
      expect(healthRes.statusCode).toBe(200);
      const healthBody = healthRes.json();
      expect(healthBody.features.neuralEmbeddings.provider).toBe("neural-local");
      expect(healthBody.features.neuralEmbeddings.status).toBe("ready");
      expect(healthBody.features.neuralEmbeddings.textModel).toBe(singleBody.textEmbedding.model);
      expect(healthBody.features.neuralEmbeddings.visionModel).toBe(
        singleBody.visualEmbedding.model,
      );

      // 5. Multilingual EN / RU / JA semantic + cross-modal search
      const enRes = await app.inject({
        method: "GET",
        url: `/api/search/semantic?q=${encodeURIComponent("sunlit underwater coral reef with sea turtle")}&limit=5`,
      });
      expect(enRes.statusCode).toBe(200);
      const enJson = enRes.json();
      expect(enJson.provider).toBe("neural-local");
      expect(enJson.results[0].project.slug).toBe("coral-drift");
      expect(enJson.results[0].signals.crossModal).toBeGreaterThan(0);
      expect(
        enJson.results.some(
          (r: { project: { slug: string } }) => r.project.slug === "coral-reef-rip",
        ),
      ).toBe(false);

      const ruRes = await app.inject({
        method: "POST",
        url: "/api/search/semantic",
        payload: { q: "подводный коралловый риф с черепахой", limit: 5 },
      });
      expect(ruRes.statusCode).toBe(200);
      expect(ruRes.json().results[0].project.slug).toBe("coral-drift");

      const jaRes = await app.inject({
        method: "POST",
        url: "/api/search/semantic",
        payload: { q: "ウミガメと太陽の光が差し込むサンゴ礁の海", limit: 5 },
      });
      expect(jaRes.statusCode).toBe(200);
      const topJaSlugs = jaRes
        .json()
        .results.slice(0, 2)
        .map((r: { project: { slug: string } }) => r.project.slug);
      expect(topJaSlugs).toContain("coral-drift");

      // 6. Visual search with raster cover + cross-modal text fusion
      const visualCoverRes = await app.inject({
        method: "POST",
        url: "/api/search/visual",
        payload: {
          imageUrl: "/covers/whale-slam.jpg",
          query: "arcade whale waves sunset",
          limit: 5,
        },
      });
      expect(visualCoverRes.statusCode).toBe(200);
      const visualCoverJson = visualCoverRes.json();
      expect(visualCoverJson.provider).toBe("neural-local");
      expect(visualCoverJson.results[0].project.slug).toBe("whale-slam");
      expect(visualCoverJson.results[0].visualSimilarity).toBeGreaterThan(0.85);
      expect(visualCoverJson.results[0].explanation).toContain("CLIP/SigLIP image+text");
      expect(
        visualCoverJson.results.some(
          (r: { project: { slug: string } }) => r.project.slug === "coral-reef-rip",
        ),
      ).toBe(false);

      // 7. SVG showcase rasterization via pure-Python PIL.ImageDraw
      const svgSearchRes = await app.inject({
        method: "POST",
        url: "/api/search/visual",
        payload: {
          imageUrl: "/media/coral-drift-preview.svg",
          limit: 5,
        },
      });
      expect(svgSearchRes.statusCode).toBe(200);
      expect(svgSearchRes.json().provider).toBe("neural-local");
      expect(svgSearchRes.json().results.length).toBeGreaterThanOrEqual(3);

      // 8. Malformed / unsafe SVG (including namespace-prefixed tags) rejected cleanly with 400 VALIDATION_ERROR
      const badSvgDataUrl = `data:image/svg+xml;base64,${Buffer.from("<svg><script>alert(1)</script></svg>", "utf8").toString("base64")}`;
      const badSvgRes = await app.inject({
        method: "POST",
        url: "/api/search/visual",
        payload: { imageDataUrl: badSvgDataUrl, limit: 4 },
      });
      expect(badSvgRes.statusCode).toBe(400);
      expect(badSvgRes.json().error.code).toBe("VALIDATION_ERROR");

      const nsBypassSvg =
        '<svg xmlns:svg="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>';
      expect(() => validateSvgSafety(Buffer.from(nsBypassSvg, "utf8"), "image/svg+xml")).toThrow(
        /Unsafe SVG tag rejected/i,
      );

      const nsBypassRes = await app.inject({
        method: "POST",
        url: "/api/search/visual",
        payload: {
          imageDataUrl: `data:image/svg+xml;base64,${Buffer.from(nsBypassSvg, "utf8").toString("base64")}`,
          limit: 4,
        },
      });
      expect(nsBypassRes.statusCode).toBe(400);
      expect(nsBypassRes.json().error.code).toBe("VALIDATION_ERROR");

      // Direct Python rasterize_svg_bytes regression check for namespace-prefixed <svg:script>
      const pyDir = path.resolve(import.meta.dirname, "../python");
      const pyOut = execFileSync(
        env.NEURAL_PYTHON_BIN || "python",
        [
          "-c",
          [
            "import json, sys",
            `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
            "from neural_embedder import rasterize_svg_bytes",
            "try:",
            `    rasterize_svg_bytes(${JSON.stringify(nsBypassSvg)}.encode('utf-8'))`,
            "    print(json.dumps({'ok': True}))",
            "except ValueError as exc:",
            "    print(json.dumps({'ok': False, 'error': str(exc)}))",
          ].join("\n"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            USE_TF: "0",
            TRANSFORMERS_NO_TF: "1",
            USE_TORCH: "1",
            USERNAME: process.env.USERNAME || "forkplay",
            USER: process.env.USER || "forkplay",
          },
        },
      );
      const pyParsed = JSON.parse(pyOut.trim().split(/\r?\n/).pop() || "{}") as {
        ok?: boolean;
        error?: string;
      };
      expect(pyParsed.ok).toBe(false);
      expect(pyParsed.error).toMatch(/Unsafe SVG/i);

      // R2-MED-15: SVG with extreme 1e308 coordinates & large translate() clamps cleanly without OverflowError
      const extremeSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><g transform="translate(1e308, -1e308)"><rect x="1e308" y="10" width="1e308" height="40" rx="1e308" fill="#33ccaa"/><circle cx="50" cy="50" r="25" fill="#ff5500"/></g></svg>';
      const pyExtremeOut = execFileSync(
        env.NEURAL_PYTHON_BIN || "python",
        [
          "-c",
          [
            "import json, sys",
            `sys.path.insert(0, ${JSON.stringify(pyDir)})`,
            "from neural_embedder import rasterize_svg_bytes",
            `img = rasterize_svg_bytes(${JSON.stringify(extremeSvg)}.encode('utf-8'))`,
            "print(json.dumps({'ok': True, 'size': list(img.size)}))",
          ].join("\n"),
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
            USE_TF: "0",
            TRANSFORMERS_NO_TF: "1",
            USE_TORCH: "1",
            USERNAME: process.env.USERNAME || "forkplay",
            USER: process.env.USER || "forkplay",
          },
        },
      );
      const pyExtremeParsed = JSON.parse(pyExtremeOut.trim().split(/\r?\n/).pop() || "{}") as {
        ok?: boolean;
        size?: number[];
      };
      expect(pyExtremeParsed.ok).toBe(true);
      expect(pyExtremeParsed.size?.[0]).toBeGreaterThan(0);

      const extremeSearchRes = await app.inject({
        method: "POST",
        url: "/api/search/visual",
        payload: {
          imageDataUrl: `data:image/svg+xml;base64,${Buffer.from(extremeSvg, "utf8").toString("base64")}`,
          limit: 3,
        },
      });
      expect(extremeSearchRes.statusCode).toBe(200);
      expect(extremeSearchRes.json().results.length).toBeGreaterThanOrEqual(1);
    } finally {
      restoreEnv();
    }
  }, 180_000);

  it("R2-HIGH-06: handles stdin EPIPE crashes gracefully with 503 without crashing Node and enforces restart limit", async () => {
    const fsPromises = await import("node:fs/promises");
    const os = await import("node:os");
    const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "forkplay-epipe-"));
    const crashScript = path.join(tempDir, "epipe-worker.mjs");
    await fsPromises.writeFile(
      crashScript,
      [
        "process.stdout.write(JSON.stringify({",
        '  id: "__ready__", ok: true,',
        '  result: { ok: true, device: "cpu", cudaAvailable: false, textModel: "m", textDim: 4, visionModel: "m", visionDim: 4 }',
        '}) + "\\n");',
        "process.stdin.once('data', () => { process.exit(1); });",
      ].join("\n"),
      "utf8",
    );

    const client = new NeuralWorkerClient({
      scriptPath: crashScript,
      pythonBin: process.execPath,
      startupTimeoutMs: 5_000,
      requestTimeoutMs: 2_000,
      maxRestarts: 1,
    });

    try {
      // Large payload triggers EPIPE / exit while writing without crashing process
      await expect(
        client.call("embed_text", { texts: ["A".repeat(256 * 1024)] }),
      ).rejects.toMatchObject({ statusCode: 503 });

      // Second crash hits restart limit cleanly
      await expect(
        client.call("embed_text", { texts: ["B".repeat(256 * 1024)] }),
      ).rejects.toMatchObject({ statusCode: 503 });

      await expect(client.call("embed_text", { texts: ["C"] })).rejects.toMatchObject({
        statusCode: 503,
      });
    } finally {
      await client.shutdown();
      await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
