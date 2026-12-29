import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  MAX_CLOUD_SAVE_BYTES,
  MAX_GHOST_FRAMES,
  MAX_GHOST_REPLAY_BYTES,
  type CloudSaveRecord,
  type CreateGhostReplayRequest,
  type GhostReplay,
  type MigratableParentSave,
  type SaveMigrationConfig,
  type UpsertCloudSaveRequest,
} from "@forkplay/shared";
import {
  cloudSaves,
  db,
  forkEdges,
  ghostReplays,
  projectLeaderboards,
  projects,
  users,
} from "../db/index.js";
import { assertProjectVisibleToCaller } from "../routes/helpers.js";
import { AppError } from "../utils/errors.js";

const MAX_LINEAGE_DEPTH = 8;
export const MAX_CLOUD_SAVE_SLOTS_PER_PROJECT = 16;
export const MAX_CLOUD_SAVE_TOTAL_BYTES_PER_PROJECT = 5 * 1024 * 1024;
export const MAX_GHOST_REPLAYS_PER_USER_BOARD = 20;
const FORBIDDEN_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type ProjectRow = typeof projects.$inferSelect;
type UserRow = typeof users.$inferSelect;
type CloudSaveRow = typeof cloudSaves.$inferSelect;

export interface VerifiedAncestorNode {
  project: ProjectRow;
  depth: number;
}

export function isCreatorOrModerator(user: UserRow | null, project: ProjectRow): boolean {
  return Boolean(user && (user.id === project.creatorId || user.isModerator));
}

export function isProjectBlockedStatus(status: ProjectRow["discoveryStatus"]): boolean {
  return status === "FROZEN" || status === "BANNED" || status === "SUSPECTED_PARASITE";
}

export function assertProjectNotBlockedForSdk(project: ProjectRow): void {
  if (project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED") {
    throw new AppError(
      403,
      ApiErrorCode.PROJECT_FROZEN,
      `Project "${project.slug}" is currently ${project.discoveryStatus.toLowerCase()}`,
    );
  }
  if (project.discoveryStatus === "SUSPECTED_PARASITE") {
    throw new AppError(
      403,
      ApiErrorCode.PARASITE_DETECTED,
      `Project "${project.slug}" is under provenance review`,
    );
  }
}

export function assertReadableProject(project: ProjectRow, caller: UserRow | null): void {
  assertProjectNotBlockedForSdk(project);
  assertProjectVisibleToCaller(project, caller);
}

function isLineageProjectAccessible(project: ProjectRow, caller: UserRow | null): boolean {
  if (isProjectBlockedStatus(project.discoveryStatus)) {
    return false;
  }
  if (project.discoveryStatus === "PUBLIC") {
    return true;
  }
  if (project.discoveryStatus === "DRAFT") {
    return isCreatorOrModerator(caller, project);
  }
  return false;
}

function isVerifiedEdge(edge: typeof forkEdges.$inferSelect): boolean {
  return edge.verifiedLineage || edge.badge !== "NONE";
}

export async function walkVerifiedLineageAncestors(
  projectId: string,
  caller: UserRow | null,
  maxDepth = MAX_LINEAGE_DEPTH,
): Promise<VerifiedAncestorNode[]> {
  const ancestors: VerifiedAncestorNode[] = [];
  const visited = new Set<string>([projectId]);
  let currentId = projectId;

  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const [edge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, currentId))
      .limit(1);

    if (!edge || !isVerifiedEdge(edge) || visited.has(edge.parentProjectId)) {
      break;
    }
    visited.add(edge.parentProjectId);

    const [parent] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, edge.parentProjectId))
      .limit(1);

    if (!parent || !isLineageProjectAccessible(parent, caller)) {
      break;
    }

    ancestors.push({ project: parent, depth });
    currentId = parent.id;
  }

  return ancestors;
}

