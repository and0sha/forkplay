import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { eq, inArray, like, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  closeDb,
  cloudSaves,
  db,
  forkEdges,
  ghostReplays,
  multiplayerRooms,
  projects,
  splitConfigs,
  splitRecipients,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { reconcileExpiredRooms } from "../src/services/multiplayer-relay.js";
import { injectForkPlayBridge } from "../src/services/sandbox-builds.js";

function onceWsOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      ws.off("open", onOpen);
      ws.off("error", onError);
    };
    ws.on("open", onOpen);
    ws.on("error", onError);
  });
}

function nextWsMessage(ws: WebSocket, predicate?: (msg: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for WebSocket message"));
    }, 5000);

    const onMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (!predicate || predicate(parsed)) {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve(parsed);
        }
      } catch {
        // Ignore malformed packets while waiting
      }
    };
    ws.on("message", onMsg);
  });
}

function expectWsUpgradeRejected(
  url: string,
  headers?: Record<string, string>,
  protocols?: string[],
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, headers ? { headers } : undefined);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Timed out waiting for unexpected-response"));
    }, 5000);

    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      res.resume();
      ws.terminate();
      resolve(res.statusCode ?? 0);
    });
    ws.on("open", () => {
      clearTimeout(timer);
      ws.terminate();
      reject(new Error("Expected WebSocket upgrade rejection, but connection opened"));
    });
    ws.on("error", () => {
      // Handled by unexpected-response when HTTP rejection occurs
    });
  });
}

function expectWsClosedWithCode(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1000, reason: "" });
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WebSocket close"));
    }, 5000);
    ws.once("close", (code, reasonBuf) => {
      clearTimeout(timer);
      resolve({ code, reason: reasonBuf.toString("utf8") });
    });
  });
}

