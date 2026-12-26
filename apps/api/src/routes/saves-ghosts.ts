import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CreateGhostReplayRequestSchema,
  GhostBoardKeySchema,
  MigrateCloudSaveRequestSchema,
  SlotKeySchema,
  UpsertCloudSaveRequestSchema,
} from "@forkplay/shared";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  createGhostReplayForProject,
  deleteCloudSaveSlot,
  getCloudSaveSlot,
  listCloudSavesForProject,
  listGhostReplaysForProject,
  migrateCloudSaveFromAncestor,
  upsertCloudSaveSlot,
} from "../services/cloud-saves.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

const GhostsQuerySchema = z.object({
  boardKey: GhostBoardKeySchema.default("default"),
  scope: z.enum(["lineage", "local"]).default("lineage"),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export async function savesGhostsRoutes(app: FastifyInstance): Promise<void> {
  // ============================================================================
  // Cloud Saves & Cross-Fork Save Migration
  // ============================================================================

  app.get("/api/projects/:slug/saves", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    return listCloudSavesForProject({ project, user });
  });

  app.get("/api/projects/:slug/saves/:slotKey", async (request) => {
    const user = await requireAuth(request);
    const { slug, slotKey: rawSlotKey } = request.params as { slug: string; slotKey: string };
    const slotKey = SlotKeySchema.parse(rawSlotKey);
    const project = await getProjectBySlugOrThrow(slug);

    const save = await getCloudSaveSlot({ project, user, slotKey });
    return { save };
  });

  app.put("/api/projects/:slug/saves/:slotKey", async (request) => {
    const user = await requireAuth(request);
    const { slug, slotKey: rawSlotKey } = request.params as { slug: string; slotKey: string };
    const slotKey = SlotKeySchema.parse(rawSlotKey);
    const project = await getProjectBySlugOrThrow(slug);
    const body = UpsertCloudSaveRequestSchema.parse(request.body ?? {});

    return upsertCloudSaveSlot({ project, user, slotKey, body });
  });

  app.delete("/api/projects/:slug/saves/:slotKey", async (request) => {
    const user = await requireAuth(request);
    const { slug, slotKey: rawSlotKey } = request.params as { slug: string; slotKey: string };
    const slotKey = SlotKeySchema.parse(rawSlotKey);
    const project = await getProjectBySlugOrThrow(slug);

    return deleteCloudSaveSlot({ project, user, slotKey });
  });

  app.post("/api/projects/:slug/saves/migrate", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const targetProject = await getProjectBySlugOrThrow(slug);
    const body = MigrateCloudSaveRequestSchema.parse(request.body ?? {});
    const sourceProject = await getProjectBySlugOrThrow(body.sourceProjectSlug);

    const result = await migrateCloudSaveFromAncestor({
      targetProject,
      sourceProject,
      user,
      sourceSlotKey: body.sourceSlotKey,
      targetSlotKey: body.targetSlotKey,
    });

    return reply.status(201).send(result);
  });

  // ============================================================================
  // Ghost Replays (Time-Trial & Speedrun Ghosts)
  // ============================================================================

  app.get("/api/projects/:slug/ghosts", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const query = GhostsQuerySchema.parse(request.query ?? {});
    const project = await getProjectBySlugOrThrow(slug);

    const ghosts = await listGhostReplaysForProject({
      project,
      caller,
      boardKey: query.boardKey,
      scope: query.scope,
      limit: query.limit,
    });

    return { ghosts };
  });

  app.post("/api/projects/:slug/ghosts", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    const body = CreateGhostReplayRequestSchema.parse(request.body ?? {});

    const ghost = await createGhostReplayForProject({ project, user, body });
    return reply.status(201).send({ ghost });
  });
}
