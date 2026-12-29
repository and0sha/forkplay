import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  compareFingerprints,
  computeFileWinnowingHashes,
  computeStructuralWinnowingHashes,
  extractSimHashBuckets,
  fingerprintCodebase,
  OctokitClient,
  WINNOWING_K,
  WINNOWING_W,
  type CodebaseFingerprint,
  type SourceFileInput,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  curationEntries,
  db,
  disputes,
  forkEdges,
  projectFingerprints,
  projects,
  provenanceReports,
  splitConfigs,
  type DbExecutor,
} from "../db/index.js";
import { executeSetCurationLock, executeSetListingBondLock } from "./blockchain/client.js";
import { dispatchNotification } from "./notifications/dispatcher.js";

export async function upsertProjectFingerprint(
  executor: DbExecutor,
  projectId: string,
  files: readonly SourceFileInput[],
): Promise<CodebaseFingerprint> {
  const fp = fingerprintCodebase(files);
  const bands = extractSimHashBuckets(fp.simhash64);

  await executor
    .insert(projectFingerprints)
    .values({
      projectId,
      simhash64: fp.simhash64,
      band0: bands[0] ?? null,
      band1: bands[1] ?? null,
      band2: bands[2] ?? null,
      band3: bands[3] ?? null,
      winnowingHashesJson: fp.winnowingHashes,
      fileCount: fp.fileCount,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: projectFingerprints.projectId,
      set: {
        simhash64: fp.simhash64,
        band0: bands[0] ?? null,
        band1: bands[1] ?? null,
        band2: bands[2] ?? null,
        band3: bands[3] ?? null,
        winnowingHashesJson: fp.winnowingHashes,
        fileCount: fp.fileCount,
        updatedAt: new Date(),
      },
    });
  return fp;
}

export interface ProvenanceScanOutcome {
  candidateProjectId: string;
  candidateSlug: string;
  hasUpstreamSplit: boolean;
  isSuspectedParasite: boolean;
  highestMatch: {
    matchedProjectId: string;
    matchedProjectSlug: string;
    jaccardScore: number;
    simhashDistance: number;
    matchedFileCount: number;
    sampleMatchedHashes: string[];
    reportId: string;
  } | null;
  reports: Array<typeof provenanceReports.$inferSelect>;
}

export function selectWinnowingPrefilterSamples(params: {
  files?: readonly SourceFileInput[];
  fallbackHashes: readonly string[];
  maxTotalSamples?: number;
}): string[] {
  const sampleSet = new Set<string>();

  if (params.files && params.files.length > 0) {
    const perFile = params.files
      .map((file) => {
        const raw = computeFileWinnowingHashes(file.content, WINNOWING_K, WINNOWING_W, file.path);
        const struct = computeStructuralWinnowingHashes(
          file.content,
          WINNOWING_K,
          WINNOWING_W,
          file.path,
        );
        return { raw, struct, total: raw.length + struct.length };
      })
      .filter((entry) => entry.total > 0);

    if (perFile.length > 0) {
      const budget = Math.min(400, Math.max(params.maxTotalSamples ?? 128, perFile.length * 2));
      const totalFileHashes = perFile.reduce((acc, f) => acc + f.total, 0);

      // Step 1: Guarantee coverage from every non-empty file so boilerplate cannot dilute core files
      for (const fileHashes of perFile) {
        if (fileHashes.raw.length > 0) {
          sampleSet.add(fileHashes.raw[0]!);
          if (fileHashes.raw.length > 2 && sampleSet.size < budget) {
            sampleSet.add(fileHashes.raw[Math.floor(fileHashes.raw.length / 2)]!);
          }
        }
        if (fileHashes.struct.length > 0 && sampleSet.size < budget) {
          sampleSet.add(fileHashes.struct[0]!);
        }
      }

      // Step 2: Distribute remaining budget proportionally by file hash count
      const remaining = Math.max(0, budget - sampleSet.size);
      if (remaining > 0 && totalFileHashes > 0) {
        for (const fileHashes of perFile) {
          if (sampleSet.size >= budget) break;
          const fileQuota = Math.max(
            1,
            Math.floor((remaining * fileHashes.total) / totalFileHashes),
          );
          const combined = [...fileHashes.raw, ...fileHashes.struct];
          const take = Math.min(fileQuota, combined.length);
          for (let i = 0; i < take && sampleSet.size < budget; i += 1) {
            const idx = Math.floor((i * combined.length) / take);
            const h = combined[idx];
            if (h) sampleSet.add(h);
          }
        }
      }

      if (sampleSet.size > 0) {
        return Array.from(sampleSet);
      }
    }
  }

  const totalHashes = params.fallbackHashes.length;
  const maxSamples = Math.min(params.maxTotalSamples ?? 96, totalHashes);
  for (let i = 0; i < maxSamples; i += 1) {
    const idx = Math.floor((i * totalHashes) / maxSamples);
    const h = params.fallbackHashes[idx];
    if (h) sampleSet.add(h);
  }
  return Array.from(sampleSet);
}