describe("Milestone 2 — Game SDK v2.0 (Cloud Saves, Ghost Replays & WebRTC/WS Relay)", () => {
  let app: FastifyInstance;
  let baseWsUrl = "";

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address() as AddressInfo;
    baseWsUrl = `ws://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await db.delete(cloudSaves).where(like(cloudSaves.slotKey, "mig_%"));
    await db.delete(ghostReplays).where(like(ghostReplays.boardKey, "ghost_%"));
    const testProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(like(projects.slug, "unver-fork-%"));
    const projIds = testProjects.map((p) => p.id);
    if (projIds.length > 0) {
      await db
        .delete(forkEdges)
        .where(
          or(
            inArray(forkEdges.parentProjectId, projIds),
            inArray(forkEdges.childProjectId, projIds),
          ),
        );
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
      user: { id: string; displayName: string; githubLogin: string | null };
    };
  }

  it("supports cloud saves CRUD, 200 { save: null } on missing slot, slotKey validation, 512KB cap, and optimistic concurrency 409", async () => {
    const nora = await devLogin("nora-reef");
    const uniqueSlot = `slot_${randomUUID().slice(0, 8)}`;

    // Missing slot returns 200 { save: null } (never 404)
    const missingRes = await app.inject({
      method: "GET",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
    });
    expect(missingRes.statusCode).toBe(200);
    expect(missingRes.json()).toEqual({ save: null });

    // Invalid slotKey rejected with 400
    const badSlotRes = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/bad.slot!`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: { state: { hp: 10 } },
    });
    expect(badSlotRes.statusCode).toBe(400);

    // Pre-DB 512 KB byte-length guard
    const oversizedRes = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: { state: { blob: "x".repeat(530_000) } },
    });
    expect(oversizedRes.statusCode).toBe(400);

    // Create revision 1
    const put1 = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        state: { pearls: 12, depth: 42 },
        schemaVersion: 1,
        playtimeSeconds: 120,
      },
    });
    expect(put1.statusCode).toBe(200);
    expect(put1.json().created).toBe(true);
    expect(put1.json().save.revision).toBe(1);
    expect(put1.json().save.stateJson).toEqual({ pearls: 12, depth: 42 });

    // Update with expectedRevision = 1 -> revision 2
    const put2 = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        state: { pearls: 20, depth: 60 },
        expectedRevision: 1,
        playtimeSeconds: 180,
      },
    });
    expect(put2.statusCode).toBe(200);
    expect(put2.json().save.revision).toBe(2);

    // Stale expectedRevision = 1 -> 409 CONFLICT
    const conflict = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        state: { pearls: 99 },
        expectedRevision: 1,
      },
    });
    expect(conflict.statusCode).toBe(409);

    // Delete cleans up slot
    const delRes = await app.inject({
      method: "DELETE",
      url: `/api/projects/coral-drift/saves/${uniqueSlot}`,
      headers: { authorization: `Bearer ${nora.token}` },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
  });

  it("discovers migratable ancestor saves, applies saveMigration transforms, and enforces strict lineage/status guards", async () => {
    const sol = await devLogin("sol-whale");
    const slot = `mig_${randomUUID().slice(0, 8)}`;

    // Save progress in ancestor coral-drift
    const saveAncestor = await app.inject({
      method: "PUT",
      url: `/api/projects/coral-drift/saves/${slot}`,
      headers: { authorization: `Bearer ${sol.token}` },
      payload: {
        state: { legacyPearls: 77, unlockedZone: "lagoon" },
        schemaVersion: 1,
        playtimeSeconds: 300,
      },
    });
    expect(saveAncestor.statusCode).toBe(200);
    const parentSaveId = saveAncestor.json().save.id as string;

    // Set saveMigration config on fork whale-slam temporarily for test
    const [whaleRow] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "whale-slam"))
      .limit(1);
    const originalManifest = whaleRow!.forkplayJson;

    await db
      .update(projects)
      .set({
        forkplayJson: {
          ...(originalManifest ?? {
            schemaVersion: "1.0",
            slug: "whale-slam",
            title: "Whale Slam",
            engine: "Canvas",
            language: "TypeScript",
            buildFromScratch: false,
            license: "ForkPlay-RS-1.0",
            minUpstreamBps: 1500,
            agentContext: {
              entrypoint: "src/index.ts",
              buildCommand: "pnpm build",
              testCommand: "pnpm test",
              architectureNotes: "Test",
              moddingHooks: [],
            },
          }),
          saveMigration: {
            versionFrom: 1,
            versionTo: 2,
            fieldRenames: { legacyPearls: "slamEnergy" },
            fieldDefaults: { whaleMode: "turbo" },
          },
        },
      })
      .where(eq(projects.id, whaleRow!.id));

    try {
      // GET /saves on whale-slam discovers coral-drift save in migratableParentSaves
      const listRes = await app.inject({
        method: "GET",
        url: "/api/projects/whale-slam/saves",
        headers: { authorization: `Bearer ${sol.token}` },
      });
      expect(listRes.statusCode).toBe(200);
      const migratable = listRes.json().migratableParentSaves as Array<{
        saveId: string;
        sourceProjectSlug: string;
        slotKey: string;
      }>;
      expect(
        migratable.some((m) => m.saveId === parentSaveId && m.sourceProjectSlug === "coral-drift"),
      ).toBe(true);

      // Migrate into whale-slam
      const migrateRes = await app.inject({
        method: "POST",
        url: "/api/projects/whale-slam/saves/migrate",
        headers: { authorization: `Bearer ${sol.token}` },
        payload: {
          sourceProjectSlug: "coral-drift",
          sourceSlotKey: slot,
        },
      });
      expect(migrateRes.statusCode).toBe(201);
      expect(migrateRes.json().appliedMigration).toBe(true);
      expect(migrateRes.json().save.schemaVersion).toBe(2);
      expect(migrateRes.json().save.migratedFromSaveId).toBe(parentSaveId);
      expect(migrateRes.json().save.stateJson).toEqual({
        slamEnergy: 77,
        unlockedZone: "lagoon",
        whaleMode: "turbo",
      });

      // Parent save remains untouched
      const parentCheck = await app.inject({
        method: "GET",
        url: `/api/projects/coral-drift/saves/${slot}`,
        headers: { authorization: `Bearer ${sol.token}` },
      });
      expect(parentCheck.json().save.stateJson).toEqual({
        legacyPearls: 77,
        unlockedZone: "lagoon",
      });

      // Unrelated project migration MUST fail with 403
      const unrelatedRes = await app.inject({
        method: "POST",
        url: "/api/projects/eyes-of-a-squirrel/saves/migrate",
        headers: { authorization: `Bearer ${sol.token}` },
        payload: {
          sourceProjectSlug: "coral-drift",
          sourceSlotKey: slot,
        },
      });
      expect(unrelatedRes.statusCode).toBe(403);

      // SUSPECTED_PARASITE source/target MUST fail with 403
      const parasiteRes = await app.inject({
        method: "POST",
        url: "/api/projects/coral-reef-rip/saves/migrate",
        headers: { authorization: `Bearer ${sol.token}` },
        payload: {
          sourceProjectSlug: "coral-drift",
          sourceSlotKey: slot,
        },
      });
      expect(parasiteRes.statusCode).toBe(403);

      // Unverified fork edge MUST fail migration with 403
      const nora = await devLogin("nora-reef");
      const unverifiedSlug = `unver-fork-${randomUUID().slice(0, 8)}`;
      const createForkProj = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${nora.token}` },
        payload: {
          slug: unverifiedSlug,
          title: "Unverified Fork",
          description: "Testing unverified fork edge save migration block.",
          engine: "HTML5",
          language: "TypeScript",
          buildFromScratch: false,
          githubOwner: "nora-reef",
          githubRepo: unverifiedSlug,
        },
      });
      expect(createForkProj.statusCode).toBe(201);
      const unverId = createForkProj.json().project.id as string;
      const [coralProj] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.slug, "coral-drift"))
        .limit(1);

      await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, unverId));
      await db.insert(forkEdges).values({
        parentProjectId: coralProj!.id,
        childProjectId: unverId,
        forkType: "MOD",
        verifiedLineage: false,
        badge: "NONE",
        upstreamBps: 1500,
      });

      const unverifiedMig = await app.inject({
        method: "POST",
        url: `/api/projects/${unverifiedSlug}/saves/migrate`,
        headers: { authorization: `Bearer ${sol.token}` },
        payload: {
          sourceProjectSlug: "coral-drift",
          sourceSlotKey: slot,
        },
      });
      expect(unverifiedMig.statusCode).toBe(403);
    } finally {
      await db
        .update(projects)
        .set({ forkplayJson: originalManifest })
        .where(eq(projects.id, whaleRow!.id));
    }
  });

  it("supports ghost replays with lineage inheritance and excludes FROZEN/BANNED/SUSPECTED_PARASITE/DRAFT projects", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");
    const boardKey = `ghost_${randomUUID().slice(0, 8)}`;

    // Record ghost in parent coral-drift
    const parentGhost = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/ghosts",
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        boardKey,
        title: "Reef Speedrun",
        durationMs: 14500,
        score: 980,
        tickRateHz: 30,
        frames: [
          { tMs: 0, x: 0.2, y: 0.5 },
          { tMs: 500, x: 0.6, y: 0.4 },
        ],
      },
    });
    expect(parentGhost.statusCode).toBe(201);
    expect(parentGhost.json().ghost.framesSha256).toHaveLength(64);

    // Record ghost in fork whale-slam
    const forkGhost = await app.inject({
      method: "POST",
      url: "/api/projects/whale-slam/ghosts",
      headers: { authorization: `Bearer ${sol.token}` },
      payload: {
        boardKey,
        title: "Whale Dash",
        durationMs: 12000,
        score: 1240,
        tickRateHz: 30,
        frames: [{ tMs: 0, x: 0.1, y: 0.7 }],
      },
    });
    expect(forkGhost.statusCode).toBe(201);

    // scope=lineage on whale-slam includes both coral-drift and whale-slam ghosts
    const lineageRes = await app.inject({
      method: "GET",
      url: `/api/projects/whale-slam/ghosts?boardKey=${boardKey}&scope=lineage`,
    });
    expect(lineageRes.statusCode).toBe(200);
    const lineageGhosts = lineageRes.json().ghosts as Array<{
      projectSlug: string;
      score: number;
      scope: string;
    }>;
    expect(lineageGhosts.map((g) => g.projectSlug)).toEqual(["whale-slam", "coral-drift"]);
    expect(lineageGhosts[0]?.scope).toBe("LOCAL");
    expect(lineageGhosts[1]?.scope).toBe("INHERITED");

    // scope=local on whale-slam returns only whale-slam ghosts
    const localRes = await app.inject({
      method: "GET",
      url: `/api/projects/whale-slam/ghosts?boardKey=${boardKey}&scope=local`,
    });
    expect(localRes.statusCode).toBe(200);
    expect(localRes.json().ghosts).toHaveLength(1);

    // SUSPECTED_PARASITE project is blocked (403)
    const parasiteGhostGet = await app.inject({
      method: "GET",
      url: `/api/projects/coral-reef-rip/ghosts?boardKey=${boardKey}&scope=lineage`,
    });
    expect(parasiteGhostGet.statusCode).toBe(403);
  });

  it("manages multiplayer rooms, password/capacity checks, leave auth, room caps, expiry reconciliation, and WebRTC/WS signaling relay", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");

    // Create room on coral-drift
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/rooms",
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        name: "Reef Co-op Room",
        mode: "HYBRID",
        maxPlayers: 2,
        isPublic: true,
        allowForks: true,
        password: "secret",
        peerDisplayName: "NoraHost",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json() as {
      room: { roomCode: string; hasPassword: boolean; passwordHash?: unknown };
      peerId: string;
      joinToken: string;
      wsUrl: string;
      iceServers: Array<{ urls: string | string[] }>;
    };
    const roomCode = created.room.roomCode;
    expect(created.room.hasPassword).toBe(true);
    expect(created.room.passwordHash).toBeUndefined();
    expect(created.wsUrl).toMatch(/^wss?:\/\/.+\/api\/ws\/rooms\/[A-Z2-9]+$/);
    expect(created.iceServers.length).toBeGreaterThanOrEqual(1);

    // Fork whale-slam sees parent's allowForks room
    const listForkRooms = await app.inject({
      method: "GET",
      url: "/api/projects/whale-slam/rooms?includeForks=true",
    });
    expect(listForkRooms.statusCode).toBe(200);
    const listedRooms = listForkRooms.json().rooms as Array<{ roomCode: string }>;
    expect(listedRooms.some((r) => r.roomCode === roomCode)).toBe(true);

    // Wrong password rejected (403)
    const badPwd = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      headers: { authorization: `Bearer ${sol.token}` },
      payload: { password: "wrong", peerDisplayName: "SolPeer" },
    });
    expect(badPwd.statusCode).toBe(403);

    // Correct password joins room
    const joinRes = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      headers: { authorization: `Bearer ${sol.token}` },
      payload: { password: "secret", peerDisplayName: "SolPeer" },
    });
    expect(joinRes.statusCode).toBe(200);
    const joined = joinRes.json() as { peerId: string; joinToken: string };

    // 3rd player rejected due to maxPlayers = 2 (409)
    const fullRes = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/join`,
      payload: { password: "secret", peerDisplayName: "ThirdPlayer" },
    });
    expect(fullRes.statusCode).toBe(409);

    // CSWSH check: untrusted Origin and null Origin rejected with 403
    const evilOriginStatus = await expectWsUpgradeRejected(
      `${baseWsUrl}/api/ws/rooms/${roomCode}`,
      {
        origin: "https://evil.example",
      },
    );
    expect(evilOriginStatus).toBe(403);

    const nullOriginStatus = await expectWsUpgradeRejected(
      `${baseWsUrl}/api/ws/rooms/${roomCode}`,
      {
        origin: "null",
      },
    );
    expect(nullOriginStatus).toBe(403);

    // Query-string ?token= authentication is disabled and rejected with 401
    const queryTokenStatus = await expectWsUpgradeRejected(
      `${baseWsUrl}/api/ws/rooms/${roomCode}?token=${encodeURIComponent(created.joinToken)}`,
      { origin: env.CORS_ORIGIN.split(",")[0]?.trim() || "http://localhost:3000" },
    );
    expect(queryTokenStatus).toBe(401);

    // Bad subprotocol token rejected with 401
    const badProtoTokenStatus = await expectWsUpgradeRejected(
      `${baseWsUrl}/api/ws/rooms/${roomCode}`,
      { origin: env.CORS_ORIGIN.split(",")[0]?.trim() || "http://localhost:3000" },
      ["forkplay-v1", "token.invalid.token"],
    );
    expect(badProtoTokenStatus).toBe(401);

    // Non-AUTH first frame closes socket with 1008 before ROOM_STATE
    const unauthWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`, {
      origin: "http://localhost:3000",
    });
    const unauthClosePromise = expectWsClosedWithCode(unauthWs);
    await onceWsOpen(unauthWs);
    unauthWs.send(JSON.stringify({ type: "GAME_EVENT", payload: { hello: 1 } }));
    const unauthClosed = await unauthClosePromise;
    expect(unauthClosed.code).toBe(1008);

    // Connect Host (with allowed Origin + first-frame AUTH) & Peer 2 (first-frame AUTH)
    const hostWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`, {
      origin: "http://localhost:3000",
    });
    const hostInitPromise = nextWsMessage(hostWs, (m) => m.type === "ROOM_STATE");
    await onceWsOpen(hostWs);
    hostWs.send(JSON.stringify({ type: "AUTH", token: created.joinToken }));
    const hostInit = await hostInitPromise;
    expect(hostInit.peerId).toBe(created.peerId);

    const peerJoinedPromise = nextWsMessage(hostWs, (m) => m.type === "PEER_JOINED");
    const peerWs = new WebSocket(`${baseWsUrl}/api/ws/rooms/${roomCode}`);
    const peerInitPromise = nextWsMessage(peerWs, (m) => m.type === "ROOM_STATE");
    await onceWsOpen(peerWs);
    peerWs.send(JSON.stringify({ type: "AUTH", token: joined.joinToken }));
    await peerInitPromise;
    const peerJoinedEvt = await peerJoinedPromise;
    expect((peerJoinedEvt.peer as { peerId: string }).peerId).toBe(joined.peerId);

    // Host sends RTC_OFFER with a spoofed fromPeerId -> server MUST stamp authoritative fromPeerId
    const offerPromise = nextWsMessage(peerWs, (m) => m.type === "RTC_OFFER");
    hostWs.send(
      JSON.stringify({
        type: "RTC_OFFER",
        targetPeerId: joined.peerId,
        fromPeerId: "spoofed_peer",
        payload: { type: "offer", sdp: "v=0..." },
      }),
    );
    const relayedOffer = await offerPromise;
    expect(relayedOffer.fromPeerId).toBe(created.peerId);
    expect(relayedOffer.payload).toEqual({ type: "offer", sdp: "v=0..." });

    // Peer 2 broadcasts STATE_SYNC -> Host receives with authoritative fromPeerId
    const syncPromise = nextWsMessage(hostWs, (m) => m.type === "STATE_SYNC");
    peerWs.send(
      JSON.stringify({
        type: "STATE_SYNC",
        payload: { x: 42, y: 18 },
      }),
    );
    const relayedSync = await syncPromise;
    expect(relayedSync.fromPeerId).toBe(joined.peerId);
    expect(relayedSync.payload).toEqual({ x: 42, y: 18 });

    // Oversized > 32 KB frame closes with 1008
    const closePromise = expectWsClosedWithCode(peerWs);
    peerWs.send(JSON.stringify({ type: "GAME_EVENT", payload: "a".repeat(33 * 1024) }));
    const closedInfo = await closePromise;
    expect(closedInfo.code).toBe(1008);

    // Rate limit > 64 msg/sec closes host socket with 1008
    const hostClosePromise = expectWsClosedWithCode(hostWs);
    for (let i = 0; i < 66; i += 1) {
      if (hostWs.readyState === WebSocket.OPEN) {
        hostWs.send(JSON.stringify({ type: "GAME_EVENT", payload: { tick: i } }));
      }
    }
    const hostClosedInfo = await hostClosePromise;
    expect(hostClosedInfo.code).toBe(1008);

    // Leave without token/auth fails (401), leave with host auth succeeds and closes room
    const unauthLeave = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/leave`,
      payload: {},
    });
    expect(unauthLeave.statusCode).toBe(401);

    const authLeave = await app.inject({
      method: "POST",
      url: `/api/rooms/${roomCode}/leave`,
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {},
    });
    expect(authLeave.statusCode).toBe(200);
    expect(authLeave.json().roomClosed).toBe(true);

    // Expired room reconciliation closes expired OPEN rooms in DB
    const expiredCode = `EXP${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const [coralRow] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    await db.insert(multiplayerRooms).values({
      roomCode: expiredCode,
      projectId: coralRow!.id,
      hostPeerId: "peer_expired",
      name: "Expired Room",
      mode: "WS_RELAY",
      maxPlayers: 4,
      isPublic: true,
      allowForks: true,
      status: "OPEN",
      expiresAt: new Date(Date.now() - 60_000),
    });

    const reconciled = await reconcileExpiredRooms();
    expect(reconciled).toBeGreaterThanOrEqual(1);

    const [expiredAfter] = await db
      .select({ status: multiplayerRooms.status })
      .from(multiplayerRooms)
      .where(eq(multiplayerRooms.roomCode, expiredCode))
      .limit(1);
    expect(expiredAfter?.status).toBe("CLOSED");
  });

  it("enforces max 3 open rooms per player/guest and injects window.ForkPlay v2.0 bridge without external URLs", async () => {
    const dave = await devLogin("dave-curator");
    const createdCodes: string[] = [];

    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/rooms",
        headers: { authorization: `Bearer ${dave.token}` },
        payload: { name: `Cap Room ${i + 1}`, mode: "WS_RELAY", maxPlayers: 4 },
      });
      expect(res.statusCode).toBe(201);
      createdCodes.push(res.json().room.roomCode as string);
    }

    const fourth = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/rooms",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: { name: "Cap Room 4", mode: "WS_RELAY", maxPlayers: 4 },
    });
    expect(fourth.statusCode).toBe(429);

    for (const code of createdCodes) {
      await app.inject({
        method: "POST",
        url: `/api/rooms/${code}/leave`,
        headers: { authorization: `Bearer ${dave.token}` },
        payload: {},
      });
    }

    const injected = injectForkPlayBridge(
      "<!doctype html><html><head></head><body></body></html>",
      "coral-drift",
      "2.0",
    );
    expect(injected).toContain("window.ForkPlay");
    expect(injected).toContain("saveState");
    expect(injected).toContain("loadState");
    expect(injected).toContain("listSaves");
    expect(injected).toContain("migrateSave");
    expect(injected).toContain("saveGhost");
    expect(injected).toContain("loadGhosts");
    expect(injected).toContain("lobby");
    expect(injected).toContain("net");
    expect(injected).toContain("submitScore");
    expect(injected).toContain("unlockAchievement");
    expect(injected).not.toMatch(/https?:\/\//i);
  });

  it("R2-MED-22: enforces expectedProjectSlug lineage check on private rooms without requiring public listing", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");

    // Create a private room (isPublic: false) on coral-drift
    const createPrivate = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/rooms",
      headers: { authorization: `Bearer ${nora.token}` },
      payload: {
        name: "Private Lineage Room",
        mode: "WS_RELAY",
        maxPlayers: 4,
        isPublic: false,
        allowForks: true,
      },
    });
    expect(createPrivate.statusCode).toBe(201);
    const privateRoomCode = createPrivate.json().room.roomCode as string;

    try {
      // Unrelated project slug rejected with 403
      const wrongProjJoin = await app.inject({
        method: "POST",
        url: `/api/rooms/${privateRoomCode}/join`,
        headers: { authorization: `Bearer ${sol.token}` },
        payload: { expectedProjectSlug: "eyes-of-a-squirrel" },
      });
      expect(wrongProjJoin.statusCode).toBe(403);

      // Verified fork lineage (whale-slam forks coral-drift) succeeds on private room
      const forkJoin = await app.inject({
        method: "POST",
        url: `/api/rooms/${privateRoomCode}/join`,
        headers: { authorization: `Bearer ${sol.token}` },
        payload: { expectedProjectSlug: "whale-slam", peerDisplayName: "ForkJoiner" },
      });
      expect(forkJoin.statusCode).toBe(200);
      expect(forkJoin.json().room.isPublic).toBe(false);
    } finally {
      await app.inject({
        method: "POST",
        url: `/api/rooms/${privateRoomCode}/leave`,
        headers: { authorization: `Bearer ${nora.token}` },
        payload: {},
      });
    }
  });
});
