import type { FastifyInstance } from "fastify";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  CreateProposalRequestSchema,
  VoteProposalRequestSchema,
} from "@forkplay/shared";
import { db, featureProposals, featureVotes, projectTiers, subscriptions } from "../db/index.js";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { evaluateProjectUnlocks } from "../services/unlocks.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";

export async function proposalRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/proposals", async (request) => {
    const { slug } = request.params as { slug: string };
    const caller = await optionalAuth(request);
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, caller);

    const proposals = await db
      .select()
      .from(featureProposals)
      .where(eq(featureProposals.projectId, project.id))
      .orderBy(desc(featureProposals.totalVotesWeight), desc(featureProposals.createdAt));

    let votedProposalIds: string[] = [];
    if (caller && proposals.length > 0) {
      const votes = await db
        .select({ proposalId: featureVotes.proposalId })
        .from(featureVotes)
        .where(eq(featureVotes.voterId, caller.id));
      const set = new Set(proposals.map((p) => p.id));
      votedProposalIds = votes.map((v) => v.proposalId).filter((id) => set.has(id));
    }

    return {
      proposals,
      votedProposalIds,
    };
  });

  app.post("/api/projects/:slug/proposals", async (request, reply) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, user);
    const body = CreateProposalRequestSchema.parse(request.body);

    const isCreatorOrMod = user.id === project.creatorId || user.isModerator;
    if (!isCreatorOrMod) {
      const now = new Date();
      const [activeSub] = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(
          and(
            eq(subscriptions.projectId, project.id),
            eq(subscriptions.subscriberId, user.id),
            eq(subscriptions.status, "ACTIVE"),
            gt(subscriptions.expiresAt, now),
          ),
        )
        .limit(1);

      if (!activeSub) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Creator or active patron subscription required to open a feature proposal",
        );
      }
    }

    const [proposal] = await db
      .insert(featureProposals)
      .values({
        projectId: project.id,
        authorId: user.id,
        title: body.title,
        description: body.description,
        votingMode: body.votingMode,
        status: "OPEN",
        totalVotesWeight: 0,
      })
      .returning();

    return reply.status(201).send({ proposal });
  });

  app.post("/api/proposals/:id/vote", async (request) => {
    const user = await requireAuth(request);
    const { id } = request.params as { id: string };
    VoteProposalRequestSchema.parse(request.body ?? {});

    const [proposal] = await db
      .select()
      .from(featureProposals)
      .where(eq(featureProposals.id, id))
      .limit(1);

    if (!proposal) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Feature proposal not found");
    }

    if (proposal.status !== "OPEN") {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        `Voting is only allowed on OPEN proposals (current status: ${proposal.status})`,
      );
    }

    const now = new Date();
    const [activeSub] = await db
      .select({
        sub: subscriptions,
        voteWeight: projectTiers.voteWeight,
      })
      .from(subscriptions)
      .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
      .where(
        and(
          eq(subscriptions.projectId, proposal.projectId),
          eq(subscriptions.subscriberId, user.id),
          eq(subscriptions.status, "ACTIVE"),
          gt(subscriptions.expiresAt, now),
        ),
      )
      .limit(1);

    if (!activeSub) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Active patron subscription required to vote on feature proposals",
      );
    }

    const [existingVote] = await db
      .select({ id: featureVotes.id })
      .from(featureVotes)
      .where(and(eq(featureVotes.proposalId, proposal.id), eq(featureVotes.voterId, user.id)))
      .limit(1);

    if (existingVote) {
      throw new AppError(409, ApiErrorCode.CONFLICT, "You have already voted on this proposal");
    }

    const weight = proposal.votingMode === "TIER_WEIGHTED" ? Math.max(1, activeSub.voteWeight) : 1;

    const updated = await db.transaction(async (tx) => {
      await tx.insert(featureVotes).values({
        proposalId: proposal.id,
        voterId: user.id,
        weight,
      });

      const [row] = await tx
        .update(featureProposals)
        .set({
          totalVotesWeight: sql`${featureProposals.totalVotesWeight} + ${weight}`,
          updatedAt: new Date(),
        })
        .where(eq(featureProposals.id, proposal.id))
        .returning();

      return row;
    });

    return { proposal: updated, weightApplied: weight };
  });

  app.post("/api/projects/:slug/unlock-check", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);
    assertProjectVisibleToCaller(project, caller);

    const unlocked = await evaluateProjectUnlocks(project.id);
    return {
      projectSlug: project.slug,
      unlockedCount: unlocked.length,
      unlocked,
    };
  });
}