export async function walkVerifiedPublicLineageFamily(
  rootOrFocusProject: ProjectRow,
  maxDepth = MAX_LINEAGE_DEPTH,
): Promise<Map<string, ProjectRow>> {
  const family = new Map<string, ProjectRow>();
  if (rootOrFocusProject.discoveryStatus === "PUBLIC") {
    family.set(rootOrFocusProject.id, rootOrFocusProject);
  }

  // Walk upward to ancestors
  const ancestors = await walkVerifiedLineageAncestors(rootOrFocusProject.id, null, maxDepth);
  for (const anc of ancestors) {
    if (anc.project.discoveryStatus === "PUBLIC") {
      family.set(anc.project.id, anc.project);
    }
  }

  // Walk downward BFS from focus project (and its ancestors if public) using bounded inArray queries
  const seenIds = new Set<string>([rootOrFocusProject.id, ...ancestors.map((a) => a.project.id)]);
  const candidateIds: string[] = [];
  let frontier = Array.from(seenIds);

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth += 1) {
    const levelEdges = await db
      .select()
      .from(forkEdges)
      .where(inArray(forkEdges.parentProjectId, frontier));
    if (levelEdges.length === 0) break;

    const nextFrontier: string[] = [];
    for (const edge of levelEdges) {
      if (!isVerifiedEdge(edge)) continue;
      if (seenIds.has(edge.childProjectId)) continue;
      seenIds.add(edge.childProjectId);
      candidateIds.push(edge.childProjectId);
      nextFrontier.push(edge.childProjectId);
    }
    frontier = nextFrontier;
  }

  if (candidateIds.length > 0) {
    const rows = await db
      .select()
      .from(projects)
      .where(and(inArray(projects.id, candidateIds), eq(projects.discoveryStatus, "PUBLIC")));
    for (const row of rows) {
      family.set(row.id, row);
    }
  }

  return family;
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function serializeAndValidateByteSize(
  payload: unknown,
  maxBytes: number,
  label: string,
): { serialized: string; sizeBytes: number; sha256: string } {
  const serialized = JSON.stringify(payload);
  const sizeBytes = Buffer.byteLength(serialized, "utf8");
  if (sizeBytes > maxBytes) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `${label} exceeds maximum ${maxBytes} bytes (got ${sizeBytes} bytes)`,
    );
  }
  return {
    serialized,
    sizeBytes,
    sha256: sha256Hex(serialized),
  };
}

function formatCloudSaveRecord(
  row: CloudSaveRow,
  projectSlug: string,
  migratedFromProjectSlug: string | null = null,
): CloudSaveRecord {
  return {
    id: row.id,
    userId: row.userId,
    projectId: row.projectId,
    projectSlug,
    slotKey: row.slotKey,
    revision: row.revision,
    schemaVersion: row.schemaVersion,
    lineageRootProjectId: row.lineageRootProjectId ?? null,
    migratedFromProjectId: row.migratedFromProjectId ?? null,
    migratedFromProjectSlug,
    migratedFromSaveId: row.migratedFromSaveId ?? null,
    stateJson: row.stateJson ?? {},
    stateSha256: row.stateSha256,
    sizeBytes: row.sizeBytes,
    playtimeSeconds: row.playtimeSeconds,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function applySaveMigrationTransform(
  sourceState: Record<string, unknown>,
  migration: SaveMigrationConfig | null | undefined,
  sourceSchemaVersion: number,
): { state: Record<string, unknown>; schemaVersion: number } {
  const nextState: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sourceState)) {
    if (FORBIDDEN_RECORD_KEYS.has(k)) continue;
    nextState[k] = structuredClone(v);
  }

  if (!migration) {
    return { state: nextState, schemaVersion: sourceSchemaVersion };
  }

  if (migration.versionFrom !== undefined && migration.versionFrom !== sourceSchemaVersion) {
    // Only apply version-specific renames when versionFrom matches, or always apply defaults
    if (migration.fieldDefaults) {
      for (const [key, defVal] of Object.entries(migration.fieldDefaults)) {
        if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
        if (!Object.prototype.hasOwnProperty.call(nextState, key)) {
          nextState[key] = structuredClone(defVal);
        }
      }
    }
    return {
      state: nextState,
      schemaVersion: migration.versionTo ?? sourceSchemaVersion,
    };
  }

  if (migration.fieldRenames) {
    for (const [oldKey, newKey] of Object.entries(migration.fieldRenames)) {
      if (FORBIDDEN_RECORD_KEYS.has(oldKey) || FORBIDDEN_RECORD_KEYS.has(newKey)) continue;
      if (
        Object.prototype.hasOwnProperty.call(nextState, oldKey) &&
        !Object.prototype.hasOwnProperty.call(nextState, newKey)
      ) {
        nextState[newKey] = nextState[oldKey];
        delete nextState[oldKey];
      }
    }
  }

  if (migration.fieldDefaults) {
    for (const [key, defVal] of Object.entries(migration.fieldDefaults)) {
      if (FORBIDDEN_RECORD_KEYS.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(nextState, key)) {
        nextState[key] = structuredClone(defVal);
      }
    }
  }

  return {
    state: nextState,
    schemaVersion: migration.versionTo ?? sourceSchemaVersion,
  };
}

