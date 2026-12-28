import { z } from "zod";
import { SlugSchema } from "./api.js";

// ==============================================================================
// Game SDK v2.0 — Cloud Saves, Ghost Replays & Multiplayer Relay Schemas
// ==============================================================================

export const SLOT_KEY_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const BOARD_KEY_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const ROOM_CODE_REGEX = /^[A-Z2-9]{6,12}$/;

export const MAX_CLOUD_SAVE_BYTES = 524_288; // 512 KB
export const MAX_GHOST_REPLAY_BYTES = 1_048_576; // 1 MB
export const MAX_GHOST_FRAMES = 18_000;
export const MAX_WS_FRAME_BYTES = 32 * 1024; // 32 KB
export const MAX_WS_MESSAGES_PER_SEC = 64;

export const SlotKeySchema = z
  .string()
  .trim()
  .regex(SLOT_KEY_REGEX, "slotKey must match /^[a-zA-Z0-9_-]{1,64}$/");

export const GhostBoardKeySchema = z
  .string()
  .trim()
  .regex(BOARD_KEY_REGEX, "boardKey must match /^[a-zA-Z0-9_-]{1,64}$/");

export const RoomCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(ROOM_CODE_REGEX, "Invalid multiplayer room code");

export const CloudSaveRecordSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
  projectId: z.string().uuid(),
  projectSlug: z.string(),
  slotKey: SlotKeySchema,
  revision: z.number().int().positive(),
  schemaVersion: z.number().int().positive(),
  lineageRootProjectId: z.string().uuid().nullable(),
  migratedFromProjectId: z.string().uuid().nullable(),
  migratedFromProjectSlug: z.string().nullable().optional(),
  migratedFromSaveId: z.string().uuid().nullable(),
  stateJson: z.record(z.unknown()),
  stateSha256: z.string().length(64),
  sizeBytes: z.number().int().nonnegative().max(MAX_CLOUD_SAVE_BYTES),
  playtimeSeconds: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CloudSaveRecord = z.infer<typeof CloudSaveRecordSchema>;

export const MigratableParentSaveSchema = z.object({
  saveId: z.string().uuid(),
  sourceProjectId: z.string().uuid(),
  sourceProjectSlug: z.string(),
  sourceProjectTitle: z.string(),
  slotKey: SlotKeySchema,
  revision: z.number().int().positive(),
  schemaVersion: z.number().int().positive(),
  sizeBytes: z.number().int().nonnegative(),
  playtimeSeconds: z.number().int().nonnegative(),
  depth: z.number().int().positive(),
  updatedAt: z.string(),
});
export type MigratableParentSave = z.infer<typeof MigratableParentSaveSchema>;

export const CloudSavesListResponseSchema = z.object({
  saves: z.array(CloudSaveRecordSchema),
  migratableParentSaves: z.array(MigratableParentSaveSchema),
});
export type CloudSavesListResponse = z.infer<typeof CloudSavesListResponseSchema>;

export const UpsertCloudSaveRequestSchema = z.object({
  state: z.record(z.unknown()),
  expectedRevision: z.number().int().positive().optional(),
  schemaVersion: z.number().int().positive().default(1),
  playtimeSeconds: z.number().int().nonnegative().default(0),
});
export type UpsertCloudSaveRequest = z.infer<typeof UpsertCloudSaveRequestSchema>;

export const MigrateCloudSaveRequestSchema = z.object({
  sourceProjectSlug: SlugSchema,
  sourceSlotKey: SlotKeySchema,
  targetSlotKey: SlotKeySchema.optional(),
});
export type MigrateCloudSaveRequest = z.infer<typeof MigrateCloudSaveRequestSchema>;

export const GhostReplayFrameSchema = z.object({
  tMs: z.number().nonnegative(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  z: z.number().finite().optional(),
  rot: z.number().finite().optional(),
  state: z.record(z.unknown()).optional(),
});
export type GhostReplayFrame = z.infer<typeof GhostReplayFrameSchema>;

export const CreateGhostReplayRequestSchema = z.object({
  boardKey: GhostBoardKeySchema.default("default"),
  title: z.string().trim().min(1).max(120),
  durationMs: z.number().int().positive().max(3_600_000),
  score: z.number().finite(),
  tickRateHz: z.number().int().min(1).max(120).default(30),
  frames: z.array(GhostReplayFrameSchema).min(1).max(MAX_GHOST_FRAMES),
  metadata: z.record(z.unknown()).optional().default({}),
});
export type CreateGhostReplayRequest = z.infer<typeof CreateGhostReplayRequestSchema>;

export const GhostReplaySchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  projectSlug: z.string(),
  projectTitle: z.string(),
  userId: z.string().uuid(),
  displayName: z.string(),
  boardKey: z.string(),
  title: z.string(),
  durationMs: z.number().int().positive(),
  score: z.number(),
  tickRateHz: z.number().int().positive(),
  framesJson: z.array(GhostReplayFrameSchema),
  framesSha256: z.string().length(64),
  metadataJson: z.record(z.unknown()),
  scope: z.enum(["LOCAL", "INHERITED"]).optional(),
  createdAt: z.string(),
});
export type GhostReplay = z.infer<typeof GhostReplaySchema>;

