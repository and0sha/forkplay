import type { FastifyInstance } from "fastify";
import { and, desc, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  computeOnChainProjectId,
  computeRequiredUpstreamBps,
  CreateDisputeRequestSchema,
  formatBaseUnitsToUsdc,
  listingAndCurationStakeAbi,
  MAX_DAG_DEPTH,
  MAX_UPSTREAM_BPS,
  ProvenanceScanRequestSchema,
  ResolveDisputeRequestSchema,
  TxHashSchema,
  ZERO_ADDRESS,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import {
  curationEntries,
  db,
  disputes,
  forkEdges,
  pendingSplitAttachments,
  projects,
  provenanceReports,
  splitConfigs,
  splitRecipients,
  sql as pgSql,
  users,
} from "../db/index.js";
import {
  optionalAuth,
  requireAuth,
  requireModerator,
  toUserSummary,
} from "../services/auth/session.js";
import {
  contractAddresses,
  ensureSlashTargetsReady,
  executeAttachUpstreamSplitWithReceipt,
  executeSetCurationLock,
  executeSetListingBondLock,
  executeSlashCurationWithReceipt,
  executeSlashListingBond,
  getSlasherAccount,
  isRpcAvailable,
  readOnChainListingBond,
  recordIndexedEventTx,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { lockProjectStakesAndBond, scanProjectProvenance } from "../services/provenance.js";
import { AppError } from "../utils/errors.js";
import {
  assertProjectVisibleToCaller,
  buildSplitsFromProjectChain,
  getFlattenedSplitsForProject,
  getProjectBySlugOrThrow,
  getProjectPayoutAddress,
  recomputeDescendantSplits,
  resolveRootInfoForProject,
} from "./helpers.js";

async function wouldCreateCycle(childId: string, parentId: string): Promise<boolean> {
  if (childId === parentId) return true;
  let cursor: string | undefined = parentId;
  const visited = new Set<string>();
  for (let depth = 0; depth < 32 && cursor && !visited.has(cursor); depth += 1) {
    if (cursor === childId) return true;
    visited.add(cursor);
    const [edge] = await db
      .select({ parentProjectId: forkEdges.parentProjectId })
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, cursor))
      .limit(1);
    cursor = edge?.parentProjectId;
  }
  return false;
}

const DisputesListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});

