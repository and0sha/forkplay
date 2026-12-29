import type { FastifyInstance } from "fastify";
import { and, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { verifyMessage } from "viem";
import { z } from "zod";
import {
  ApiErrorCode,
  CreatorProfileUpdateRequestSchema,
  formatBaseUnitsToUsdc,
  parseUsdcToBaseUnits,
} from "@forkplay/shared";
import {
  creatorProfiles,
  custodialObligations,
  db,
  indexedEvents,
  projects,
  projectTiers,
  splitLedgerEntries,
  subscriptions,
  users,
} from "../db/index.js";
import {
  optionalAuth,
  requireAuth,
  requireModerator,
  toUserSummary,
} from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";
import { isProjectVisibleToCaller, loadProjectCardMetaMap } from "./helpers.js";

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
    const caller = await optionalAuth(request);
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

    const allCreatorProjects = await db
      .select()
      .from(projects)
      .where(eq(projects.creatorId, user.id))
      .orderBy(desc(projects.discoveryScore));

    const creatorProjects = allCreatorProjects.filter((p) => isProjectVisibleToCaller(p, caller));
    const cardMetaMap = await loadProjectCardMetaMap(creatorProjects.map((p) => p.id));

    const totalRaisedMicro = creatorProjects.reduce(
      (sum, p) => sum + parseUsdcToBaseUnits(p.totalRaisedUsdc),
      0n,
    );
    const activePatronsCount = creatorProjects.reduce((sum, p) => sum + p.activePatronsCount, 0);
    const totalVerifiedPlaytimeSeconds = creatorProjects.reduce(
      (sum, p) => sum + p.verifiedPlaytimeSeconds,
      0,
    );

    return {
      creator: toUserSummary(user),
      profile: profile ?? null,
      projects: creatorProjects.map((p) => {
        const cardMeta = cardMetaMap.get(p.id);
        return {
          ...p,
          coverMediaUrl: cardMeta?.coverMediaUrl ?? null,
          hasSandbox: Boolean(
            cardMeta?.hasSandbox || (p.forkplayJson as { sandbox?: unknown } | null)?.sandbox,
          ),
        };
      }),
      stats: {
        totalProjects: creatorProjects.length,
        totalRaisedUsdc: formatBaseUnitsToUsdc(totalRaisedMicro),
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

    const [existingProfile] = await db
      .select({ payoutAddress: creatorProfiles.payoutAddress })
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, user.id))
      .limit(1);

    const matchesExistingPayout = Boolean(
      existingProfile && existingProfile.payoutAddress.toLowerCase() === normalizedPayout,
    );

    if (!matchesUserWallet && !matchesExistingPayout) {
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
    const currentUser = await requireAuth(request);
    const query = z
      .object({
        wallet: z
          .string()
          .regex(/^0x[a-fA-F0-9]{40}$/)
          .optional(),
        scope: z.enum(["mine", "all"]).optional(),
        userId: z.string().uuid().optional(),
      })
      .parse(request.query);

    if (
      (query.scope === "all" || (query.userId && query.userId !== currentUser.id)) &&
      !currentUser.isModerator
    ) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Moderator role required to view other users' custodial obligations",
      );
    }

    const requestedWallet = query.wallet?.toLowerCase() ?? null;
    const userWallet = currentUser.walletAddress?.toLowerCase() ?? null;
    const [creatorProfile] = await db
      .select({ payoutAddress: creatorProfiles.payoutAddress })
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, currentUser.id))
      .limit(1);
    const profilePayoutWallet = creatorProfile?.payoutAddress?.toLowerCase() ?? null;
    const isOwnedRequestedWallet = Boolean(
      requestedWallet &&
      (requestedWallet === userWallet || requestedWallet === profilePayoutWallet),
    );

    if (requestedWallet && !currentUser.isModerator && !isOwnedRequestedWallet) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "You can only view payout history for your own wallet address",
      );
    }

    const targetWallet = requestedWallet ?? userWallet ?? profilePayoutWallet;

    const ledgerWhereCond = requestedWallet
      ? currentUser.isModerator && !isOwnedRequestedWallet
        ? eq(splitLedgerEntries.recipientAddress, requestedWallet)
        : and(
            eq(splitLedgerEntries.recipientAddress, requestedWallet),
            or(
              eq(splitLedgerEntries.recipientUserId, currentUser.id),
              isNull(splitLedgerEntries.recipientUserId),
            ),
          )!
      : targetWallet
        ? or(
            eq(splitLedgerEntries.recipientUserId, currentUser.id),
            and(
              isNull(splitLedgerEntries.recipientUserId),
              eq(splitLedgerEntries.recipientAddress, targetWallet),
            ),
          )!
        : eq(splitLedgerEntries.recipientUserId, currentUser.id);

    const custodialWhereCond =
      currentUser.isModerator && query.scope === "all" && !query.userId
        ? undefined
        : eq(
            custodialObligations.beneficiaryUserId,
            currentUser.isModerator && query.userId ? query.userId : currentUser.id,
          );

    const [ledgerRows, [ledgerSumRow], custodialRows, custodialSummaryRows] = await Promise.all([
      db
        .select({
          entry: splitLedgerEntries,
          projectSlug: projects.slug,
          projectTitle: projects.title,
        })
        .from(splitLedgerEntries)
        .innerJoin(projects, eq(splitLedgerEntries.projectId, projects.id))
        .where(ledgerWhereCond)
        .orderBy(desc(splitLedgerEntries.createdAt))
        .limit(200),
      db
        .select({
          total: sql<string>`COALESCE(SUM(${splitLedgerEntries.amountUsdc}), 0)::text`,
        })
        .from(splitLedgerEntries)
        .where(ledgerWhereCond),
      db
        .select({
          obligation: custodialObligations,
          projectSlug: projects.slug,
          projectTitle: projects.title,
        })
        .from(custodialObligations)
        .leftJoin(projects, eq(custodialObligations.projectId, projects.id))
        .where(custodialWhereCond)
        .orderBy(desc(custodialObligations.createdAt))
        .limit(200),
      db
        .select({
          status: custodialObligations.status,
          asset: custodialObligations.asset,
          total: sql<string>`COALESCE(SUM(${custodialObligations.amount}), 0)::text`,
        })
        .from(custodialObligations)
        .where(custodialWhereCond)
        .groupBy(custodialObligations.status, custodialObligations.asset),
    ]);

    const onChainWhereCond = targetWallet
      ? sql`(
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
        )`
      : null;

    // Filter indexedEvents directly in SQL rather than scanning global rows in JS
    const [matchingOnChainEvents, [onChainWithdrawnSumRow]] = onChainWhereCond
      ? await Promise.all([
          db
            .select()
            .from(indexedEvents)
            .where(onChainWhereCond)
            .orderBy(desc(indexedEvents.blockNumber))
            .limit(200),
          db
            .select({
              total: sql<string>`COALESCE(SUM(CASE WHEN (${indexedEvents.payloadJson}->>'amount') ~ '^[0-9]+$' THEN (${indexedEvents.payloadJson}->>'amount')::numeric ELSE 0 END), 0)::text`,
            })
            .from(indexedEvents)
            .where(
              and(
                sql`${indexedEvents.eventName} IN ('Withdrawn', 'BountyWithdrawn')`,
                onChainWhereCond,
              ),
            ),
        ])
      : [[], [{ total: "0" }]];

    const totalLedgerMicro = parseUsdcToBaseUnits(ledgerSumRow?.total ?? "0");
    const totalOnChainWithdrawnBaseUnits = BigInt(
      (onChainWithdrawnSumRow?.total ?? "0").split(".")[0] || "0",
    );

    const accruedCustodialByAsset: Record<string, string> = {};
    const settledCustodialByAsset: Record<string, string> = {};
    for (const row of custodialSummaryRows) {
      const normalizedTotal = formatBaseUnitsToUsdc(parseUsdcToBaseUnits(row.total ?? "0"));
      if (row.status === "ACCRUED") {
        accruedCustodialByAsset[row.asset] = normalizedTotal;
      } else if (row.status === "SETTLED") {
        settledCustodialByAsset[row.asset] = normalizedTotal;
      }
    }

    return {
      walletAddress: targetWallet,
      ledgerEntries: ledgerRows.map((r) => ({
        ...r.entry,
        projectSlug: r.projectSlug,
        projectTitle: r.projectTitle,
      })),
      onChainEvents: matchingOnChainEvents,
      custodialObligations: custodialRows.map((r) => ({
        ...r.obligation,
        projectSlug: r.projectSlug ?? null,
        projectTitle: r.projectTitle ?? null,
      })),
      summary: {
        totalLedgerUsdc: formatBaseUnitsToUsdc(totalLedgerMicro),
        totalOnChainWithdrawnUsdc: formatBaseUnitsToUsdc(totalOnChainWithdrawnBaseUnits),
        accruedCustodialByAsset,
        settledCustodialByAsset,
      },
    };
  });

  app.post("/api/payouts/custodial-obligations/:id/settle", async (request) => {
    await requireModerator(request);
    const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
    const body = z
      .object({
        txHash: z.string().trim().min(1).max(128).optional(),
        note: z.string().trim().min(1).max(500).optional(),
      })
      .default({})
      .parse(request.body ?? {});

    const updated = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(custodialObligations)
        .where(eq(custodialObligations.id, id))
        .for("update")
        .limit(1);

      if (!existing) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, "Custodial obligation not found");
      }
      if (existing.status !== "ACCRUED") {
        throw new AppError(
          409,
          ApiErrorCode.CONFLICT,
          `Custodial obligation is already ${existing.status}`,
        );
      }

      const [settled] = await tx
        .update(custodialObligations)
        .set({
          status: "SETTLED",
          settledAt: new Date(),
        })
        .where(and(eq(custodialObligations.id, id), eq(custodialObligations.status, "ACCRUED")))
        .returning();

      return settled!;
    });

    return {
      obligation: updated,
      txHash: body.txHash ?? null,
      note: body.note ?? null,
    };
  });
}
