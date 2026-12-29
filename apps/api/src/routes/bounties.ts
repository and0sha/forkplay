import type { FastifyInstance } from "fastify";
import { and, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { verifyMessage, type Address, type Hex } from "viem";
import { z } from "zod";
import {
  ApiErrorCode,
  bountyEscrowAbi,
  BountyListQuerySchema,
  buildBountyPrSigningMessage,
  computeOnChainBountyId,
  ContributeBountyRequestSchema,
  CreateBountyRequestSchema,
  formatBaseUnitsToUsdc,
  RefundBountyRequestSchema,
  resolveBountyPayoutSplits,
  SubmitBountyPrRequestSchema,
  TxHashSchema,
} from "@forkplay/shared";
import { OctokitClient } from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
  curationEntries,
  db,
  projects,
  subscriptions,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth, toUserSummary } from "../services/auth/session.js";
import {
  contractAddresses,
  executeSetPrSubmittedLock,
  findMatchingEventInReceipt,
  isRpcAvailable,
  publicClient,
  recordIndexedEventTx,
  signBountyCreationApproval,
  verifyTxEvent,
} from "../services/blockchain/client.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";

export async function bountyRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/bounties", async (request) => {
    const caller = await optionalAuth(request);
    const query = BountyListQuerySchema.parse(request.query);
    const conditions = [];

    if (!caller) {
      conditions.push(eq(projects.discoveryStatus, "PUBLIC"));
    } else if (!caller.isModerator) {
      conditions.push(
        or(eq(projects.discoveryStatus, "PUBLIC"), eq(projects.creatorId, caller.id))!,
      );
    }

    if (query.status) {
      conditions.push(eq(bounties.status, query.status));
    }

    if (query.projectSlug) {
      const project = await getProjectBySlugOrThrow(query.projectSlug);
      assertProjectVisibleToCaller(project, caller);
      conditions.push(eq(bounties.projectId, project.id));
    }

    const rows = await db
      .select({
        bounty: bounties,
        project: {
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          engine: projects.engine,
        },
        creator: users,
      })
      .from(bounties)
      .innerJoin(projects, eq(bounties.projectId, projects.id))
      .innerJoin(users, eq(bounties.creatorId, users.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(bounties.createdAt))
      .limit(100);

    const submissionCounts = await db
      .select({
        bountyId: bountySubmissions.bountyId,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(bountySubmissions)
      .groupBy(bountySubmissions.bountyId);
    const countMap = new Map(submissionCounts.map((c) => [c.bountyId, c.count]));

    return {
      bounties: rows.map((r) => ({
        ...r.bounty,
        project: r.project,
        creator: toUserSummary(r.creator),
        submissionsCount: countMap.get(r.bounty.id) ?? 0,
      })),
    };
  });

  app.post("/api/bounties", async (request, reply) => {
    const user = await requireAuth(request);
    const body = CreateBountyRequestSchema.parse(request.body);
    const project = await getProjectBySlugOrThrow(body.projectSlug);
    if (
      project.discoveryStatus === "FROZEN" ||
      project.discoveryStatus === "BANNED" ||
      project.discoveryStatus === "SUSPECTED_PARASITE"
    ) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        `Cannot create bounties on ${project.discoveryStatus} project "${project.slug}"`,
      );
    }
    if (project.discoveryStatus !== "PUBLIC") {
      assertProjectVisibleToCaller(project, user);
    }

    if (
      body.githubIssueOwner.toLowerCase() !== project.githubOwner.toLowerCase() ||
      body.githubIssueRepo.toLowerCase() !== project.githubRepo.toLowerCase()
    ) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `githubIssueOwner/Repo must match project repository (${project.githubOwner}/${project.githubRepo})`,
      );
    }

    const [existingIssue] = await db
      .select({ id: bounties.id })
      .from(bounties)
      .where(
        and(
          eq(bounties.githubIssueOwner, body.githubIssueOwner),
          eq(bounties.githubIssueRepo, body.githubIssueRepo),
          eq(bounties.githubIssueNumber, body.githubIssueNumber),
        ),
      )
      .limit(1);

    if (existingIssue) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `Bounty already exists for ${body.githubIssueOwner}/${body.githubIssueRepo}#${body.githubIssueNumber}`,
      );
    }

    const deadlineDate = new Date(body.deadline);
    if (deadlineDate.getTime() <= Date.now()) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Bounty deadline must be in the future",
      );
    }

    const onChainBountyId = computeOnChainBountyId(
      body.githubIssueOwner,
      body.githubIssueRepo,
      body.githubIssueNumber,
    );

    let verifiedFund: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    if (body.txHash) {
      if (!user.walletAddress) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "Authenticated account must have a linked walletAddress when attaching a funding txHash",
        );
      }
      verifiedFund = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        expectedEventName: "BountyFunded",
        predicate: (args) =>
          typeof args.bountyId === "string" &&
          args.bountyId.toLowerCase() === onChainBountyId.toLowerCase() &&
          typeof args.contributor === "string" &&
          args.contributor.toLowerCase() === user.walletAddress!.toLowerCase(),
      });
      const eventContributor =
        typeof verifiedFund.args.contributor === "string"
          ? verifiedFund.args.contributor.toLowerCase()
          : null;
      if (!eventContributor || eventContributor !== user.walletAddress.toLowerCase()) {
        throw new AppError(
          403,
          ApiErrorCode.CHAIN_TX_INVALID,
          "BountyFunded txHash contributor does not match authenticated wallet address",
        );
      }

      const expectedDeadlineSec = BigInt(Math.floor(deadlineDate.getTime() / 1000));
      const createdEvt = findMatchingEventInReceipt({
        receipt: verifiedFund.receipt,
        contractAddress: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        expectedEventNames: ["BountyCreated"],
        predicate: (args) =>
          typeof args.bountyId === "string" &&
          args.bountyId.toLowerCase() === onChainBountyId.toLowerCase(),
      });
      if (createdEvt) {
        const eventDeadline =
          createdEvt.args.deadline !== undefined ? BigInt(String(createdEvt.args.deadline)) : null;
        if (eventDeadline === null || eventDeadline !== expectedDeadlineSec) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "BountyCreated on-chain deadline does not match requested deadline",
          );
        }
      } else if (verifiedFund.receipt && Array.isArray(verifiedFund.receipt.logs)) {
        const rpc = await isRpcAvailable();
        if (rpc.ok) {
          const onChainBounty = (await publicClient.readContract({
            address: contractAddresses.bountyEscrow,
            abi: bountyEscrowAbi,
            functionName: "bounties",
            args: [onChainBountyId as Hex],
          })) as readonly [bigint, bigint, string, number, boolean, bigint];
          const onChainDeadline = onChainBounty[1];
          if (onChainDeadline > 0n && onChainDeadline !== expectedDeadlineSec) {
            throw new AppError(
              400,
              ApiErrorCode.CHAIN_TX_INVALID,
              "On-chain bounty deadline does not match requested deadline",
            );
          }
        }
      }
    }

    const initialAmount =
      verifiedFund && typeof verifiedFund.args.amount === "string"
        ? formatBaseUnitsToUsdc(BigInt(verifiedFund.args.amount))
        : (body.initialAmountUsdc ?? "0");

    const created = await db.transaction(async (tx) => {
      if (verifiedFund && body.txHash) {
        const eventBountyId =
          typeof verifiedFund.args.bountyId === "string"
            ? verifiedFund.args.bountyId.toLowerCase()
            : null;
        if (!eventBountyId || eventBountyId !== onChainBountyId.toLowerCase()) {
          throw new AppError(
            400,
            ApiErrorCode.CHAIN_TX_INVALID,
            "BountyFunded txHash does not match this bounty's onChainBountyId",
          );
        }

        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedFund.contractAddress,
          eventName: verifiedFund.eventName,
          txHash: body.txHash,
          logIndex: verifiedFund.logIndex,
          blockNumber: verifiedFund.blockNumber,
          payloadJson: verifiedFund.args,
        });
        if (!dedup.inserted) {
          const [existingContrib] = await tx
            .select({ id: bountyContributions.id })
            .from(bountyContributions)
            .where(
              and(
                eq(bountyContributions.txHash, body.txHash.toLowerCase()),
                eq(bountyContributions.logIndex, verifiedFund.logIndex),
              ),
            )
            .limit(1);
          if (existingContrib) {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
        }
      }

      const [bounty] = await tx
        .insert(bounties)
        .values({
          projectId: project.id,
          creatorId: user.id,
          githubIssueOwner: body.githubIssueOwner,
          githubIssueRepo: body.githubIssueRepo,
          githubIssueNumber: body.githubIssueNumber,
          title: body.title,
          description: body.description,
          deadline: deadlineDate,
          status: "OPEN",
          totalEscrowedUsdc: verifiedFund ? initialAmount : "0",
          onChainBountyId,
        })
        .returning();

      if (bounty && verifiedFund && body.txHash) {
        await tx.insert(bountyContributions).values({
          bountyId: bounty.id,
          contributorId: user.id,
          contributorWallet: (
            (typeof verifiedFund.args.contributor === "string"
              ? verifiedFund.args.contributor
              : user.walletAddress) ?? "0x0000000000000000000000000000000000000001"
          ).toLowerCase(),
          amountUsdc: initialAmount,
          txHash: body.txHash.toLowerCase(),
          logIndex: verifiedFund.logIndex,
        });
      }

      return bounty;
    });

    const bountyCreationSig =
      !verifiedFund && user.walletAddress
        ? await signBountyCreationApproval({
            bountyId: onChainBountyId,
            creator: user.walletAddress as Address,
            deadline: BigInt(Math.floor(deadlineDate.getTime() / 1000)),
          })
        : null;

    return reply.status(201).send({
      bounty: created,
      bountyCreationSig,
    });
  });

  app.post("/api/bounties/:id/creation-sig", async (request) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };

    const [bounty] = await db.select().from(bounties).where(eq(bounties.id, id)).limit(1);

    if (!bounty) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }
    if (bounty.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the bounty creator or a moderator can request a creation signature",
      );
    }
    if (bounty.status !== "OPEN") {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Bounty is not open");
    }
    if (bounty.deadline.getTime() <= Date.now()) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Bounty deadline has passed");
    }

    const [creator] = await db
      .select({ walletAddress: users.walletAddress })
      .from(users)
      .where(eq(users.id, bounty.creatorId))
      .limit(1);

    if (!creator?.walletAddress) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Bounty creator must have a linked walletAddress to sign on-chain creation",
      );
    }
    const creatorAddr = creator.walletAddress as Address;

    const onChainBountyId = (bounty.onChainBountyId ??
      computeOnChainBountyId(
        bounty.githubIssueOwner,
        bounty.githubIssueRepo,
        bounty.githubIssueNumber,
      )) as Hex;

    const bountyCreationSig = await signBountyCreationApproval({
      bountyId: onChainBountyId,
      creator: creatorAddr,
      deadline: BigInt(Math.floor(bounty.deadline.getTime() / 1000)),
    });

    return { bountyCreationSig };
  });

  app.get("/api/bounties/:id", async (request) => {
    const caller = await optionalAuth(request);
    const { id } = request.params as { id: string };

    const [row] = await db
      .select({
        bounty: bounties,
        project: {
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          engine: projects.engine,
          githubOwner: projects.githubOwner,
          githubRepo: projects.githubRepo,
          discoveryStatus: projects.discoveryStatus,
          creatorId: projects.creatorId,
          onChainProjectId: projects.onChainProjectId,
        },
        creator: users,
      })
      .from(bounties)
      .innerJoin(projects, eq(bounties.projectId, projects.id))
      .innerJoin(users, eq(bounties.creatorId, users.id))
      .where(eq(bounties.id, id))
      .limit(1);

    if (!row) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }
    assertProjectVisibleToCaller(row.project, caller);

    const contributions = await db
      .select()
      .from(bountyContributions)
      .where(eq(bountyContributions.bountyId, row.bounty.id))
      .orderBy(desc(bountyContributions.createdAt));

    const submissions = await db
      .select()
      .from(bountySubmissions)
      .where(eq(bountySubmissions.bountyId, row.bounty.id))
      .orderBy(desc(bountySubmissions.createdAt));

    return {
      bounty: row.bounty,
      project: row.project,
      creator: toUserSummary(row.creator),
      contributions,
      submissions,
    };
  });

  app.post("/api/bounties/:id/contribute", async (request, reply) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    const body = ContributeBountyRequestSchema.parse(request.body);

    if (!user.walletAddress) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Authenticated account must have a linked walletAddress to contribute to bounties",
      );
    }

    const [bounty] = await db.select().from(bounties).where(eq(bounties.id, id)).limit(1);

    if (!bounty) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }
    if (bounty.status !== "OPEN") {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Bounty is not open");
    }

    const verified = await verifyTxEvent({
      txHash: body.txHash as `0x${string}`,
      contractAddress: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      expectedEventName: "BountyFunded",
      predicate: (args) =>
        (!bounty.onChainBountyId ||
          (typeof args.bountyId === "string" &&
            args.bountyId.toLowerCase() === bounty.onChainBountyId.toLowerCase())) &&
        typeof args.contributor === "string" &&
        args.contributor.toLowerCase() === user.walletAddress!.toLowerCase(),
    });

    const eventBountyId =
      typeof verified.args.bountyId === "string" ? verified.args.bountyId.toLowerCase() : null;
    if (
      bounty.onChainBountyId &&
      eventBountyId &&
      eventBountyId !== bounty.onChainBountyId.toLowerCase()
    ) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "BountyFunded txHash does not match this bounty's onChainBountyId",
      );
    }

    const eventContributor =
      typeof verified.args.contributor === "string"
        ? verified.args.contributor.toLowerCase()
        : null;
    if (!eventContributor || eventContributor !== user.walletAddress.toLowerCase()) {
      throw new AppError(
        403,
        ApiErrorCode.CHAIN_TX_INVALID,
        "BountyFunded txHash contributor does not match authenticated wallet address",
      );
    }

    const amountUsdc =
      typeof verified.args.amount === "string"
        ? formatBaseUnitsToUsdc(BigInt(verified.args.amount))
        : body.amountUsdc;

    const contributorWallet = eventContributor;

    const result = await db.transaction(async (tx) => {
      const dedup = await recordIndexedEventTx(tx, {
        chainId: env.CHAIN_ID,
        contractAddress: verified.contractAddress,
        eventName: verified.eventName,
        txHash: body.txHash,
        logIndex: verified.logIndex,
        blockNumber: verified.blockNumber,
        payloadJson: verified.args,
      });

      if (!dedup.inserted) {
        const txHashLower = body.txHash.toLowerCase();
        const [existingContrib] = await tx
          .select()
          .from(bountyContributions)
          .where(
            and(
              eq(bountyContributions.txHash, txHashLower),
              eq(bountyContributions.logIndex, verified.logIndex),
            ),
          )
          .limit(1);

        if (
          existingContrib &&
          existingContrib.bountyId === bounty.id &&
          (existingContrib.contributorId === user.id ||
            existingContrib.contributorWallet === contributorWallet)
        ) {
          const finalContrib =
            existingContrib.contributorId === null
              ? ((
                  await tx
                    .update(bountyContributions)
                    .set({ contributorId: user.id })
                    .where(eq(bountyContributions.id, existingContrib.id))
                    .returning()
                )[0] ?? existingContrib)
              : existingContrib;
          return { duplicate: true, contribution: finalContrib, bounty };
        }

        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Transaction ${body.txHash} has already been processed`,
        );
      }

      const [contribution] = await tx
        .insert(bountyContributions)
        .values({
          bountyId: bounty.id,
          contributorId: user.id,
          contributorWallet,
          amountUsdc,
          txHash: body.txHash.toLowerCase(),
          logIndex: verified.logIndex,
        })
        .returning();

      const [updatedBounty] = await tx
        .update(bounties)
        .set({
          totalEscrowedUsdc: sql`${bounties.totalEscrowedUsdc} + ${amountUsdc}::numeric`,
          updatedAt: new Date(),
        })
        .where(eq(bounties.id, bounty.id))
        .returning();

      return { duplicate: false, contribution, bounty: updatedBounty ?? bounty };
    });

    return reply.status(result.duplicate ? 200 : 201).send(result);
  });

  app.post("/api/bounties/:id/submissions", async (request, reply) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    const body = SubmitBountyPrRequestSchema.parse(request.body);

    const [bounty] = await db.select().from(bounties).where(eq(bounties.id, id)).limit(1);

    if (!bounty) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }
    if (bounty.status !== "OPEN") {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Bounty is no longer open");
    }

    const isDevBypass = env.ENABLE_DEV_AUTH && env.NODE_ENV !== "production";
    if (!user.githubLogin && !isDevBypass) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "GitHub account linking via OAuth is required to submit bounty PRs",
      );
    }

    // Anti-spam gate: require reputation >= 50, verified role, or active patronage/curation/contribution
    let hasAntiSpamEligibility =
      user.reputationScore >= 50 ||
      user.isVerifiedCreator ||
      user.isVerifiedCurator ||
      user.isModerator;

    if (!hasAntiSpamEligibility) {
      const [activeStake] = await db
        .select({ id: curationEntries.id })
        .from(curationEntries)
        .where(and(eq(curationEntries.curatorId, user.id), eq(curationEntries.status, "ACTIVE")))
        .limit(1);

      const [activeSub] = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(and(eq(subscriptions.subscriberId, user.id), eq(subscriptions.status, "ACTIVE")))
        .limit(1);

      const [pastContribution] = await db
        .select({ id: bountyContributions.id })
        .from(bountyContributions)
        .where(eq(bountyContributions.contributorId, user.id))
        .limit(1);

      hasAntiSpamEligibility = Boolean(activeStake || activeSub || pastContribution);
    }

    if (!hasAntiSpamEligibility) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Anti-spam gate: submitting bounty PRs requires reputationScore >= 50, verified status, or an active curation/patron stake",
      );
    }

    const expectedMessage = buildBountyPrSigningMessage(
      bounty.id,
      body.prNumber,
      body.prAuthorWallet,
    );

    let sigValid = false;
    try {
      sigValid = await verifyMessage({
        address: body.prAuthorWallet as `0x${string}`,
        message: expectedMessage,
        signature: body.signature as `0x${string}`,
      });
    } catch {
      sigValid = false;
    }

    if (!sigValid) {
      throw new AppError(
        401,
        ApiErrorCode.INVALID_SIGNATURE,
        `Invalid EIP-191 PR signature. Expected signed message: "${expectedMessage}"`,
      );
    }

    // When GitHub token is configured, verify PR authorship & repo ownership directly on GitHub
    const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
    if (env.NODE_ENV === "production" && !octokit.isLive) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "GITHUB_TOKEN is required in production to verify bounty PR authorship",
      );
    }
    let initialCiStatus: "PENDING" | "PASSING" | "FAILING" = "PENDING";
    if (octokit.isLive) {
      const prInfo = await octokit.getPullRequest(
        bounty.githubIssueOwner,
        bounty.githubIssueRepo,
        body.prNumber,
      );
      if (
        !prInfo.authorLogin ||
        !user.githubLogin ||
        prInfo.authorLogin.toLowerCase() !== user.githubLogin.toLowerCase()
      ) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          `PR #${body.prNumber} author (${prInfo.authorLogin ?? "unknown"}) does not match your linked GitHub login (${user.githubLogin ?? "none"})`,
        );
      }
      if (prInfo.state !== "open" && !prInfo.merged) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `PR #${body.prNumber} is closed without merging`,
        );
      }
      initialCiStatus = prInfo.ciStatus;
    }

    // Validate co-author splits cleanly
    resolveBountyPayoutSplits(body.prAuthorWallet, body.coAuthorsJson);

    const [existingPr] = await db
      .select({ id: bountySubmissions.id })
      .from(bountySubmissions)
      .where(
        and(
          eq(bountySubmissions.bountyId, bounty.id),
          eq(bountySubmissions.prNumber, body.prNumber),
        ),
      )
      .limit(1);

    if (existingPr) {
      throw new AppError(
        409,
        ApiErrorCode.CONFLICT,
        `PR #${body.prNumber} has already been submitted to this bounty`,
      );
    }

    const [submission] = await db
      .insert(bountySubmissions)
      .values({
        bountyId: bounty.id,
        submitterId: user.id,
        prNumber: body.prNumber,
        prUrl: body.prUrl,
        prAuthorWallet: body.prAuthorWallet.toLowerCase(),
        signature: body.signature,
        ciStatus: initialCiStatus,
        aiAgentAssisted: body.aiAgentAssisted,
        agentMetadataJson: body.agentMetadataJson ?? null,
        coAuthorsJson: body.coAuthorsJson,
        status: "PENDING",
      })
      .returning();

    if (bounty.onChainBountyId) {
      await executeSetPrSubmittedLock(bounty.onChainBountyId as Hex, true);
    }

    await dispatchNotification({
      userId: bounty.creatorId,
      projectId: bounty.projectId,
      type: "BOUNTY_PR_OPENED",
      title: `New PR #${body.prNumber} for Bounty "${bounty.title}"`,
      body: `${user.displayName} submitted PR #${body.prNumber}${body.aiAgentAssisted ? " (AI-Agent Assisted)" : ""}.`,
      payloadJson: {
        bountyId: bounty.id,
        prNumber: body.prNumber,
        prUrl: body.prUrl,
        aiAgentAssisted: body.aiAgentAssisted,
      },
    });

    return reply.status(201).send({ submission });
  });

  app.post("/api/bounties/:id/cancel", async (request) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    const body = z
      .object({
        txHash: TxHashSchema.optional(),
      })
      .parse(request.body ?? {});

    const [bounty] = await db.select().from(bounties).where(eq(bounties.id, id)).limit(1);

    if (!bounty) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }
    if (bounty.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only bounty creator or moderator can cancel",
      );
    }
    if (bounty.status !== "OPEN") {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Only OPEN bounties can be cancelled");
    }

    if (!user.isModerator) {
      const [bountyCreator] = await db
        .select({ walletAddress: users.walletAddress })
        .from(users)
        .where(eq(users.id, bounty.creatorId))
        .limit(1);
      const creatorWalletLower = bountyCreator?.walletAddress?.toLowerCase() ?? null;

      const [externalContribution] = await db
        .select({ id: bountyContributions.id })
        .from(bountyContributions)
        .where(
          and(
            eq(bountyContributions.bountyId, bounty.id),
            eq(bountyContributions.refunded, false),
            creatorWalletLower
              ? or(
                  and(
                    isNotNull(bountyContributions.contributorId),
                    ne(bountyContributions.contributorId, bounty.creatorId),
                  ),
                  ne(sql`lower(${bountyContributions.contributorWallet})`, creatorWalletLower),
                )
              : or(
                  isNull(bountyContributions.contributorId),
                  ne(bountyContributions.contributorId, bounty.creatorId),
                ),
          ),
        )
        .limit(1);

      if (externalContribution) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          "Cannot cancel bounty once external contributors have funded the escrow",
        );
      }

      const [activeSubmission] = await db
        .select({ id: bountySubmissions.id })
        .from(bountySubmissions)
        .where(
          and(eq(bountySubmissions.bountyId, bounty.id), ne(bountySubmissions.status, "REJECTED")),
        )
        .limit(1);

      if (activeSubmission) {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          "Cannot cancel bounty while an active PR submission is under review",
        );
      }
    }

    const [unrefundedContrib] = await db
      .select({ id: bountyContributions.id })
      .from(bountyContributions)
      .where(
        and(eq(bountyContributions.bountyId, bounty.id), eq(bountyContributions.refunded, false)),
      )
      .limit(1);

    let onChainEscrowFunded =
      Boolean(bounty.onChainBountyId) &&
      (Number(bounty.totalEscrowedUsdc) > 0 || Boolean(unrefundedContrib));

    if (!onChainEscrowFunded && bounty.onChainBountyId) {
      const rpc = await isRpcAvailable();
      if (rpc.ok) {
        try {
          const onChainBounty = (await publicClient.readContract({
            address: contractAddresses.bountyEscrow,
            abi: bountyEscrowAbi,
            functionName: "bounties",
            args: [bounty.onChainBountyId as Hex],
          })) as readonly [bigint, bigint, string, number, boolean, bigint];
          if (onChainBounty[0] > 0n) {
            onChainEscrowFunded = true;
          }
        } catch {
          // Ignore RPC read failure when DB already records zero escrow
        }
      }
    }

    let verifiedCancel: Awaited<ReturnType<typeof verifyTxEvent>> | null = null;
    if (onChainEscrowFunded && !body.txHash) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "txHash confirming on-chain BountyCancelled event is required when bounty escrow is funded",
      );
    }

    if (body.txHash) {
      verifiedCancel = await verifyTxEvent({
        txHash: body.txHash as `0x${string}`,
        contractAddress: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        expectedEventName: "BountyCancelled",
        predicate: bounty.onChainBountyId
          ? (args) =>
              typeof args.bountyId === "string" &&
              args.bountyId.toLowerCase() === bounty.onChainBountyId!.toLowerCase()
          : undefined,
      });

      const eventBountyId =
        typeof verifiedCancel.args.bountyId === "string"
          ? verifiedCancel.args.bountyId.toLowerCase()
          : null;
      if (
        bounty.onChainBountyId &&
        (!eventBountyId || eventBountyId !== bounty.onChainBountyId.toLowerCase())
      ) {
        throw new AppError(
          400,
          ApiErrorCode.CHAIN_TX_INVALID,
          "BountyCancelled txHash does not match this bounty's onChainBountyId",
        );
      }
    }

    const updated = await db.transaction(async (tx) => {
      if (verifiedCancel && body.txHash) {
        const dedup = await recordIndexedEventTx(tx, {
          chainId: env.CHAIN_ID,
          contractAddress: verifiedCancel.contractAddress,
          eventName: verifiedCancel.eventName,
          txHash: body.txHash,
          logIndex: verifiedCancel.logIndex,
          blockNumber: verifiedCancel.blockNumber,
          payloadJson: verifiedCancel.args,
        });
        if (!dedup.inserted) {
          const [currentBounty] = await tx
            .select()
            .from(bounties)
            .where(eq(bounties.id, bounty.id))
            .limit(1);
          if (currentBounty?.status !== "CANCELLED") {
            throw new AppError(
              409,
              ApiErrorCode.CONFLICT,
              `Transaction ${body.txHash} has already been processed`,
            );
          }
          return currentBounty;
        }
      }

      const [row] = await tx
        .update(bounties)
        .set({
          status: "CANCELLED",
          updatedAt: new Date(),
        })
        .where(eq(bounties.id, bounty.id))
        .returning();

      return row;
    });

    return { bounty: updated };
  });

  app.post("/api/bounties/:id/refund", async (request) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    const body = RefundBountyRequestSchema.parse(request.body);

    const [bounty] = await db.select().from(bounties).where(eq(bounties.id, id)).limit(1);

    if (!bounty) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Bounty not found");
    }

    const isRefundableState =
      bounty.status === "CANCELLED" ||
      bounty.status === "REFUNDABLE" ||
      bounty.status === "EXPIRED" ||
      (bounty.status === "OPEN" && bounty.deadline.getTime() <= Date.now());

    if (!isRefundableState) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "Bounty is neither cancelled nor past its deadline",
      );
    }

    const verified = await verifyTxEvent({
      txHash: body.txHash as `0x${string}`,
      contractAddress: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      expectedEventName: "BountyRefunded",
      predicate: (args) =>
        (!bounty.onChainBountyId ||
          (typeof args.bountyId === "string" &&
            args.bountyId.toLowerCase() === bounty.onChainBountyId.toLowerCase())) &&
        (!user.walletAddress ||
          (typeof args.contributor === "string" &&
            args.contributor.toLowerCase() === user.walletAddress.toLowerCase())),
    });

    const eventBountyId =
      typeof verified.args.bountyId === "string" ? verified.args.bountyId.toLowerCase() : null;
    if (
      bounty.onChainBountyId &&
      (!eventBountyId || eventBountyId !== bounty.onChainBountyId.toLowerCase())
    ) {
      throw new AppError(
        400,
        ApiErrorCode.CHAIN_TX_INVALID,
        "BountyRefunded txHash does not match this bounty's onChainBountyId",
      );
    }

    const contributorAddr =
      typeof verified.args.contributor === "string"
        ? verified.args.contributor.toLowerCase()
        : user.walletAddress?.toLowerCase();

    const refundedAmountUsdc =
      typeof verified.args.amount === "string"
        ? formatBaseUnitsToUsdc(BigInt(verified.args.amount))
        : null;

    const updatedCount = await db.transaction(async (tx) => {
      const dedup = await recordIndexedEventTx(tx, {
        chainId: env.CHAIN_ID,
        contractAddress: verified.contractAddress,
        eventName: verified.eventName,
        txHash: body.txHash,
        logIndex: verified.logIndex,
        blockNumber: verified.blockNumber,
        payloadJson: verified.args,
      });

      if (!dedup.inserted) {
        const txHashLower = body.txHash.toLowerCase();
        const alreadyRefunded = await tx
          .select()
          .from(bountyContributions)
          .where(
            and(
              eq(bountyContributions.bountyId, bounty.id),
              eq(bountyContributions.refundTxHash, txHashLower),
              eq(bountyContributions.refunded, true),
            ),
          );
        if (alreadyRefunded.length > 0) {
          return alreadyRefunded.length;
        }

        const [otherRefund] = await tx
          .select({ id: bountyContributions.id })
          .from(bountyContributions)
          .where(eq(bountyContributions.refundTxHash, txHashLower))
          .limit(1);
        if (otherRefund) {
          throw new AppError(
            409,
            ApiErrorCode.CONFLICT,
            `Transaction ${body.txHash} has already been processed`,
          );
        }
      }

      const rows = await tx
        .update(bountyContributions)
        .set({
          refunded: true,
          refundTxHash: body.txHash.toLowerCase(),
        })
        .where(
          contributorAddr
            ? and(
                eq(bountyContributions.bountyId, bounty.id),
                eq(bountyContributions.contributorWallet, contributorAddr),
                eq(bountyContributions.refunded, false),
              )
            : and(
                eq(bountyContributions.bountyId, bounty.id),
                eq(bountyContributions.contributorId, user.id),
                eq(bountyContributions.refunded, false),
              ),
        )
        .returning();

      const sumRefunded =
        refundedAmountUsdc ?? rows.reduce((acc, row) => acc + Number(row.amountUsdc), 0).toFixed(6);

      await tx
        .update(bounties)
        .set({
          totalEscrowedUsdc: sql`GREATEST(0, ${bounties.totalEscrowedUsdc} - ${sumRefunded}::numeric)`,
          ...(bounty.status === "OPEN" && bounty.deadline.getTime() <= Date.now()
            ? { status: "EXPIRED" as const }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(bounties.id, bounty.id));

      return rows.length;
    });

    return {
      ok: true,
      refundedContributions: updatedCount,
      txHash: body.txHash.toLowerCase(),
    };
  });
}