export async function provenanceRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/provenance/scan", async (request) => {
    const user = await requireAuth(request);
    const body = ProvenanceScanRequestSchema.parse(request.body);
    const candidate = await getProjectBySlugOrThrow(body.candidateProjectSlug);
    assertProjectVisibleToCaller(candidate, user);

    const canSubmitInlineFiles =
      user.isModerator ||
      (user.id === candidate.creatorId &&
        (candidate.discoveryStatus === "DRAFT" || candidate.discoveryStatus === "PENDING_BOND"));

    if (body.files && body.files.length > 0 && !canSubmitInlineFiles) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Inline source files can only be supplied by the creator in DRAFT/PENDING_BOND or by a moderator",
      );
    }

    return scanProjectProvenance({
      candidateProjectId: candidate.id,
      files: canSubmitInlineFiles ? body.files : undefined,
      triggeredByUserId: user.id,
    });
  });

  app.get("/api/disputes", async (request) => {
    const caller = await optionalAuth(request);
    const query = DisputesListQuerySchema.parse(request.query ?? {});
    const visibilityCond = caller?.isModerator
      ? undefined
      : caller
        ? or(
            inArray(projects.discoveryStatus, ["PUBLIC", "SUSPECTED_PARASITE"]),
            eq(projects.creatorId, caller.id),
          )
        : inArray(projects.discoveryStatus, ["PUBLIC", "SUSPECTED_PARASITE"]);

    const rows = await db
      .select({
        dispute: disputes,
        project: {
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          discoveryStatus: projects.discoveryStatus,
          listingBondStatus: projects.listingBondStatus,
          creatorId: projects.creatorId,
        },
        reporter: users,
      })
      .from(disputes)
      .innerJoin(projects, eq(disputes.projectId, projects.id))
      .innerJoin(users, eq(disputes.reporterId, users.id))
      .where(visibilityCond)
      .orderBy(desc(disputes.createdAt))
      .limit(query.limit)
      .offset(query.offset);

    const reportIds = Array.from(
      new Set(
        rows
          .map((r) => r.dispute.provenanceReportId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    );
    const reports =
      reportIds.length > 0
        ? await db.select().from(provenanceReports).where(inArray(provenanceReports.id, reportIds))
        : [];
    const reportById = new Map(reports.map((r) => [r.id, r]));

    return {
      disputes: rows.map((r) => ({
        ...r.dispute,
        project: r.project,
        reporter: toUserSummary(r.reporter),
        provenanceReport: r.dispute.provenanceReportId
          ? (reportById.get(r.dispute.provenanceReportId) ?? null)
          : null,
      })),
    };
  });

  app.post("/api/disputes", async (request, reply) => {
    const user = await requireAuth(request);
    const body = CreateDisputeRequestSchema.parse(request.body);
    const project = await getProjectBySlugOrThrow(body.projectSlug);
    if (project.discoveryStatus !== "PUBLIC" && project.discoveryStatus !== "SUSPECTED_PARASITE") {
      assertProjectVisibleToCaller(project, user);
    }

    const [existingOpen] = await db
      .select({ id: disputes.id })
      .from(disputes)
      .where(
        and(
          eq(disputes.projectId, project.id),
          eq(disputes.reporterId, user.id),
          eq(disputes.status, "OPEN"),
        ),
      )
      .limit(1);

    if (existingOpen) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "You already have an OPEN dispute on this project",
      );
    }

    let verifiedReport: typeof provenanceReports.$inferSelect | null = null;
    if (body.provenanceReportId) {
      const [foundReport] = await db
        .select()
        .from(provenanceReports)
        .where(eq(provenanceReports.id, body.provenanceReportId))
        .limit(1);
      if (!foundReport || foundReport.candidateProjectId !== project.id) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "provenanceReportId does not match target project",
        );
      }
      verifiedReport = foundReport;
    }

    // Only moderators, active bond/stake holders on THIS project, or server-verified high-confidence detector matches
    // may trigger on-chain bond/stake locking (prevents griefing DoS on-chain locks).
    let callerAuthorizedToLock =
      user.isModerator || (project.creatorId === user.id && project.listingBondStatus === "BONDED");

    if (!callerAuthorizedToLock) {
      const [callerStake] = await db
        .select({ id: curationEntries.id })
        .from(curationEntries)
        .where(
          and(
            eq(curationEntries.projectId, project.id),
            eq(curationEntries.curatorId, user.id),
            inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
            isNotNull(curationEntries.onChainStakeId),
          ),
        )
        .limit(1);
      if (callerStake) {
        callerAuthorizedToLock = true;
      }
    }

    if (!callerAuthorizedToLock) {
      const candidateReport =
        verifiedReport ??
        (
          await db
            .select()
            .from(provenanceReports)
            .where(eq(provenanceReports.candidateProjectId, project.id))
            .orderBy(desc(provenanceReports.createdAt))
            .limit(1)
        )[0] ??
        null;

      if (
        candidateReport &&
        (candidateReport.verdict === "SUSPECTED_PARASITE" ||
          candidateReport.verdict === "CONFIRMED_PARASITE" ||
          candidateReport.jaccardScore >= 0.45 ||
          (candidateReport.jaccardScore >= 0.25 && candidateReport.simhashDistance <= 12))
      ) {
        callerAuthorizedToLock = true;
      }
    }

    let dispute: typeof disputes.$inferSelect | undefined;
    try {
      const [inserted] = await db
        .insert(disputes)
        .values({
          projectId: project.id,
          reporterId: user.id,
          provenanceReportId: body.provenanceReportId ?? null,
          reason: body.reason,
          evidenceJson: {
            ...body.evidenceJson,
            _authorizedLock: callerAuthorizedToLock,
          },
          status: "OPEN",
        })
        .returning();
      dispute = inserted;
    } catch (err) {
      const pgCode =
        (err as { code?: string; cause?: { code?: string } })?.code ??
        (err as { cause?: { code?: string } })?.cause?.code;
      if (pgCode === "23505") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          "You already have an OPEN dispute on this project",
        );
      }
      throw err;
    }

    let onChainLocked = false;
    if (callerAuthorizedToLock) {
      const [activeOnChainStake] = await db
        .select({ id: curationEntries.id })
        .from(curationEntries)
        .where(
          and(
            eq(curationEntries.projectId, project.id),
            inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
            isNotNull(curationEntries.onChainStakeId),
          ),
        )
        .limit(1);

      if (project.listingBondStatus === "BONDED" || activeOnChainStake) {
        await lockProjectStakesAndBond(project.id);
        onChainLocked = true;
      }
    }

    return reply.status(201).send({ dispute, onChainLocked });
  });

  app.post("/api/projects/:slug/bond-release", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only project creator or moderator can release the listing bond",
      );
    }

    const body = z
      .object({
        txHash: TxHashSchema.optional(),
      })
      .parse(request.body ?? {});

    const expectedOnChainProjectId = (
      project.onChainProjectId ?? computeOnChainProjectId(project.slug)
    ).toLowerCase();

    if (project.listingBondStatus === "RELEASED" && body.txHash) {
      const verified = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventName: "ListingBondReleased",
        predicate: (args) =>
          typeof args.projectId === "string" &&
          args.projectId.toLowerCase() === expectedOnChainProjectId,
      });
      const eventProjectId =
        typeof verified.args.projectId === "string" ? verified.args.projectId.toLowerCase() : null;
      if (
        project.onChainProjectId &&
        (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
      ) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ListingBondReleased txHash does not match this project's onChainProjectId",
        );
      }
      if (project.onChainProjectId) {
        const liveBond = await readOnChainListingBond(project.onChainProjectId as `0x${string}`);
        if (liveBond.active || liveBond.slashed) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `On-chain listing bond is not RELEASED (active=${liveBond.active}, slashed=${liveBond.slashed})`,
          );
        }
      }
      return {
        project,
        txHash: body.txHash.toLowerCase(),
      };
    }

    if (project.listingBondStatus !== "BONDED") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Listing bond cannot be released from status ${project.listingBondStatus}`,
      );
    }

    const activeDisputes = await db
      .select({
        dispute: disputes,
        report: provenanceReports,
      })
      .from(disputes)
      .leftJoin(provenanceReports, eq(disputes.provenanceReportId, provenanceReports.id))
      .where(
        and(eq(disputes.projectId, project.id), inArray(disputes.status, ["OPEN", "UNDER_REVIEW"])),
      );

    const hasBlockingDispute = activeDisputes.some(({ dispute, report }) => {
      if (dispute.status === "UNDER_REVIEW") return true;
      const ev = dispute.evidenceJson as Record<string, unknown> | null;
      if (ev?._authorizedLock === true) return true;
      if (
        report &&
        (report.verdict === "SUSPECTED_PARASITE" ||
          report.verdict === "CONFIRMED_PARASITE" ||
          report.jaccardScore >= 0.45 ||
          (report.jaccardScore >= 0.25 && report.simhashDistance <= 12))
      ) {
        return true;
      }
      return false;
    });

    if (hasBlockingDispute) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "Cannot release listing bond while a verified or under-review provenance dispute exists",
      );
    }

    const releaseTxHash: string | null = null;

    if (body.txHash) {
      const verified = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventName: "ListingBondReleased",
        predicate: (args) =>
          typeof args.projectId === "string" &&
          args.projectId.toLowerCase() === expectedOnChainProjectId,
      });

      const eventProjectId =
        typeof verified.args.projectId === "string" ? verified.args.projectId.toLowerCase() : null;
      if (
        project.onChainProjectId &&
        (!eventProjectId || eventProjectId !== project.onChainProjectId.toLowerCase())
      ) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "ListingBondReleased txHash does not match this project's onChainProjectId",
        );
      }

      if (project.onChainProjectId) {
        const liveBond = await readOnChainListingBond(project.onChainProjectId as `0x${string}`);
        if (liveBond.active || liveBond.slashed) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `On-chain listing bond is not RELEASED (active=${liveBond.active}, slashed=${liveBond.slashed})`,
          );
        }
      }

      const txResult = await db.transaction(async (tx) => {
        const [lockedProj] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, project.id))
          .for("update");
        if (!lockedProj) {
          throw new AppError(404, ApiErrorCode.NOT_FOUND, "Project not found");
        }

        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verified.contractAddress,
          eventName: verified.eventName,
          txHash: body.txHash!,
          logIndex: verified.logIndex,
          blockNumber: verified.blockNumber,
          payloadJson: verified.args,
        });
        if (!dedup.inserted && lockedProj.listingBondStatus !== "RELEASED") {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${body.txHash} has already been processed`,
          );
        }
        if (lockedProj.listingBondStatus === "RELEASED") {
          return lockedProj;
        }
        const [updatedProj] = await tx
          .update(projects)
          .set({
            listingBondStatus: "RELEASED",
            updatedAt: new Date(),
          })
          .where(eq(projects.id, project.id))
          .returning();
        return updatedProj;
      });

      return {
        project: txResult,
        txHash: body.txHash.toLowerCase(),
      };
    } else {
      if (!user.isModerator) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Creators must submit a txHash confirming on-chain releaseListingBond(); server-side release without txHash is restricted to moderators",
        );
      }
      if (project.onChainProjectId) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "On-chain releaseListingBond() txHash is required; SLASHER_PRIVATE_KEY is not authorized to release listing bonds",
        );
      }
    }

    const [updated] = await db
      .update(projects)
      .set({
        listingBondStatus: "RELEASED",
        updatedAt: new Date(),
      })
      .where(eq(projects.id, project.id))
      .returning();

    return {
      project: updated,
      txHash: releaseTxHash,
    };
  });

  app.post("/api/disputes/:id/resolve", async (request) => {
    const moderator = await requireModerator(request);
    const { id } = request.params as { id: string };
    const body = ResolveDisputeRequestSchema.parse(request.body);

    const reserved = await pgSql.reserve();
    let lockAcquired = false;

    try {
      const lockRes = await reserved`SELECT pg_try_advisory_lock(hashtext(${id})) AS acquired`;
      lockAcquired = Boolean(lockRes[0]?.acquired);
      if (!lockAcquired) {
        throw new AppError(409, ApiErrorCode.CONFLICT, "Dispute resolution is already in progress");
      }

      const [initialDispute] = await db.select().from(disputes).where(eq(disputes.id, id)).limit(1);

      if (!initialDispute) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Dispute not found");
      }

      if (initialDispute.status !== "OPEN" && initialDispute.status !== "UNDER_REVIEW") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Dispute has already been resolved with status ${initialDispute.status}`,
        );
      }

      const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, initialDispute.projectId))
        .limit(1);

      if (!project) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Disputed project not found");
      }

      const now = new Date();

      // Route hot SLASHER_PRIVATE_KEY slashes strictly to protocolTreasury (non-prod fallback: slasher account)
      const hasTreasury =
        Boolean(env.PROTOCOL_TREASURY_ADDRESS) &&
        env.PROTOCOL_TREASURY_ADDRESS.toLowerCase() !== ZERO_ADDRESS;
      if (env.NODE_ENV === "production" && !hasTreasury) {
        throw new AppError(
          501,
          ApiErrorCode.NOT_CONFIGURED,
          "PROTOCOL_TREASURY_ADDRESS must be configured in production",
        );
      }
      const slashRecipient = (
        hasTreasury ? env.PROTOCOL_TREASURY_ADDRESS : getSlasherAccount().address
      ) as `0x${string}`;

      let slashBondTxHash: string | null = null;
      const slashedCurationTxHashes: string[] = [];
      const slashedCurationRefunds: Array<{
        entryId: string;
        curatorId: string;
        onChainStakeId: string;
        txHash: string;
        curatorAddress: string | null;
        slashAmountUsdc: string | null;
        refundAmountUsdc: string | null;
        withdrawableRefundTotalUsdc: string | null;
        refundMode: "PULL_WITHDRAW_REFUND";
      }> = [];
      let attachTxHash: string | null = null;
      let scheduledAttachment: typeof pendingSplitAttachments.$inferSelect | null = null;

      if (body.outcome === "RESOLVED_PARASITE") {
        // Lock dispute row inside transaction before mutating/slashing
        const lockedCheck = await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(disputes)
            .where(eq(disputes.id, id))
            .for("update");
          if (!locked || (locked.status !== "OPEN" && locked.status !== "UNDER_REVIEW")) {
            return { proceed: false as const, status: locked?.status ?? "UNKNOWN" };
          }
          await tx.update(disputes).set({ status: "UNDER_REVIEW" }).where(eq(disputes.id, id));
          return { proceed: true as const };
        });

        if (!lockedCheck.proceed) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Dispute has already been resolved with status ${lockedCheck.status}`,
          );
        }

        const slashableStakes = await db
          .select()
          .from(curationEntries)
          .where(
            and(
              eq(curationEntries.projectId, project.id),
              inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
            ),
          );

        const readiness = await ensureSlashTargetsReady({
          onChainProjectId: project.onChainProjectId,
          listingBondStatus: project.listingBondStatus,
          onChainStakeIds: slashableStakes
            .map((s) => s.onChainStakeId)
            .filter((sid): sid is string => Boolean(sid)),
        });

        if (!readiness.ready) {
          if (project.discoveryStatus === "PUBLIC" || project.discoveryStatus === "PENDING_BOND") {
            await db
              .update(projects)
              .set({
                discoveryStatus: "SUSPECTED_PARASITE",
                updatedAt: now,
              })
              .where(eq(projects.id, project.id));
          }
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Slash lock delay is active; bond and stakes locked until ${readiness.slashEligibleAt}`,
            { slashEligibleAt: readiness.slashEligibleAt },
          );
        }

        if (project.onChainProjectId && project.listingBondStatus === "BONDED") {
          slashBondTxHash = await executeSlashListingBond({
            onChainProjectId: project.onChainProjectId as `0x${string}`,
            recipient: slashRecipient,
          });
        }

        for (const stake of slashableStakes) {
          if (stake.onChainStakeId) {
            const slashRes = await executeSlashCurationWithReceipt({
              onChainStakeId: stake.onChainStakeId as `0x${string}`,
              slashBps: 5000,
              recipient: slashRecipient,
            });
            if (slashRes) {
              slashedCurationTxHashes.push(slashRes.txHash);
              slashedCurationRefunds.push({
                entryId: stake.id,
                curatorId: stake.curatorId,
                onChainStakeId: stake.onChainStakeId,
                txHash: slashRes.txHash,
                curatorAddress: slashRes.curator ? slashRes.curator.toLowerCase() : null,
                slashAmountUsdc:
                  slashRes.slashAmount !== null
                    ? formatBaseUnitsToUsdc(slashRes.slashAmount)
                    : null,
                refundAmountUsdc:
                  slashRes.refundAmount !== null
                    ? formatBaseUnitsToUsdc(slashRes.refundAmount)
                    : null,
                withdrawableRefundTotalUsdc:
                  slashRes.withdrawableRefundTotal !== null
                    ? formatBaseUnitsToUsdc(slashRes.withdrawableRefundTotal)
                    : null,
                refundMode: "PULL_WITHDRAW_REFUND",
              });
            }
          }
        }

        await db.transaction(async (tx) => {
          await tx
            .update(projects)
            .set({
              discoveryStatus: "BANNED",
              listingBondStatus:
                slashBondTxHash || project.listingBondStatus === "BONDED"
                  ? "SLASHED"
                  : project.listingBondStatus,
              updatedAt: now,
            })
            .where(eq(projects.id, project.id));

          if (initialDispute.provenanceReportId) {
            await tx
              .update(provenanceReports)
              .set({ verdict: "CONFIRMED_PARASITE", updatedAt: now })
              .where(eq(provenanceReports.id, initialDispute.provenanceReportId));
          }

          const [creator] = await tx
            .select({ reputationScore: users.reputationScore })
            .from(users)
            .where(eq(users.id, project.creatorId))
            .limit(1);

          if (creator) {
            await tx
              .update(users)
              .set({
                reputationScore: Math.max(0, creator.reputationScore - 50),
                updatedAt: now,
              })
              .where(eq(users.id, project.creatorId));
          }

          if (slashableStakes.length > 0) {
            await tx
              .update(curationEntries)
              .set({
                status: "SLASHED",
                updatedAt: now,
              })
              .where(
                and(
                  eq(curationEntries.projectId, project.id),
                  inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
                ),
              );

            const affectedCuratorIds = Array.from(new Set(slashableStakes.map((s) => s.curatorId)));
            for (const curatorId of affectedCuratorIds) {
              if (curatorId === project.creatorId) continue;
              const [curatorUser] = await tx
                .select({ reputationScore: users.reputationScore })
                .from(users)
                .where(eq(users.id, curatorId))
                .limit(1);
              if (curatorUser) {
                await tx
                  .update(users)
                  .set({
                    reputationScore: Math.max(0, curatorUser.reputationScore - 25),
                    updatedAt: now,
                  })
                  .where(eq(users.id, curatorId));
              }
            }
          }

          await tx
            .update(disputes)
            .set({
              status: "RESOLVED_PARASITE",
              resolution: body.resolution,
              resolvedById: moderator.id,
              resolvedAt: now,
            })
            .where(eq(disputes.id, initialDispute.id));
        });
      } else if (body.outcome === "RESOLVED_ATTACH_SPLIT") {
        if (!body.parentProjectSlug || body.upstreamBps === undefined) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "parentProjectSlug and upstreamBps are required for RESOLVED_ATTACH_SPLIT",
          );
        }

        const parentProject = await getProjectBySlugOrThrow(body.parentProjectSlug);
        if (await wouldCreateCycle(project.id, parentProject.id)) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            "Attaching this upstream split would create a cycle in the revenue split DAG",
          );
        }
        if (body.upstreamBps > MAX_UPSTREAM_BPS) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            `upstreamBps cannot exceed ${MAX_UPSTREAM_BPS}`,
          );
        }
        if (body.upstreamBps < parentProject.defaultMinUpstreamBps) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            `upstreamBps (${body.upstreamBps}) is below parent defaultMinUpstreamBps (${parentProject.defaultMinUpstreamBps})`,
          );
        }

        const parentPayout = await getProjectPayoutAddress(
          parentProject.id,
          parentProject.creatorId,
        );
        const parentSplit = await getFlattenedSplitsForProject(parentProject.id, parentPayout);
        const parentDepth = parentSplit.splitConfig?.depth ?? 0;
        if (parentDepth + 1 > MAX_DAG_DEPTH) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            `Maximum DAG depth (${MAX_DAG_DEPTH}) exceeded`,
          );
        }

        const rootInfo = await resolveRootInfoForProject(parentProject.id);
        const requiredUpstreamBps = computeRequiredUpstreamBps(
          rootInfo.depth + 1,
          rootInfo.effectiveMinUpstreamBps,
          rootInfo.rootMinUpstreamBps,
        );
        if (body.upstreamBps < requiredUpstreamBps) {
          throw new AppError(
            400,
            ApiErrorCode.VALIDATION_ERROR,
            `upstreamBps (${body.upstreamBps}) is below required minimum (${requiredUpstreamBps}) for fork depth ${rootInfo.depth + 1}`,
          );
        }

        const childPayout = await getProjectPayoutAddress(project.id, project.creatorId);
        const effectiveChildMin = Math.max(
          project.defaultMinUpstreamBps,
          parentProject.defaultMinUpstreamBps,
        );

        const flattened = await buildSplitsFromProjectChain(db, {
          parentProjectId: parentProject.id,
          childProjectId: project.id,
          childPayout,
          upstreamBps: body.upstreamBps,
          minUpstreamBps: effectiveChildMin,
        });

        let attachResult: Awaited<ReturnType<typeof executeAttachUpstreamSplitWithReceipt>> = null;
        if (project.onChainProjectId && parentProject.onChainProjectId) {
          const [childCfg] = await db
            .select({ txHash: splitConfigs.txHash })
            .from(splitConfigs)
            .where(eq(splitConfigs.projectId, project.id))
            .limit(1);
          const shouldAttemptOnChain =
            Boolean(childCfg?.txHash) || env.NODE_ENV !== "test" || (await isRpcAvailable()).ok;
          if (shouldAttemptOnChain) {
            attachResult = await executeAttachUpstreamSplitWithReceipt({
              childId: project.onChainProjectId as `0x${string}`,
              parentId: parentProject.onChainProjectId as `0x${string}`,
              upstreamBps: body.upstreamBps,
            });
            attachTxHash = attachResult?.txHash ?? null;
          }
        }

        if (attachResult?.scheduled) {
          scheduledAttachment = await db.transaction(async (tx) => {
            const [locked] = await tx
              .select()
              .from(disputes)
              .where(eq(disputes.id, id))
              .for("update");
            if (!locked || (locked.status !== "OPEN" && locked.status !== "UNDER_REVIEW")) {
              throw new AppError(
                409,
                ApiErrorCode.CONFLICT,
                `Dispute has already been resolved with status ${locked?.status ?? "UNKNOWN"}`,
              );
            }

            await recordIndexedEventTx(tx, {
              chainId: env.CHAIN_ID,
              contractAddress: contractAddresses.revenueSplitDag,
              eventName: "UpstreamSplitScheduled",
              txHash: attachResult!.txHash,
              logIndex: attachResult!.logIndex,
              blockNumber: attachResult!.blockNumber,
              payloadJson: {
                childId: project.onChainProjectId,
                parentId: parentProject.onChainProjectId,
                upstreamBps: body.upstreamBps,
                executeAfter: attachResult!.executeAfter
                  ? Math.floor(attachResult!.executeAfter.getTime() / 1000)
                  : null,
              },
            });

            await tx
              .delete(pendingSplitAttachments)
              .where(
                and(
                  eq(pendingSplitAttachments.childProjectId, project.id),
                  eq(pendingSplitAttachments.status, "SCHEDULED"),
                ),
              );

            const [insertedPending] = await tx
              .insert(pendingSplitAttachments)
              .values({
                disputeId: initialDispute.id,
                childProjectId: project.id,
                parentProjectId: parentProject.id,
                onChainChildId: project.onChainProjectId!.toLowerCase(),
                onChainParentId: parentProject.onChainProjectId!.toLowerCase(),
                upstreamBps: body.upstreamBps!,
                executeAfter: attachResult!.executeAfter!,
                scheduleTxHash: attachResult!.txHash.toLowerCase(),
                status: "SCHEDULED",
              })
              .returning();

            // Keep forkEdges, splitConfigs, and discoveryStatus pending (non-PUBLIC) until timelock executes
            await tx
              .update(disputes)
              .set({
                status: "UNDER_REVIEW",
                resolution: body.resolution,
                resolvedById: moderator.id,
              })
              .where(eq(disputes.id, initialDispute.id));

            return insertedPending ?? null;
          });
        } else {
          await db.transaction(async (tx) => {
            const [locked] = await tx
              .select()
              .from(disputes)
              .where(eq(disputes.id, id))
              .for("update");
            if (!locked || (locked.status !== "OPEN" && locked.status !== "UNDER_REVIEW")) {
              throw new AppError(
                409,
                ApiErrorCode.CONFLICT,
                `Dispute has already been resolved with status ${locked?.status ?? "UNKNOWN"}`,
              );
            }

            await tx
              .insert(forkEdges)
              .values({
                parentProjectId: parentProject.id,
                childProjectId: project.id,
                forkType: body.forkType ?? "FORK",
                verifiedLineage: true,
                badge: "SPLIT_COMPLIANT",
                upstreamBps: body.upstreamBps!,
                githubForkVerified: false,
              })
              .onConflictDoUpdate({
                target: forkEdges.childProjectId,
                set: {
                  parentProjectId: parentProject.id,
                  forkType: body.forkType ?? "FORK",
                  verifiedLineage: true,
                  badge: "SPLIT_COMPLIANT",
                  upstreamBps: body.upstreamBps!,
                },
              });

            const [existingCfg] = await tx
              .select()
              .from(splitConfigs)
              .where(eq(splitConfigs.projectId, project.id))
              .limit(1);

            let splitCfgId = existingCfg?.id;
            if (existingCfg) {
              await tx
                .update(splitConfigs)
                .set({
                  splitHash: flattened.splitHash,
                  depth: flattened.depth,
                  totalBps: flattened.totalBps,
                  txHash: attachTxHash ?? existingCfg.txHash,
                  syncedAt: attachTxHash ? now : existingCfg.syncedAt,
                  updatedAt: now,
                })
                .where(eq(splitConfigs.id, existingCfg.id));
              await tx
                .delete(splitRecipients)
                .where(eq(splitRecipients.splitConfigId, existingCfg.id));
            } else {
              const [insertedCfg] = await tx
                .insert(splitConfigs)
                .values({
                  projectId: project.id,
                  onChainSplitId: project.onChainProjectId,
                  splitHash: flattened.splitHash,
                  depth: flattened.depth,
                  totalBps: flattened.totalBps,
                  txHash: attachTxHash,
                  syncedAt: attachTxHash ? now : null,
                })
                .returning();
              splitCfgId = insertedCfg?.id;
            }

            if (splitCfgId) {
              await tx.insert(splitRecipients).values(
                flattened.splits.map((s) => ({
                  splitConfigId: splitCfgId!,
                  recipientProjectId:
                    s.role === "CREATOR" ? project.id : (s.projectId ?? parentProject.id),
                  recipientAddress: s.recipient.toLowerCase(),
                  role: s.role,
                  bps: s.bps,
                  depthFromChild: s.depthFromChild,
                })),
              );
            }

            if (initialDispute.provenanceReportId) {
              await tx
                .update(provenanceReports)
                .set({ verdict: "RESOLVED_SPLIT", updatedAt: now })
                .where(eq(provenanceReports.id, initialDispute.provenanceReportId));
            }

            const [remainingDispute] = await tx
              .select({ id: disputes.id })
              .from(disputes)
              .where(
                and(
                  eq(disputes.projectId, project.id),
                  ne(disputes.id, initialDispute.id),
                  inArray(disputes.status, ["OPEN", "UNDER_REVIEW"]),
                ),
              )
              .limit(1);

            const [remainingScheduled] = await tx
              .select({ id: pendingSplitAttachments.id })
              .from(pendingSplitAttachments)
              .where(
                and(
                  eq(pendingSplitAttachments.childProjectId, project.id),
                  eq(pendingSplitAttachments.status, "SCHEDULED"),
                ),
              )
              .limit(1);

            const preserveStatus =
              project.discoveryStatus === "FROZEN" || project.discoveryStatus === "BANNED";
            const nextStatus =
              preserveStatus || remainingDispute || remainingScheduled
                ? project.discoveryStatus
                : project.listingBondStatus === "BONDED" || project.listingBondStatus === "VOUCHED"
                  ? "PUBLIC"
                  : "PENDING_BOND";

            await tx
              .update(projects)
              .set({
                discoveryStatus: nextStatus,
                defaultMinUpstreamBps: effectiveChildMin,
                updatedAt: now,
              })
              .where(eq(projects.id, project.id));

            await recomputeDescendantSplits(tx, project.id);

            await tx
              .update(disputes)
              .set({
                status: "RESOLVED_ATTACH_SPLIT",
                resolution: body.resolution,
                resolvedById: moderator.id,
                resolvedAt: now,
              })
              .where(eq(disputes.id, initialDispute.id));
          });
        }
      } else {
        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(disputes)
            .where(eq(disputes.id, id))
            .for("update");
          if (!locked || (locked.status !== "OPEN" && locked.status !== "UNDER_REVIEW")) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Dispute has already been resolved with status ${locked?.status ?? "UNKNOWN"}`,
            );
          }

          if (initialDispute.provenanceReportId) {
            await tx
              .update(provenanceReports)
              .set({ verdict: "CLEAN", updatedAt: now })
              .where(eq(provenanceReports.id, initialDispute.provenanceReportId));
          }

          if (project.discoveryStatus === "SUSPECTED_PARASITE") {
            const [remainingDispute] = await tx
              .select({ id: disputes.id })
              .from(disputes)
              .where(
                and(
                  eq(disputes.projectId, project.id),
                  ne(disputes.id, initialDispute.id),
                  inArray(disputes.status, ["OPEN", "UNDER_REVIEW"]),
                ),
              )
              .limit(1);

            const [remainingScheduled] = await tx
              .select({ id: pendingSplitAttachments.id })
              .from(pendingSplitAttachments)
              .where(
                and(
                  eq(pendingSplitAttachments.childProjectId, project.id),
                  eq(pendingSplitAttachments.status, "SCHEDULED"),
                ),
              )
              .limit(1);

            if (!remainingDispute && !remainingScheduled) {
              const nextStatus =
                project.listingBondStatus === "BONDED" || project.listingBondStatus === "VOUCHED"
                  ? "PUBLIC"
                  : "PENDING_BOND";
              await tx
                .update(projects)
                .set({ discoveryStatus: nextStatus, updatedAt: now })
                .where(eq(projects.id, project.id));
            }
          }

          await tx
            .update(disputes)
            .set({
              status: "DISMISSED",
              resolution: body.resolution,
              resolvedById: moderator.id,
              resolvedAt: now,
            })
            .where(eq(disputes.id, initialDispute.id));
        });
      }

      // Unlock bond/stakes when dispute is resolved as split attached (not scheduled) or dismissed
      // and no other OPEN/UNDER_REVIEW disputes or SCHEDULED split attachments remain on the project.
      if (body.outcome !== "RESOLVED_PARASITE" && !scheduledAttachment) {
        const [remainingDispute] = await db
          .select({ id: disputes.id })
          .from(disputes)
          .where(
            and(
              eq(disputes.projectId, project.id),
              inArray(disputes.status, ["OPEN", "UNDER_REVIEW"]),
            ),
          )
          .limit(1);

        const [remainingScheduled] = await db
          .select({ id: pendingSplitAttachments.id })
          .from(pendingSplitAttachments)
          .where(
            and(
              eq(pendingSplitAttachments.childProjectId, project.id),
              eq(pendingSplitAttachments.status, "SCHEDULED"),
            ),
          )
          .limit(1);

        if (!remainingDispute && !remainingScheduled) {
          if (project.onChainProjectId && project.listingBondStatus === "BONDED") {
            await executeSetListingBondLock(project.onChainProjectId as `0x${string}`, false);
          }
          const activeStakes = await db
            .select({ onChainStakeId: curationEntries.onChainStakeId })
            .from(curationEntries)
            .where(
              and(
                eq(curationEntries.projectId, project.id),
                inArray(curationEntries.status, ["ACTIVE", "UNBONDING"]),
              ),
            );
          for (const stake of activeStakes) {
            if (stake.onChainStakeId) {
              await executeSetCurationLock(stake.onChainStakeId as `0x${string}`, false);
            }
          }
        }
      }

      const [updatedDispute] = await db
        .select()
        .from(disputes)
        .where(eq(disputes.id, initialDispute.id))
        .limit(1);

      const [updatedProject] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, project.id))
        .limit(1);

      await dispatchNotification({
        userId: project.creatorId,
        projectId: project.id,
        type: "DISPUTE_RESOLVED",
        title: `Dispute Resolved (${body.outcome}): ${project.title}`,
        body: body.resolution,
        payloadJson: {
          disputeId: initialDispute.id,
          outcome: body.outcome,
          slashBondTxHash,
          attachTxHash,
          scheduledAttachmentId: scheduledAttachment?.id ?? null,
          slashedCurationRefunds,
        },
      });

      if (initialDispute.reporterId !== project.creatorId) {
        await dispatchNotification({
          userId: initialDispute.reporterId,
          projectId: project.id,
          type: "DISPUTE_RESOLVED",
          title: `Dispute Resolved (${body.outcome}): ${project.title}`,
          body: body.resolution,
          payloadJson: {
            disputeId: initialDispute.id,
            outcome: body.outcome,
          },
        });
      }

      return {
        dispute: updatedDispute,
        project: updatedProject,
        slashBondTxHash,
        slashedCurationTxHashes,
        slashedCurationRefunds,
        attachTxHash,
        scheduledAttachment,
      };
    } finally {
      if (lockAcquired) {
        await reserved`SELECT pg_advisory_unlock(hashtext(${id}))`.catch(() => undefined);
      }
      reserved.release();
    }
  });
}
