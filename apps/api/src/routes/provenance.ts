import type { FastifyInstance } from "fastify";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  CreateDisputeRequestSchema,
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
  projects,
  provenanceReports,
  splitConfigs,
  splitRecipients,
  sql as pgSql,
  users,
} from "../db/index.js";
import { requireAuth, requireModerator, toUserSummary } from "../services/auth/session.js";
import {
  contractAddresses,
  executeAttachUpstreamSplit,
  executeReleaseListingBond,
  executeSetCurationLock,
  executeSetListingBondLock,
  executeSlashCuration,
  executeSlashListingBond,
  getDeployerAccount,
  recordIndexedEventTx,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { lockProjectStakesAndBond, scanProjectProvenance } from "../services/provenance.js";
import { AppError } from "../utils/errors.js";
import {
  buildSplitsFromProjectChain,
  getFlattenedSplitsForProject,
  getProjectBySlugOrThrow,
  getProjectPayoutAddress,
  recomputeDescendantSplits,
} from "./helpers.js";

async function wouldCreateCycle(childId: string, parentId: string): Promise<boolean> {
  if (childId === parentId) return true;
  const allEdges = await db.select().from(forkEdges);
  const parentByChild = new Map(allEdges.map((e) => [e.childProjectId, e.parentProjectId]));
  let cursor: string | undefined = parentId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    if (cursor === childId) return true;
    visited.add(cursor);
    cursor = parentByChild.get(cursor);
  }
  return false;
}

