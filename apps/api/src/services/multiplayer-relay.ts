import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { WebSocket } from "ws";
import { z } from "zod";
import {
  ApiErrorCode,
  IceServerConfigSchema,
  MAX_WS_FRAME_BYTES,
  MAX_WS_MESSAGES_PER_SEC,
  WsSignalMessageSchema,
  type CreateOrJoinRoomResponse,
  type CreateRoomRequest,
  type IceServerConfig,
  type JoinRoomRequest,
  type MultiplayerPeerSummary,
  type MultiplayerRoomMode,
  type MultiplayerRoomSummary,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import { db, forkEdges, multiplayerRooms, projects, users } from "../db/index.js";
import { AppError } from "../utils/errors.js";
import {
  assertProjectNotBlockedForSdk,
  assertReadableProject,
  isProjectBlockedStatus,
  walkVerifiedPublicLineageFamily,
} from "./cloud-saves.js";

type ProjectRow = typeof projects.$inferSelect;
type UserRow = typeof users.$inferSelect;
type RoomRow = typeof multiplayerRooms.$inferSelect;

const scryptAsync = promisify(scrypt);

const JOIN_TOKEN_PURPOSE = "forkplay-mp-join-v1";
const JOIN_TOKEN_TTL_SECONDS = 4 * 60 * 60; // 4h
const ROOM_TTL_MS = 4 * 60 * 60 * 1000; // 4h
const ROOM_CLEANUP_INTERVAL_MS = 10_000; // 10s
const UNATTACHED_PEER_TTL_MS = 20_000; // 20s
const WS_AUTH_TIMEOUT_MS = 5_000; // 5s
const WS_HEARTBEAT_INTERVAL_MS = 30_000; // 30s
const MAX_OPEN_ROOMS_PER_CREATOR = 3;
const MAX_OPEN_ROOMS_PER_PROJECT = 20;
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars

export interface JoinTokenClaims {
  purpose: typeof JOIN_TOKEN_PURPOSE;
  roomId: string;
  roomCode: string;
  peerId: string;
  userId: string | null;
  displayName: string;
  isHost: boolean;
  exp: number;
}

interface ActivePeerState {
  peerId: string;
  displayName: string;
  isHost: boolean;
  userId: string | null;
  socket: WebSocket | null;
  msgTimestamps: number[];
  joinedAtMs: number;
}

interface ActiveRoomState {
  roomId: string;
  roomCode: string;
  projectId: string;
  hostPeerId: string;
  hostUserId: string | null;
  creatorKey: string;
  mode: MultiplayerRoomMode;
  maxPlayers: number;
  expiresAtMs: number;
  peers: Map<string, ActivePeerState>;
  revokedPeerIds: Set<string>;
}

const activeRooms = new Map<string, ActiveRoomState>();
let cleanupIntervalHandle: ReturnType<typeof setInterval> | null = null;

function generateRoomCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += ROOM_CODE_ALPHABET[bytes[i]! % ROOM_CODE_ALPHABET.length]!;
  }
  return out;
}

function generatePeerId(): string {
  return `peer_${randomBytes(6).toString("hex")}`;
}

export async function hashRoomPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await scryptAsync(password, salt, 32)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

export async function verifyRoomPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const actual = (await scryptAsync(password, salt, 32)) as Buffer;
    const expected = Buffer.from(expectedHex, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function deriveWsUrl(roomCode: string): string {
  const fallbackOrigin = `http://localhost:${env.API_PORT}`;
  let parsed: URL;
  try {
    parsed = new URL(env.API_PUBLIC_URL || fallbackOrigin);
  } catch {
    parsed = new URL(fallbackOrigin);
  }
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${wsProto}//${parsed.host}${basePath}/api/ws/rooms/${encodeURIComponent(roomCode)}`;
}

export function getIceServers(): IceServerConfig[] {
  const raw = process.env.WEBRTC_ICE_SERVERS_JSON?.trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      return z.array(IceServerConfigSchema).parse(parsed);
    } catch {
      // Fall through to default STUN server if env JSON is invalid
    }
  }
  return [{ urls: "stun:stun.l.google.com:19302" }];
}

