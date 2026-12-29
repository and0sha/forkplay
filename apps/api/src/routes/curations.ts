import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  ApiErrorCode,
  computeOnChainProjectId,
  computeOnChainStakeIdV2,
  CreateCurationEntryRequestSchema,
  CreateCurationListRequestSchema,
  formatBaseUnitsToUsdc,
  listingAndCurationStakeAbi,
  parseUsdcToBaseUnits,
  TxHashSchema,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import { curationEntries, curationLists, db, projects, users } from "../db/index.js";
import { requireAuth, toUserSummary } from "../services/auth/session.js";
import {
  contractAddresses,
  readOnChainCurationStake,
  recordIndexedEventTx,
  verifyTxAnyEvent,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { recalculateProjectDiscoveryScore } from "../services/discovery.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";

const MIN_CURATION_STAKE_USDC = 5;

const UnstakeBodySchema = z.object({
  txHash: TxHashSchema.optional(),
  stage: z.enum(["REQUEST", "COMPLETE"]).optional(),
});

export async function curationRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/curations", async () => {
    const lists = await db
      .select({
        list: curationLists,
        curator: users,
      })
      .from(curationLists)
      .innerJoin(users, eq(curationLists.curatorId, users.id))
      .where(eq(curationLists.isPublic, true))
      .orderBy(desc(curationLists.createdAt));

    const publicListIds = lists.map((l) => l.list.id);
    const entries =
      publicListIds.length > 0
        ? await db
            .select({
              entry: curationEntries,
              project: {
                id: projects.id,
                slug: projects.slug,
                title: projects.title,
                engine: projects.engine,
                discoveryStatus: projects.discoveryStatus,
                discoveryScore: projects.discoveryScore,
              },
            })
            .from(curationEntries)
            .innerJoin(projects, eq(curationEntries.projectId, projects.id))
            .where(
              and(
                inArray(curationEntries.listId, publicListIds),
                eq(projects.discoveryStatus, "PUBLIC"),
              ),
            )
            .orderBy(desc(curationEntries.createdAt))
        : [];

    const entriesByList = new Map<string, Array<(typeof entries)[number]>>();
    for (const row of entries) {
      const arr = entriesByList.get(row.entry.listId) ?? [];
      arr.push(row);
      entriesByList.set(row.entry.listId, arr);
    }

    return {
      curations: lists.map((row) => ({
        ...row.list,
        curator: toUserSummary(row.curator),
        entries: (entriesByList.get(row.list.id) ?? []).map((e) => ({
          ...e.entry,
          project: e.project,
        })),
      })),
    };
  });

  app.post("/api/curations", async (request, reply) => {
    const user = await requireAuth(request);
    const body = CreateCurationListRequestSchema.parse(request.body);

    const [existing] = await db
      .select({ id: curationLists.id })
      .from(curationLists)
      .where(eq(curationLists.slug, body.slug))
      .limit(1);

    if (existing) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Curation list slug "${body.slug}" already exists`,
      );
    }

    const [list] = await db
      .insert(curationLists)
      .values({
        curatorId: user.id,
        slug: body.slug,
        title: body.title,
        description: body.description,
        isPublic: body.isPublic,
      })
      .returning();

    return reply.status(201).send({ curationList: list });
  });

  app.post("/api/curations/:id/entries", async (request, reply) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const explicitCuratorSplitBps = rawBody.curatorSplitBps !== undefined;
    const body = CreateCurationEntryRequestSchema.parse(request.body);

    const [list] = await db.select().from(curationLists).where(eq(curationLists.id, id)).limit(1);

    if (!list) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Curation list not found");
    }
    if (list.curatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only the list curator can add entries");
    }

    const project = await getProjectBySlugOrThrow(body.projectSlug);
    assertProjectVisibleToCaller(project, user);

    const [existingEntry] = await db
      .select({ id: curationEntries.id })
      .from(curationEntries)
      .where(and(eq(curationEntries.listId, list.id), eq(curationEntries.projectId, project.id)))
      .limit(1);

    if (existingEntry) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Project "${project.slug}" is already in curation list "${list.slug}"`,
      );
    }

    const stakeAmountNum = Number(body.stakeAmountUsdc);
    let verifiedStake: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    let onChainStakeId: string | null = null;
    let effectiveStakeUsdc = body.stakeAmountUsdc;
    let effectiveCuratorSplitBps = 0;

    if (stakeAmountNum === 0) {
      if (body.txHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "txHash is only applicable when stakeAmountUsdc > 0",
        );
      }
      if (explicitCuratorSplitBps && body.curatorSplitBps > 0) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Revenue-sharing curation entries (curatorSplitBps > 0) require at least ${MIN_CURATION_STAKE_USDC} USDC on-chain stake and txHash`,
        );
      }
      effectiveCuratorSplitBps = 0;
    }

    if (stakeAmountNum > 0) {
      effectiveCuratorSplitBps = body.curatorSplitBps;
      if (stakeAmountNum < MIN_CURATION_STAKE_USDC) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `Minimum curation stake is ${MIN_CURATION_STAKE_USDC} USDC`,
        );
      }
      if (!user.walletAddress) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "A linked walletAddress is required to stake USDC on curation",
        );
      }
      if (!body.txHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "txHash confirming CurationStaked on-chain is required when stakeAmountUsdc > 0",
        );
      }

      const targetOnChainProjectId = (
        project.onChainProjectId ?? computeOnChainProjectId(project.slug)
      ).toLowerCase();
      onChainStakeId = computeOnChainStakeIdV2(
        user.walletAddress,
        targetOnChainProjectId,
        list.slug,
      ).toLowerCase();

      verifiedStake = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventName: "CurationStaked",
        predicate: (args) =>
          typeof args.stakeId === "string" && args.stakeId.toLowerCase() === onChainStakeId,
      });

      const eventProjectId =
        typeof verifiedStake.args.projectId === "string"
          ? verifiedStake.args.projectId.toLowerCase()
          : null;
      const eventStakeId =
        typeof verifiedStake.args.stakeId === "string"
          ? verifiedStake.args.stakeId.toLowerCase()
          : null;
      const eventCurator =
        typeof verifiedStake.args.curator === "string"
          ? verifiedStake.args.curator.toLowerCase()
          : null;
      const eventAmount =
        typeof verifiedStake.args.amount === "string" ? BigInt(verifiedStake.args.amount) : 0n;

      if (!eventProjectId || eventProjectId !== targetOnChainProjectId) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "CurationStaked txHash does not match project onChainProjectId",
        );
      }
      if (!eventCurator || eventCurator !== user.walletAddress.toLowerCase()) {
        throw new AppError(
          403,
          ApiErrorCode.CHAIN_TX_INVALID,
          "CurationStaked curator does not match authenticated wallet address",
        );
      }
      if (!eventStakeId || eventStakeId !== onChainStakeId) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "CurationStaked txHash does not match canonical v2 onChainStakeId",
        );
      }
      if (eventAmount < parseUsdcToBaseUnits(body.stakeAmountUsdc)) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "On-chain CurationStaked amount is less than stakeAmountUsdc",
        );
      }

      const liveStake = await readOnChainCurationStake(onChainStakeId as `0x${string}`);
      if (liveStake.curator.toLowerCase() !== user.walletAddress.toLowerCase()) {
        throw new AppError(
          403,
          ApiErrorCode.CHAIN_TX_INVALID,
          "On-chain curation stake curator does not match authenticated wallet address",
        );
      }
      if (liveStake.projectId.toLowerCase() !== targetOnChainProjectId) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "On-chain curation stake projectId does not match project onChainProjectId",
        );
      }
      if (
        !liveStake.active ||
        liveStake.slashed ||
        liveStake.unbondingEndsAt !== 0n ||
        liveStake.amount < parseUsdcToBaseUnits(body.stakeAmountUsdc)
      ) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          "On-chain curation stake is no longer active, is unbonding/slashed, or has insufficient amount",
        );
      }

      effectiveStakeUsdc = formatBaseUnitsToUsdc(liveStake.amount);
    }

    const txResult = await db.transaction(async (tx) => {
      if (verifiedStake && body.txHash) {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedStake.contractAddress,
          eventName: verifiedStake.eventName,
          txHash: body.txHash,
          logIndex: verifiedStake.logIndex,
          blockNumber: verifiedStake.blockNumber,
          payloadJson: verifiedStake.args,
        });
        if (!dedup.inserted) {
          const [existingByStake] = onChainStakeId
            ? await tx
                .select()
                .from(curationEntries)
                .where(eq(curationEntries.onChainStakeId, onChainStakeId))
                .limit(1)
            : [];
          if (existingByStake) {
            if (
              existingByStake.listId === list.id &&
              existingByStake.projectId === project.id &&
              existingByStake.curatorId === user.id &&
              existingByStake.status === "ACTIVE"
            ) {
              return { duplicate: true as const, entry: existingByStake };
            }
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Curation stake ${onChainStakeId} or transaction ${body.txHash} has already been processed`,
            );
          }
          if (!onChainStakeId) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
        }
      }

      const [inserted] = await tx
        .insert(curationEntries)
        .values({
          listId: list.id,
          projectId: project.id,
          curatorId: user.id,
          note: body.note ?? null,
          stakeAmountUsdc: effectiveStakeUsdc,
          onChainStakeId,
          curatorSplitBps: effectiveCuratorSplitBps,
          status: "ACTIVE",
        })
        .returning();

      await recalculateProjectDiscoveryScore(tx, project.id);
      return { duplicate: false as const, entry: inserted };
    });

    return reply.status(txResult.duplicate ? 200 : 201).send({ entry: txResult.entry });
  });

  async function handleUnstakeEntry(request: FastifyRequest) {
    const user = await requireAuth(request);
    const { entryId } = request.params as { entryId: string };
    const query = request.query as { txHash?: string } | undefined;
    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    const body = UnstakeBodySchema.parse({
      ...rawBody,
      txHash: rawBody.txHash ?? query?.txHash,
    });

    const [entry] = await db
      .select()
      .from(curationEntries)
      .where(eq(curationEntries.id, entryId))
      .limit(1);

    if (!entry) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Curation entry not found");
    }
    if (entry.curatorId !== user.id && !user.isModerator) {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Only the curator or moderator can unstake");
    }
    if (entry.status === "UNSTAKED" || entry.status === "SLASHED") {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Curation entry is already in ${entry.status} status`,
      );
    }

    const hasOnChainStake = Boolean(entry.onChainStakeId) && Number(entry.stakeAmountUsdc) > 0;

    if (hasOnChainStake && entry.onChainStakeId) {
      if (!body.txHash) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "txHash confirming CurationUnstakeRequested or CurationUnstaked is required for on-chain stakes",
        );
      }

      const expectedEvents =
        body.stage === "REQUEST"
          ? (["CurationUnstakeRequested"] as const)
          : body.stage === "COMPLETE"
            ? (["CurationUnstaked"] as const)
            : (["CurationUnstakeRequested", "CurationUnstaked"] as const);

      const verified = await verifyTxAnyEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        expectedEventNames: expectedEvents,
        predicate: (args) =>
          typeof args.stakeId === "string" &&
          args.stakeId.toLowerCase() === entry.onChainStakeId!.toLowerCase(),
      });

      const eventStakeId =
        typeof verified.args.stakeId === "string" ? verified.args.stakeId.toLowerCase() : null;

      if (!eventStakeId || eventStakeId !== entry.onChainStakeId.toLowerCase()) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "Transaction stakeId does not match this curation entry",
        );
      }

      const liveStake = await readOnChainCurationStake(entry.onChainStakeId as `0x${string}`);
      if (verified.eventName === "CurationUnstakeRequested") {
        if (!liveStake.active || liveStake.slashed || liveStake.unbondingEndsAt === 0n) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "On-chain curation stake is not in UNBONDING state",
          );
        }
      } else if (verified.eventName === "CurationUnstaked") {
        if (liveStake.active || liveStake.slashed) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            "On-chain curation stake is still active or slashed",
          );
        }
      }

      const updated = await db.transaction(async (tx) => {
        const [lockedEntry] = await tx
          .select()
          .from(curationEntries)
          .where(eq(curationEntries.id, entry.id))
          .for("update");
        if (!lockedEntry) {
          throw new AppError(404, ApiErrorCode.NOT_FOUND, "Curation entry not found");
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
        if (!dedup.inserted) {
          if (
            verified.eventName === "CurationUnstakeRequested" &&
            (lockedEntry.status === "UNBONDING" || lockedEntry.status === "UNSTAKED")
          ) {
            return lockedEntry;
          }
          if (verified.eventName === "CurationUnstaked" && lockedEntry.status === "UNSTAKED") {
            return lockedEntry;
          }
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${body.txHash} has already been processed and does not match current stake state (${lockedEntry.status})`,
          );
        }

        if (verified.eventName === "CurationUnstakeRequested") {
          const endsSec =
            typeof verified.args.unbondingEndsAt === "string"
              ? Number(verified.args.unbondingEndsAt)
              : 0;
          const [row] = await tx
            .update(curationEntries)
            .set({
              status: "UNBONDING",
              unbondingEndsAt: endsSec > 0 ? new Date(endsSec * 1000) : null,
              updatedAt: new Date(),
            })
            .where(eq(curationEntries.id, entry.id))
            .returning();
          return row;
        }

        const [row] = await tx
          .update(curationEntries)
          .set({
            status: "UNSTAKED",
            updatedAt: new Date(),
          })
          .where(eq(curationEntries.id, entry.id))
          .returning();
        await recalculateProjectDiscoveryScore(tx, entry.projectId);
        return row;
      });

      return { entry: updated };
    }

    const [updated] = await db
      .update(curationEntries)
      .set({
        status: "UNSTAKED",
        updatedAt: new Date(),
      })
      .where(eq(curationEntries.id, entry.id))
      .returning();

    await recalculateProjectDiscoveryScore(db, entry.projectId);
    return { entry: updated };
  }

  app.post("/api/curations/entries/:entryId/unstake", handleUnstakeEntry);
  app.delete("/api/curations/entries/:entryId", handleUnstakeEntry);
}
