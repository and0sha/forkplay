import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { closeDb, db, projects, projectVisualEmbeddings, uploadedAssets } from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { authRoutes } from "../src/routes/auth.js";
import { visualSearchRoutes } from "../src/routes/visual-search.js";
import {
  buildNeuralWorkerEnv,
  MAX_QUEUE_DEPTH,
  NeuralWorkerClient,
} from "../src/services/neural-embeddings.js";
import { getStorageAdapter } from "../src/services/storage/adapter.js";
import {
  MAX_VISUAL_IMAGE_BYTES,
  runVisualEmbeddingBackfillBatch,
  upsertProjectVisualEmbedding,
  visualSearchProjects,
} from "../src/services/visual-search.js";
import { sendError } from "../src/utils/errors.js";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function buildMultipartPayload(params: {
  boundary: string;
  fields?: Record<string, string>;
  file?: { fieldName: string; filename: string; mimeType: string; data: Buffer };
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
  if (params.file) {
    parts.push(
      Buffer.from(
        `--${params.boundary}\r\nContent-Disposition: form-data; name="${params.file.fieldName}"; filename="${params.file.filename}"\r\nContent-Type: ${params.file.mimeType}\r\n\r\n`,
        "utf8",
      ),
    );
    parts.push(params.file.data);
    parts.push(Buffer.from("\r\n", "utf8"));
  }
  parts.push(Buffer.from(`--${params.boundary}--\r\n`, "utf8"));
  return Buffer.concat(parts);
}

describe("Wave 2 M2.6 Regression: Visual Search & Neural Worker Hardening (HIGH-07, HIGH-08)", () => {
  let app: FastifyInstance;
  let tempDir: string;
  let uploaderId: string;
  const createdStorageKeys: string[] = [];
  const createdAssetIds: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    tempDir = await mkdtemp(path.join(tmpdir(), "forkplay-m26-test-"));

    app = Fastify({
      logger: false,
      bodyLimit: 25 * 1024 * 1024,
    });
    await app.register(cookie);
    await app.register(multipart, {
      limits: {
        fileSize: env.MAX_UPLOAD_BYTES,
        files: 2,
      },
    });
    app.setErrorHandler((err, request, reply) => {
      return sendError(reply, err, request);
    });
    await app.register(authRoutes);
    await app.register(visualSearchRoutes);
    await app.ready();

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "nora-reef" },
    });
    expect(loginRes.statusCode).toBe(200);
    uploaderId = (loginRes.json() as { user: { id: string } }).user.id;
  });

  afterAll(async () => {
    const adapter = getStorageAdapter();
    for (const id of createdAssetIds) {
      await db
        .delete(uploadedAssets)
        .where(eq(uploadedAssets.id, id))
        .catch(() => undefined);
    }
    for (const key of createdStorageKeys) {
      await adapter.deleteObject(key).catch(() => undefined);
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    await app.close();
    await closeDb();
  });

  it("fails closed on missing, PENDING, and INFECTED /api/uploads/files/* assets in visual search (HIGH-07)", async () => {
    const adapter = getStorageAdapter();
    const sha = createHash("sha256").update(VALID_1X1_PNG).digest("hex");

    // 1. File exists in storage but has NO uploaded_assets DB record -> 403 fail-closed
    const orphanKey = `cover_image/2026-12/m26-orphan-${Date.now()}.png`;
    await adapter.putObject({ key: orphanKey, body: VALID_1X1_PNG, contentType: "image/png" });
    createdStorageKeys.push(orphanKey);

    const orphanRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: { imageUrl: `/api/uploads/files/${orphanKey}`, limit: 4 },
    });
    expect(orphanRes.statusCode).toBe(403);
    expect(orphanRes.json().error.code).toBe("UNSAFE_LINK");

    // 2. PENDING uploaded_assets record -> 403 fail-closed
    const pendingKey = `cover_image/2026-12/m26-pending-${Date.now()}.png`;
    const putPending = await adapter.putObject({
      key: pendingKey,
      body: VALID_1X1_PNG,
      contentType: "image/png",
    });
    createdStorageKeys.push(pendingKey);

    const [pendingRow] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId,
        storageBackend: putPending.storageBackend,
        storageKey: pendingKey,
        publicUrl: putPending.publicUrl,
        originalFilename: "pending.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        sha256: sha,
        scanStatus: "PENDING",
        scanEngine: "heuristic",
      })
      .returning();
    createdAssetIds.push(pendingRow!.id);

    const pendingRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: { imageUrl: `/api/uploads/files/${pendingKey}`, limit: 4 },
    });
    expect(pendingRes.statusCode).toBe(403);
    expect(pendingRes.json().error.code).toBe("UNSAFE_LINK");

    // 3. INFECTED uploaded_assets record -> 403 fail-closed
    const infectedKey = `cover_image/2026-12/m26-infected-${Date.now()}.png`;
    const putInfected = await adapter.putObject({
      key: infectedKey,
      body: VALID_1X1_PNG,
      contentType: "image/png",
    });
    createdStorageKeys.push(infectedKey);

    const [infectedRow] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId,
        storageBackend: putInfected.storageBackend,
        storageKey: infectedKey,
        publicUrl: putInfected.publicUrl,
        originalFilename: "infected.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        sha256: sha,
        scanStatus: "INFECTED",
        scanEngine: "heuristic",
      })
      .returning();
    createdAssetIds.push(infectedRow!.id);

    const infectedRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: { imageUrl: `/api/uploads/files/${infectedKey}`, limit: 4 },
    });
    expect(infectedRes.statusCode).toBe(403);

    // 4. CLEAN uploaded_assets record -> 200 OK
    await db
      .update(uploadedAssets)
      .set({ scanStatus: "CLEAN" })
      .where(eq(uploadedAssets.id, pendingRow!.id));

    const cleanRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      payload: { imageUrl: `/api/uploads/files/${pendingKey}`, limit: 4 },
    });
    expect(cleanRes.statusCode).toBe(200);
  });

  it("rejects multipart visual search payloads > 10 MB and validates multipart fields via VisualSearchRequestSchema (HIGH-07)", async () => {
    // 1. Streaming > 10 MB multipart image file rejection (413)
    const oversizedPayload = buildMultipartPayload({
      boundary: "----M26OversizeBoundary",
      fields: { limit: "4" },
      file: {
        fieldName: "file",
        filename: "huge.png",
        mimeType: "image/png",
        data: Buffer.alloc(MAX_VISUAL_IMAGE_BYTES + 1024, 0x41),
      },
    });

    const oversizeRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: {
        "content-type": "multipart/form-data; boundary=----M26OversizeBoundary",
      },
      payload: oversizedPayload,
    });
    expect(oversizeRes.statusCode).toBe(413);
    expect(oversizeRes.json().error.code).toBe("VALIDATION_ERROR");

    // 2. Invalid multipart fields rejected by VisualSearchRequestSchema (limit > 24, unsafe imageUrl)
    const badLimitPayload = buildMultipartPayload({
      boundary: "----M26BadLimitBoundary",
      fields: { limit: "999" },
      file: {
        fieldName: "file",
        filename: "tiny.png",
        mimeType: "image/png",
        data: VALID_1X1_PNG,
      },
    });
    const badLimitRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: {
        "content-type": "multipart/form-data; boundary=----M26BadLimitBoundary",
      },
      payload: badLimitPayload,
    });
    expect(badLimitRes.statusCode).toBe(400);
    expect(badLimitRes.json().error.code).toBe("VALIDATION_ERROR");

    const badUrlFieldPayload = buildMultipartPayload({
      boundary: "----M26BadUrlFieldBoundary",
      fields: { imageUrl: "javascript:alert(1)" },
    });
    const badUrlFieldRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: {
        "content-type": "multipart/form-data; boundary=----M26BadUrlFieldBoundary",
      },
      payload: badUrlFieldPayload,
    });
    expect(badUrlFieldRes.statusCode).toBe(400);
    expect(badUrlFieldRes.json().error.code).toBe("VALIDATION_ERROR");

    const ssrfFieldPayload = buildMultipartPayload({
      boundary: "----M26SsrfFieldBoundary",
      fields: { imageUrl: "http://127.0.0.1:3001/api/health" },
    });
    const ssrfFieldRes = await app.inject({
      method: "POST",
      url: "/api/search/visual",
      headers: {
        "content-type": "multipart/form-data; boundary=----M26SsrfFieldBoundary",
      },
      payload: ssrfFieldPayload,
    });
    expect(ssrfFieldRes.statusCode).toBe(400);
    expect(ssrfFieldRes.json().error.code).toBe("UNSAFE_LINK");
  });

  it("does not synchronously reindex missing visual embeddings during search and backfills via runVisualEmbeddingBackfillBatch (HIGH-07)", async () => {
    const [coral] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    expect(coral).toBeDefined();

    await db
      .delete(projectVisualEmbeddings)
      .where(eq(projectVisualEmbeddings.projectId, coral!.id));

    try {
      const searchRes = await visualSearchProjects({
        imageBytes: VALID_1X1_PNG,
        imageMimeType: "image/png",
        limit: 10,
      });
      // Synchronous search must NOT backfill coral-drift inline
      expect(searchRes.results.some((r) => r.project.slug === "coral-drift")).toBe(false);

      const [stillMissing] = await db
        .select({ projectId: projectVisualEmbeddings.projectId })
        .from(projectVisualEmbeddings)
        .where(eq(projectVisualEmbeddings.projectId, coral!.id))
        .limit(1);
      expect(stillMissing).toBeUndefined();

      // Background batch backfill restores coral-drift visual embedding
      const batchStats = await runVisualEmbeddingBackfillBatch(10);
      expect(batchStats.indexed).toBeGreaterThanOrEqual(1);

      const [restored] = await db
        .select({ projectId: projectVisualEmbeddings.projectId })
        .from(projectVisualEmbeddings)
        .where(eq(projectVisualEmbeddings.projectId, coral!.id))
        .limit(1);
      expect(restored?.projectId).toBe(coral!.id);
    } finally {
      await upsertProjectVisualEmbedding(db, coral!.id).catch(() => undefined);
    }
  });

  it("enforces NeuralWorkerClient MAX_QUEUE_DEPTH=16 (503), wall-clock deadline, and SIGKILL respawn on timeout (HIGH-08)", async () => {
    const mockWorkerScript = path.join(tempDir, "mock-neural-worker.mjs");
    await writeFile(
      mockWorkerScript,
      [
        'import { createInterface } from "node:readline";',
        "process.stdout.write(JSON.stringify({",
        '  id: "__ready__",',
        "  ok: true,",
        "  result: {",
        "    ok: true,",
        '    device: "cpu",',
        "    cudaAvailable: false,",
        '    textModel: "mock-text",',
        "    textDim: 4,",
        '    visionModel: "mock-vision",',
        "    visionDim: 4",
        "  }",
        '}) + "\\n");',
        "const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });",
        'rl.on("line", (line) => {',
        "  const trimmed = line.trim();",
        "  if (!trimmed) return;",
        "  const req = JSON.parse(trimmed);",
        '  if (req.method === "shutdown") { process.exit(0); }',
        '  if (req.method === "echo") {',
        "    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pid: process.pid, echo: req.params } }) + '\\n');",
        "    return;",
        "  }",
        '  if (req.method === "sleep") {',
        "    const ms = Number(req.params?.ms ?? 100);",
        "    setTimeout(() => {",
        "      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { pid: process.pid, slept: ms } }) + '\\n');",
        "    }, ms);",
        "    return;",
        "  }",
        '  if (req.method === "hang") {',
        "    // Never respond to simulate stuck worker",
        "    return;",
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );

    // 1. Queue overflow rejects 17th concurrent request with 503
    expect(MAX_QUEUE_DEPTH).toBe(16);
    const overflowClient = new NeuralWorkerClient({
      scriptPath: mockWorkerScript,
      pythonBin: process.execPath,
      requestTimeoutMs: 5_000,
      startupTimeoutMs: 5_000,
      maxQueueDepth: MAX_QUEUE_DEPTH,
    });

    try {
      const queuedCalls = Array.from({ length: MAX_QUEUE_DEPTH }, () =>
        overflowClient.call<{ pid: number }>("sleep", { ms: 25 }),
      );
      await expect(overflowClient.call("echo", { test: "overflow" })).rejects.toMatchObject({
        statusCode: 503,
      });
      const completed = await Promise.all(queuedCalls);
      expect(completed).toHaveLength(MAX_QUEUE_DEPTH);
    } finally {
      await overflowClient.shutdown();
    }

    // 2. Timeout kills stuck worker with SIGKILL, cleans state, and respawns cleanly on next call
    const timeoutClient = new NeuralWorkerClient({
      scriptPath: mockWorkerScript,
      pythonBin: process.execPath,
      requestTimeoutMs: 220,
      startupTimeoutMs: 5_000,
      maxQueueDepth: MAX_QUEUE_DEPTH,
    });

    try {
      const firstRes = await timeoutClient.call<{ pid: number }>("echo", { n: 1 });
      const firstPid = firstRes.pid;
      expect(firstPid).toBeGreaterThan(0);

      await expect(timeoutClient.call("hang", {})).rejects.toMatchObject({
        statusCode: 504,
      });

      // Next request must respawn a new worker process with a different PID
      const recovered = await timeoutClient.call<{ pid: number }>("echo", { n: 2 });
      expect(recovered.pid).toBeGreaterThan(0);
      expect(recovered.pid).not.toBe(firstPid);

      // 3. Wall-clock deadline: enqueue + execution <= requestTimeoutMs (220ms)
      const firstSlow = timeoutClient.call<{ pid: number }>("sleep", { ms: 160 });
      const secondQueued = timeoutClient.call<{ pid: number }>("sleep", { ms: 120 });

      const firstSlowOut = await firstSlow;
      expect(firstSlowOut.pid).toBe(recovered.pid);
      await expect(secondQueued).rejects.toMatchObject({
        statusCode: 504,
      });
    } finally {
      await timeoutClient.shutdown();
    }

    // 4. Environment allowlist excludes API/contract secrets
    const safeEnv = buildNeuralWorkerEnv({
      PATH: process.env.PATH,
      DEPLOYER_PRIVATE_KEY: "0xdeadbeef",
      SESSION_SECRET: "super-secret",
      DATABASE_URL: "postgres://secret",
      GEMINI_API_KEY: "secret-key",
    });
    expect(safeEnv.DEPLOYER_PRIVATE_KEY).toBeUndefined();
    expect(safeEnv.SESSION_SECRET).toBeUndefined();
    expect(safeEnv.DATABASE_URL).toBeUndefined();
    expect(safeEnv.GEMINI_API_KEY).toBeUndefined();
  });
});