function signJoinPayload(encodedPayload: string): string {
  return createHmac("sha256", env.SESSION_SECRET)
    .update(`${JOIN_TOKEN_PURPOSE}:${encodedPayload}`)
    .digest("base64url");
}

export function signJoinToken(params: Omit<JoinTokenClaims, "purpose" | "exp">): string {
  const payload: JoinTokenClaims = {
    purpose: JOIN_TOKEN_PURPOSE,
    ...params,
    exp: Math.floor(Date.now() / 1000) + JOIN_TOKEN_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signJoinPayload(encoded);
  return `${encoded}.${sig}`;
}

export function verifyJoinToken(token: string): JoinTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = signJoinPayload(encoded);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as JoinTokenClaims;
    if (
      parsed.purpose !== JOIN_TOKEN_PURPOSE ||
      !parsed.roomId ||
      !parsed.roomCode ||
      !parsed.peerId ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function getAllowedWsOrigins(): Set<string> {
  const allowed = new Set<string>();
  const addOrigin = (raw: string | undefined) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin && parsed.origin !== "null") {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed origin entries
    }
  };

  for (const part of env.CORS_ORIGIN.split(",")) {
    addOrigin(part);
  }
  addOrigin(env.WEB_PUBLIC_URL);

  if (env.NODE_ENV !== "production") {
    allowed.add("http://localhost:3000");
    allowed.add("http://127.0.0.1:3000");
  }

  return allowed;
}

/**
 * CSWSH protection for WebSocket upgrades:
 * - If an Origin header is present, it MUST match CORS_ORIGIN / WEB_PUBLIC_URL (never "null" or foreign origin).
 * - If Origin is omitted (non-browser CLI/test clients), allow upgrade; authentication happens via
 *   Sec-WebSocket-Protocol or mandatory first-frame AUTH within 5 seconds.
 */
export function isAllowedWsOrigin(
  originHeader: string | string[] | undefined,
  allowOmittedOrigin = true,
): boolean {
  const rawOrigin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (rawOrigin === undefined) {
    return allowOmittedOrigin;
  }
  const trimmed = rawOrigin.trim().toLowerCase();
  if (!trimmed || trimmed === "null") {
    return false;
  }
  try {
    const normalized = new URL(trimmed).origin.toLowerCase();
    return getAllowedWsOrigins().has(normalized);
  } catch {
    return false;
  }
}

function getActivePeerCount(roomCode: string): number {
  const state = activeRooms.get(roomCode.toUpperCase());
  return state ? state.peers.size : 0;
}

function listActivePeerSummaries(roomCode: string): MultiplayerPeerSummary[] {
  const state = activeRooms.get(roomCode.toUpperCase());
  if (!state) return [];
  return Array.from(state.peers.values()).map((p) => ({
    peerId: p.peerId,
    displayName: p.displayName,
    isHost: p.isHost,
  }));
}

