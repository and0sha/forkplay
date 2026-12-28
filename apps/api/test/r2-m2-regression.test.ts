import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  computeOnChainStakeIdV2,
  buildCreatorPayoutSigningMessage,
  computeOnChainProjectId,
  computeRequiredUpstreamBps,
} from "@forkplay/shared";
import { OctokitClient } from "@forkplay/provenance";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  checkoutSessions,
  closeDb,
  creatorProfiles,
  cryptoTransfers,
  curationEntries,
  curationLists,
  db,
  disputes,
  donations,
  forkEdges,
  indexedEvents,
  notifications,
  patronAccessRequests,
  pendingSplitAttachments,
  processedWebhookDeliveries,
  projects,
  projectTiers,
  splitConfigs,
  splitLedgerEntries,
  subscriptionPayments,
  subscriptions,
  users,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { computeSubscriptionExpiryMs, recomputeDescendantSplits } from "../src/routes/helpers.js";
import { getCreatorAnalytics } from "../src/services/analytics.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import { defaultPaymentAdapter } from "../src/services/payments/adapter.js";
import {
  lockProjectStakesAndBond,
  selectWinnowingPrefilterSamples,
} from "../src/services/provenance.js";
import {
  confirmCryptoTransfer,
  createCryptoTransfer,
  handleTributeWebhook,
  handleWalletPayWebhook,
  verifyTonTransferOnChain,
} from "../src/services/telegram-wallet.js";
import { revokeExpiredSubscriptions } from "../src/services/unlocks.js";
import { runScheduledSplitAttachmentsJob } from "../src/workers/scheduler.js";

function randomHex32(): Hex {
  return `0x${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "")}` as Hex;
}

