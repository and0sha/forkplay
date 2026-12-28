import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { and, desc, eq, inArray, like } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { buildApp, isSensitiveRateLimitRequest, SENSITIVE_MUTATING_PATHS } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  closeDb,
  cloudSaves,
  db,
  ghostReplays,
  multiplayerRooms,
  playtimeSessions,
  projects,
  splitConfigs,
  splitRecipients,
  uploadedAssets,
  users,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import {
  hashRoomPassword,
  reapUnattachedPeers,
  verifyRoomPassword,
} from "../src/services/multiplayer-relay.js";
import {
  clearSandboxZipCache,
  extractZipEntriesSafeAsync,
  getCachedSandboxZipEntries,
} from "../src/services/sandbox-builds.js";
import { getStorageAdapter, S3R2StorageAdapter } from "../src/services/storage/adapter.js";
import { MalwareScanner } from "../src/services/storage/scanner.js";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function buildCustomZip(
  entries: Array<{
    name: string;
    data: Buffer;
    compressionMethod?: number;
    externalAttr?: number;
    deflate?: boolean;
  }>,
  preamble: Buffer = Buffer.alloc(0),
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = preamble.length;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const method = entry.compressionMethod ?? (entry.deflate ? 8 : 0);
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;

    const localHeader = Buffer.alloc(30 + nameBuf.length);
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
    nameBuf.copy(localHeader, 30);

    const cdEntry = Buffer.alloc(46 + nameBuf.length);
    cdEntry.writeUInt32LE(0x02014b50, 0);
    cdEntry.writeUInt16LE(0x031e, 4);
    cdEntry.writeUInt16LE(20, 6);
    cdEntry.writeUInt16LE(0, 8);
    cdEntry.writeUInt16LE(method, 10);
    cdEntry.writeUInt16LE(0, 12);
    cdEntry.writeUInt16LE(0, 14);
    cdEntry.writeUInt32LE(0, 16);
    cdEntry.writeUInt32LE(compressed.length, 20);
    cdEntry.writeUInt32LE(entry.data.length, 24);
    cdEntry.writeUInt16LE(nameBuf.length, 28);
    cdEntry.writeUInt16LE(0, 30);
    cdEntry.writeUInt16LE(0, 32);
    cdEntry.writeUInt16LE(0, 34);
    cdEntry.writeUInt16LE(0, 36);
    cdEntry.writeUInt32LE(entry.externalAttr ?? 0, 38);
    cdEntry.writeUInt32LE(offset, 42);
    nameBuf.copy(cdEntry, 46);

    localParts.push(localHeader, compressed);
    cdParts.push(cdEntry);
    offset += localHeader.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([preamble, ...localParts, cdBuf, eocd]);
}

function buildMultipart(params: {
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

function onceWsOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onOpen = () => {
      ws.off("error", onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      ws.off("open", onOpen);
      reject(err);
    };
    ws.once("open", onOpen);
    ws.once("error", onErr);
  });
}

function waitWsClose(ws: WebSocket, timeoutMs = 8000): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: "" });
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket close"));
    }, timeoutMs);
    ws.once("close", (code, reasonBuf) => {
      clearTimeout(timer);
      resolve({ code, reason: reasonBuf.toString("utf8") });
    });
  });
}

