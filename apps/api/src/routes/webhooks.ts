import type { FastifyInstance } from "fastify";
import { and, eq, ilike, ne } from "drizzle-orm";
import {
  ApiErrorCode,
  bountyEscrowAbi,
  resolveBountyPayoutSplits,
  SimulateGithubWebhookRequestSchema,
} from "@forkplay/shared";
import {
  createSimulatedWebhookPayload,
  OctokitClient,
  verifyGithubSignature,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  bounties,
  bountySubmissions,
  db,
  processedWebhookDeliveries,
  projects,
  users,
} from "../db/index.js";
import { requireModerator } from "../services/auth/session.js";
import {
  contractAddresses,
  executeSubmitBountyClaimWithSig,
  isRpcAvailable,
  prepareBountyClaimSignature,
  publicClient,
  recordIndexedEventTx,
  type BountyClaimSignaturePayload,
} from "../services/blockchain/client.js";
import { dispatchNotification } from "../services/notifications/dispatcher.js";
import { AppError } from "../utils/errors.js";
import { backgroundScheduler } from "../workers/scheduler.js";

function extractIssueNumberFromBody(body: string | undefined): number | null {
  if (!body) return null;
  const match = body.match(/(?:fixes|closes|resolves)\s+#(\d+)/i);
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export async function processGithubWebhookEvent(params: {
  eventName: string;
  payload: Record<string, unknown>;
}): Promise<{
  handled: boolean;
  eventName: string;
  action?: string;
  details: Record<string, unknown>;
}> {
  const { eventName, payload } = params;
  const repository = payload.repository as
    { name?: string; full_name?: string; owner?: { login?: string } } | undefined;

  const owner = repository?.owner?.login?.trim();
  const repo = repository?.name?.trim();
  if (!owner || !repo) {
    return { handled: false, eventName, details: { reason: "missing repository owner/name" } };
  }

  const matchingProjects = await db
    .select()
    .from(projects)
    .where(and(ilike(projects.githubOwner, owner), ilike(projects.githubRepo, repo)));

  if (eventName === "fork") {
    const forkee = payload.forkee as
      { full_name?: string; html_url?: string; owner?: { login?: string } } | undefined;
    for (const proj of matchingProjects) {
      await dispatchNotification({
        userId: proj.creatorId,
        projectId: proj.id,
        type: "GITHUB_FORK_CREATED",
        title: `New GitHub Fork of ${proj.title}`,
        body: `${forkee?.full_name ?? "A developer"} forked ${owner}/${repo} on GitHub.`,
        payloadJson: {
          projectSlug: proj.slug,
          forkFullName: forkee?.full_name ?? null,
          forkUrl: forkee?.html_url ?? null,
        },
      });
    }
    return {
      handled: true,
      eventName,
      details: { notifiedProjects: matchingProjects.length },
    };
  }

  if (eventName === "check_suite") {
    const checkSuite = payload.check_suite as
      | {
          status?: string;
          conclusion?: string | null;
          pull_requests?: Array<{ number?: number }>;
        }
      | undefined;
    const prs = checkSuite?.pull_requests ?? [];
    const conclusion = checkSuite?.conclusion;
    const nextCiStatus: "PENDING" | "PASSING" | "FAILING" =
      checkSuite?.status !== "completed"
        ? "PENDING"
        : conclusion === "success"
          ? "PASSING"
          : conclusion === "neutral" || conclusion === "skipped"
            ? "PENDING"
            : "FAILING";

    const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
    let updatedCount = 0;
    const openBounties = await db
      .select()
      .from(bounties)
      .where(
        and(
          ilike(bounties.githubIssueOwner, owner),
          ilike(bounties.githubIssueRepo, repo),
          eq(bounties.status, "OPEN"),
        ),
      );

    for (const pr of prs) {
      if (!pr.number) continue;
      let resolvedCiStatus: "PENDING" | "PASSING" | "FAILING" = nextCiStatus;
      let usedLivePr = false;
      if (octokit.isLive) {
        try {
          const livePr = await octokit.getPullRequest(owner, repo, pr.number);
          resolvedCiStatus = livePr.ciStatus;
          usedLivePr = true;
        } catch {
          // Fall back to check_suite status without overwriting FAILING -> PASSING
        }
      }
      for (const bounty of openBounties) {
        const res = await db
          .update(bountySubmissions)
          .set({ ciStatus: resolvedCiStatus, updatedAt: new Date() })
          .where(
            and(
              eq(bountySubmissions.bountyId, bounty.id),
              eq(bountySubmissions.prNumber, pr.number),
              ...((resolvedCiStatus === "PENDING" || resolvedCiStatus === "PASSING") && !usedLivePr
                ? [ne(bountySubmissions.ciStatus, "FAILING")]
                : []),
            ),
          )
          .returning({ id: bountySubmissions.id });
        updatedCount += res.length;
      }
    }

    return {
      handled: true,
      eventName,
      details: { ciStatus: nextCiStatus, updatedSubmissions: updatedCount },
    };
  }

  if (eventName === "pull_request") {
    const action = typeof payload.action === "string" ? payload.action : "";
    const pr = payload.pull_request as
      | {
          number?: number;
          body?: string;
          merged?: boolean;
          merged_at?: string | null;
          html_url?: string;
          user?: { login?: string };
          merged_by?: { login?: string } | null;
        }
      | undefined;
    const sender = payload.sender as { login?: string } | undefined;

    if (!pr?.number) {
      return { handled: false, eventName, action, details: { reason: "missing pr.number" } };
    }

    if (action === "opened" || action === "synchronize") {
      const mentionedIssue = extractIssueNumberFromBody(pr.body);
      if (!mentionedIssue) {
        return {
          handled: true,
          eventName,
          action,
          details: { notifiedBounties: 0, reason: "No Fixes/Closes/Resolves #N issue reference" },
        };
      }

      const targetBounties = await db
        .select()
        .from(bounties)
        .where(
          and(
            ilike(bounties.githubIssueOwner, owner),
            ilike(bounties.githubIssueRepo, repo),
            eq(bounties.status, "OPEN"),
            eq(bounties.githubIssueNumber, mentionedIssue),
          ),
        );

      for (const bounty of targetBounties) {
        await dispatchNotification({
          userId: bounty.creatorId,
          projectId: bounty.projectId,
          type: "BOUNTY_PR_OPENED",
          title: `GitHub PR #${pr.number} ${action} for Bounty #${bounty.githubIssueNumber}`,
          body: `${pr.user?.login ?? "Contributor"} opened PR #${pr.number} on ${owner}/${repo}.`,
          payloadJson: {
            bountyId: bounty.id,
            prNumber: pr.number,
            prUrl: pr.html_url ?? null,
          },
        });
      }

      return {
        handled: true,
        eventName,
        action,
        details: { notifiedBounties: targetBounties.length },
      };
    }

    if (action === "closed" && pr.merged === true) {
      const openBounties = await db
        .select()
        .from(bounties)
        .where(
          and(
            ilike(bounties.githubIssueOwner, owner),
            ilike(bounties.githubIssueRepo, repo),
            eq(bounties.status, "OPEN"),
          ),
        );

      const mentionedIssue = extractIssueNumberFromBody(pr.body);
      let candidateMatches: Array<{
        bounty: typeof bounties.$inferSelect;
        submission: typeof bountySubmissions.$inferSelect;
      }> = [];

      if (mentionedIssue) {
        const target = openBounties.filter((b) => b.githubIssueNumber === mentionedIssue);
        for (const b of target) {
          const [sub] = await db
            .select()
            .from(bountySubmissions)
            .where(
              and(eq(bountySubmissions.bountyId, b.id), eq(bountySubmissions.prNumber, pr.number)),
            )
            .limit(1);
          if (sub) candidateMatches.push({ bounty: b, submission: sub });
        }
      } else {
        // Only match without `fixes #N` if there is a single unambiguous PR submission across open bounties
        for (const b of openBounties) {
          const [sub] = await db
            .select()
            .from(bountySubmissions)
            .where(
              and(eq(bountySubmissions.bountyId, b.id), eq(bountySubmissions.prNumber, pr.number)),
            )
            .limit(1);
          if (sub) candidateMatches.push({ bounty: b, submission: sub });
        }
        if (candidateMatches.length > 1) {
          candidateMatches = [];
        }
      }

      if (candidateMatches.length !== 1) {
        return {
          handled: true,
          eventName,
          action,
          details: {
            matched: false,
            reason: "No unambiguous matching OPEN bounty submission for merged PR",
          },
        };
      }

      const matchedBounty = candidateMatches[0]!.bounty;
      const matchedSubmission = candidateMatches[0]!.submission;

      // Verify repository maintainer / collaborator merge authority
      const actorLogin = (sender?.login ?? pr.merged_by?.login ?? "").trim().toLowerCase();
      const [bountyProject] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, matchedBounty.projectId))
        .limit(1);
      const [projectCreator] = bountyProject
        ? await db.select().from(users).where(eq(users.id, bountyProject.creatorId)).limit(1)
        : [undefined];

      const allowedLogins = new Set<string>([owner.toLowerCase()]);
      if (projectCreator?.githubLogin) {
        allowedLogins.add(projectCreator.githubLogin.toLowerCase());
      }

      const octokit = new OctokitClient({ token: env.GITHUB_TOKEN || undefined });
      let isMaintainer = Boolean(actorLogin && allowedLogins.has(actorLogin));
      if (!isMaintainer && actorLogin && octokit.isLive) {
        const perm = await octokit.getCollaboratorPermission(owner, repo, actorLogin);
        isMaintainer = perm.canMerge;
      }

      if (!isMaintainer) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          `PR merge actor "${actorLogin || "unknown"}" is not an authorized maintainer for ${owner}/${repo}`,
        );
      }

      // Verify merged PR authorship matches the submission owner's GitHub login
      const prAuthorLogin = pr.user?.login?.trim().toLowerCase() ?? "";
      const [submitter] = matchedSubmission.submitterId
        ? await db
            .select({ id: users.id, githubLogin: users.githubLogin })
            .from(users)
            .where(eq(users.id, matchedSubmission.submitterId))
            .limit(1)
        : [undefined];

      const allowNullGithubLoginInDev = env.ENABLE_DEV_AUTH && env.NODE_ENV !== "production";
      if (!submitter) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Bounty submission has no valid submitter account",
        );
      }
      if (submitter.githubLogin) {
        if (!prAuthorLogin || prAuthorLogin !== submitter.githubLogin.toLowerCase()) {
          throw new AppError(
            403,
            ApiErrorCode.FORBIDDEN,
            `Merged PR #${pr.number} author (${pr.user?.login ?? "unknown"}) does not match submission owner (${submitter.githubLogin})`,
          );
        }
      } else if (!allowNullGithubLoginInDev) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Submission owner does not have a verified GitHub account linked",
        );
      }

      // Verify CI status is PASSING (always re-verify live PR check runs when Octokit is live)
      let effectiveCiStatus = matchedSubmission.ciStatus;
      if (octokit.isLive) {
        const livePr = await octokit.getPullRequest(owner, repo, pr.number);
        effectiveCiStatus = livePr.ciStatus;
      }
      if (effectiveCiStatus !== "PASSING") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `PR #${pr.number} cannot claim bounty while CI status is ${effectiveCiStatus} (PASSING required)`,
        );
      }

      // Verify PR merged_at <= bounty.deadline (safe across retries within CLAIM_GRACE_PERIOD)
      const mergedAt = pr.merged_at ? new Date(pr.merged_at) : new Date();
      if (
        Number.isNaN(mergedAt.getTime()) ||
        mergedAt.getTime() > matchedBounty.deadline.getTime()
      ) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          `PR #${pr.number} was merged after the bounty deadline (${matchedBounty.deadline.toISOString()})`,
        );
      }

      const { recipients, bps } = resolveBountyPayoutSplits(
        matchedSubmission.prAuthorWallet,
        matchedSubmission.coAuthorsJson,
      );

      let payoutTxHash: string | null = null;
      let payoutBlockNumber = 0;
      let payoutLogIndex = 0;
      let nextBountyStatus: "CLAIMED" | "PENDING_SETTLEMENT" | "OPEN" = "CLAIMED";
      let executableAt: Date | null = null;
      let storedClaimSignature: BountyClaimSignaturePayload | null = null;
      let needsRetry = false;

      const hasOnChainEscrow =
        Boolean(matchedBounty.onChainBountyId) && Number(matchedBounty.totalEscrowedUsdc) > 0;

      if (hasOnChainEscrow && matchedBounty.onChainBountyId) {
        storedClaimSignature = await prepareBountyClaimSignature({
          bountyId: matchedBounty.onChainBountyId as `0x${string}`,
          recipients,
          bps,
          prNumber: pr.number,
        });

        const rpc = await isRpcAvailable();
        if (!rpc.ok) {
          needsRetry = true;
          nextBountyStatus = "OPEN";
        } else {
          const onChainBounty = (await publicClient.readContract({
            address: contractAddresses.bountyEscrow,
            abi: bountyEscrowAbi,
            functionName: "bounties",
            args: [matchedBounty.onChainBountyId as `0x${string}`],
          })) as readonly [bigint, bigint, string, number, boolean, bigint];

          const totalEscrowed = onChainBounty[0];
          const statusEnum = onChainBounty[3]; // 0 = Open, 1 = PendingSettlement, 2 = Claimed, 3 = Cancelled
          if (statusEnum === 3) {
            await db
              .update(bounties)
              .set({ status: "CANCELLED", updatedAt: new Date() })
              .where(eq(bounties.id, matchedBounty.id));
            return {
              handled: true,
              eventName,
              action,
              details: {
                matched: false,
                bountyId: matchedBounty.id,
                status: "CANCELLED",
                reason: "On-chain bounty is Cancelled",
              },
            };
          } else if (statusEnum === 1) {
            nextBountyStatus = "PENDING_SETTLEMENT";
          } else if (statusEnum === 2) {
            nextBountyStatus = "CLAIMED";
          } else if (totalEscrowed === 0n) {
            return {
              handled: true,
              eventName,
              action,
              details: {
                matched: false,
                bountyId: matchedBounty.id,
                reason: "On-chain bounty escrow is 0",
              },
            };
          } else if (totalEscrowed > 0n && statusEnum === 0) {
            try {
              const claimRes = await executeSubmitBountyClaimWithSig(storedClaimSignature);
              payoutTxHash = claimRes.txHash;
              payoutBlockNumber = claimRes.blockNumber;
              payoutLogIndex = claimRes.logIndex;
              executableAt = claimRes.executableAt;
              nextBountyStatus =
                claimRes.eventName === "BountyClaimSubmitted" ? "PENDING_SETTLEMENT" : "CLAIMED";
            } catch {
              needsRetry = true;
              nextBountyStatus = "OPEN";
            }
          }
        }
      }

      const lockedUpdate = await db.transaction(async (tx) => {
        const [lockedBounty] = await tx
          .select()
          .from(bounties)
          .where(eq(bounties.id, matchedBounty.id))
          .for("update");

        if (!lockedBounty || lockedBounty.status !== "OPEN") {
          return { acquired: false };
        }

        if (payoutTxHash) {
          await recordIndexedEventTx(tx, {
            chainId: env.CHAIN_ID,
            contractAddress: contractAddresses.bountyEscrow,
            eventName:
              nextBountyStatus === "PENDING_SETTLEMENT" ? "BountyClaimSubmitted" : "BountyClaimed",
            txHash: payoutTxHash,
            logIndex: payoutLogIndex,
            blockNumber: payoutBlockNumber,
            payloadJson: {
              bountyId: matchedBounty.onChainBountyId,
              prNumber: pr.number,
              recipients,
              bps,
            },
          });
        }

        await tx
          .update(bounties)
          .set({
            status: nextBountyStatus,
            winningSubmissionId: matchedSubmission.id,
            payoutTxHash,
            executableAt,
            claimSignatureJson: storedClaimSignature
              ? (storedClaimSignature as unknown as Record<string, unknown>)
              : null,
            updatedAt: new Date(),
          })
          .where(eq(bounties.id, matchedBounty.id));

        await tx
          .update(bountySubmissions)
          .set({
            status: "MERGED_PAID",
            ciStatus: "PASSING",
            updatedAt: new Date(),
          })
          .where(eq(bountySubmissions.id, matchedSubmission.id));

        return { acquired: true };
      });

      if (!lockedUpdate.acquired) {
        return {
          handled: true,
          eventName,
          action,
          details: { matched: false, reason: "Bounty is no longer OPEN" },
        };
      }

      if (needsRetry && storedClaimSignature) {
        await backgroundScheduler.enqueueBountyPayoutRetry({
          bountyId: matchedBounty.id,
          submissionId: matchedSubmission.id,
          claimPayload: storedClaimSignature,
        });
      }

      const recipientUserIds = new Set<string>([matchedBounty.creatorId]);
      if (bountyProject) recipientUserIds.add(bountyProject.creatorId);
      if (matchedSubmission.submitterId) recipientUserIds.add(matchedSubmission.submitterId);

      for (const uid of recipientUserIds) {
        await dispatchNotification({
          userId: uid,
          projectId: matchedBounty.projectId,
          type: "BOUNTY_PR_MERGED",
          title:
            nextBountyStatus === "PENDING_SETTLEMENT"
              ? `Bounty Settlement Started: PR #${pr.number} (${matchedBounty.totalEscrowedUsdc} USDC)`
              : `Bounty Paid: PR #${pr.number} Merged (${matchedBounty.totalEscrowedUsdc} USDC)`,
          body: needsRetry
            ? `PR #${pr.number} merged and earned the "${matchedBounty.title}" claim signature; on-chain retry queued.`
            : `PR #${pr.number} claimed the "${matchedBounty.title}" bounty (${matchedBounty.totalEscrowedUsdc} USDC).`,
          payloadJson: {
            bountyId: matchedBounty.id,
            submissionId: matchedSubmission.id,
            prNumber: pr.number,
            payoutTxHash,
            status: nextBountyStatus,
            recipients,
            bps,
          },
        });
      }

      return {
        handled: true,
        eventName,
        action,
        details: {
          matched: true,
          bountyId: matchedBounty.id,
          submissionId: matchedSubmission.id,
          status: nextBountyStatus,
          payoutTxHash,
          executableAt: executableAt?.toISOString() ?? null,
          retryQueued: needsRetry,
          claimSignature: storedClaimSignature,
          recipients,
          bps,
        },
      };
    }
  }

  return { handled: false, eventName, details: { ignored: true } };
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/webhooks/github", async (request) => {
    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}));
    const sigHeader = request.headers["x-hub-signature-256"];
    const normalizedSig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

    const validSig = verifyGithubSignature(rawBody, normalizedSig, env.GITHUB_WEBHOOK_SECRET);
    if (!validSig) {
      throw new AppError(
        401,
        ApiErrorCode.INVALID_SIGNATURE,
        "Invalid or missing X-Hub-Signature-256 header",
      );
    }

    const eventHeader = request.headers["x-github-event"];
    const eventName = (Array.isArray(eventHeader) ? eventHeader[0] : eventHeader) ?? "";

    const deliveryHeader = request.headers["x-github-delivery"];
    const deliveryId = (Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader)?.trim();
    if (!deliveryId) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Missing X-GitHub-Delivery header");
    }

    const inserted = await db
      .insert(processedWebhookDeliveries)
      .values({
        deliveryId,
        eventName: eventName || "unknown",
      })
      .onConflictDoNothing({ target: processedWebhookDeliveries.deliveryId })
      .returning({ deliveryId: processedWebhookDeliveries.deliveryId });

    if (inserted.length === 0) {
      return {
        handled: true,
        duplicate: true,
        eventName,
        details: { deliveryId },
      };
    }

    const payload = (request.body ?? {}) as Record<string, unknown>;

    return processGithubWebhookEvent({ eventName, payload });
  });

  app.post("/api/webhooks/github/simulate", async (request) => {
    if (!env.ENABLE_WEBHOOK_SIMULATOR || env.NODE_ENV === "production") {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "GitHub webhook simulator is disabled in this environment",
      );
    }

    await requireModerator(request);

    const body = SimulateGithubWebhookRequestSchema.parse(request.body);
    const simulated = createSimulatedWebhookPayload(body.eventType, {
      owner: body.owner,
      repo: body.repo,
      prNumber: body.prNumber,
      issueNumber: body.issueNumber,
      forkOwner: body.forkOwner,
      forkRepo: body.forkRepo,
      senderLogin: body.senderLogin,
    });

    if (body.eventType === "pr_merged" && body.prNumber) {
      const [subRow] = await db
        .select({ githubLogin: users.githubLogin })
        .from(bountySubmissions)
        .innerJoin(bounties, eq(bountySubmissions.bountyId, bounties.id))
        .leftJoin(users, eq(bountySubmissions.submitterId, users.id))
        .where(
          and(
            ilike(bounties.githubIssueOwner, body.owner),
            ilike(bounties.githubIssueRepo, body.repo),
            eq(bounties.status, "OPEN"),
            eq(bountySubmissions.prNumber, body.prNumber),
          ),
        )
        .limit(1);

      const simPr = simulated.payload.pull_request as { user?: { login?: string } } | undefined;
      if (subRow?.githubLogin && simPr?.user) {
        simPr.user.login = subRow.githubLogin;
      }
    }

    const result = await processGithubWebhookEvent({
      eventName: simulated.eventName,
      payload: simulated.payload,
    });

    return {
      simulated: true,
      eventName: simulated.eventName,
      result,
    };
  });
}
