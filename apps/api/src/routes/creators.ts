import type { FastifyInstance } from "fastify";
import { desc, eq, ilike, or, sql } from "drizzle-orm";
import { verifyMessage } from "viem";
import { z } from "zod";
import { ApiErrorCode, CreatorProfileUpdateRequestSchema } from "@forkplay/shared";
import {
  creatorProfiles,
  db,
  indexedEvents,
  projects,
  projectTiers,
  splitLedgerEntries,
  subscriptions,
  users,
} from "../db/index.js";
import { optionalAuth, requireAuth, toUserSummary } from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CreatorProfileUpdateWithSignatureSchema = CreatorProfileUpdateRequestSchema.extend({
  payoutSignature: z
    .string()
    .regex(/^0x[a-fA-F0-9]+$/, "Invalid EIP-191 signature format")
    .optional(),
});

export function buildCreatorPayoutSigningMessage(userId: string, payoutAddress: string): string {
  return `ForkPlayCreatorPayout:${userId}:${payoutAddress.toLowerCase()}`;
}

export async function creatorRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/creators/:handleOrId", async (request) => {
    const { handleOrId } = request.params as { handleOrId: string };
    const clean = handleOrId.trim();

    let user: typeof users.$inferSelect | undefined;
    if (UUID_REGEX.test(clean)) {
      const [byId] = await db.select().from(users).where(eq(users.id, clean)).limit(1);
      user = byId;
    } else if (/^0x[a-fA-F0-9]{40}$/.test(clean)) {
      const [byWallet] = await db
        .select()
        .from(users)
        .where(eq(users.walletAddress, clean.toLowerCase()))
        .limit(1);
      user = byWallet;
    } else {
      const [byHandle] = await db
        .select()
        .from(users)
        .where(or(ilike(users.githubLogin, clean), ilike(users.displayName, clean)))
        .limit(1);
      user = byHandle;
    }

    if (!user) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, `Creator "${handleOrId}" not found`);
    }

    const [profile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, user.id))
      .limit(1);

    const creatorProjects = await db
      .select()
      .from(projects)
      .where(eq(projects.creatorId, user.id))
      .orderBy(desc(projects.discoveryScore));

    const totalRaisedUsdc = creatorProjects.reduce((sum, p) => sum + Number(p.totalRaisedUsdc), 0);
    const activePatronsCount = creatorProjects.reduce((sum, p) => sum + p.activePatronsCount, 0);
    const totalVerifiedPlaytimeSeconds = creatorProjects.reduce(
      (sum, p) => sum + p.verifiedPlaytimeSeconds,
      0,
    );

    return {
      creator: toUserSummary(user),
      profile: profile ?? null,
      projects: creatorProjects,
      stats: {
        totalProjects: creatorProjects.length,
        totalRaisedUsdc: totalRaisedUsdc.toFixed(6),
        activePatronsCount,
        totalVerifiedPlaytimeSeconds,
      },
    };
  });

  app.put("/api/creators/me", async (request) => {
    const user = await requireAuth(request);
    const body = CreatorProfileUpdateWithSignatureSchema.parse(request.body);
    const normalizedPayout = body.payoutAddress.toLowerCase() as `0x${string}`;
    const matchesUserWallet =
      Boolean(user.walletAddress) && user.walletAddress!.toLowerCase() === normalizedPayout;

    if (!matchesUserWallet) {
      if (!body.payoutSignature) {
        throw new AppError(
          400,
          ApiErrorCode.VALIDATION_ERROR,
          "payoutSignature is required when payoutAddress differs from your verified walletAddress",
        );
      }
      const message = buildCreatorPayoutSigningMessage(user.id, normalizedPayout);
      let signatureValid = false;
      try {
        signatureValid = await verifyMessage({
          address: normalizedPayout,
          message,
          signature: body.payoutSignature as `0x${string}`,
        });
      } catch {
        signatureValid = false;
      }
      if (!signatureValid) {
        throw new AppError(
          403,
          ApiErrorCode.FORBIDDEN,
          "Invalid payoutSignature: signature does not prove ownership of payoutAddress",
        );
      }
    }

    const [profile] = await db
      .insert(creatorProfiles)
      .values({
        userId: user.id,
        bio: body.bio,
        websiteUrl: body.websiteUrl ?? null,
        githubOrg: body.githubOrg ?? null,
        payoutAddress: normalizedPayout,
        bannerUrl: body.bannerUrl ?? null,
        tributeUrl: body.tributeUrl ?? null,
        tributeDonateUrl: body.tributeDonateUrl ?? null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: creatorProfiles.userId,
        set: {
          bio: body.bio,
          websiteUrl: body.websiteUrl ?? null,
          githubOrg: body.githubOrg ?? null,
          payoutAddress: body.payoutAddress.toLowerCase(),
          bannerUrl: body.bannerUrl ?? null,
          ...(body.tributeUrl !== undefined ? { tributeUrl: body.tributeUrl } : {}),
          ...(body.tributeDonateUrl !== undefined
            ? { tributeDonateUrl: body.tributeDonateUrl }
            : {}),
          updatedAt: new Date(),
        },
      })
      .returning();

    return { profile };
  });

  app.get("/api/users/me/subscriptions", async (request) => {
    const user = await requireAuth(request);

    const rows = await db
      .select({
        subscription: subscriptions,
        project: {
          id: projects.id,
          slug: projects.slug,
          title: projects.title,
          engine: projects.engine,
          discoveryStatus: projects.discoveryStatus,
        },
        tier: {
          id: projectTiers.id,
          name: projectTiers.name,
          priceUsdc: projectTiers.priceUsdc,
          grantsPrivateBranch: projectTiers.grantsPrivateBranch,
          grantsGatedBuilds: projectTiers.grantsGatedBuilds,
        },
      })
      .from(subscriptions)
      .innerJoin(projects, eq(subscriptions.projectId, projects.id))
      .innerJoin(projectTiers, eq(subscriptions.tierId, projectTiers.id))
      .where(eq(subscriptions.subscriberId, user.id))
      .orderBy(desc(subscriptions.createdAt));

    return {
      subscriptions: rows.map((r) => ({
        ...r.subscription,
        project: r.project,
        tier: r.tier,
      })),
    };
  });

  app.get("/api/payouts/history", async (request) => {
    const currentUser = await optionalAuth(request);
    const query = z
      .object({
        wallet: z
          .string()
          .regex(/^0x[a-fA-F0-9]{40}$/)
          .optional(),
      })
      .parse(request.query);

    const targetWallet = (query.wallet ?? currentUser?.walletAddress)?.toLowerCase() ?? null;
    if (!currentUser && !targetWallet) {
      throw new AppError(
        401,
        ApiErrorCode.UNAUTHORIZED,
        "Authentication or wallet query parameter is required",
      );
    }

    const ledgerRows = await db
      .select({
        entry: splitLedgerEntries,
        projectSlug: projects.slug,
        projectTitle: projects.title,
      })
      .from(splitLedgerEntries)
      .innerJoin(projects, eq(splitLedgerEntries.projectId, projects.id))
      .where(
        currentUser && targetWallet
          ? or(
              eq(splitLedgerEntries.recipientUserId, currentUser.id),
              eq(splitLedgerEntries.recipientAddress, targetWallet),
            )
          : targetWallet
            ? eq(splitLedgerEntries.recipientAddress, targetWallet)
            : eq(splitLedgerEntries.recipientUserId, currentUser!.id),
      )
      .orderBy(desc(splitLedgerEntries.createdAt))
      .limit(200);

    // Filter indexedEvents directly in SQL rather than scanning 500 global rows in JS
    const matchingOnChainEvents = targetWallet
      ? await db
          .select()
          .from(indexedEvents)
          .where(
            sql`(
              lower(COALESCE(${indexedEvents.payloadJson}->>'account', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'payer', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'curator', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'contributor', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'depositor', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'recipient', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'subscriber', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'donor', '')) = ${targetWallet}
              OR lower(COALESCE(${indexedEvents.payloadJson}->>'payout', '')) = ${targetWallet}
              OR lower(COALESCE((${indexedEvents.payloadJson}->'recipients')::text, '')) LIKE ${`%${targetWallet}%`}
            )`,
          )
          .orderBy(desc(indexedEvents.blockNumber))
          .limit(200)
      : [];

    const totalLedgerUsdc = ledgerRows.reduce((sum, row) => sum + Number(row.entry.amountUsdc), 0);

    const totalOnChainWithdrawnBaseUnits = matchingOnChainEvents
      .filter((e) => e.eventName === "Withdrawn" || e.eventName === "BountyWithdrawn")
      .reduce((sum, e) => {
        const amt = e.payloadJson?.amount;
        return sum + (typeof amt === "string" ? BigInt(amt) : 0n);
      }, 0n);

    return {
      walletAddress: targetWallet,
      ledgerEntries: ledgerRows.map((r) => ({
        ...r.entry,
        projectSlug: r.projectSlug,
        projectTitle: r.projectTitle,
      })),
      onChainEvents: matchingOnChainEvents,
      summary: {
        totalLedgerUsdc: totalLedgerUsdc.toFixed(6),
        totalOnChainWithdrawnUsdc: (Number(totalOnChainWithdrawnBaseUnits) / 1e6).toFixed(6),
      },
    };
  });
}
