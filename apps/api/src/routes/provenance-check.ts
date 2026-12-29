import type { FastifyInstance } from "fastify";
import { and, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { ApiErrorCode, SlugSchema, SourceFileSnapshotSchema } from "@forkplay/shared";
import {
  compareFingerprints,
  extractSimHashBuckets,
  fingerprintCodebase,
} from "@forkplay/provenance";
import { db, forkEdges, projectFingerprints, projects } from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { selectWinnowingPrefilterSamples } from "../services/provenance.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";

const CheckLocalProvenanceRequestSchema = z.object({
  files: z.array(SourceFileSnapshotSchema).min(1).max(200),
  parentSlug: SlugSchema.optional(),
});

export async function provenanceCheckRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/fingerprint", async (request) => {
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.discoveryStatus !== "PUBLIC") {
      const caller = await optionalAuth(request);
      const allowed = Boolean(caller && (caller.isModerator || caller.id === project.creatorId));
      if (!allowed) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
      }
    }

    const [fp] = await db
      .select()
      .from(projectFingerprints)
      .where(eq(projectFingerprints.projectId, project.id))
      .limit(1);

    if (!fp) {
      throw new AppError(
        404,
        ApiErrorCode.NOT_FOUND,
        `No provenance fingerprint indexed for "${slug}"`,
      );
    }

    return {
      slug: project.slug,
      simhash64: fp.simhash64,
      winnowingHashes: fp.winnowingHashesJson,
      fileCount: fp.fileCount,
    };
  });

  app.post("/api/provenance/check-local", async (request) => {
    const caller = await requireAuth(request);
    const body = CheckLocalProvenanceRequestSchema.parse(request.body);
    const localFp = fingerprintCodebase(body.files);

    const ancestorIds = new Set<string>();
    let resolvedParentSlug: string | null = null;

    if (body.parentSlug) {
      const parentProject = await getProjectBySlugOrThrow(body.parentSlug);
      assertProjectVisibleToCaller(parentProject, caller);
      resolvedParentSlug = parentProject.slug;
      ancestorIds.add(parentProject.id);

      let cursor: string | undefined = parentProject.id;
      for (let depth = 0; depth < 12 && cursor; depth += 1) {
        const edgeRows: Array<{ parentProjectId: string }> = await db
          .select({ parentProjectId: forkEdges.parentProjectId })
          .from(forkEdges)
          .where(eq(forkEdges.childProjectId, cursor))
          .limit(1);
        const nextParent: string | undefined = edgeRows[0]?.parentProjectId;
        if (!nextParent || ancestorIds.has(nextParent)) break;
        ancestorIds.add(nextParent);
        cursor = nextParent;
      }
    }

    if (localFp.winnowingHashes.length === 0) {
      return {
        simhash64: localFp.simhash64,
        fileCount: localFp.fileCount,
        parentSlug: resolvedParentSlug,
        hasUpstreamDeclaration: Boolean(resolvedParentSlug),
        isSuspectedParasite: false,
        highestMatch: null,
        matches: [],
      };
    }

    const candidateBands = extractSimHashBuckets(localFp.simhash64);
    const sampleHashes = selectWinnowingPrefilterSamples({
      files: body.files,
      fallbackHashes: localFp.winnowingHashes,
    });

    const prefilterClauses = [
      eq(projectFingerprints.band0, candidateBands[0] ?? ""),
      eq(projectFingerprints.band1, candidateBands[1] ?? ""),
      eq(projectFingerprints.band2, candidateBands[2] ?? ""),
      eq(projectFingerprints.band3, candidateBands[3] ?? ""),
    ];

    if (/^[0-9a-fA-F]{16}$/.test(localFp.simhash64)) {
      prefilterClauses.push(
        sql`(${projectFingerprints.simhash64} ~ '^[0-9a-fA-F]{16}$' AND bit_count((('x' || ${projectFingerprints.simhash64})::bit(64) # ('x' || ${localFp.simhash64})::bit(64))) <= 24)`,
      );
    }

    if (sampleHashes.length > 0) {
      prefilterClauses.push(
        sql`jsonb_exists_any(${projectFingerprints.winnowingHashesJson}, ARRAY[${sql.join(
          sampleHashes.map((h) => sql`${h}`),
          sql`, `,
        )}]::text[])`,
      );
    }

    const references = await db
      .select({
        fingerprint: projectFingerprints,
        project: projects,
      })
      .from(projectFingerprints)
      .innerJoin(projects, eq(projectFingerprints.projectId, projects.id))
      .where(and(eq(projects.discoveryStatus, "PUBLIC"), or(...prefilterClauses)))
      .limit(200);

    const matches = references
      .filter((ref) => !ancestorIds.has(ref.project.id))
      .map((ref) => {
        const cmp = compareFingerprints(
          localFp,
          {
            simhash64: ref.fingerprint.simhash64,
            winnowingHashes: ref.fingerprint.winnowingHashesJson,
            fileCount: ref.fingerprint.fileCount,
          },
          { hasUpstream: false },
        );
        return {
          matchedProjectId: ref.project.id,
          matchedProjectSlug: ref.project.slug,
          matchedProjectTitle: ref.project.title,
          jaccardScore: cmp.jaccardScore,
          simhashDistance: cmp.simhashDistance,
          matchedFileCount: cmp.matchedFileCount,
          sampleMatchedHashes: cmp.sampleMatchedHashes,
          isSuspectedParasite: cmp.isSuspectedParasite,
        };
      })
      .filter((m) => m.isSuspectedParasite || m.jaccardScore >= 0.1)
      .sort((a, b) => b.jaccardScore - a.jaccardScore);

    return {
      simhash64: localFp.simhash64,
      fileCount: localFp.fileCount,
      parentSlug: resolvedParentSlug,
      hasUpstreamDeclaration: Boolean(resolvedParentSlug),
      isSuspectedParasite: matches.some((m) => m.isSuspectedParasite),
      highestMatch: matches[0] ?? null,
      matches: matches.slice(0, 10),
    };
  });
}