export async function provenanceRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/provenance/scan", async (request) => {
    const user = await requireAuth(request);
    const body = ProvenanceScanRequestSchema.parse(request.body);
    const candidate = await getProjectBySlugOrThrow(body.candidateProjectSlug);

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

  app.get("/api/disputes", async () => {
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
      .orderBy(desc(disputes.createdAt))
      .limit(100);

    const reports = await db.select().from(provenanceReports);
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

    const [dispute] = await db
      .insert(disputes)
      .values({
        projectId: project.id,
        reporterId: user.id,
        provenanceReportId: body.provenanceReportId ?? null,
        reason: body.reason,
        evidenceJson: body.evidenceJson,
        status: "OPEN",
      })
      .returning();

    // Lock active listing bond and curation stakes while dispute is pending
    await lockProjectStakesAndBond(project.id);

    return reply.status(201).send({ dispute });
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

    if (project.listingBondStatus === "RELEASED" && body.txHash) {
      const verified = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventName: "ListingBondReleased",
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

    const [openDispute] = await db
      .select({ id: disputes.id })
      .from(disputes)
      .where(and(eq(disputes.projectId, project.id), eq(disputes.status, "OPEN")))
      .limit(1);

    if (openDispute) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        "Cannot release listing bond while an OPEN provenance dispute exists",
      );
    }

    let releaseTxHash: string | null = null;

    if (body.txHash) {
      const verified = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventName: "ListingBondReleased",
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

      await db.transaction(async (tx) => {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verified.contractAddress,
          eventName: verified.eventName,
          txHash: body.txHash!,
          logIndex: verified.logIndex,
          blockNumber: verified.blockNumber,
          payloadJson: verified.args,
        });
        if (!dedup.inserted) {
          // Verified above that eventProjectId === project.onChainProjectId; passive indexer may
          // have recorded indexed_events before setting RELEASED in a rare partial race.
          const [otherReleased] = project.onChainProjectId
            ? await tx
                .select({ id: projects.id })
                .from(projects)
                .where(eq(projects.onChainProjectId, project.onChainProjectId.toLowerCase()))
                .limit(2)
            : [];
          if (!otherReleased) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
        }
      });

      releaseTxHash = body.txHash.toLowerCase();
    } else if (project.onChainProjectId) {
      releaseTxHash = await executeReleaseListingBond(project.onChainProjectId as `0x${string}`);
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

      // Route slashed funds to victim parent project's payoutAddress (if matched) or protocolTreasury — NEVER moderator
      let slashRecipient = (
        env.PROTOCOL_TREASURY_ADDRESS &&
        env.PROTOCOL_TREASURY_ADDRESS.toLowerCase() !== ZERO_ADDRESS
          ? env.PROTOCOL_TREASURY_ADDRESS
          : getDeployerAccount().address
      ) as `0x${string}`;

      if (body.outcome === "RESOLVED_PARASITE" && initialDispute.provenanceReportId) {
        const [report] = await db
          .select()
          .from(provenanceReports)
          .where(eq(provenanceReports.id, initialDispute.provenanceReportId))
          .limit(1);
        if (report) {
          const [victim] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, report.matchedProjectId))
            .limit(1);
          if (victim) {
            const victimPayout = await getProjectPayoutAddress(victim.id, victim.creatorId);
            if (victimPayout && victimPayout.toLowerCase() !== ZERO_ADDRESS) {
              slashRecipient = victimPayout as `0x${string}`;
            }
          }
        }
      }

      let slashBondTxHash: string | null = null;
      const slashedCurationTxHashes: string[] = [];
      let attachTxHash: string | null = null;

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

        if (project.onChainProjectId) {
          slashBondTxHash = await executeSlashListingBond({
            onChainProjectId: project.onChainProjectId as `0x${string}`,
            recipient: slashRecipient,
          });
        }

        const activeStakes = await db
          .select()
          .from(curationEntries)
          .where(
            and(eq(curationEntries.projectId, project.id), eq(curationEntries.status, "ACTIVE")),
          );

        for (const stake of activeStakes) {
          if (stake.onChainStakeId) {
            const tx = await executeSlashCuration({
              onChainStakeId: stake.onChainStakeId as `0x${string}`,
              slashBps: 5000,
              recipient: slashRecipient,
            });
            if (tx) slashedCurationTxHashes.push(tx);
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

          if (activeStakes.length > 0) {
            await tx
              .update(curationEntries)
              .set({
                status: "SLASHED",
                updatedAt: now,
              })
              .where(
                and(
                  eq(curationEntries.projectId, project.id),
                  eq(curationEntries.status, "ACTIVE"),
                ),
              );

            const affectedCuratorIds = Array.from(new Set(activeStakes.map((s) => s.curatorId)));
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

        if (project.onChainProjectId && parentProject.onChainProjectId) {
          attachTxHash = await executeAttachUpstreamSplit({
            childId: project.onChainProjectId as `0x${string}`,
            parentId: parentProject.onChainProjectId as `0x${string}`,
            upstreamBps: body.upstreamBps,
          });
        }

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

          const nextStatus =
            project.listingBondStatus === "BONDED" || project.listingBondStatus === "VOUCHED"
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
            const nextStatus =
              project.listingBondStatus === "BONDED" || project.listingBondStatus === "VOUCHED"
                ? "PUBLIC"
                : "PENDING_BOND";
            await tx
              .update(projects)
              .set({ discoveryStatus: nextStatus, updatedAt: now })
              .where(eq(projects.id, project.id));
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

      // Unlock bond/stakes when dispute is resolved as split attached or dismissed
      if (body.outcome !== "RESOLVED_PARASITE") {
        if (project.onChainProjectId) {
          await executeSetListingBondLock(project.onChainProjectId as `0x${string}`, false);
        }
        const activeStakes = await db
          .select({ onChainStakeId: curationEntries.onChainStakeId })
          .from(curationEntries)
          .where(
            and(eq(curationEntries.projectId, project.id), eq(curationEntries.status, "ACTIVE")),
          );
        for (const stake of activeStakes) {
          if (stake.onChainStakeId) {
            await executeSetCurationLock(stake.onChainStakeId as `0x${string}`, false);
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
        attachTxHash,
      };
    } finally {
      if (lockAcquired) {
        await reserved`SELECT pg_advisory_unlock(hashtext(${id}))`.catch(() => undefined);
      }
      reserved.release();
    }
  });
}