function formatRoomSummary(
  row: RoomRow,
  proj: Pick<ProjectRow, "slug" | "title">,
): MultiplayerRoomSummary {
  return {
    id: row.id,
    roomCode: row.roomCode,
    projectId: row.projectId,
    projectSlug: proj.slug,
    projectTitle: proj.title,
    hostPeerId: row.hostPeerId,
    name: row.name,
    mode: row.mode,
    maxPlayers: row.maxPlayers,
    activePlayers: getActivePeerCount(row.roomCode),
    isPublic: row.isPublic,
    allowForks: row.allowForks,
    hasPassword: Boolean(row.passwordHash),
    status: row.status,
    metadataJson: row.metadataJson ?? {},
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

function ensureActiveRoomState(row: RoomRow): ActiveRoomState {
  const code = row.roomCode.toUpperCase();
  let state = activeRooms.get(code);
  if (!state) {
    state = {
      roomId: row.id,
      roomCode: code,
      projectId: row.projectId,
      hostPeerId: row.hostPeerId,
      hostUserId: row.hostUserId ?? null,
      creatorKey: row.hostUserId ? `user:${row.hostUserId}` : `room:${row.id}`,
      mode: row.mode,
      maxPlayers: row.maxPlayers,
      expiresAtMs: row.expiresAt.getTime(),
      peers: new Map(),
      revokedPeerIds: new Set(),
    };
    activeRooms.set(code, state);
  }
  return state;
}

function sendSerializedSafe(socket: WebSocket | null, serialized: string): void {
  if (!socket || socket.readyState !== 1) return;
  try {
    socket.send(serialized);
  } catch {
    // Non-fatal send failure on closing socket
  }
}

function sendJsonSafe(socket: WebSocket | null, payload: unknown): void {
  if (!socket || socket.readyState !== 1) return;
  sendSerializedSafe(socket, JSON.stringify(payload));
}

function broadcastRoomEvent(
  state: ActiveRoomState,
  payload: unknown,
  excludePeerId?: string,
): void {
  const serialized = JSON.stringify(payload);
  for (const peer of state.peers.values()) {
    if (excludePeerId && peer.peerId === excludePeerId) continue;
    sendSerializedSafe(peer.socket, serialized);
  }
}

export function reapUnattachedPeers(nowMs = Date.now()): number {
  let reaped = 0;
  for (const state of activeRooms.values()) {
    for (const [peerId, peer] of state.peers.entries()) {
      if (peer.socket === null && nowMs - peer.joinedAtMs >= UNATTACHED_PEER_TTL_MS) {
        state.peers.delete(peerId);
        state.revokedPeerIds.add(peerId);
        reaped += 1;
      }
    }
  }
  return reaped;
}

export async function reconcileExpiredRooms(): Promise<number> {
  const now = new Date();
  const nowMs = now.getTime();
  reapUnattachedPeers(nowMs);

  const closedRows = await db
    .update(multiplayerRooms)
    .set({ status: "CLOSED" })
    .where(
      and(
        inArray(multiplayerRooms.status, ["OPEN", "IN_GAME"]),
        lte(multiplayerRooms.expiresAt, now),
      ),
    )
    .returning({ roomCode: multiplayerRooms.roomCode });

  for (const row of closedRows) {
    const state = activeRooms.get(row.roomCode.toUpperCase());
    if (state) {
      for (const peer of state.peers.values()) {
        if (peer.socket && peer.socket.readyState === 1) {
          peer.socket.close(1001, "Room expired");
        }
      }
      activeRooms.delete(row.roomCode.toUpperCase());
    }
  }

  for (const [code, state] of activeRooms.entries()) {
    if (state.expiresAtMs <= nowMs) {
      for (const peer of state.peers.values()) {
        if (peer.socket && peer.socket.readyState === 1) {
          peer.socket.close(1001, "Room expired");
        }
      }
      activeRooms.delete(code);
    }
  }

  return closedRows.length;
}

export function startRoomCleanupLoop(): void {
  void reconcileExpiredRooms().catch(() => {});
  if (cleanupIntervalHandle) return;
  cleanupIntervalHandle = setInterval(() => {
    void reconcileExpiredRooms().catch(() => {});
  }, ROOM_CLEANUP_INTERVAL_MS);
  if (typeof cleanupIntervalHandle.unref === "function") {
    cleanupIntervalHandle.unref();
  }
}

export function stopRoomCleanupLoop(): void {
  if (cleanupIntervalHandle) {
    clearInterval(cleanupIntervalHandle);
    cleanupIntervalHandle = null;
  }
  for (const state of activeRooms.values()) {
    for (const peer of state.peers.values()) {
      if (peer.socket && (peer.socket.readyState === 0 || peer.socket.readyState === 1)) {
        try {
          peer.socket.close(1001, "Server shutting down");
        } catch {
          // Ignore close errors during shutdown
        }
      }
    }
  }
  activeRooms.clear();
}

export async function listRoomsForProject(params: {
  project: ProjectRow;
  caller: UserRow | null;
  includeForks: boolean;
}): Promise<MultiplayerRoomSummary[]> {
  const { project, caller, includeForks } = params;
  assertReadableProject(project, caller);
  assertProjectNotBlockedForSdk(project);

  const now = new Date();
  let projectIds = [project.id];
  const projectMap = new Map<string, ProjectRow>([[project.id, project]]);

  if (includeForks) {
    const family = await walkVerifiedPublicLineageFamily(project);
    for (const [pid, proj] of family.entries()) {
      projectMap.set(pid, proj);
    }
    projectIds = Array.from(projectMap.keys());
  }

  const rows = await db
    .select()
    .from(multiplayerRooms)
    .where(
      and(
        inArray(multiplayerRooms.projectId, projectIds),
        eq(multiplayerRooms.status, "OPEN"),
        eq(multiplayerRooms.isPublic, true),
        gt(multiplayerRooms.expiresAt, now),
      ),
    )
    .orderBy(sql`${multiplayerRooms.createdAt} DESC`)
    .limit(50);

  return rows
    .filter((row) => {
      const ownerProj = projectMap.get(row.projectId);
      if (!ownerProj || isProjectBlockedStatus(ownerProj.discoveryStatus)) return false;
      if (row.projectId !== project.id && !row.allowForks) return false;
      return true;
    })
    .map((row) => {
      const ownerProj = projectMap.get(row.projectId)!;
      return formatRoomSummary(row, ownerProj);
    });
}

export async function createMultiplayerRoom(params: {
  project: ProjectRow;
  user: UserRow | null;
  clientIp: string;
  body: CreateRoomRequest;
}): Promise<CreateOrJoinRoomResponse> {
  const { project, user, clientIp, body } = params;
  assertReadableProject(project, user);
  assertProjectNotBlockedForSdk(project);

  const now = new Date();
  const creatorKey = user ? `user:${user.id}` : `ip:${clientIp}`;

  // Enforce per-creator / per-IP active room limit
  let creatorActiveCount = 0;
  for (const state of activeRooms.values()) {
    if (state.expiresAtMs > now.getTime() && state.creatorKey === creatorKey) {
      creatorActiveCount += 1;
    }
  }
  if (user) {
    const [dbCountRow] = await db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(multiplayerRooms)
      .where(
        and(
          eq(multiplayerRooms.hostUserId, user.id),
          inArray(multiplayerRooms.status, ["OPEN", "IN_GAME"]),
          gt(multiplayerRooms.expiresAt, now),
        ),
      );
    creatorActiveCount = Math.max(creatorActiveCount, dbCountRow?.count ?? 0);
  }

  if (creatorActiveCount >= MAX_OPEN_ROOMS_PER_CREATOR) {
    throw new AppError(
      429,
      "RATE_LIMIT_EXCEEDED",
      `Maximum ${MAX_OPEN_ROOMS_PER_CREATOR} active multiplayer rooms per player/IP exceeded`,
    );
  }

  const [projectOpenRow] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(multiplayerRooms)
    .where(
      and(
        eq(multiplayerRooms.projectId, project.id),
        inArray(multiplayerRooms.status, ["OPEN", "IN_GAME"]),
        gt(multiplayerRooms.expiresAt, now),
      ),
    );

  if ((projectOpenRow?.count ?? 0) >= MAX_OPEN_ROOMS_PER_PROJECT) {
    throw new AppError(
      429,
      "RATE_LIMIT_EXCEEDED",
      `Project "${project.slug}" has reached the maximum of ${MAX_OPEN_ROOMS_PER_PROJECT} active rooms`,
    );
  }

  const hostPeerId = generatePeerId();
  const displayName = (body.peerDisplayName || user?.displayName || "Host Player").slice(0, 64);
  const passwordHash = body.password ? await hashRoomPassword(body.password) : null;
  const expiresAt = new Date(now.getTime() + ROOM_TTL_MS);

  let inserted: RoomRow | undefined;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const roomCode = generateRoomCode(8);
    try {
      const [row] = await db
        .insert(multiplayerRooms)
        .values({
          roomCode,
          projectId: project.id,
          hostUserId: user?.id ?? null,
          hostPeerId,
          name: body.name,
          mode: body.mode,
          maxPlayers: body.maxPlayers,
          isPublic: body.isPublic,
          allowForks: body.allowForks,
          passwordHash,
          status: "OPEN",
          metadataJson: body.metadata ?? {},
          createdAt: now,
          expiresAt,
        })
        .returning();
      inserted = row;
      break;
    } catch (err) {
      const pgErr = err as { code?: string; cause?: { code?: string } } | null;
      if (pgErr?.code === "23505" || pgErr?.cause?.code === "23505") {
        continue;
      }
      throw err;
    }
  }

  if (!inserted) {
    throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to allocate unique room code");
  }

  const state: ActiveRoomState = {
    roomId: inserted.id,
    roomCode: inserted.roomCode,
    projectId: inserted.projectId,
    hostPeerId,
    hostUserId: user?.id ?? null,
    creatorKey,
    mode: inserted.mode,
    maxPlayers: inserted.maxPlayers,
    expiresAtMs: inserted.expiresAt.getTime(),
    revokedPeerIds: new Set(),
    peers: new Map([
      [
        hostPeerId,
        {
          peerId: hostPeerId,
          displayName,
          isHost: true,
          userId: user?.id ?? null,
          socket: null,
          msgTimestamps: [],
          joinedAtMs: now.getTime(),
        },
      ],
    ]),
  };
  activeRooms.set(inserted.roomCode, state);

  const joinToken = signJoinToken({
    roomId: inserted.id,
    roomCode: inserted.roomCode,
    peerId: hostPeerId,
    userId: user?.id ?? null,
    displayName,
    isHost: true,
  });

  return {
    room: formatRoomSummary(inserted, project),
    peerId: hostPeerId,
    displayName,
    joinToken,
    wsUrl: deriveWsUrl(inserted.roomCode),
    iceServers: getIceServers(),
    peers: listActivePeerSummaries(inserted.roomCode),
  };
}

export async function joinMultiplayerRoom(params: {
  roomCode: string;
  user: UserRow | null;
  body: JoinRoomRequest;
}): Promise<CreateOrJoinRoomResponse> {
  const code = params.roomCode.toUpperCase();
  const now = new Date();

  const [row] = await db
    .select()
    .from(multiplayerRooms)
    .where(eq(multiplayerRooms.roomCode, code))
    .limit(1);

  if (!row || row.status === "CLOSED" || row.expiresAt <= now) {
    if (row && row.status !== "CLOSED" && row.expiresAt <= now) {
      await db
        .update(multiplayerRooms)
        .set({ status: "CLOSED" })
        .where(eq(multiplayerRooms.id, row.id));
    }
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Room "${code}" not found or closed`);
  }

  const [project] = await db.select().from(projects).where(eq(projects.id, row.projectId)).limit(1);

  if (!project) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, "Room project not found");
  }
  assertReadableProject(project, params.user);
  assertProjectNotBlockedForSdk(project);

  if (params.body.expectedProjectSlug) {
    const [expectedProject] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, params.body.expectedProjectSlug))
      .limit(1);

    if (!expectedProject) {
      throw new AppError(
        404,
        ApiErrorCode.NOT_FOUND,
        `Project "${params.body.expectedProjectSlug}" not found`,
      );
    }
    assertReadableProject(expectedProject, params.user);
    assertProjectNotBlockedForSdk(expectedProject);

    if (expectedProject.id !== project.id) {
      if (!row.allowForks) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          `Room "${code}" does not allow joining from fork projects`,
        );
      }
      const family = await walkVerifiedPublicLineageFamily(expectedProject);
      if (!family.has(project.id)) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          `Room "${code}" belongs to "${project.slug}", outside verified fork lineage of "${expectedProject.slug}"`,
        );
      }
    }
  }

  if (row.passwordHash) {
    if (
      !params.body.password ||
      !(await verifyRoomPassword(params.body.password, row.passwordHash))
    ) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Invalid room password");
    }
  }

  const state = ensureActiveRoomState(row);
  if (state.peers.size >= row.maxPlayers) {
    throw new AppError(
      409,
      ApiErrorCode.CONFLICT,
      `Room "${code}" is full (${state.peers.size}/${row.maxPlayers})`,
    );
  }

  const peerId = generatePeerId();
  const displayName = (
    params.body.peerDisplayName ||
    params.user?.displayName ||
    `Player ${state.peers.size + 1}`
  ).slice(0, 64);

  state.peers.set(peerId, {
    peerId,
    displayName,
    isHost: false,
    userId: params.user?.id ?? null,
    socket: null,
    msgTimestamps: [],
    joinedAtMs: now.getTime(),
  });

  const joinToken = signJoinToken({
    roomId: row.id,
    roomCode: row.roomCode,
    peerId,
    userId: params.user?.id ?? null,
    displayName,
    isHost: false,
  });

  return {
    room: formatRoomSummary(row, project),
    peerId,
    displayName,
    joinToken,
    wsUrl: deriveWsUrl(row.roomCode),
    iceServers: getIceServers(),
    peers: listActivePeerSummaries(row.roomCode),
  };
}

export async function leaveMultiplayerRoom(params: {
  roomCode: string;
  joinToken?: string | null;
  user: UserRow | null;
}): Promise<{ left: boolean; roomClosed: boolean; roomCode: string }> {
  const code = params.roomCode.toUpperCase();
  const claims = params.joinToken ? verifyJoinToken(params.joinToken) : null;
  if (claims && claims.roomCode.toUpperCase() !== code) {
    throw new AppError(403, ApiErrorCode.INVALID_SIGNATURE, "joinToken does not match roomCode");
  }

  const [row] = await db
    .select()
    .from(multiplayerRooms)
    .where(eq(multiplayerRooms.roomCode, code))
    .limit(1);

  if (!row) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Room "${code}" not found`);
  }

  const isAuthenticatedHost = Boolean(
    params.user && row.hostUserId && params.user.id === row.hostUserId,
  );

  if (!claims && !isAuthenticatedHost) {
    throw new AppError(
      401,
      ApiErrorCode.UNAUTHORIZED,
      "Valid joinToken or host authentication is required to leave a room",
    );
  }

  const state = activeRooms.get(code);
  const targetPeerId = claims ? claims.peerId : row.hostPeerId;
  let hostLeft = isAuthenticatedHost || targetPeerId === row.hostPeerId;

  if (state) {
    state.revokedPeerIds.add(targetPeerId);
    const targetPeer = state.peers.get(targetPeerId);
    if (targetPeer) {
      if (targetPeer.isHost) hostLeft = true;
      if (targetPeer.socket && targetPeer.socket.readyState === 1) {
        targetPeer.socket.close(1000, "Left room");
      }
      state.peers.delete(targetPeerId);
      broadcastRoomEvent(state, {
        type: "PEER_LEFT",
        peerId: targetPeerId,
        peers: listActivePeerSummaries(code),
      });
    }
  }

  const remainingCount = state ? state.peers.size : 0;
  let roomClosed = false;
  if (hostLeft || remainingCount === 0) {
    await db
      .update(multiplayerRooms)
      .set({ status: "CLOSED" })
      .where(eq(multiplayerRooms.id, row.id));
    if (state) {
      for (const peer of state.peers.values()) {
        if (peer.socket && peer.socket.readyState === 1) {
          peer.socket.close(1000, "Room closed by host");
        }
      }
      activeRooms.delete(code);
    }
    roomClosed = true;
  }

  return {
    left: true,
    roomClosed,
    roomCode: code,
  };
}