export async function listCloudSavesForProject(params: {
  project: ProjectRow;
  user: UserRow;
}): Promise<{
  saves: CloudSaveRecord[];
  migratableParentSaves: MigratableParentSave[];
}> {
  const { project, user } = params;
  assertReadableProject(project, user);

  const localRows = await db
    .select()
    .from(cloudSaves)
    .where(and(eq(cloudSaves.userId, user.id), eq(cloudSaves.projectId, project.id)))
    .orderBy(desc(cloudSaves.updatedAt));

  const migratedSourceIds = Array.from(
    new Set(localRows.map((r) => r.migratedFromProjectId).filter((v): v is string => Boolean(v))),
  );
  const migratedSourceSlugMap = new Map<string, string>();
  if (migratedSourceIds.length > 0) {
    const srcProjects = await db
      .select({ id: projects.id, slug: projects.slug })
      .from(projects)
      .where(inArray(projects.id, migratedSourceIds));
    for (const p of srcProjects) {
      migratedSourceSlugMap.set(p.id, p.slug);
    }
  }

  const saves = localRows.map((row) =>
    formatCloudSaveRecord(
      row,
      project.slug,
      row.migratedFromProjectId
        ? (migratedSourceSlugMap.get(row.migratedFromProjectId) ?? null)
        : null,
    ),
  );

  // If the target project itself is blocked, don't advertise migratable parent saves
  if (isProjectBlockedStatus(project.discoveryStatus)) {
    return { saves, migratableParentSaves: [] };
  }

  const ancestors = await walkVerifiedLineageAncestors(project.id, user, MAX_LINEAGE_DEPTH);
  if (ancestors.length === 0) {
    return { saves, migratableParentSaves: [] };
  }

  const ancestorIds = ancestors.map((a) => a.project.id);
  const ancestorById = new Map(ancestors.map((a) => [a.project.id, a]));
  const alreadyMigratedSaveIds = new Set(
    localRows.map((r) => r.migratedFromSaveId).filter((v): v is string => Boolean(v)),
  );
  const localSlotKeys = new Set(localRows.map((r) => r.slotKey));

  const parentSaveRows = await db
    .select()
    .from(cloudSaves)
    .where(and(eq(cloudSaves.userId, user.id), inArray(cloudSaves.projectId, ancestorIds)))
    .orderBy(desc(cloudSaves.updatedAt));

  const migratableParentSaves: MigratableParentSave[] = [];
  for (const row of parentSaveRows) {
    if (alreadyMigratedSaveIds.has(row.id) || localSlotKeys.has(row.slotKey)) {
      continue;
    }
    const anc = ancestorById.get(row.projectId);
    if (!anc) continue;
    migratableParentSaves.push({
      saveId: row.id,
      sourceProjectId: anc.project.id,
      sourceProjectSlug: anc.project.slug,
      sourceProjectTitle: anc.project.title,
      slotKey: row.slotKey,
      revision: row.revision,
      schemaVersion: row.schemaVersion,
      sizeBytes: row.sizeBytes,
      playtimeSeconds: row.playtimeSeconds,
      depth: anc.depth,
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  migratableParentSaves.sort((a, b) => a.depth - b.depth || b.updatedAt.localeCompare(a.updatedAt));

  return { saves, migratableParentSaves };
}

export async function getCloudSaveSlot(params: {
  project: ProjectRow;
  user: UserRow;
  slotKey: string;
}): Promise<CloudSaveRecord | null> {
  const { project, user, slotKey } = params;
  assertReadableProject(project, user);

  const [row] = await db
    .select()
    .from(cloudSaves)
    .where(
      and(
        eq(cloudSaves.userId, user.id),
        eq(cloudSaves.projectId, project.id),
        eq(cloudSaves.slotKey, slotKey),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  let migratedFromSlug: string | null = null;
  if (row.migratedFromProjectId) {
    const [srcProj] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, row.migratedFromProjectId))
      .limit(1);
    migratedFromSlug = srcProj?.slug ?? null;
  }

  return formatCloudSaveRecord(row, project.slug, migratedFromSlug);
}

async function assertCloudSaveQuota(
  executor: Pick<typeof db, "select">,
  params: {
    userId: string;
    projectId: string;
    slotKey: string;
    newSizeBytes: number;
    isNewSlot: boolean;
  },
): Promise<void> {
  const [agg] = await executor
    .select({
      otherSlotsCount: sql<number>`COUNT(*)::int`,
      otherBytes: sql<number>`COALESCE(SUM(${cloudSaves.sizeBytes}), 0)::int`,
    })
    .from(cloudSaves)
    .where(
      and(
        eq(cloudSaves.userId, params.userId),
        eq(cloudSaves.projectId, params.projectId),
        ne(cloudSaves.slotKey, params.slotKey),
      ),
    );

  const otherSlotsCount = agg?.otherSlotsCount ?? 0;
  const otherBytes = agg?.otherBytes ?? 0;

  if (params.isNewSlot && otherSlotsCount >= MAX_CLOUD_SAVE_SLOTS_PER_PROJECT) {
    throw new AppError(
      429,
      "RATE_LIMIT_EXCEEDED",
      `Cloud save slot quota exceeded (max ${MAX_CLOUD_SAVE_SLOTS_PER_PROJECT} slots per project)`,
    );
  }

  if (otherBytes + params.newSizeBytes > MAX_CLOUD_SAVE_TOTAL_BYTES_PER_PROJECT) {
    throw new AppError(
      429,
      "RATE_LIMIT_EXCEEDED",
      `Cloud save storage quota exceeded (max ${MAX_CLOUD_SAVE_TOTAL_BYTES_PER_PROJECT} bytes per project)`,
    );
  }
}

export async function upsertCloudSaveSlot(params: {
  project: ProjectRow;
  user: UserRow;
  slotKey: string;
  body: UpsertCloudSaveRequest;
}): Promise<{ save: CloudSaveRecord; created: boolean }> {
  const { project, user, slotKey, body } = params;
  assertReadableProject(project, user);
  assertProjectNotBlockedForSdk(project);

  // Pre-DB 512 KB byte-length validation
  const { sizeBytes, sha256 } = serializeAndValidateByteSize(
    body.state,
    MAX_CLOUD_SAVE_BYTES,
    "Cloud save stateJson",
  );

  const now = new Date();
  const ancestors = await walkVerifiedLineageAncestors(project.id, user, MAX_LINEAGE_DEPTH);
  const rootProject = ancestors.length > 0 ? ancestors[ancestors.length - 1]!.project : project;

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${user.id}:${project.id}`}))`);

    const [existing] = await tx
      .select()
      .from(cloudSaves)
      .where(
        and(
          eq(cloudSaves.userId, user.id),
          eq(cloudSaves.projectId, project.id),
          eq(cloudSaves.slotKey, slotKey),
        ),
      )
      .limit(1);

    if (existing) {
      if (body.expectedRevision !== undefined && existing.revision !== body.expectedRevision) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Optimistic concurrency conflict on slot "${slotKey}": expected revision ${body.expectedRevision}, current revision is ${existing.revision}`,
          { expectedRevision: body.expectedRevision, currentRevision: existing.revision },
        );
      }

      await assertCloudSaveQuota(tx, {
        userId: user.id,
        projectId: project.id,
        slotKey,
        newSizeBytes: sizeBytes,
        isNewSlot: false,
      });

      const [updated] = await tx
        .update(cloudSaves)
        .set({
          schemaVersion: body.schemaVersion,
          stateJson: body.state,
          stateSha256: sha256,
          sizeBytes,
          playtimeSeconds: Math.max(existing.playtimeSeconds, body.playtimeSeconds),
          revision: existing.revision + 1,
          updatedAt: now,
        })
        .where(and(eq(cloudSaves.id, existing.id), eq(cloudSaves.revision, existing.revision)))
        .returning();

      if (!updated) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Concurrent modification detected on slot "${slotKey}"`,
        );
      }

      return {
        save: formatCloudSaveRecord(updated, project.slug),
        created: false,
      };
    }

    if (body.expectedRevision !== undefined) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Optimistic concurrency conflict on slot "${slotKey}": slot does not exist yet (expected revision ${body.expectedRevision})`,
        { expectedRevision: body.expectedRevision, currentRevision: null },
      );
    }

    await assertCloudSaveQuota(tx, {
      userId: user.id,
      projectId: project.id,
      slotKey,
      newSizeBytes: sizeBytes,
      isNewSlot: true,
    });

    try {
      const [inserted] = await tx
        .insert(cloudSaves)
        .values({
          userId: user.id,
          projectId: project.id,
          slotKey,
          revision: 1,
          schemaVersion: body.schemaVersion,
          lineageRootProjectId: rootProject.id,
          stateJson: body.state,
          stateSha256: sha256,
          sizeBytes,
          playtimeSeconds: body.playtimeSeconds,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!inserted) {
        throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to persist cloud save");
      }

      return {
        save: formatCloudSaveRecord(inserted, project.slug),
        created: true,
      };
    } catch (err) {
      const pgErr = err as { code?: string; cause?: { code?: string } } | null;
      if (pgErr?.code === "23505" || pgErr?.cause?.code === "23505") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Concurrent creation conflict on slot "${slotKey}"`,
        );
      }
      throw err;
    }
  });
}