export async function lockProjectStakesAndBond(projectId: string): Promise<void> {
  const [project] = await db
    .select({ onChainProjectId: projects.onChainProjectId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (project?.onChainProjectId) {
    await executeSetListingBondLock(project.onChainProjectId as `0x${string}`, true);
  }

  const activeStakes = await db
    .select({ onChainStakeId: curationEntries.onChainStakeId })
    .from(curationEntries)
    .where(
      and(
        eq(curationEntries.projectId, projectId),
        inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
      ),
    );

  for (const stake of activeStakes) {
    if (stake.onChainStakeId) {
      await executeSetCurationLock(stake.onChainStakeId as `0x${string}`, true);
    }
  }
}

export async function scanProjectProvenance(params: {
  candidateProjectId: string;
  files?: readonly SourceFileInput[];
  triggeredByUserId?: string;
}): Promise<ProvenanceScanOutcome> {
  const [candidate] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, params.candidateProjectId))
    .limit(1);

  if (!candidate) {
    throw new Error(`Candidate project not found: ${params.candidateProjectId}`);
  }

  let candidateFp: CodebaseFingerprint | null = null;
  if (params.files && params.files.length > 0) {
    candidateFp = await upsertProjectFingerprint(db, candidate.id, params.files);
  } else {
    const [existingFp] = await db
      .select()
      .from(projectFingerprints)
      .where(eq(projectFingerprints.projectId, candidate.id))
      .limit(1);

    if (existingFp) {
      candidateFp = {
        simhash64: existingFp.simhash64,
        winnowingHashes: existingFp.winnowingHashesJson,
        fileCount: existingFp.fileCount,
      };
    } else if (env.GITHUB_TOKEN) {
      const octokit = new OctokitClient({ token: env.GITHUB_TOKEN });
      const fetched = await octokit.fetchRepoSourceSnapshot(
        candidate.githubOwner,
        candidate.githubRepo,
      );
      if (fetched.length > 0) {
        candidateFp = await upsertProjectFingerprint(db, candidate.id, fetched);
      }
    }
  }

  // Compute hasUpstreamSplit strictly from confirmed DB forkEdges + splitConfigs (never unverified forkplayJson)
  const ancestorIds = new Set<string>();
  let cursor: string | undefined = candidate.id;
  let hasPositiveUpstreamBps = false;
  const visitedAncestors = new Set<string>([candidate.id]);
  for (let depth = 0; depth < 12 && cursor; depth += 1) {
    const [edge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, cursor))
      .limit(1);
    if (!edge) break;
    if (edge.upstreamBps > 0) {
      hasPositiveUpstreamBps = true;
    }
    if (visitedAncestors.has(edge.parentProjectId)) break;
    visitedAncestors.add(edge.parentProjectId);
    ancestorIds.add(edge.parentProjectId);
    cursor = edge.parentProjectId;
  }

  const [candidateSplitCfg] = await db
    .select({ depth: splitConfigs.depth })
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, candidate.id))
    .limit(1);

  const hasUpstreamSplit =
    ancestorIds.size > 0 && hasPositiveUpstreamBps && (candidateSplitCfg?.depth ?? 0) > 0;

  if (!candidateFp || candidateFp.winnowingHashes.length === 0) {
    return {
      candidateProjectId: candidate.id,
      candidateSlug: candidate.slug,
      hasUpstreamSplit,
      isSuspectedParasite: false,
      highestMatch: null,
      reports: [],
    };
  }

  // Pre-filter candidate references in SQL via LSH bands, 64-bit SimHash Hamming <= 24, or proportional per-file Winnowing overlap
  const candidateBands = extractSimHashBuckets(candidateFp.simhash64);
  const sampleHashes = selectWinnowingPrefilterSamples({
    files: params.files,
    fallbackHashes: candidateFp.winnowingHashes,
  });

  const prefilterClauses = [
    eq(projectFingerprints.band0, candidateBands[0] ?? ""),
    eq(projectFingerprints.band1, candidateBands[1] ?? ""),
    eq(projectFingerprints.band2, candidateBands[2] ?? ""),
    eq(projectFingerprints.band3, candidateBands[3] ?? ""),
  ];

  if (/^[0-9a-fA-F]{16}$/.test(candidateFp.simhash64)) {
    prefilterClauses.push(
      sql`(${projectFingerprints.simhash64} ~ '^[0-9a-fA-F]{16}$' AND bit_count((('x' || ${projectFingerprints.simhash64})::bit(64) # ('x' || ${candidateFp.simhash64})::bit(64))) <= 24)`,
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

  const refVisibilityCond = params.triggeredByUserId
    ? or(eq(projects.discoveryStatus, "PUBLIC"), eq(projects.creatorId, params.triggeredByUserId))
    : eq(projects.discoveryStatus, "PUBLIC");

  const references = await db
    .select({
      fingerprint: projectFingerprints,
      project: projects,
    })
    .from(projectFingerprints)
    .innerJoin(projects, eq(projectFingerprints.projectId, projects.id))
    .where(
      and(
        ne(projectFingerprints.projectId, candidate.id),
        refVisibilityCond,
        or(...prefilterClauses),
      ),
    )
    .limit(200);

  const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
  let githubParentFullName: string | null = null;
  try {
    const lineage = await octokit.getRepoLineage(candidate.githubOwner, candidate.githubRepo);
    if (lineage.parent) {
      githubParentFullName = `${lineage.parent.owner}/${lineage.parent.repo}`.toLowerCase();
    }
  } catch {
    githubParentFullName = null;
  }

  const createdReports: Array<typeof provenanceReports.$inferSelect> = [];
  let topSuspect: {
    matchedProject: typeof projects.$inferSelect;
    jaccardScore: number;
    simhashDistance: number;
    matchedFileCount: number;
    sampleMatchedHashes: string[];
    report: typeof provenanceReports.$inferSelect;
  } | null = null;

  for (const ref of references) {
    // Do not flag legitimate registered ancestors
    if (ancestorIds.has(ref.project.id)) continue;

    const comparison = compareFingerprints(
      candidateFp,
      {
        simhash64: ref.fingerprint.simhash64,
        winnowingHashes: ref.fingerprint.winnowingHashesJson,
        fileCount: ref.fingerprint.fileCount,
      },
      { hasUpstream: false },
    );

    const refFullName = `${ref.project.githubOwner}/${ref.project.githubRepo}`.toLowerCase();
    const githubLineageMatch = githubParentFullName === refFullName;

    const verdict = comparison.isSuspectedParasite
      ? "SUSPECTED_PARASITE"
      : hasUpstreamSplit
        ? "RESOLVED_SPLIT"
        : "CLEAN";

    if (comparison.isSuspectedParasite || comparison.jaccardScore >= 0.15) {
      const [insertedReport] = await db
        .insert(provenanceReports)
        .values({
          candidateProjectId: candidate.id,
          matchedProjectId: ref.project.id,
          jaccardScore: comparison.jaccardScore,
          simhashDistance: comparison.simhashDistance,
          matchedFileCount: comparison.matchedFileCount,
          matchedKgramsJson: comparison.sampleMatchedHashes,
          githubLineageMatch,
          verdict,
        })
        .returning();

      if (insertedReport) {
        createdReports.push(insertedReport);
        if (
          comparison.isSuspectedParasite &&
          (!topSuspect || comparison.jaccardScore > topSuspect.jaccardScore)
        ) {
          topSuspect = {
            matchedProject: ref.project,
            jaccardScore: comparison.jaccardScore,
            simhashDistance: comparison.simhashDistance,
            matchedFileCount: comparison.matchedFileCount,
            sampleMatchedHashes: comparison.sampleMatchedHashes,
            report: insertedReport,
          };
        }
      }
    }
  }

  if (topSuspect) {
    await db
      .update(projects)
      .set({
        discoveryStatus: "SUSPECTED_PARASITE",
        updatedAt: new Date(),
      })
      .where(eq(projects.id, candidate.id));

    const existingOpenDisputes = await db
      .select({
        id: disputes.id,
        evidenceJson: disputes.evidenceJson,
        reportMatchedProjectId: provenanceReports.matchedProjectId,
      })
      .from(disputes)
      .leftJoin(provenanceReports, eq(disputes.provenanceReportId, provenanceReports.id))
      .where(and(eq(disputes.projectId, candidate.id), eq(disputes.status, "OPEN")));

    const hasOpenDisputeForMatch = existingOpenDisputes.some((d) => {
      if (d.reportMatchedProjectId === topSuspect!.matchedProject.id) {
        return true;
      }
      const ev = d.evidenceJson as Record<string, unknown> | null;
      return (
        ev?.matchedProjectId === topSuspect!.matchedProject.id ||
        ev?.matchedProjectSlug === topSuspect!.matchedProject.slug
      );
    });

    if (!hasOpenDisputeForMatch) {
      const disputeReporterId = params.triggeredByUserId ?? topSuspect.matchedProject.creatorId;
      const newEvidenceJson: Record<string, unknown> = {
        matchedProjectId: topSuspect.matchedProject.id,
        matchedProjectSlug: topSuspect.matchedProject.slug,
        jaccardScore: topSuspect.jaccardScore,
        simhashDistance: topSuspect.simhashDistance,
        matchedFileCount: topSuspect.matchedFileCount,
        sampleMatchedHashes: topSuspect.sampleMatchedHashes,
        _authorizedLock: true,
      };

      const [existingOpenByReporter] = await db
        .select()
        .from(disputes)
        .where(
          and(
            eq(disputes.projectId, candidate.id),
            eq(disputes.reporterId, disputeReporterId),
            eq(disputes.status, "OPEN"),
          ),
        )
        .limit(1);

      if (existingOpenByReporter) {
        await db
          .update(disputes)
          .set({
            provenanceReportId: topSuspect.report.id,
            evidenceJson: {
              ...((existingOpenByReporter.evidenceJson as Record<string, unknown> | null) ?? {}),
              ...newEvidenceJson,
            },
          })
          .where(eq(disputes.id, existingOpenByReporter.id));
      } else {
        try {
          await db.insert(disputes).values({
            projectId: candidate.id,
            reporterId: disputeReporterId,
            provenanceReportId: topSuspect.report.id,
            reason: `Automated Winnowing/SimHash provenance scan flagged ${candidate.slug} (${Math.round(topSuspect.jaccardScore * 100)}% Jaccard, SimHash distance ${topSuspect.simhashDistance}) matching ${topSuspect.matchedProject.slug} without an upstream split.`,
            evidenceJson: newEvidenceJson,
            status: "OPEN",
          });
        } catch (err) {
          const pgCode =
            (err as { code?: string; cause?: { code?: string } })?.code ??
            (err as { cause?: { code?: string } })?.cause?.code;
          if (pgCode !== "23505") {
            throw err;
          }
          const [concurrentOpen] = await db
            .select()
            .from(disputes)
            .where(
              and(
                eq(disputes.projectId, candidate.id),
                eq(disputes.reporterId, disputeReporterId),
                eq(disputes.status, "OPEN"),
              ),
            )
            .limit(1);
          if (concurrentOpen) {
            await db
              .update(disputes)
              .set({
                provenanceReportId: topSuspect.report.id,
                evidenceJson: {
                  ...((concurrentOpen.evidenceJson as Record<string, unknown> | null) ?? {}),
                  ...newEvidenceJson,
                },
              })
              .where(eq(disputes.id, concurrentOpen.id));
          }
        }
      }

      await lockProjectStakesAndBond(candidate.id);

      await dispatchNotification({
        userId: topSuspect.matchedProject.creatorId,
        projectId: topSuspect.matchedProject.id,
        type: "PARASITE_ALERT",
        title: `Parasitic Fork Alert: ${candidate.title}`,
        body: `Codebase scan detected ${Math.round(topSuspect.jaccardScore * 100)}% Winnowing k-gram overlap with ${topSuspect.matchedProject.title} without an upstream revenue split.`,
        payloadJson: {
          candidateProjectSlug: candidate.slug,
          matchedProjectSlug: topSuspect.matchedProject.slug,
          jaccardScore: topSuspect.jaccardScore,
          simhashDistance: topSuspect.simhashDistance,
          reportId: topSuspect.report.id,
        },
      });
    } else {
      await lockProjectStakesAndBond(candidate.id);
    }
  }

  return {
    candidateProjectId: candidate.id,
    candidateSlug: candidate.slug,
    hasUpstreamSplit,
    isSuspectedParasite: Boolean(topSuspect),
    highestMatch: topSuspect
      ? {
          matchedProjectId: topSuspect.matchedProject.id,
          matchedProjectSlug: topSuspect.matchedProject.slug,
          jaccardScore: topSuspect.jaccardScore,
          simhashDistance: topSuspect.simhashDistance,
          matchedFileCount: topSuspect.matchedFileCount,
          sampleMatchedHashes: topSuspect.sampleMatchedHashes,
          reportId: topSuspect.report.id,
        }
      : null,
    reports: createdReports,
  };
}