export const MultiplayerRoomModeSchema = z.enum(["WEBRTC_MESH", "WS_RELAY", "HYBRID"]);
export type MultiplayerRoomMode = z.infer<typeof MultiplayerRoomModeSchema>;

export const MultiplayerRoomStatusSchema = z.enum(["OPEN", "IN_GAME", "CLOSED"]);
export type MultiplayerRoomStatus = z.infer<typeof MultiplayerRoomStatusSchema>;

export const MultiplayerPeerSummarySchema = z.object({
  peerId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(80),
  isHost: z.boolean().optional(),
});
export type MultiplayerPeerSummary = z.infer<typeof MultiplayerPeerSummarySchema>;

export const MultiplayerRoomSummarySchema = z.object({
  id: z.string().uuid(),
  roomCode: z.string().min(4).max(12),
  projectId: z.string().uuid(),
  projectSlug: z.string(),
  projectTitle: z.string(),
  hostPeerId: z.string(),
  name: z.string(),
  mode: MultiplayerRoomModeSchema,
  maxPlayers: z.number().int().min(2).max(16),
  activePlayers: z.number().int().nonnegative(),
  isPublic: z.boolean(),
  allowForks: z.boolean(),
  hasPassword: z.boolean(),
  status: MultiplayerRoomStatusSchema,
  metadataJson: z.record(z.unknown()),
  createdAt: z.string(),
  expiresAt: z.string(),
});
export type MultiplayerRoomSummary = z.infer<typeof MultiplayerRoomSummarySchema>;

export const IceServerConfigSchema = z.object({
  urls: z.union([z.string(), z.array(z.string())]),
  username: z.string().optional(),
  credential: z.string().optional(),
});
export type IceServerConfig = z.infer<typeof IceServerConfigSchema>;

export const CreateRoomRequestSchema = z.object({
  name: z.string().trim().min(2).max(80),
  mode: MultiplayerRoomModeSchema.default("HYBRID"),
  maxPlayers: z.number().int().min(2).max(16).default(4),
  isPublic: z.boolean().default(true),
  allowForks: z.boolean().default(true),
  password: z.string().min(1).max(64).optional(),
  peerDisplayName: z.string().trim().min(1).max(64).optional(),
  metadata: z.record(z.unknown()).optional().default({}),
});
export type CreateRoomRequest = z.infer<typeof CreateRoomRequestSchema>;

export const JoinRoomRequestSchema = z.object({
  password: z.string().max(64).optional(),
  peerDisplayName: z.string().trim().min(1).max(64).optional(),
  expectedProjectSlug: SlugSchema.optional(),
});
export type JoinRoomRequest = z.infer<typeof JoinRoomRequestSchema>;

export const LeaveRoomRequestSchema = z.object({
  joinToken: z.string().min(1).max(2048).optional(),
});
export type LeaveRoomRequest = z.infer<typeof LeaveRoomRequestSchema>;

export const CreateOrJoinRoomResponseSchema = z.object({
  room: MultiplayerRoomSummarySchema,
  peerId: z.string(),
  displayName: z.string(),
  joinToken: z.string(),
  wsUrl: z.string(),
  iceServers: z.array(IceServerConfigSchema),
  peers: z.array(MultiplayerPeerSummarySchema),
});
export type CreateOrJoinRoomResponse = z.infer<typeof CreateOrJoinRoomResponseSchema>;

export const WsSignalMessageTypeSchema = z.enum([
  "RTC_OFFER",
  "RTC_ANSWER",
  "RTC_ICE_CANDIDATE",
  "STATE_SYNC",
  "GAME_EVENT",
]);
export type WsSignalMessageType = z.infer<typeof WsSignalMessageTypeSchema>;

export const WsSignalMessageSchema = z.object({
  type: WsSignalMessageTypeSchema,
  targetPeerId: z.string().min(1).max(64).optional(),
  payload: z.unknown(),
});
export type WsSignalMessage = z.infer<typeof WsSignalMessageSchema>;