function nextWsMessage(ws: WebSocket, predicate?: (msg: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, 5000);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (!predicate || predicate(parsed)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(parsed);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("Wave 2 M2.4 Security Regression Suite", () => {
  let app: FastifyInstance;
  let baseWsUrl = "";
  const createdStorageKeys: string[] = [];
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdSessionTokens: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address() as AddressInfo;
    baseWsUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    const storage = getStorageAdapter();
    for (const key of createdStorageKeys) {
      await storage.deleteObject(key).catch(() => undefined);
    }
    if (createdSessionTokens.length > 0) {
      await db
        .delete(playtimeSessions)
        .where(inArray(playtimeSessions.sessionToken, createdSessionTokens));
    }
    await db.delete(cloudSaves).where(like(cloudSaves.slotKey, "m24_%"));
    await db.delete(ghostReplays).where(like(ghostReplays.boardKey, "m24_%"));
    if (createdProjectIds.length > 0) {
      await db.delete(uploadedAssets).where(inArray(uploadedAssets.projectId, createdProjectIds));
      await db
        .delete(splitRecipients)
        .where(inArray(splitRecipients.recipientProjectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    clearSandboxZipCache();
    await app.close();
    await closeDb();
  });

  it("HIGH-04: restricts desktop-scoped tokens to allowlisted endpoints and revokes tokens via tokenVersion on logout/revoke-all", async () => {
    const suffix = randomUUID().slice(0, 8);
    const [testUser] = await db
      .insert(users)
      .values({
        githubLogin: `m24-auth-${suffix}`,
        displayName: `M24 Auth ${suffix}`,
        reputationScore: 60,
      })
      .returning();
    createdUserIds.push(testUser!.id);

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: testUser!.githubLogin! },
    });
    expect(loginRes.statusCode).toBe(200);
    const sessionToken = loginRes.json().token as string;

    const dtRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(dtRes.statusCode).toBe(200);
    const desktopToken = dtRes.json().token as string;

    // Desktop token MUST be blocked (403) on non-allowlisted endpoints, including token refresh
    for (const req of [
      { method: "POST" as const, url: "/api/auth/desktop-token" },
      { method: "POST" as const, url: "/api/auth/logout" },
      { method: "POST" as const, url: "/api/auth/revoke-all" },
      { method: "GET" as const, url: "/api/projects" },
      { method: "GET" as const, url: "/api/projects/coral-drift/saves" },
      {
        method: "POST" as const,
        url: "/api/projects",
        payload: {
          slug: `blocked-${suffix}`,
          title: "Blocked",
          description: "Desktop token must not create projects",
          engine: "HTML5",
          language: "TS",
          buildFromScratch: true,
          githubOwner: "test",
          githubRepo: "test",
        },
      },
    ]) {
      const blockedRes = await app.inject({
        method: req.method,
        url: req.url,
        headers: { authorization: `Bearer ${desktopToken}` },
        payload: req.payload,
      });
      expect(blockedRes.statusCode).toBe(403);
      expect(blockedRes.json().error.code).toBe("FORBIDDEN");
    }

    // Desktop token IS allowed on /api/auth/me, /api/projects/:slug/native-*, /api/releases/:assetId/access, /api/telemetry/sessions/*
    const meRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.id).toBe(testUser!.id);

    const nativeRes = await app.inject({
      method: "GET",
      url: "/api/projects/eyes-of-a-squirrel/native-manifest",
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(nativeRes.statusCode).toBe(200);
    const assetId = nativeRes.json().releaseAsset.id as string;

    const releaseAccessRes = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(releaseAccessRes.statusCode).toBe(200);

    // POST /api/auth/logout increments tokenVersion and invalidates both session & desktop tokens
    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(logoutRes.statusCode).toBe(200);

    const [afterLogout] = await db
      .select({ tokenVersion: users.tokenVersion })
      .from(users)
      .where(eq(users.id, testUser!.id))
      .limit(1);
    expect(afterLogout?.tokenVersion).toBe(1);

    const staleMeSession = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${sessionToken}` },
    });
    expect(staleMeSession.statusCode).toBe(200);
    expect(staleMeSession.json().user).toBeNull();

    const staleMeDesktop = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${desktopToken}` },
    });
    expect(staleMeDesktop.statusCode).toBe(200);
    expect(staleMeDesktop.json().user).toBeNull();

    // Re-login gets tokenVersion = 1, then POST /api/auth/revoke-all bumps to 2
    const reLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: testUser!.githubLogin! },
    });
    const sessionToken2 = reLogin.json().token as string;
    const revokeRes = await app.inject({
      method: "POST",
      url: "/api/auth/revoke-all",
      headers: { authorization: `Bearer ${sessionToken2}` },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().revoked).toBe(true);

    const staleSaveRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/saves",
      headers: { authorization: `Bearer ${sessionToken2}` },
    });
    expect(staleSaveRes.statusCode).toBe(401);
  });

  it("HIGH-05 & HIGH-22: enforces WS auth timeout/protocol, revokes peerId on close/leave, reaps zombie peers, and hashes passwords async", async () => {
    const hash = await hashRoomPassword("ultra-secret");
    expect(await verifyRoomPassword("ultra-secret", hash)).toBe(true);
    expect(await verifyRoomPassword("wrong-secret", hash)).toBe(false);

    const noraLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "nora-reef" },
    });
    const noraToken = noraLogin.json().token as string;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/rooms",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        name: "M24 Relay Room",
        mode: "WS_RELAY",
        maxPlayers: 2,
        isPublic: true,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      room: { roomCode: string };
      peerId: string;
      joinToken: string;
    };
    const roomCode = created.room.roomCode;

    // 1. Subprotocol authentication ("forkplay-v1", "token.<joinToken>") succeeds
    const hostWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`, [
      "forkplay-v1",
      `token.${created.joinToken}`,
    ]);
    const hostStatePromise = nextWsMessage(hostWs, (m) => m.type === "ROOM_STATE");
    await onceWsOpen(hostWs);
    const hostState = await hostStatePromise;
    expect(hostState.peerId).toBe(created.peerId);

    // 2. Join second peer -> do NOT attach WS -> reapUnattachedPeers after 20s frees slot
    const joinZombie = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      payload: { peerDisplayName: "ZombiePeer" },
    });
    expect(joinZombie.statusCode).toBe(200);
    const zombieToken = joinZombie.json().joinToken as string;

    // Room is now full (2/2)
    const blockedJoin = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      payload: { peerDisplayName: "RealPlayer" },
    });
    expect(blockedJoin.statusCode).toBe(409);

    // Advance clock > 20s for unattached peer reaping
    const reaped = reapUnattachedPeers(Date.now() + 21_000);
    expect(reaped).toBeGreaterThanOrEqual(1);

    // Reaped zombie token MUST NOT connect (revoked)
    const zombieWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`);
    const zombieClosePromise = waitWsClose(zombieWs);
    await onceWsOpen(zombieWs);
    zombieWs.send(JSON.stringify({ type: "AUTH", token: zombieToken }));
    const zombieClosed = await zombieClosePromise;
    expect(zombieClosed.code).toBe(1008);

    // Real player can now join freed slot
    const joinReal = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      payload: { peerDisplayName: "RealPlayer" },
    });
    expect(joinReal.statusCode).toBe(200);
    const realToken = joinReal.json().joinToken as string;

    // 3. Connect real player via first-frame AUTH, then close -> peerId revoked on close
    const realWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`);
    const realInitPromise = nextWsMessage(realWs, (m) => m.type === "ROOM_STATE");
    await onceWsOpen(realWs);
    realWs.send(JSON.stringify({ type: "AUTH", token: realToken }));
    await realInitPromise;

    const realClosedP = waitWsClose(realWs);
    realWs.close();
    await realClosedP;

    // Reconnecting with the closed peer's joinToken MUST be rejected with 1008
    const reconnectWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`);
    const reconnectCloseP = waitWsClose(reconnectWs);
    await onceWsOpen(reconnectWs);
    reconnectWs.send(JSON.stringify({ type: "AUTH", token: realToken }));
    const reconnectClosed = await reconnectCloseP;
    expect(reconnectClosed.code).toBe(1008);

    // 4. Unauthenticated WS connection sending no AUTH within 5 seconds closes with 1008
    const silentWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`);
    const silentCloseP = waitWsClose(silentWs, 8000);
    await onceWsOpen(silentWs);
    const silentClosed = await silentCloseP;
    expect(silentClosed.code).toBe(1008);

    hostWs.close();
    await db
      .update(multiplayerRooms)
      .set({ status: "CLOSED" })
      .where(eq(multiplayerRooms.roomCode, roomCode));
  });

  it("HIGH-07: includes visual search, saves, ghosts, disputes, and check-local in SENSITIVE_MUTATING_PATHS", () => {
    expect(SENSITIVE_MUTATING_PATHS).toContain("/api/search/visual");
    expect(SENSITIVE_MUTATING_PATHS).toContain("/api/disputes");
    expect(SENSITIVE_MUTATING_PATHS).toContain("/api/provenance/check-local");

    expect(isSensitiveRateLimitRequest("POST", "/api/search/visual")).toBe(true);
    expect(isSensitiveRateLimitRequest("PUT", "/api/projects/coral-drift/saves/slot1")).toBe(true);
    expect(isSensitiveRateLimitRequest("POST", "/api/projects/coral-drift/ghosts")).toBe(true);
    expect(isSensitiveRateLimitRequest("POST", "/api/disputes")).toBe(true);
    expect(isSensitiveRateLimitRequest("POST", "/api/provenance/check-local")).toBe(true);
    expect(isSensitiveRateLimitRequest("GET", "/api/projects/coral-drift/saves")).toBe(false);
  });

  it("HIGH-19: creates PENDING uploaded_assets on presign, verifies size+scan on /complete, signs content-length & disposition in S3, and validates multipart mimeType", async () => {
    const noraLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "nora-reef" },
    });
    const noraToken = noraLogin.json().token as string;

    // 1. Presign creates PENDING asset; direct download is blocked until /complete
    const presignRes = await app.inject({
      method: "POST",
      url: "/api/uploads/presign",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        filename: "m24-presign.png",
        mimeType: "image/png",
        sizeBytes: VALID_1X1_PNG.length,
        purpose: "COVER_IMAGE",
        projectSlug: "coral-drift",
      },
    });
    expect(presignRes.statusCode).toBe(200);
    const { assetId, storageKey, publicUrl } = presignRes.json() as {
      assetId: string;
      storageKey: string;
      publicUrl: string;
    };
    expect(assetId).toBeTruthy();
    createdStorageKeys.push(storageKey);

    const [pendingRow] = await db
      .select()
      .from(uploadedAssets)
      .where(eq(uploadedAssets.id, assetId))
      .limit(1);
    expect(pendingRow?.scanStatus).toBe("PENDING");

    // Attempting to fetch before /complete MUST fail with 403
    const beforeCompleteFetch = await app.inject({ method: "GET", url: publicUrl });
    expect(beforeCompleteFetch.statusCode).toBe(403);

    // Simulate client writing clean PNG bytes directly to storageKey on disk
    const fullDiskPath = path.resolve(env.LOCAL_UPLOAD_DIR, storageKey);
    await mkdir(path.dirname(fullDiskPath), { recursive: true });
    await writeFile(fullDiskPath, VALID_1X1_PNG);

    const completeRes = await app.inject({
      method: "POST",
      url: `/api/uploads/presign/${assetId}/complete`,
      headers: { authorization: `Bearer ${noraToken}` },
    });
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json().asset.scanStatus).toBe("CLEAN");

    // Now fetch succeeds
    const afterCompleteFetch = await app.inject({ method: "GET", url: publicUrl });
    expect(afterCompleteFetch.statusCode).toBe(200);

    // 2. Presign + /complete rejects EICAR malware
    const eicarBytes = Buffer.from(
      "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*",
      "ascii",
    );
    const badPresign = await app.inject({
      method: "POST",
      url: "/api/uploads/presign",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        filename: "eicar-bundle.zip",
        mimeType: "application/zip",
        sizeBytes: eicarBytes.length,
        purpose: "BUILD_BINARY",
        projectSlug: "coral-drift",
      },
    });
    const badAssetId = badPresign.json().assetId as string;
    const badKey = badPresign.json().storageKey as string;
    createdStorageKeys.push(badKey);
    const badDiskPath = path.resolve(env.LOCAL_UPLOAD_DIR, badKey);
    await mkdir(path.dirname(badDiskPath), { recursive: true });
    await writeFile(badDiskPath, eicarBytes);

    const badComplete = await app.inject({
      method: "POST",
      url: `/api/uploads/presign/${badAssetId}/complete`,
      headers: { authorization: `Bearer ${noraToken}` },
    });
    expect(badComplete.statusCode).toBe(422);

    // 3. S3R2StorageAdapter signs content-length & Content-Disposition: attachment and rejects CRLF
    const s3 = new S3R2StorageAdapter({
      endpoint: "https://example.r2.cloudflarestorage.com",
      bucket: "forkplay-bucket",
      region: "auto",
      accessKeyId: "AKIATEST",
      secretAccessKey: "secret-key-123456",
    });
    const signedBuild = await s3.createPresignedUploadUrl({
      key: "build_binary/2026-12/test.zip",
      contentType: "application/zip",
      sizeBytes: 4096,
      purpose: "BUILD_BINARY",
    });
    const signedUrlObj = new URL(signedBuild.uploadUrl);
    const signedHeaders = signedUrlObj.searchParams.get("X-Amz-SignedHeaders") ?? "";
    expect(signedHeaders).toContain("content-length");
    expect(signedHeaders).toContain("content-disposition");
    expect(signedBuild.headers["Content-Length"]).toBe("4096");
    expect(signedBuild.headers["Content-Disposition"]).toBe("attachment");

    await expect(
      s3.createPresignedUploadUrl({
        key: "cover_image/2026-12/test.png",
        contentType: "image/png\r\nX-Injected: 1",
        sizeBytes: 128,
      }),
    ).rejects.toThrow();

    // 4. Multipart fields.mimeType rejects CRLF injection
    const boundary = "----M24Boundary";
    const badMultipart = buildMultipart({
      boundary,
      fields: {
        purpose: "COVER_IMAGE",
        mimeType: "image/png\r\nX-Evil: 1",
      },
      file: {
        fieldName: "file",
        filename: "pic.png",
        mimeType: "image/png",
        data: VALID_1X1_PNG,
      },
    });
    const badMimeRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: {
        authorization: `Bearer ${noraToken}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload: badMultipart,
    });
    expect(badMimeRes.statusCode).toBe(400);
  });

  it("HIGH-20: rejects ZIP preambles, unsupported compression, symlinks, SVG XSS variants, and fails closed on ClamAV/VT", async () => {
    const scanner = new MalwareScanner();

    // 1. Polyglot ZIP with preamble bytes hidden behind .dat filename
    const preambleZip = buildCustomZip(
      [{ name: "index.html", data: Buffer.from("<html></html>", "utf8") }],
      Buffer.from("GIF89aPREAMBLE"),
    );
    const preambleRes = await scanner.scan({
      bytes: preambleZip,
      filename: "bundle.dat",
      mimeType: "application/octet-stream",
      purpose: "SANDBOX_BUNDLE",
    });
    expect(preambleRes.status).toBe("INFECTED");
    expect(preambleRes.reasons.join(" ")).toMatch(/preamble/i);

    // 2. Unsupported compression method (12 = BZIP2)
    const bzip2Zip = buildCustomZip([
      { name: "payload.txt", data: Buffer.from("hello"), compressionMethod: 12 },
    ]);
    const bzip2Res = await scanner.scan({
      bytes: bzip2Zip,
      filename: "bzip2.zip",
      mimeType: "application/zip",
      purpose: "SANDBOX_BUNDLE",
    });
    expect(bzip2Res.status).toBe("INFECTED");
    expect(bzip2Res.reasons.join(" ")).toMatch(/compression method/i);

    // 3. POSIX symlink entry (S_IFLNK = 0o120000 << 16)
    const symlinkZip = buildCustomZip([
      {
        name: "secret-link",
        data: Buffer.from("/etc/passwd"),
        externalAttr: (0o120777 << 16) >>> 0,
      },
    ]);
    const symlinkRes = await scanner.scan({
      bytes: symlinkZip,
      filename: "sym.zip",
      mimeType: "application/zip",
      purpose: "SOURCE_ARCHIVE",
    });
    expect(symlinkRes.status).toBe("INFECTED");
    expect(symlinkRes.reasons.join(" ")).toMatch(/symlink/i);

    // 4. SVG bypass payloads: <!ENTITY>, namespace prefix, <use>, <animate>, zero-padded entity, data:image/svg+xml
    const svgPayloads = [
      '<svg xmlns="http://www.w3.org/2000/svg"><!ENTITY x "1"></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><!DOCTYPE svg><rect/></svg>',
      '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="href" to="javascript:alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#000000106;avascript:alert(1)"><rect/></a></svg>',
    ];
    for (const svg of svgPayloads) {
      const res = await scanner.scan({
        bytes: Buffer.from(svg, "utf8"),
        filename: "bad.svg",
        mimeType: "image/svg+xml",
        purpose: "COVER_IMAGE",
      });
      expect(res.status).toBe("INFECTED");
    }

    // 5. ClamAV unreachable -> fail-closed FAILED
    const clamFail = await scanner.scan({
      bytes: VALID_1X1_PNG,
      filename: "clean.png",
      mimeType: "image/png",
      purpose: "COVER_IMAGE",
      clamavHost: "127.0.0.1",
      clamavPort: 1,
    });
    expect(clamFail.status).toBe("FAILED");

    // 6. VirusTotal fetch error -> fail-closed FAILED
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("VirusTotal network down"));
    try {
      const vtFail = await scanner.scan({
        bytes: VALID_1X1_PNG,
        filename: "clean.png",
        mimeType: "image/png",
        purpose: "COVER_IMAGE",
        virusTotalApiKey: "vt-test-key",
      });
      expect(vtFail.status).toBe("FAILED");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("HIGH-21: disables trustProxy by default, HMAC-hashes IP, enforces heartbeat owner/reputation/1-session/PUBLIC checks", async () => {
    const suffix = randomUUID().slice(0, 8);
    const [lowRepUser] = await db
      .insert(users)
      .values({
        githubLogin: `m24-lowrep-${suffix}`,
        displayName: "Low Rep Player",
        reputationScore: 10,
      })
      .returning();
    createdUserIds.push(lowRepUser!.id);

    const lowRepLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: lowRepUser!.githubLogin! },
    });
    const lowRepToken = lowRepLogin.json().token as string;

    const bobLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "sol-whale" },
    });
    const bobToken = bobLogin.json().token as string;

    // 1. Non-PUBLIC project blocked from telemetry
    const parasiteStart = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/start",
      headers: { authorization: `Bearer ${lowRepToken}` },
      payload: { projectSlug: "coral-reef-rip" },
    });
    expect(parasiteStart.statusCode).toBe(403);

    // 2. Spoofed x-forwarded-for must NOT alter ipHash when TRUST_PROXY is unset (default false)
    const start1 = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/start",
      headers: {
        authorization: `Bearer ${lowRepToken}`,
        "x-forwarded-for": "1.2.3.4",
      },
      payload: { projectSlug: "coral-drift" },
    });
    expect(start1.statusCode).toBe(201);
    const token1 = start1.json().sessionToken as string;
    createdSessionTokens.push(token1);

    const [sessionRow] = await db
      .select()
      .from(playtimeSessions)
      .where(eq(playtimeSessions.sessionToken, token1))
      .limit(1);
    const expectedHmacIp = createHmac("sha256", env.SESSION_SECRET)
      .update("127.0.0.1")
      .digest("hex");
    const rawShaIp = createHash("sha256").update("1.2.3.4").digest("hex");
    expect(sessionRow?.ipHash).toBe(expectedHmacIp);
    expect(sessionRow?.ipHash).not.toBe(rawShaIp);

    // 3. Anonymous or mismatched caller heartbeat MUST fail with 403
    const anonHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      payload: { sessionToken: token1 },
    });
    expect(anonHb.statusCode).toBe(403);

    const bobHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${bobToken}` },
      payload: { sessionToken: token1 },
    });
    expect(bobHb.statusCode).toBe(403);

    // 4. Low-reputation user's own heartbeat uses session.userId's reputation (10 -> LOW_REPUTATION)
    await db
      .update(playtimeSessions)
      .set({ lastHeartbeatAt: new Date(Date.now() - 30_000) })
      .where(eq(playtimeSessions.sessionToken, token1));

    const ownHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${lowRepToken}` },
      payload: { sessionToken: token1 },
    });
    expect(ownHb.statusCode).toBe(200);
    expect(ownHb.json().flags).toContain("LOW_REPUTATION");

    // 5. Starting a second session supersedes the first (max 1 active session per userId+projectId)
    const start2 = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/start",
      headers: { authorization: `Bearer ${lowRepToken}` },
      payload: { projectSlug: "coral-drift" },
    });
    expect(start2.statusCode).toBe(201);
    const token2 = start2.json().sessionToken as string;
    createdSessionTokens.push(token2);

    const supersededHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${lowRepToken}` },
      payload: { sessionToken: token1 },
    });
    expect(supersededHb.statusCode).toBe(409);
  });

  it("HIGH-23: enforces 2MB global bodyLimit, rawBody only on webhooks, async sandbox ZIP cache, and cloud save/ghost quotas", async () => {
    const noraLogin = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "nora-reef" },
    });
    const noraToken = noraLogin.json().token as string;
    const noraId = noraLogin.json().user.id as string;

    // 1. > 2MB JSON payload on normal route returns 413
    const bigPayloadRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        slug: `big-${randomUUID().slice(0, 8)}`,
        title: "Too Big",
        description: "a".repeat(2_200_000),
        engine: "HTML5",
        language: "TS",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: "big",
      },
    });
    expect(bigPayloadRes.statusCode).toBe(413);

    // 1b. POST /api/uploads/direct retains high bodyLimit (> 2MB payload accepted)
    const bigCleanZip = buildCustomZip([
      { name: "assets/large.txt", data: Buffer.alloc(1_800_000, 65) },
    ]);
    const bigUploadB64 = bigCleanZip.toString("base64");
    expect(bigUploadB64.length).toBeGreaterThan(2 * 1024 * 1024);
    const bigUploadRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        filename: "m24-large-bundle.zip",
        mimeType: "application/zip",
        dataBase64: bigUploadB64,
        purpose: "SANDBOX_BUNDLE",
        projectSlug: "coral-drift",
      },
    });
    expect(bigUploadRes.statusCode).toBe(201);
    createdStorageKeys.push(bigUploadRes.json().asset.storageKey as string);

    // 2. Async sandbox ZIP extraction + LRU cache hit
    const zipBuf = buildCustomZip([
      { name: "index.html", data: Buffer.from("<html><body>cached</body></html>"), deflate: true },
    ]);
    await expect(
      extractZipEntriesSafeAsync(
        buildCustomZip([{ name: "a.txt", data: Buffer.from("x") }], Buffer.from("PRE")),
      ),
    ).rejects.toThrow(/preamble/i);

    const extracted = await extractZipEntriesSafeAsync(zipBuf);
    expect(extracted.get("index.html")?.toString("utf8")).toContain("cached");

    const cacheKey = `m24-cache-test-${randomUUID()}.zip`;
    createdStorageKeys.push(cacheKey);
    const cacheFilePath = path.resolve(env.LOCAL_UPLOAD_DIR, cacheKey);
    await mkdir(path.dirname(cacheFilePath), { recursive: true });
    await writeFile(cacheFilePath, zipBuf);

    const now = new Date();
    const firstRead = await getCachedSandboxZipEntries({
      projectId: "00000000-0000-0000-0000-000000000123",
      updatedAt: now,
      bundleStorageKey: cacheKey,
    });
    expect(firstRead?.get("index.html")?.toString("utf8")).toContain("cached");
    // Delete underlying file -> second read MUST hit LRU cache
    await rm(cacheFilePath, { force: true });
    const cachedRead = await getCachedSandboxZipEntries({
      projectId: "00000000-0000-0000-0000-000000000123",
      updatedAt: now,
      bundleStorageKey: cacheKey,
    });
    expect(cachedRead?.get("index.html")?.toString("utf8")).toContain("cached");

    // 3. Cloud save slot quota (max 16 slots per userId+projectId) & 5MB total bytes quota
    const quotaProjSlug = `m24-quota-${randomUUID().slice(0, 8)}`;
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${noraToken}` },
      payload: {
        slug: quotaProjSlug,
        title: "Quota Test Game",
        description: "Testing cloud save and ghost quotas",
        engine: "HTML5",
        language: "TS",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: quotaProjSlug,
      },
    });
    expect(createProj.statusCode).toBe(201);
    const quotaProjId = createProj.json().project.id as string;
    createdProjectIds.push(quotaProjId);
    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC" })
      .where(eq(projects.id, quotaProjId));

    // Create 11 large saves (500KB each -> 5.5MB exceeds 5MB on the 11th!)
    const bigStateChunk = "x".repeat(480_000);
    for (let i = 0; i < 10; i += 1) {
      const res = await app.inject({
        method: "PUT",
        url: `/api/projects/${quotaProjSlug}/saves/m24_big_${i}`,
        headers: { authorization: `Bearer ${noraToken}` },
        payload: { state: { chunk: bigStateChunk } },
      });
      expect(res.statusCode).toBe(200);
    }
    const overBytesRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${quotaProjSlug}/saves/m24_big_10`,
      headers: { authorization: `Bearer ${noraToken}` },
      payload: { state: { chunk: bigStateChunk } },
    });
    expect(overBytesRes.statusCode).toBe(429);

    // Fill remaining 6 slots with tiny saves (total 16 slots), then 17th fails with 429
    for (let i = 10; i < 16; i += 1) {
      const res = await app.inject({
        method: "PUT",
        url: `/api/projects/${quotaProjSlug}/saves/m24_small_${i}`,
        headers: { authorization: `Bearer ${noraToken}` },
        payload: { state: { ok: i } },
      });
      expect(res.statusCode).toBe(200);
    }
    const overSlotsRes = await app.inject({
      method: "PUT",
      url: `/api/projects/${quotaProjSlug}/saves/m24_small_16`,
      headers: { authorization: `Bearer ${noraToken}` },
      payload: { state: { ok: 16 } },
    });
    expect(overSlotsRes.statusCode).toBe(429);

    // 4. Ghost replay quota: max 20 per (userId, projectId, boardKey) keeping top 20 scores
    const boardKey = `m24_board_${randomUUID().slice(0, 6)}`;
    for (let s = 1; s <= 23; s += 1) {
      const ghostRes = await app.inject({
        method: "POST",
        url: `/api/projects/${quotaProjSlug}/ghosts`,
        headers: { authorization: `Bearer ${noraToken}` },
        payload: {
          boardKey,
          title: `Run ${s}`,
          durationMs: 1000,
          score: s * 10,
          tickRateHz: 30,
          frames: [{ tMs: 0, x: 0, y: 0 }],
        },
      });
      expect(ghostRes.statusCode).toBe(201);
    }

    const keptGhosts = await db
      .select({ score: ghostReplays.score })
      .from(ghostReplays)
      .where(
        and(
          eq(ghostReplays.userId, noraId),
          eq(ghostReplays.projectId, quotaProjId),
          eq(ghostReplays.boardKey, boardKey),
        ),
      )
      .orderBy(desc(ghostReplays.score));
    expect(keptGhosts).toHaveLength(20);
    expect(keptGhosts[0]?.score).toBe(230);
    expect(keptGhosts[19]?.score).toBe(40);
  });
});