const WsAuthFrameSchema = z.object({
  type: z.literal("AUTH"),
  token: z.string().min(1).max(2048),
});

export async function validateWsUpgradeRequest(params: {
  roomCode: string;
  subprotocolToken?: string;
  originHeader: string | string[] | undefined;
}): Promise<{ claims: JoinTokenClaims | null; room: RoomRow }> {
  const code = params.roomCode.toUpperCase();

  if (!isAllowedWsOrigin(params.originHeader, true)) {
    throw new AppError(403, ApiErrorCode.FORBIDDEN, "WebSocket origin rejected (CSWSH guard)");
  }

  let claims: JoinTokenClaims | null = null;
  if (params.subprotocolToken) {
    claims = verifyJoinToken(params.subprotocolToken);
    if (!claims || claims.roomCode.toUpperCase() !== code) {
      throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid or expired room joinToken");
    }
  }

  const now = new Date();
  const [room] = await db
    .select()
    .from(multiplayerRooms)
    .where(eq(multiplayerRooms.roomCode, code))
    .limit(1);

  if (
    !room ||
    (claims && room.id !== claims.roomId) ||
    room.status === "CLOSED" ||
    room.expiresAt <= now
  ) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Room "${code}" is closed or expired`);
  }

  if (claims) {
    const existingState = activeRooms.get(code);
    if (existingState?.revokedPeerIds.has(claims.peerId)) {
      throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Peer session has been revoked");
    }
  }

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, room.projectId))
    .limit(1);

  if (!project || isProjectBlockedStatus(project.discoveryStatus)) {
    throw new AppError(403, ApiErrorCode.FORBIDDEN, "Project unavailable for multiplayer");
  }

  return { claims, room };
}

export function attachPeerWebSocket(params: {
  socket: WebSocket;
  claims: JoinTokenClaims | null;
  room: RoomRow;
}): void {
  const { socket, room } = params;
  const code = room.roomCode.toUpperCase();
  const state = ensureActiveRoomState(room);

  let activePeer: ActivePeerState | null = null;
  let authTimer: ReturnType<typeof setTimeout> | null = null;
  let isAlive = true;

  const heartbeatInterval = setInterval(() => {
    if (!isAlive) {
      socket.terminate();
      return;
    }
    isAlive = false;
    try {
      if (socket.readyState === 1) {
        socket.ping();
      }
    } catch {
      socket.terminate();
    }
  }, WS_HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeatInterval.unref === "function") {
    heartbeatInterval.unref();
  }

  const cleanupSocketResources = () => {
    if (authTimer) {
      clearTimeout(authTimer);
      authTimer = null;
    }
    clearInterval(heartbeatInterval);
  };

  const cleanupPeerOnDisconnect = () => {
    cleanupSocketResources();
    if (!activePeer) return;
    const current = state.peers.get(activePeer.peerId);
    if (current && current.socket === socket) {
      state.peers.delete(activePeer.peerId);
      state.revokedPeerIds.add(activePeer.peerId);
      broadcastRoomEvent(state, {
        type: "PEER_LEFT",
        peerId: activePeer.peerId,
        peers: listActivePeerSummaries(code),
      });

      if (state.peers.size === 0 && activePeer.isHost) {
        activeRooms.delete(code);
        void db
          .update(multiplayerRooms)
          .set({ status: "CLOSED" })
          .where(eq(multiplayerRooms.id, room.id))
          .catch(() => {});
      }
    }
  };

  socket.on("pong", () => {
    isAlive = true;
  });

  socket.on("error", () => {
    cleanupPeerOnDisconnect();
    try {
      socket.terminate();
    } catch {
      // Ignore terminate errors
    }
  });

  socket.on("close", () => {
    cleanupPeerOnDisconnect();
  });

  const activatePeer = (claims: JoinTokenClaims): boolean => {
    if (claims.roomCode.toUpperCase() !== code || claims.roomId !== room.id) {
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "INVALID_SIGNATURE",
        message: "Join token does not match this room",
      });
      socket.close(1008, "Invalid room token");
      return false;
    }

    if (state.expiresAtMs <= Date.now()) {
      socket.close(1001, "Room expired");
      return false;
    }

    if (state.revokedPeerIds.has(claims.peerId)) {
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "UNAUTHORIZED",
        message: "Peer session has been revoked",
      });
      socket.close(1008, "Peer session revoked");
      return false;
    }

    const existingPeer = state.peers.get(claims.peerId);
    if (!existingPeer && state.peers.size >= room.maxPlayers) {
      socket.close(1008, "Room capacity exceeded");
      return false;
    }

    if (existingPeer?.socket && existingPeer.socket.readyState === 1) {
      existingPeer.socket.close(1000, "Replaced by new connection");
    }

    const peer: ActivePeerState = {
      peerId: claims.peerId,
      displayName: claims.displayName,
      isHost: claims.isHost,
      userId: claims.userId,
      socket,
      msgTimestamps: [],
      joinedAtMs: existingPeer?.joinedAtMs ?? Date.now(),
    };
    state.peers.set(claims.peerId, peer);
    activePeer = peer;

    // Send initial ROOM_STATE snapshot to newly connected peer
    sendJsonSafe(socket, {
      type: "ROOM_STATE",
      roomCode: code,
      peerId: peer.peerId,
      hostPeerId: state.hostPeerId,
      mode: state.mode,
      peers: listActivePeerSummaries(code),
    });

    // Notify other peers that this peer connected
    broadcastRoomEvent(
      state,
      {
        type: "PEER_JOINED",
        peer: {
          peerId: peer.peerId,
          displayName: peer.displayName,
          isHost: peer.isHost,
        },
        peers: listActivePeerSummaries(code),
      },
      peer.peerId,
    );

    return true;
  };

  if (params.claims) {
    if (!activatePeer(params.claims)) {
      return;
    }
  } else {
    authTimer = setTimeout(() => {
      if (!activePeer) {
        sendJsonSafe(socket, {
          type: "ERROR",
          code: "UNAUTHORIZED",
          message: "WebSocket authentication timeout",
        });
        socket.close(1008, "Authentication timeout");
      }
    }, WS_AUTH_TIMEOUT_MS);
    if (typeof authTimer.unref === "function") {
      authTimer.unref();
    }
  }

  socket.on("message", (rawData) => {
    const rawBuf = Buffer.isBuffer(rawData)
      ? rawData
      : Array.isArray(rawData)
        ? Buffer.concat(rawData)
        : Buffer.from(rawData as ArrayBuffer);

    if (rawBuf.length > MAX_WS_FRAME_BYTES) {
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "FRAME_TOO_LARGE",
        message: `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes`,
      });
      socket.close(1008, "Frame exceeds 32 KB limit");
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBuf.toString("utf8"));
    } catch {
      if (!activePeer) {
        socket.close(1008, "Malformed AUTH frame");
        return;
      }
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "VALIDATION_ERROR",
        message: "Malformed JSON WebSocket payload",
      });
      return;
    }

    if (!activePeer) {
      const authMsg = WsAuthFrameSchema.safeParse(parsedJson);
      if (!authMsg.success) {
        sendJsonSafe(socket, {
          type: "ERROR",
          code: "UNAUTHORIZED",
          message: "First WebSocket frame must be { type: 'AUTH', token }",
        });
        socket.close(1008, "First frame must be AUTH");
        return;
      }

      const verified = verifyJoinToken(authMsg.data.token);
      if (!verified) {
        sendJsonSafe(socket, {
          type: "ERROR",
          code: "INVALID_SIGNATURE",
          message: "Invalid or expired room joinToken",
        });
        socket.close(1008, "Invalid or expired joinToken");
        return;
      }

      if (authTimer) {
        clearTimeout(authTimer);
        authTimer = null;
      }
      activatePeer(verified);
      return;
    }

    const peer = activePeer;
    const nowMs = Date.now();
    const cutoff = nowMs - 1000;
    while (peer.msgTimestamps.length > 0 && peer.msgTimestamps[0]! < cutoff) {
      peer.msgTimestamps.shift();
    }
    if (peer.msgTimestamps.length >= MAX_WS_MESSAGES_PER_SEC) {
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "RATE_LIMIT_EXCEEDED",
        message: `Exceeded ${MAX_WS_MESSAGES_PER_SEC} messages/sec`,
      });
      socket.close(1008, "Message rate limit exceeded");
      return;
    }
    peer.msgTimestamps.push(nowMs);

    const validated = WsSignalMessageSchema.safeParse(parsedJson);
    if (!validated.success) {
      sendJsonSafe(socket, {
        type: "ERROR",
        code: "VALIDATION_ERROR",
        message: "Unsupported or invalid WebSocket message shape",
      });
      return;
    }

    const msg = validated.data;
    // Server always stamps authoritative fromPeerId so peers cannot spoof identity
    const forwardedEnvelope = {
      type: msg.type,
      fromPeerId: peer.peerId,
      ...(msg.targetPeerId ? { targetPeerId: msg.targetPeerId } : {}),
      payload: msg.payload,
      ts: nowMs,
    };

    if (msg.targetPeerId) {
      const target = state.peers.get(msg.targetPeerId);
      if (target && target.peerId !== peer.peerId) {
        sendJsonSafe(target.socket, forwardedEnvelope);
      }
      return;
    }

    broadcastRoomEvent(state, forwardedEnvelope, peer.peerId);
  });
}

// Keep forkEdges import referenced if needed by future lineage queries (avoid unused import lint)
void forkEdges;
void users;