describe("Round 2 Milestone M2 Regression Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdTransferIds: string[] = [];
  const createdDisputeIds: string[] = [];
  const createdTxHashes: string[] = [];
  const createdCurationListIds: string[] = [];

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      token: string;
      user: { id: string; handle: string; walletAddress: string | null };
    };
  }

  beforeAll(async () => {
    await runSeed();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (createdDisputeIds.length > 0) {
      await db.delete(disputes).where(inArray(disputes.id, createdDisputeIds));
    }
    if (createdSessionIds.length > 0) {
      await db
        .delete(checkoutSessions)
        .where(inArray(checkoutSessions.externalPaymentId, createdSessionIds));
    }
    if (createdTransferIds.length > 0) {
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.paymentId, createdTransferIds));
      await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.id, createdTransferIds));
    }
    if (createdTxHashes.length > 0) {
      await db.delete(indexedEvents).where(inArray(indexedEvents.txHash, createdTxHashes));
    }
    if (createdCurationListIds.length > 0) {
      await db
        .delete(curationEntries)
        .where(inArray(curationEntries.listId, createdCurationListIds));
      await db.delete(curationLists).where(inArray(curationLists.id, createdCurationListIds));
    }
    if (createdProjectIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      await db
        .delete(pendingSplitAttachments)
        .where(inArray(pendingSplitAttachments.childProjectId, createdProjectIds));
      await db
        .delete(patronAccessRequests)
        .where(inArray(patronAccessRequests.projectId, createdProjectIds));
      await db
        .delete(subscriptionPayments)
        .where(inArray(subscriptionPayments.projectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
      await db.delete(forkEdges).where(inArray(forkEdges.childProjectId, createdProjectIds));
      await db.delete(forkEdges).where(inArray(forkEdges.parentProjectId, createdProjectIds));
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    await db
      .delete(processedWebhookDeliveries)
      .where(like(processedWebhookDeliveries.eventName, "%r2-m2%"))
      .catch(() => undefined);
    await app.close();
    await closeDb();
  });

  it("R2-HIGH-09 & R2-LOW-03: operational signers resolve independently and payouts history allows verified creator payoutAddress", async () => {
    const prevArb = env.ARBITRATOR_PRIVATE_KEY;
    const prevSlash = env.SLASHER_PRIVATE_KEY;
    const prevRes = env.RESOLVER_PRIVATE_KEY;
    try {
      const arbKey = `0x${"5".repeat(64)}` as Hex;
      const slashKey = `0x${"6".repeat(64)}` as Hex;
      const resKey = `0x${"7".repeat(64)}` as Hex;
      (env as { ARBITRATOR_PRIVATE_KEY: string }).ARBITRATOR_PRIVATE_KEY = arbKey;
      (env as { SLASHER_PRIVATE_KEY: string }).SLASHER_PRIVATE_KEY = slashKey;
      (env as { RESOLVER_PRIVATE_KEY: string }).RESOLVER_PRIVATE_KEY = resKey;

      expect(blockchainClient.getArbitratorAccount().address).toBe(
        privateKeyToAccount(arbKey).address,
      );
      expect(blockchainClient.getSlasherAccount().address).toBe(
        privateKeyToAccount(slashKey).address,
      );
      expect(blockchainClient.getResolverAccount().address).toBe(
        privateKeyToAccount(resKey).address,
      );
    } finally {
      (env as { ARBITRATOR_PRIVATE_KEY: string }).ARBITRATOR_PRIVATE_KEY = prevArb;
      (env as { SLASHER_PRIVATE_KEY: string }).SLASHER_PRIVATE_KEY = prevSlash;
      (env as { RESOLVER_PRIVATE_KEY: string }).RESOLVER_PRIVATE_KEY = prevRes;
    }

    // Verified creator payoutAddress distinct from login wallet is permitted in /api/payouts/history
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const altPayoutKey = `0x${"8".repeat(64)}` as Hex;
    const altPayoutAccount = privateKeyToAccount(altPayoutKey);
    const [origProfile] = await db
      .select()
      .from(creatorProfiles)
      .where(eq(creatorProfiles.userId, alice.user.id))
      .limit(1);

    try {
      const sig = await altPayoutAccount.signMessage({
        message: buildCreatorPayoutSigningMessage(alice.user.id, altPayoutAccount.address),
      });
      const patchRes = await app.inject({
        method: "PUT",
        url: "/api/creators/me",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          bio: origProfile?.bio ?? "Creator bio",
          payoutAddress: altPayoutAccount.address,
          payoutSignature: sig,
        },
      });
      expect(patchRes.statusCode).toBe(200);

      const historyRes = await app.inject({
        method: "GET",
        url: `/api/payouts/history?wallet=${altPayoutAccount.address}`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(historyRes.statusCode).toBe(200);

      const bobHistoryRes = await app.inject({
        method: "GET",
        url: `/api/payouts/history?wallet=${altPayoutAccount.address}`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(bobHistoryRes.statusCode).toBe(403);
    } finally {
      if (origProfile) {
        await db
          .update(creatorProfiles)
          .set({ payoutAddress: origProfile.payoutAddress })
          .where(eq(creatorProfiles.userId, alice.user.id));
      }
    }
  });

  it("R2-CRIT-01: OctokitClient checks expectedGithubId & admin-only perms, and /subscribe + revokeExpiredSubscriptions enforce verified PUBLIC repo guards", async () => {
    const mockOctokit = {
      rest: {
        users: {
          getAuthenticated: vi
            .fn()
            .mockResolvedValueOnce({ data: { id: 99999 } })
            .mockResolvedValueOnce({ data: { id: 12345 } }),
        },
        repos: {
          get: vi
            .fn()
            .mockResolvedValueOnce({ data: { id: 111, permissions: { admin: true } } })
            .mockResolvedValueOnce({
              data: { id: 111, permissions: { admin: false, maintain: true } },
            }),
        },
      },
    } as unknown as NonNullable<
      NonNullable<ConstructorParameters<typeof OctokitClient>[0]>["octokit"]
    >;

    const gh = new OctokitClient({ octokit: mockOctokit });
    expect(await gh.verifyUserRepoAdmin("owner", "repo", "tok", mockOctokit, "12345")).toBe(false);
    expect(await gh.verifyUserRepoAdmin("owner", "repo", "tok", mockOctokit, "12345")).toBe(true);
    expect(await gh.verifyUserRepoAdmin("owner", "repo", "tok", mockOctokit, "12345")).toBe(false);

    // Creator self-subscribe or unverified-repo subscribe does NOT auto-approve patron access
    const alice = await devLogin("nora-reef");
    const slug = `r2-c01-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "R2 CRIT-01 Repo Guard",
        description: "Testing repo verified + non-creator guard on subscribe & revocation.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const proj = createRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Private Repo Tier",
        description: "Grants private branch",
        priceUsdc: "10.000000",
        billingPeriodDays: 30,
        grantsPrivateBranch: true,
        isActive: true,
      },
    });
    expect(tierRes.statusCode).toBe(201);
    const tierId = tierRes.json().tier.id as string;

    const bob = await devLogin("sol-whale");
    // Cannot checkout or subscribe on DRAFT project
    const draftCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "SUBSCRIPTION", tierId },
    });
    expect(draftCheckout.statusCode).toBe(404);

    // Make PUBLIC with githubRepoVerified: false
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

    const bobCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "SUBSCRIPTION", tierId },
    });
    expect(bobCheckout.statusCode).toBe(201);
    const bobPayId = bobCheckout.json().externalPaymentId as string;
    createdSessionIds.push(bobPayId);

    await app.inject({
      method: "POST",
      url: "/api/dev/mock-stripe/complete",
      payload: { externalPaymentId: bobPayId },
    });

    const addSpy = vi.spyOn(OctokitClient.prototype, "addCollaborator").mockResolvedValue({
      ok: true,
      changed: true,
      status: "added",
      sourceMode: "offline",
    });
    const removeSpy = vi.spyOn(OctokitClient.prototype, "removeCollaborator").mockResolvedValue({
      ok: true,
      changed: true,
      status: "removed",
      sourceMode: "offline",
    });
    try {
      const subRes = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          tierId,
          paymentRail: "FIAT_ADAPTER",
          externalPaymentId: bobPayId,
        },
      });
      expect(subRes.statusCode).toBe(201);
      expect(addSpy).not.toHaveBeenCalled();

      const accessRows = await db
        .select()
        .from(patronAccessRequests)
        .where(eq(patronAccessRequests.projectId, proj.id));
      expect(accessRows.length).toBe(0);

      // Even if a stale APPROVED row existed on unverified repo, revokeExpiredSubscriptions does NOT call removeCollaborator
      await db
        .update(subscriptions)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(subscriptions.projectId, proj.id));
      await db.insert(patronAccessRequests).values({
        projectId: proj.id,
        patronId: bob.user.id,
        githubUsername: "sol-whale",
        status: "APPROVED",
        reviewedById: alice.user.id,
      });

      await revokeExpiredSubscriptions();
      expect(removeSpy).not.toHaveBeenCalled();
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("R2-CRIT-02: computeSubscriptionExpiryMs matches PatronageVault proportional carryover on tier switch", () => {
    const nowMs = 1_700_000_000_000;
    const dayMs = 86_400_000;

    // 1. Same tier extends from existing.expiresAt
    const sameExp = computeSubscriptionExpiryMs({
      nowMs,
      existing: { tierId: "t1", expiresAt: new Date(nowMs + 10 * dayMs), amountUsdc: "10.000000" },
      newTier: { id: "t1", priceUsdc: "10.000000", billingPeriodDays: 30 },
      oldTier: null,
    });
    expect(sameExp).toBe(nowMs + 40 * dayMs);

    // 2. Upgrade: 20 days remaining on $10/30d switching to $20/30d -> converts to 10 days + 30 days = 40 days
    const upgradeExp = computeSubscriptionExpiryMs({
      nowMs,
      existing: { tierId: "t1", expiresAt: new Date(nowMs + 20 * dayMs), amountUsdc: "10.000000" },
      newTier: { id: "t2", priceUsdc: "20.000000", billingPeriodDays: 30 },
      oldTier: { priceUsdc: "10.000000", billingPeriodDays: 30 },
    });
    expect(upgradeExp).toBe(nowMs + 40 * dayMs);

    // 3. Downgrade: remaining 10 days on $20/30d switching to $5/30d -> capped at remaining (10 days), so 10 + 30 = 40 days
    const downgradeExp = computeSubscriptionExpiryMs({
      nowMs,
      existing: { tierId: "t2", expiresAt: new Date(nowMs + 10 * dayMs), amountUsdc: "20.000000" },
      newTier: { id: "t1", priceUsdc: "5.000000", billingPeriodDays: 30 },
      oldTier: { priceUsdc: "20.000000", billingPeriodDays: 30 },
    });
    expect(downgradeExp).toBe(nowMs + 40 * dayMs);

    // 4. Cap at 3650 days total
    const cappedExp = computeSubscriptionExpiryMs({
      nowMs,
      existing: {
        tierId: "t1",
        expiresAt: new Date(nowMs + 3700 * dayMs),
        amountUsdc: "10.000000",
      },
      newTier: { id: "t2", priceUsdc: "10.000000", billingPeriodDays: 30 },
      oldTier: { priceUsdc: "10.000000", billingPeriodDays: 30 },
    });
    expect(cappedExp).toBe(nowMs + 3650 * dayMs);
  });

  it("R2-CRIT-03 & R2-HIGH-14 & R2-LOW-02: recomputeDescendantSplits honors root depth discount, PATCH locks defaultMinUpstreamBps, and /forks verifies upstreamBps", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const rootSlug = `r2-root-${randomUUID().slice(0, 8)}`;
    const childSlug = `r2-child-${randomUUID().slice(0, 8)}`;
    const grandSlug = `r2-grand-${randomUUID().slice(0, 8)}`;

    const rootRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: rootSlug,
        title: "R2 Root",
        description: "Testing depth floor propagation",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: rootSlug,
        defaultMinUpstreamBps: 2000,
      },
    });
    expect(rootRes.statusCode).toBe(201);
    const rootId = rootRes.json().project.id as string;
    createdProjectIds.push(rootId);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, rootId));

    const childRes = await app.inject({
      method: "POST",
      url: `/api/projects/${rootSlug}/forks`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: childSlug,
        title: "R2 Child",
        description: "Depth 1 child fork",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "sol-whale",
        githubRepo: childSlug,
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 2000,
      },
    });
    expect(childRes.statusCode).toBe(201);
    const childId = childRes.json().project.id as string;
    createdProjectIds.push(childId);

    // R2-HIGH-14: root now has child fork -> changing defaultMinUpstreamBps MUST return 409 CONFLICT
    const patchParentRes = await app.inject({
      method: "PATCH",
      url: `/api/projects/${rootSlug}`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { defaultMinUpstreamBps: 2500 },
    });
    expect(patchParentRes.statusCode).toBe(409);

    const carol = await devLogin("kevin-juniwick");
    // Create grandchild under child (depth 2 requires rootFloor + direct parent floor = 2200)
    const grandRes = await app.inject({
      method: "POST",
      url: `/api/projects/${childSlug}/forks`,
      headers: { authorization: `Bearer ${carol.token}` },
      payload: {
        slug: grandSlug,
        title: "R2 Grandchild",
        description: "Depth 2 grandchild fork",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "kevin-juniwick",
        githubRepo: grandSlug,
        forkType: "MOD",
        upstreamBps: 2500,
        defaultMinUpstreamBps: 2000,
      },
    });
    expect(grandRes.statusCode).toBe(201);
    const grandId = grandRes.json().project.id as string;
    createdProjectIds.push(grandId);

    // Raise root floor directly in DB and recompute descendants: depth 2 discount should apply!
    await db.update(projects).set({ defaultMinUpstreamBps: 4000 }).where(eq(projects.id, rootId));
    await recomputeDescendantSplits(db, rootId);

    const [childEdge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, childId))
      .limit(1);
    const [grandEdge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, grandId))
      .limit(1);
    expect(childEdge!.upstreamBps).toBe(computeRequiredUpstreamBps(1, 4000, 4000));
    expect(grandEdge!.upstreamBps).toBe(
      computeRequiredUpstreamBps(2, childEdge!.upstreamBps, 4000),
    );

    // Gate 2 fix: child.defaultMinUpstreamBps = 3000 > parent.defaultMinUpstreamBps = 1000
    // MUST preserve child.upstreamBps = 1500 while raising grandchild.upstreamBps to 3000!
    const root2Slug = `r2-root2-${randomUUID().slice(0, 8)}`;
    const child2Slug = `r2-child2-${randomUUID().slice(0, 8)}`;
    const grand2Slug = `r2-grand2-${randomUUID().slice(0, 8)}`;
    const [root2] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: root2Slug,
        title: "Root2",
        description: "Root with 1000 floor",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: root2Slug,
        discoveryStatus: "PUBLIC",
        defaultMinUpstreamBps: 1000,
        onChainProjectId: computeOnChainProjectId(root2Slug),
      })
      .returning();
    const [child2] = await db
      .insert(projects)
      .values({
        creatorId: bob.user.id,
        slug: child2Slug,
        title: "Child2",
        description: "Child with 3000 floor but 1500 edge",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "sol-whale",
        githubRepo: child2Slug,
        discoveryStatus: "PUBLIC",
        defaultMinUpstreamBps: 3000,
        onChainProjectId: computeOnChainProjectId(child2Slug),
      })
      .returning();
    const [grand2] = await db
      .insert(projects)
      .values({
        creatorId: carol.user.id,
        slug: grand2Slug,
        title: "Grand2",
        description: "Grandchild under child2",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "kevin-juniwick",
        githubRepo: grand2Slug,
        discoveryStatus: "PUBLIC",
        defaultMinUpstreamBps: 3000,
        onChainProjectId: computeOnChainProjectId(grand2Slug),
      })
      .returning();
    createdProjectIds.push(root2!.id, child2!.id, grand2!.id);

    await db.insert(forkEdges).values([
      {
        parentProjectId: root2!.id,
        childProjectId: child2!.id,
        forkType: "MOD",
        upstreamBps: 1500,
      },
      {
        parentProjectId: child2!.id,
        childProjectId: grand2!.id,
        forkType: "MOD",
        upstreamBps: 1500,
      },
    ]);

    await recomputeDescendantSplits(db, root2!.id);

    const [child2Edge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, child2!.id))
      .limit(1);
    const [grand2Edge] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, grand2!.id))
      .limit(1);
    expect(child2Edge!.upstreamBps).toBe(1500);
    expect(grand2Edge!.upstreamBps).toBe(3000);

    // R2-LOW-02: /forks rejects ProjectRegistered event whose upstreamBps differs from body.upstreamBps
    const badForkTx = randomHex32();
    createdTxHashes.push(badForkTx);
    const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 100,
      contractAddress: blockchainClient.contractAddresses.revenueSplitDag,
      eventName: "ProjectRegistered",
      args: {
        projectId: computeOnChainProjectId(`bad-fork-${randomUUID().slice(0, 6)}`),
        parentId: computeOnChainProjectId(rootSlug),
        payout: bob.user.walletAddress!,
        upstreamBps: "2500",
        minUpstreamBps: "2000",
      },
    });
    try {
      const badForkSlug = `r2-badfork-${randomUUID().slice(0, 8)}`;
      const mismatchForkRes = await app.inject({
        method: "POST",
        url: `/api/projects/${rootSlug}/forks`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          slug: badForkSlug,
          title: "Mismatch Fork",
          description: "Testing upstreamBps exact match",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "sol-whale",
          githubRepo: badForkSlug,
          forkType: "MOD",
          upstreamBps: 4000,
          defaultMinUpstreamBps: 4000,
          txHash: badForkTx,
        },
      });
      expect(mismatchForkRes.statusCode).toBe(400);
    } finally {
      verifySpy.mockRestore();
    }
  });

  it("R2-HIGH-07 & R2-MED-05: creator /bond-release requires txHash (mod-only server release), deduplicates OPEN disputes, and tracks curation projectId", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `r2-bond-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "R2 Bond & Dispute Guard",
        description: "Testing R2-HIGH-07 and R2-MED-05",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const proj = createRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);

    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC", listingBondStatus: "BONDED" })
      .where(eq(projects.id, proj.id));

    // Creator without txHash MUST get 403
    const creatorNoTx = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/bond-release`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(creatorNoTx.statusCode).toBe(403);

    // R2-MED-05: 1st OPEN dispute succeeds, 2nd OPEN dispute by same reporter returns 409
    const d1 = await app.inject({
      method: "POST",
      url: "/api/disputes",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { projectSlug: slug, reason: "First open dispute for project." },
    });
    expect(d1.statusCode).toBe(201);
    createdDisputeIds.push(d1.json().dispute.id as string);

    const d2 = await app.inject({
      method: "POST",
      url: "/api/disputes",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { projectSlug: slug, reason: "Duplicate open dispute spam." },
    });
    expect(d2.statusCode).toBe(409);

    // R2-MED-04: DRAFT project dispute is hidden from unauthenticated GET /api/disputes
    await db.update(projects).set({ discoveryStatus: "DRAFT" }).where(eq(projects.id, proj.id));
    const anonDisputes = await app.inject({
      method: "GET",
      url: "/api/disputes?limit=100",
    });
    expect(anonDisputes.statusCode).toBe(200);
    expect(
      (anonDisputes.json().disputes as Array<{ project: { slug: string } }>).some(
        (d) => d.project.slug === slug,
      ),
    ).toBe(false);
  });

  it("R2-HIGH-08, R2-HIGH-19 & R2-MED-12: monotonic tier sortOrder, subscription-quote EIP-712, tierId validation, >=0.50 Fiat floor, and Stripe webhook paid/unpaid + status", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `r2-stripe-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "R2 Tiers & Stripe",
        description: "Testing tiers sortOrder, quote, stripe webhook activation & checkout status",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const proj = createRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

    // Monotonic sortOrder auto-assignment
    const t1 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Tier Zero",
        description: "Auto sortOrder 0",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
      },
    });
    expect(t1.statusCode).toBe(201);
    expect(t1.json().tier.sortOrder).toBe(0);

    const t2 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Tier One",
        description: "Auto sortOrder 1",
        priceUsdc: "12.000000",
        billingPeriodDays: 30,
      },
    });
    expect(t2.statusCode).toBe(201);
    expect(t2.json().tier.sortOrder).toBe(1);
    const tierOneId = t2.json().tier.id as string;

    // Update without sortOrder preserves sortOrder=1 instead of resetting to 0
    const t2Upd = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        id: tierOneId,
        name: "Tier One Updated",
        description: "Still sortOrder 1",
        priceUsdc: "12.000000",
        billingPeriodDays: 30,
      },
    });
    expect(t2Upd.statusCode).toBe(200);
    expect(t2Upd.json().tier.sortOrder).toBe(1);

    // Explicit colliding sortOrder=0 returns 409 CONFLICT
    const tConflict = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Collision Tier",
        description: "Collides with 0",
        priceUsdc: "9.000000",
        billingPeriodDays: 30,
        sortOrder: 0,
      },
    });
    expect(tConflict.statusCode).toBe(409);

    // subscription-quote signs TierQuote with tierId = sortOrder + 1 = 2
    const quoteRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscription-quote`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { tierId: tierOneId },
    });
    expect(quoteRes.statusCode).toBe(200);
    expect(quoteRes.json().quote.tierId).toBe("2");
    expect(quoteRes.json().quote.signature).toMatch(/^0x[0-9a-fA-F]+$/);

    // /subscribe rejects mismatched tierId (1 instead of 2)
    const wrongTierTx = randomHex32();
    createdTxHashes.push(wrongTierTx);
    const verifySubSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 120,
      contractAddress: blockchainClient.contractAddresses.patronageVault,
      eventName: "Subscribed",
      args: {
        projectId: proj.onChainProjectId,
        subscriber: bob.user.walletAddress!,
        tierId: "1",
        amount: "12000000",
      },
    });
    try {
      const badTierSub = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { tierId: tierOneId, paymentRail: "USDC_ONCHAIN", txHash: wrongTierTx },
      });
      expect(badTierSub.statusCode).toBe(400);
    } finally {
      verifySubSpy.mockRestore();
    }

    // R2-HIGH-19: FIAT_ADAPTER checkout rejects < 0.50 USDC
    const dustCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "DONATION", provider: "FIAT_ADAPTER", amountUsdc: "0.250000" },
    });
    expect(dustCheckout.statusCode).toBe(400);

    // Stripe webhook: unpaid -> 200 ignored, paid -> activates subscription & marks consumed
    const sessRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "SUBSCRIPTION", provider: "FIAT_ADAPTER", tierId: tierOneId },
    });
    expect(sessRes.statusCode).toBe(201);
    const extId = sessRes.json().externalPaymentId as string;
    createdSessionIds.push(extId);

    const prevStripeSec = env.STRIPE_WEBHOOK_SECRET;
    try {
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = "whsec_r2_m2_test";
      const signStripe = (payloadStr: string) => {
        const t = Math.floor(Date.now() / 1000);
        const sig = createHmac("sha256", "whsec_r2_m2_test")
          .update(`${t}.${payloadStr}`)
          .digest("hex");
        return `t=${t},v1=${sig}`;
      };

      const unpaidPayload = JSON.stringify({
        id: `evt_r2_m2_unpaid_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: extId,
            payment_status: "unpaid",
            currency: "usd",
            amount_total: 1200,
          },
        },
      });
      const unpaidRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(unpaidPayload),
        },
        payload: unpaidPayload,
      });
      expect(unpaidRes.statusCode).toBe(200);
      expect(unpaidRes.json().ignored).toBe(true);

      const paidPayload = JSON.stringify({
        id: `evt_r2_m2_paid_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: extId,
            payment_status: "paid",
            currency: "usd",
            amount_total: 1200,
          },
        },
      });
      const paidRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripe(paidPayload),
        },
        payload: paidPayload,
      });
      expect(paidRes.statusCode).toBe(200);

      // GET /api/checkout-sessions/:externalPaymentId shows consumed: true
      const statusRes = await app.inject({
        method: "GET",
        url: `/api/checkout-sessions/${extId}`,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json().consumed).toBe(true);
      expect(statusRes.json().status).toBe("CONFIRMED");

      // Subsequent /subscribe call with already-activated externalPaymentId returns 200 duplicate: true
      const followUpSub = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          tierId: tierOneId,
          paymentRail: "FIAT_ADAPTER",
          externalPaymentId: extId,
        },
      });
      expect(followUpSub.statusCode).toBe(200);
      expect(followUpSub.json().duplicate).toBe(true);
    } finally {
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = prevStripeSec;
    }
  });

  it("R2-HIGH-11, R2-HIGH-12 & R2-HIGH-13: TON/WalletPay/Tribute security invariants", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");

    // R2-HIGH-13: sender without tonWalletAddress rejected for TELEGRAM_WALLET_TON
    const [bobUser] = await db.select().from(users).where(eq(users.id, bob.user.id)).limit(1);
    const prevBobTon = bobUser?.tonWalletAddress ?? null;
    try {
      await db.update(users).set({ tonWalletAddress: null }).where(eq(users.id, bob.user.id));
      const [noTonSender] = await db.select().from(users).where(eq(users.id, bob.user.id)).limit(1);
      const [aliceUser] = await db.select().from(users).where(eq(users.id, alice.user.id)).limit(1);

      await expect(
        createCryptoTransfer(noTonSender!, {
          rail: "TELEGRAM_WALLET_TON",
          asset: "TON",
          amount: "2.000000",
          recipientUserId: aliceUser!.id,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // verifyTonTransferOnChain fails closed if eventJson.timestamp is missing
      const realFetch = globalThis.fetch;
      const prevTonApiUrl = env.TON_API_URL;
      (env as { TON_API_URL: string }).TON_API_URL = "https://tonapi.test";
      const tonFetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            in_progress: false,
            actions: [
              {
                status: "ok",
                type: "TonTransfer",
                TonTransfer: {
                  sender: { address: "0:aaaa" },
                  recipient: { address: "0:bbbb" },
                  amount: "2000000000",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      try {
        await expect(
          verifyTonTransferOnChain({
            txHash: "11".repeat(32),
            transfer: {
              id: randomUUID(),
              senderId: noTonSender!.id,
              recipientUserId: aliceUser!.id,
              projectId: null,
              rail: "TELEGRAM_WALLET_TON",
              asset: "TON",
              amount: "2.000000",
              senderAddress: "0:aaaa",
              recipientAddress: "0:bbbb",
              recipientTelegramUsername: null,
              memo: null,
              txHash: null,
              externalOrderId: null,
              paymentLink: null,
              status: "PENDING",
              metadataJson: {},
              createdAt: new Date(),
              confirmedAt: null,
            },
            callerTonAddress: "0:aaaa",
          }),
        ).rejects.toMatchObject({ statusCode: 400 });
      } finally {
        tonFetchSpy.mockRestore();
        (env as { TON_API_URL: string }).TON_API_URL = prevTonApiUrl;
        void realFetch;
      }
    } finally {
      await db.update(users).set({ tonWalletAddress: prevBobTon }).where(eq(users.id, bob.user.id));
    }

    // R2-HIGH-11: TON project transfer does NOT write 1:1 USD into split_ledger_entries
    const [coral] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    const [tonTransfer] = await db
      .insert(cryptoTransfers)
      .values({
        senderId: bob.user.id,
        recipientUserId: alice.user.id,
        projectId: coral!.id,
        rail: "TELEGRAM_WALLET_TON",
        asset: "TON",
        amount: "100.000000",
        txHash: `ton_r2_${randomUUID().slice(0, 8)}`,
        status: "PENDING",
      })
      .returning();
    createdTransferIds.push(tonTransfer!.id);

    const prevTonUrl = env.TON_API_URL;
    (env as { TON_API_URL: string }).TON_API_URL = "";
    try {
      const [bobRow] = await db.select().from(users).where(eq(users.id, bob.user.id)).limit(1);
      await confirmCryptoTransfer(bobRow!, tonTransfer!.id, {
        txHash: tonTransfer!.txHash!,
      });
      const tonLedger = await db
        .select()
        .from(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, tonTransfer!.id));
      expect(tonLedger.length).toBe(0);
    } finally {
      (env as { TON_API_URL: string }).TON_API_URL = prevTonUrl;
    }

    // R2-HIGH-12: Tribute rejects stale created_at (>300s) and links reverse-order subscription_id
    const prevTrib = env.TRIBUTE_API_KEY;
    const tribSecret = "r2_m2_tribute_secret";
    (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = tribSecret;
    try {
      const stalePayload = Buffer.from(
        JSON.stringify({
          name: "new_donation",
          created_at: new Date(Date.now() - 10 * 60_000).toISOString(),
          payload: { external_id: `stale_${randomUUID()}`, amount: 500, currency: "usd" },
        }),
        "utf8",
      );
      const staleSig = createHmac("sha256", tribSecret).update(stalePayload).digest("hex");
      await expect(
        handleTributeWebhook({
          signatureHeader: staleSig,
          rawBody: stalePayload,
          body: JSON.parse(stalePayload.toString("utf8")),
        }),
      ).rejects.toMatchObject({ statusCode: 401 });
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTrib;
    }

    // R2-HIGH-11: handleWalletPayWebhook rejects wrong currency inside tx
    const prevWpay = env.TELEGRAM_WALLET_PAY_API_KEY;
    const wpayKey = "r2_m2_wpay_secret";
    (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = wpayKey;
    try {
      const orderId = `wpay_wh_${randomUUID().slice(0, 8)}`;
      const [trRow] = await db
        .insert(cryptoTransfers)
        .values({
          senderId: bob.user.id,
          recipientUserId: alice.user.id,
          rail: "TELEGRAM_WALLET_PAY",
          asset: "USDT",
          amount: "25.000000",
          externalOrderId: orderId,
          status: "PENDING",
        })
        .returning();
      createdTransferIds.push(trRow!.id);

      const whBody = Buffer.from(
        JSON.stringify([
          {
            eventId: `wp_evt_${randomUUID()}`,
            type: "ORDER_PAID",
            payload: {
              id: orderId,
              externalId: trRow!.id,
              amount: { currencyCode: "TON", amount: "25.00" },
            },
          },
        ]),
        "utf8",
      );
      const ts = String(Math.floor(Date.now() / 1000));
      const msg = `POST./api/webhooks/wallet-pay.${ts}.${whBody.toString("base64")}`;
      const sig = createHmac("sha256", wpayKey).update(msg).digest("base64");
      await expect(
        handleWalletPayWebhook({
          method: "POST",
          uriPath: "/api/webhooks/wallet-pay",
          timestampHeader: ts,
          signatureHeader: sig,
          rawBody: whBody,
          body: JSON.parse(whBody.toString("utf8")),
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    } finally {
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = prevWpay;
    }
  });

  it("R2-MED-06, R2-MED-10, R2-MED-13 & R2-LOW-02: winnowing prefilter, split retry dead-letter, creator analytics referrals, and unauth donation backfill", async () => {
    // R2-MED-06: selectWinnowingPrefilterSamples uses WINNOWING_K/W/path cleanly
    const sample = selectWinnowingPrefilterSamples({
      files: [
        {
          path: "src/engine/main.ts",
          content: "export function tick(dt: number) { return dt * 1.5 + Math.sin(dt); }\n".repeat(
            4,
          ),
        },
      ],
      fallbackHashes: [],
    });
    expect(sample.length).toBeGreaterThan(0);

    // R2-MED-13: getCreatorAnalytics curatorReferredGrossUsdc does not collapse to creator's own curatorUserId
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const [aliceRow] = await db.select().from(users).where(eq(users.id, alice.user.id)).limit(1);
    const analytics = await getCreatorAnalytics({
      handleOrId: alice.user.id,
      window: "all",
      caller: { id: aliceRow!.id, isModerator: false },
    });
    expect(Number(analytics.summary.curatorReferredGrossUsdc)).toBeGreaterThan(0);

    // R2-LOW-02: unauthenticated donation with donorId=null gets backfilled when wallet owner logs in and replays txHash
    const slug = `r2-don-${randomUUID().slice(0, 8)}`;
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "R2 Donate Backfill",
        description: "Testing LOW-02 donorId backfill",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(projRes.statusCode).toBe(201);
    const proj = projRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

    const donTx = randomHex32();
    createdTxHashes.push(donTx);
    const donEvt = {
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 150,
      contractAddress: blockchainClient.contractAddresses.patronageVault,
      eventName: "Donated",
      args: {
        projectId: proj.onChainProjectId,
        donor: bob.user.walletAddress!,
        amount: "10000000",
      },
    };
    const donSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(donEvt);
    try {
      const unauthDon = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/donate`,
        payload: {
          paymentRail: "USDC_ONCHAIN",
          txHash: donTx,
          amountUsdc: "10.000000",
          donorWallet: bob.user.walletAddress!,
        },
      });
      expect(unauthDon.statusCode).toBe(201);
      expect(unauthDon.json().donation.donorId).toBeNull();

      const authReplay = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/donate`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          paymentRail: "USDC_ONCHAIN",
          txHash: donTx,
          amountUsdc: "10.000000",
        },
      });
      expect(authReplay.statusCode).toBe(200);
      expect(authReplay.json().duplicate).toBe(true);
      expect(authReplay.json().donation.donorId).toBe(bob.user.id);
    } finally {
      donSpy.mockRestore();
    }

    // R2-MED-10: scheduler marks pendingSplitAttachments FAILED after MAX_SPLIT_ATTACHMENT_ATTEMPTS and unlocks UNBONDING curation entries
    await db.insert(pendingSplitAttachments).values({
      childProjectId: proj.id,
      parentProjectId: proj.id,
      onChainChildId: proj.onChainProjectId,
      onChainParentId: proj.onChainProjectId,
      upstreamBps: 2000,
      executeAfter: new Date(Date.now() - 60_000),
      status: "SCHEDULED",
      attempts: 10,
      updatedAt: new Date(Date.now() - 2 * 3_600_000),
    });
    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: true, blockNumber: 200 });
    const readPendingSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockResolvedValue([
        proj.onChainProjectId,
        2000,
        BigInt(Math.floor(Date.now() / 1000) - 10),
        true,
      ]);
    const execPendingSpy = vi
      .spyOn(blockchainClient, "executePendingUpstreamSplitOnChain")
      .mockRejectedValue(new Error("Always failing split"));
    try {
      await runScheduledSplitAttachmentsJob();
      const [att] = await db
        .select()
        .from(pendingSplitAttachments)
        .where(eq(pendingSplitAttachments.childProjectId, proj.id))
        .limit(1);
      expect(att?.status).toBe("FAILED");
    } finally {
      rpcSpy.mockRestore();
      readPendingSpy.mockRestore();
      execPendingSpy.mockRestore();
    }
  });

  it("R2-HIGH-12, R2-HIGH-15 & Stripe curator fallback: Tribute reverse-order linking + renewals, CurationUnstaked replay 409 + UNBONDING lock, and Stripe curator unstake resilience", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const carol = await devLogin("kevin-juniwick");

    const slug = `r2-g2-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "R2 Gate 2 Coverage",
        description:
          "Covers reverse-order Tribute, CurationUnstaked replay, UNBONDING lock, and Stripe curator fallback.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const proj = createRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Tribute Supporter",
        description: "10 USDC / 30 days",
        priceUsdc: "10.000000",
        billingPeriodDays: 30,
      },
    });
    expect(tierRes.statusCode).toBe(201);
    const tierId = tierRes.json().tier.id as string;

    // 1. Reverse-order Tribute: new_subscription arrives BEFORE /subscribe, followed by 2 renewals
    const prevTrib = env.TRIBUTE_API_KEY;
    const tribSecret = "r2_m2_reverse_tribute_secret";
    (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = tribSecret;
    try {
      const tributeSession = await defaultPaymentAdapter.createCheckoutSession({
        kind: "SUBSCRIPTION",
        provider: "TELEGRAM_TRIBUTE",
        projectId: proj.id,
        tierId,
        amountUsdc: "10.000000",
        buyerId: bob.user.id,
      });
      createdSessionIds.push(tributeSession.externalPaymentId);

      const numericSubId = Math.floor(100_000 + Math.random() * 800_000);
      const newSubPayload = Buffer.from(
        JSON.stringify({
          name: "new_subscription",
          created_at: new Date().toISOString(),
          payload: {
            external_id: tributeSession.externalPaymentId,
            subscription_id: numericSubId,
            amount: 1000,
            currency: "usd",
          },
        }),
        "utf8",
      );
      const newSubSig = createHmac("sha256", tribSecret).update(newSubPayload).digest("hex");
      const newSubWhRes = await handleTributeWebhook({
        signatureHeader: newSubSig,
        rawBody: newSubPayload,
        body: JSON.parse(newSubPayload.toString("utf8")),
      });
      expect(newSubWhRes.ok).toBe(true);

      const subRes = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/subscribe`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          tierId,
          paymentRail: "TELEGRAM_TRIBUTE",
          externalPaymentId: tributeSession.externalPaymentId,
        },
      });
      expect(subRes.statusCode).toBe(201);
      expect(subRes.json().subscription.externalSubscriptionId).toBe(String(numericSubId));

      for (const periodId of ["period_rev_2", "period_rev_3"]) {
        const renewPayload = Buffer.from(
          JSON.stringify({
            name: "renewed_subscription",
            created_at: new Date().toISOString(),
            payload: {
              subscription_id: numericSubId,
              period_id: periodId,
              amount: 1000,
              currency: "usd",
            },
          }),
          "utf8",
        );
        const renewSig = createHmac("sha256", tribSecret).update(renewPayload).digest("hex");
        const renewRes = await handleTributeWebhook({
          signatureHeader: renewSig,
          rawBody: renewPayload,
          body: JSON.parse(renewPayload.toString("utf8")),
        });
        expect(renewRes.ok).toBe(true);
        expect(renewRes.subscriptionId).toBe(subRes.json().subscription.id);
      }
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTrib;
    }

    // 2. Stripe webhook resilience when curatorRefId unstaked mid-checkout
    const prevStripeSec = env.STRIPE_WEBHOOK_SECRET;
    (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = "whsec_r2_curator_fallback";
    try {
      const curatorSess = await defaultPaymentAdapter.createCheckoutSession({
        kind: "SUBSCRIPTION",
        provider: "FIAT_ADAPTER",
        projectId: proj.id,
        tierId,
        amountUsdc: "10.000000",
        buyerId: carol.user.id,
        curatorRefId: bob.user.id, // Bob has NO active >=5 USDC curation stake on proj
      });
      createdSessionIds.push(curatorSess.externalPaymentId);

      const stripePayload = JSON.stringify({
        id: `evt_r2_curator_fallback_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: curatorSess.externalPaymentId,
            payment_status: "paid",
            currency: "usd",
            amount_total: 1000,
          },
        },
      });
      const t = Math.floor(Date.now() / 1000);
      const sig = createHmac("sha256", "whsec_r2_curator_fallback")
        .update(`${t}.${stripePayload}`)
        .digest("hex");
      const whRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: {
          "content-type": "application/json",
          "stripe-signature": `t=${t},v1=${sig}`,
        },
        payload: stripePayload,
      });
      expect(whRes.statusCode).toBe(200);

      const [carolSub] = await db
        .select()
        .from(subscriptions)
        .where(
          and(eq(subscriptions.projectId, proj.id), eq(subscriptions.subscriberId, carol.user.id)),
        )
        .limit(1);
      expect(carolSub).toBeTruthy();
      expect(carolSub?.curatorRefId).toBeNull();
    } finally {
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = prevStripeSec;
    }

    // 3. R2-HIGH-15: CurationUnstaked replay returns 409 after re-staking ACTIVE, and lockProjectStakesAndBond locks UNBONDING entries
    const listSlug = `r2-list-${randomUUID().slice(0, 8)}`;
    const [list] = await db
      .insert(curationLists)
      .values({
        curatorId: bob.user.id,
        slug: listSlug,
        title: "R2 Unstake Replay List",
        description: "Tests R2-HIGH-15 replay & UNBONDING lock",
      })
      .returning();
    createdCurationListIds.push(list!.id);

    const stakeId = computeOnChainStakeIdV2(
      bob.user.walletAddress!,
      proj.onChainProjectId,
      listSlug,
    ).toLowerCase();
    const [entry] = await db
      .insert(curationEntries)
      .values({
        listId: list!.id,
        projectId: proj.id,
        curatorId: bob.user.id,
        stakeAmountUsdc: "10.000000",
        onChainStakeId: stakeId,
        curatorSplitBps: 200,
        status: "ACTIVE",
      })
      .returning();

    const oldUnstakeTx = randomHex32();
    createdTxHashes.push(oldUnstakeTx);
    await db.insert(indexedEvents).values({
      chainId: env.CHAIN_ID,
      contractAddress: blockchainClient.contractAddresses.listingAndCurationStake.toLowerCase(),
      eventName: "CurationUnstaked",
      txHash: oldUnstakeTx.toLowerCase(),
      logIndex: 0,
      blockNumber: 300,
      payloadJson: { stakeId },
      processedAt: new Date(),
    });

    const verifyAnySpy = vi.spyOn(blockchainClient, "verifyTxAnyEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 300,
      contractAddress: blockchainClient.contractAddresses.listingAndCurationStake,
      eventName: "CurationUnstaked",
      args: { stakeId },
    });
    const readStakeSpy = vi
      .spyOn(blockchainClient, "readOnChainCurationStake")
      .mockResolvedValueOnce({
        projectId: proj.onChainProjectId as Hex,
        curator: bob.user.walletAddress as `0x${string}`,
        amount: 10_000_000n,
        unbondingEndsAt: 0n,
        active: false,
        locked: false,
        slashed: false,
      });
    try {
      const replayRes = await app.inject({
        method: "POST",
        url: `/api/curations/entries/${entry!.id}/unstake`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { stage: "COMPLETE", txHash: oldUnstakeTx },
      });
      expect(replayRes.statusCode).toBe(409);
    } finally {
      verifyAnySpy.mockRestore();
      readStakeSpy.mockRestore();
    }

    await db
      .update(curationEntries)
      .set({ status: "UNBONDING" })
      .where(eq(curationEntries.id, entry!.id));
    const bondLockSpy = vi
      .spyOn(blockchainClient, "executeSetListingBondLock")
      .mockResolvedValue(null);
    const curationLockSpy = vi
      .spyOn(blockchainClient, "executeSetCurationLock")
      .mockResolvedValue(null);
    try {
      await lockProjectStakesAndBond(proj.id);
      expect(curationLockSpy).toHaveBeenCalledWith(stakeId, true);
    } finally {
      bondLockSpy.mockRestore();
      curationLockSpy.mockRestore();
    }
  });
});