export async function deleteCloudSaveSlot(params: {
  project: ProjectRow;
  user: UserRow;
  slotKey: string;
}): Promise<{ deleted: boolean; slotKey: string }> {
  const { project, user, slotKey } = params;
  assertReadableProject(project, user);

  const deleted = await db
    .delete(cloudSaves)
    .where(
      and(
        eq(cloudSaves.userId, user.id),
        eq(cloudSaves.projectId, project.id),
        eq(cloudSaves.slotKey, slotKey),
      ),
    )
    .returning({ id: cloudSaves.id });

  return {
    deleted: deleted.length > 0,
    slotKey,
  };
}

export async function migrateCloudSaveFromAncestor(params: {
  targetProject: ProjectRow;
  sourceProject: ProjectRow;
  user: UserRow;
  sourceSlotKey: string;
  targetSlotKey?: string;
}): Promise<{ save: CloudSaveRecord; appliedMigration: boolean }> {
  const { targetProject, sourceProject, user, sourceSlotKey } = params;
  const finalTargetSlotKey = params.targetSlotKey ?? sourceSlotKey;

  assertReadableProject(targetProject, user);
  assertProjectNotBlockedForSdk(targetProject);
  assertProjectVisibleToCaller(sourceProject, user);

  if (isProjectBlockedStatus(sourceProject.discoveryStatus)) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      `Source project "${sourceProject.slug}" is ${sourceProject.discoveryStatus.toLowerCase()} and cannot be used for save migration`,
    );
  }

  if (!isLineageProjectAccessible(sourceProject, user)) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      `Source project "${sourceProject.slug}" is not publicly accessible for save migration`,
    );
  }

  if (sourceProject.id === targetProject.id) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Source and target projects must be different for save migration",
    );
  }

  // Strictly enforce verified ancestor lineage along fork_edges
  const ancestors = await walkVerifiedLineageAncestors(targetProject.id, user, MAX_LINEAGE_DEPTH);
  const matchingAncestor = ancestors.find((a) => a.project.id === sourceProject.id);
  if (!matchingAncestor) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      `Project "${sourceProject.slug}" is not a verified ancestor of "${targetProject.slug}"`,
    );
  }

  const [sourceSave] = await db
    .select()
    .from(cloudSaves)
    .where(
      and(
        eq(cloudSaves.userId, user.id),
        eq(cloudSaves.projectId, sourceProject.id),
        eq(cloudSaves.slotKey, sourceSlotKey),
      ),
    )
    .limit(1);

  if (!sourceSave) {
    throw new AppError(
      404,
      ApiErrorCode.NOT_FOUND,
      `Save slot "${sourceSlotKey}" not found on ancestor "${sourceProject.slug}"`,
    );
  }

  const migrationConfig = targetProject.forkplayJson?.saveMigration ?? null;
  const transformed = applySaveMigrationTransform(
    sourceSave.stateJson ?? {},
    migrationConfig,
    sourceSave.schemaVersion,
  );

  const { sizeBytes, sha256 } = serializeAndValidateByteSize(
    transformed.state,
    MAX_CLOUD_SAVE_BYTES,
    "Migrated cloud save stateJson",
  );

  const rootProject = ancestors[ancestors.length - 1]?.project ?? sourceProject;
  const lineageRootProjectId = sourceSave.lineageRootProjectId ?? rootProject.id;
  const now = new Date();

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`${user.id}:${targetProject.id}`}))`,
    );

    const [existingTarget] = await tx
      .select()
      .from(cloudSaves)
      .where(
        and(
          eq(cloudSaves.userId, user.id),
          eq(cloudSaves.projectId, targetProject.id),
          eq(cloudSaves.slotKey, finalTargetSlotKey),
        ),
      )
      .limit(1);

    if (existingTarget) {
      await assertCloudSaveQuota(tx, {
        userId: user.id,
        projectId: targetProject.id,
        slotKey: finalTargetSlotKey,
        newSizeBytes: sizeBytes,
        isNewSlot: false,
      });

      const [updated] = await tx
        .update(cloudSaves)
        .set({
          revision: existingTarget.revision + 1,
          schemaVersion: transformed.schemaVersion,
          lineageRootProjectId,
          migratedFromProjectId: sourceProject.id,
          migratedFromSaveId: sourceSave.id,
          stateJson: transformed.state,
          stateSha256: sha256,
          sizeBytes,
          playtimeSeconds: Math.max(existingTarget.playtimeSeconds, sourceSave.playtimeSeconds),
          updatedAt: now,
        })
        .where(eq(cloudSaves.id, existingTarget.id))
        .returning();

      return {
        save: formatCloudSaveRecord(updated!, targetProject.slug, sourceProject.slug),
        appliedMigration: Boolean(migrationConfig),
      };
    }

    await assertCloudSaveQuota(tx, {
      userId: user.id,
      projectId: targetProject.id,
      slotKey: finalTargetSlotKey,
      newSizeBytes: sizeBytes,
      isNewSlot: true,
    });

    const [inserted] = await tx
      .insert(cloudSaves)
      .values({
        userId: user.id,
        projectId: targetProject.id,
        slotKey: finalTargetSlotKey,
        revision: 1,
        schemaVersion: transformed.schemaVersion,
        lineageRootProjectId,
        migratedFromProjectId: sourceProject.id,
        migratedFromSaveId: sourceSave.id,
        stateJson: transformed.state,
        stateSha256: sha256,
        sizeBytes,
        playtimeSeconds: sourceSave.playtimeSeconds,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return {
      save: formatCloudSaveRecord(inserted!, targetProject.slug, sourceProject.slug),
      appliedMigration: Boolean(migrationConfig),
    };
  });
}

export async function createGhostReplayForProject(params: {
  project: ProjectRow;
  user: UserRow;
  body: CreateGhostReplayRequest;
}): Promise<GhostReplay> {
  const { project, user, body } = params;
  assertReadableProject(project, user);
  assertProjectNotBlockedForSdk(project);

  if (body.frames.length > MAX_GHOST_FRAMES) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      `Ghost replay exceeds maximum ${MAX_GHOST_FRAMES} frames`,
    );
  }

  const { sha256 } = serializeAndValidateByteSize(
    body.frames,
    MAX_GHOST_REPLAY_BYTES,
    "Ghost replay framesJson",
  );

  const inserted = await db.transaction(async (tx) => {
    const [created] = await tx
      .insert(ghostReplays)
      .values({
        projectId: project.id,
        userId: user.id,
        boardKey: body.boardKey,
        title: body.title,
        durationMs: body.durationMs,
        score: body.score,
        tickRateHz: body.tickRateHz,
        framesJson: body.frames,
        framesSha256: sha256,
        metadataJson: body.metadata ?? {},
      })
      .returning();

    if (!created) {
      return null;
    }

    const [board] = await tx
      .select({ sortDirection: projectLeaderboards.sortDirection })
      .from(projectLeaderboards)
      .where(
        and(
          eq(projectLeaderboards.projectId, project.id),
          eq(projectLeaderboards.boardKey, body.boardKey),
        ),
      )
      .limit(1);

    const scoreOrder =
      board?.sortDirection === "ASC" ? asc(ghostReplays.score) : desc(ghostReplays.score);

    const allUserBoardGhosts = await tx
      .select({ id: ghostReplays.id })
      .from(ghostReplays)
      .where(
        and(
          eq(ghostReplays.userId, user.id),
          eq(ghostReplays.projectId, project.id),
          eq(ghostReplays.boardKey, body.boardKey),
        ),
      )
      .orderBy(scoreOrder, desc(ghostReplays.createdAt));

    if (allUserBoardGhosts.length > MAX_GHOST_REPLAYS_PER_USER_BOARD) {
      const idsToPrune = allUserBoardGhosts
        .slice(MAX_GHOST_REPLAYS_PER_USER_BOARD)
        .map((g) => g.id);
      await tx.delete(ghostReplays).where(inArray(ghostReplays.id, idsToPrune));
    }

    return created;
  });

  if (!inserted) {
    throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to save ghost replay");
  }

  return {
    id: inserted.id,
    projectId: inserted.projectId,
    projectSlug: project.slug,
    projectTitle: project.title,
    userId: user.id,
    displayName: user.displayName,
    boardKey: inserted.boardKey,
    title: inserted.title,
    durationMs: inserted.durationMs,
    score: inserted.score,
    tickRateHz: inserted.tickRateHz,
    framesJson: inserted.framesJson ?? [],
    framesSha256: inserted.framesSha256,
    metadataJson: inserted.metadataJson ?? {},
    scope: "LOCAL",
    createdAt: inserted.createdAt.toISOString(),
  };
}

export async function listGhostReplaysForProject(params: {
  project: ProjectRow;
  caller: UserRow | null;
  boardKey: string;
  scope: "local" | "lineage";
  limit: number;
}): Promise<GhostReplay[]> {
  const { project, caller, boardKey, scope, limit } = params;
  assertReadableProject(project, caller);
  assertProjectNotBlockedForSdk(project);

  let targetProjectIds: string[];
  if (scope === "local") {
    targetProjectIds = [project.id];
  } else {
    const family = await walkVerifiedPublicLineageFamily(project, MAX_LINEAGE_DEPTH);
    if (project.discoveryStatus === "DRAFT" && isCreatorOrModerator(caller, project)) {
      // Creator viewing their own DRAFT project gets local ghosts plus verified PUBLIC lineage
      family.set(project.id, project);
    }
    targetProjectIds = Array.from(family.keys());
  }

  if (targetProjectIds.length === 0) {
    return [];
  }

  const rows = await db
    .select({
      ghost: ghostReplays,
      proj: {
        id: projects.id,
        slug: projects.slug,
        title: projects.title,
        discoveryStatus: projects.discoveryStatus,
      },
      user: {
        id: users.id,
        displayName: users.displayName,
      },
    })
    .from(ghostReplays)
    .innerJoin(projects, eq(ghostReplays.projectId, projects.id))
    .innerJoin(users, eq(ghostReplays.userId, users.id))
    .where(
      and(inArray(ghostReplays.projectId, targetProjectIds), eq(ghostReplays.boardKey, boardKey)),
    )
    .orderBy(desc(ghostReplays.score), desc(ghostReplays.createdAt))
    .limit(limit);

  // Defense-in-depth status filtering
  return rows
    .filter((r) => {
      if (isProjectBlockedStatus(r.proj.discoveryStatus)) return false;
      if (r.proj.discoveryStatus === "DRAFT") {
        return r.proj.id === project.id && isCreatorOrModerator(caller, project);
      }
      return r.proj.discoveryStatus === "PUBLIC";
    })
    .map((r) => ({
      id: r.ghost.id,
      projectId: r.ghost.projectId,
      projectSlug: r.proj.slug,
      projectTitle: r.proj.title,
      userId: r.user.id,
      displayName: r.user.displayName,
      boardKey: r.ghost.boardKey,
      title: r.ghost.title,
      durationMs: r.ghost.durationMs,
      score: r.ghost.score,
      tickRateHz: r.ghost.tickRateHz,
      framesJson: r.ghost.framesJson ?? [],
      framesSha256: r.ghost.framesSha256,
      metadataJson: r.ghost.metadataJson ?? {},
      scope: r.proj.id === project.id ? "LOCAL" : "INHERITED",
      createdAt: r.ghost.createdAt.toISOString(),
    }));
}
