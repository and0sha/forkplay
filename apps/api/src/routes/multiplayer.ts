import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ApiErrorCode,
  CreateRoomRequestSchema,
  JoinRoomRequestSchema,
  LeaveRoomRequestSchema,
  RoomCodeSchema,
} from "@forkplay/shared";
import { optionalAuth } from "../services/auth/session.js";
import {
  attachPeerWebSocket,
  createMultiplayerRoom,
  joinMultiplayerRoom,
  leaveMultiplayerRoom,
  listRoomsForProject,
  validateWsUpgradeRequest,
  type JoinTokenClaims,
} from "../services/multiplayer-relay.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const ListRoomsQuerySchema = z.object({
  includeForks: z
    .union([z.boolean(), z.string()])
    .optional()
    .default(true)
    .transform((v) => {
      if (typeof v === "boolean") return v;
      const norm = v.trim().toLowerCase();
      return norm !== "false" && norm !== "0" && norm !== "no";
    }),
});

const validatedWsRequests = new WeakMap<
  FastifyRequest,
  {
    claims: JoinTokenClaims | null;
    room: Awaited<ReturnType<typeof validateWsUpgradeRequest>>["room"];
  }
>();

function extractSubprotocolToken(header: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (!raw) return undefined;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("forkplay-token.")) {
      return trimmed.slice("forkplay-token.".length).trim() || undefined;
    }
    if (trimmed.startsWith("token.")) {
      return trimmed.slice("token.".length).trim() || undefined;
    }
  }
  return undefined;
}

function extractJoinTokenFromHeaders(request: FastifyRequest): string | null {
  const headerToken = request.headers["x-join-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length).trim();
    if (bearer) return bearer;
  }
  return null;
}

export async function multiplayerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/rooms", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const query = ListRoomsQuerySchema.parse(request.query ?? {});
    const project = await getProjectBySlugOrThrow(slug);

    const rooms = await listRoomsForProject({
      project,
      caller,
      includeForks: query.includeForks,
    });
    return { rooms };
  });

  app.post("/api/projects/:slug/rooms", async (request, reply) => {
    const user = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    const body = CreateRoomRequestSchema.parse(request.body ?? {});

    const created = await createMultiplayerRoom({
      project,
      user,
      clientIp: request.ip,
      body,
    });
    return reply.status(201).send(created);
  });

  app.post("/api/rooms/:roomCode/join", async (request) => {
    const user = await optionalAuth(request);
    const { roomCode: rawRoomCode } = request.params as { roomCode: string };
    const roomCode = RoomCodeSchema.parse(rawRoomCode);
    const body = JoinRoomRequestSchema.parse(request.body ?? {});

    return joinMultiplayerRoom({ roomCode, user, body });
  });

  app.post("/api/rooms/:roomCode/leave", async (request) => {
    const user = await optionalAuth(request);
    const { roomCode: rawRoomCode } = request.params as { roomCode: string };
    const roomCode = RoomCodeSchema.parse(rawRoomCode);
    const body = LeaveRoomRequestSchema.parse(request.body ?? {});
    const joinToken = body.joinToken ?? extractJoinTokenFromHeaders(request);

    return leaveMultiplayerRoom({ roomCode, joinToken, user });
  });

  app.get(
    "/api/ws/rooms/:roomCode",
    {
      websocket: true,
      preValidation: async (request) => {
        const { roomCode: rawRoomCode } = request.params as { roomCode: string };
        const roomCode = RoomCodeSchema.parse(rawRoomCode);
        const rawQuery = (request.query ?? {}) as Record<string, unknown>;
        if (rawQuery.token !== undefined) {
          throw new AppError(
            401,
            ApiErrorCode.INVALID_SIGNATURE,
            "Query-string ?token= authentication is disabled; send first-frame AUTH or Sec-WebSocket-Protocol",
          );
        }
        const subprotocolToken = extractSubprotocolToken(request.headers["sec-websocket-protocol"]);
        const validated = await validateWsUpgradeRequest({
          roomCode,
          subprotocolToken,
          originHeader: request.headers.origin,
        });
        validatedWsRequests.set(request, validated);
      },
    },
    (socket, request) => {
      const validated = validatedWsRequests.get(request);
      if (!validated) {
        socket.close(1008, "Unauthorized WebSocket upgrade");
        return;
      }
      attachPeerWebSocket({
        socket,
        claims: validated.claims,
        room: validated.room,
      });
    },
  );
}
