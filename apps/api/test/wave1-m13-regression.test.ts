import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  buildBountyPrSigningMessage,
  computeOnChainBountyId,
  computeOnChainProjectId,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
} from "@forkplay/shared";
import { signGithubPayload } from "@forkplay/provenance";
import { buildApp } from "../src/app.js";
import { env, loadEnv } from "../src/config/env.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
  checkoutSessions,
  closeDb,
  cryptoTransfers,
  custodialObligations,
  db,
  donations,
  indexedEvents,
  notifications,
  onChainCursors,
  projects,
  projectTiers,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptions,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import { defaultPaymentAdapter } from "../src/services/payments/adapter.js";
import { confirmCryptoTransfer, handleTributeWebhook } from "../src/services/telegram-wallet.js";

function encodeSubscribedLog(params: {
  projectId: Hex;
  subscriber: `0x${string}`;
  tierId: bigint;
  amount: bigint;
  newExpiry: bigint;
  curator: `0x${string}`;
  curatorBps: number;
  protocolFee: bigint;
}) {
  const topics = encodeEventTopics({
    abi: patronageVaultAbi,
    eventName: "Subscribed",
    args: {
      projectId: params.projectId,
      subscriber: params.subscriber,
      tierId: params.tierId,
    },
  });
  const data = encodeAbiParameters(
    [
      { type: "uint256" },
      { type: "uint64" },
      { type: "address" },
      { type: "uint16" },
      { type: "uint256" },
    ],
    [params.amount, params.newExpiry, params.curator, params.curatorBps, params.protocolFee],
  );
  return { topics, data };
}

function signStripeHeader(payload: string, secret: string, timestampSec: number): string {
  const sig = createHmac("sha256", secret).update(`${timestampSec}.${payload}`).digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

describe("Wave 1 Milestone M1.3 Security Regression Suite (CRIT-03..07, CRIT-10)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdBountyIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdSessionIds: string[] = [];
  const createdTxHashes: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdTxHashes.length > 0) {
      await db.delete(indexedEvents).where(inArray(indexedEvents.txHash, createdTxHashes));
    }
    if (createdSessionIds.length > 0) {
      await db
        .delete(checkoutSessions)
        .where(inArray(checkoutSessions.externalPaymentId, createdSessionIds));
    }
    if (createdBountyIds.length > 0) {
      await db
        .delete(bountySubmissions)
        .where(inArray(bountySubmissions.bountyId, createdBountyIds));
      await db
        .delete(bountyContributions)
        .where(inArray(bountyContributions.bountyId, createdBountyIds));
      await db.delete(bounties).where(inArray(bounties.id, createdBountyIds));
    }
    if (createdProjectIds.length > 0) {
      const bountyRows = await db
        .select({ id: bounties.id })
        .from(bounties)
        .where(inArray(bounties.projectId, createdProjectIds));
      const bountyIds = bountyRows.map((b) => b.id);
      if (bountyIds.length > 0) {
        await db.delete(bountySubmissions).where(inArray(bountySubmissions.bountyId, bountyIds));
        await db
          .delete(bountyContributions)
          .where(inArray(bountyContributions.bountyId, bountyIds));
        await db.delete(bounties).where(inArray(bounties.id, bountyIds));
      }
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
      await db
        .delete(custodialObligations)
        .where(inArray(custodialObligations.projectId, createdProjectIds));
      await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.projectId, createdProjectIds));
      await db
        .delete(splitRecipients)
        .where(inArray(splitRecipients.recipientProjectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    const m13Transfers = await db
      .select({ id: cryptoTransfers.id })
      .from(cryptoTransfers)
      .where(like(cryptoTransfers.memo, "m13-reg-%"));
    if (m13Transfers.length > 0) {
      await db.delete(custodialObligations).where(
        inArray(
          custodialObligations.transferId,
          m13Transfers.map((t) => t.id),
        ),
      );
    }
    await db.delete(cryptoTransfers).where(like(cryptoTransfers.memo, "m13-reg-%"));
    if (createdUserIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await app.close();
    await closeDb();
  });

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      token: string;
      user: { id: string; walletAddress: string | null; githubLogin: string | null };
    };
  }

  it("CRIT-03: pollChainEvents rejects underpaid and inactive-tier Subscribed events and ignores forged args.newExpiry", async () => {
    const alice = await devLogin("nora-reef");
    const slug = `crit03-idx-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "CRIT-03 Indexer Test",
        description: "Testing underpaid and inactive tier subscription indexing.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const proj = createRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);

    const activeTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Active Patron",
        description: "10 USDC / 30 days",
        priceUsdc: "10.000000",
        billingPeriodDays: 30,
        sortOrder: 0,
        isActive: true,
      },
    });
    expect(activeTierRes.statusCode).toBe(201);
    const activeTierId = activeTierRes.json().tier.id as string;

    const inactiveTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Retired Tier",
        description: "Inactive tier",
        priceUsdc: "5.000000",
        billingPeriodDays: 30,
        sortOrder: 1,
        isActive: false,
      },
    });
    expect(inactiveTierRes.statusCode).toBe(201);
    const inactiveTierId = inactiveTierRes.json().tier.id as string;

    // Route /subscribe must reject inactive tier
    const subCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { kind: "SUBSCRIPTION", tierId: inactiveTierId },
    });
    expect(subCheckout.statusCode).toBe(404);

    // Prepare Subscribed logs for pollChainEvents
    const subscriberAddr = "0x000000000000000000000000000000000000aa03" as `0x${string}`;
    const forgedTenYearsSec = BigInt(Math.floor(Date.now() / 1000) + 10 * 365 * 86400);
    const onChainProjectId = (proj.onChainProjectId ?? computeOnChainProjectId(slug)) as Hex;

    const underpaidEncoded = encodeSubscribedLog({
      projectId: onChainProjectId,
      subscriber: subscriberAddr,
      tierId: 1n,
      amount: 1n, // 1 micro-USDC < 10 USDC
      newExpiry: forgedTenYearsSec,
      curator: "0x0000000000000000000000000000000000000000",
      curatorBps: 0,
      protocolFee: 0n,
    });

    const inactiveEncoded = encodeSubscribedLog({
      projectId: onChainProjectId,
      subscriber: subscriberAddr,
      tierId: 2n, // maps to sortOrder 1 (inactiveTier)
      amount: parseUsdcToBaseUnits("5.000000"),
      newExpiry: forgedTenYearsSec,
      curator: "0x0000000000000000000000000000000000000000",
      curatorBps: 0,
      protocolFee: 0n,
    });

    const validEncoded = encodeSubscribedLog({
      projectId: onChainProjectId,
      subscriber: subscriberAddr,
      tierId: 1n,
      amount: parseUsdcToBaseUnits("10.000000"),
      newExpiry: forgedTenYearsSec,
      curator: "0x0000000000000000000000000000000000000000",
      curatorBps: 0,
      protocolFee: 0n,
    });

    const underpaidTxHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "1")}` as Hex;
    const inactiveTxHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "2")}` as Hex;
    const validTxHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "3")}` as Hex;
    createdTxHashes.push(underpaidTxHash, inactiveTxHash, validTxHash);

    const [prevCursor] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, `forkplay-indexer-${env.CHAIN_ID}`))
      .limit(1);

    const startBlockNum = prevCursor ? prevCursor.lastProcessedBlock + 1 : env.INDEXER_START_BLOCK;
    const endBlockNum = startBlockNum + 2;

    const getBlockNumberSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(BigInt(endBlockNum + 5));
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockImplementation((async (params?: { blockNumber?: bigint }) => {
        if (prevCursor && params?.blockNumber === BigInt(prevCursor.lastProcessedBlock)) {
          return { hash: prevCursor.blockHash ?? `0x${"a".repeat(64)}` } as never;
        }
        return { hash: `0x${"b".repeat(64)}` } as never;
      }) as never);
    const getLogsSpy = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([
      {
        address: blockchainClient.contractAddresses.patronageVault,
        data: underpaidEncoded.data,
        topics: underpaidEncoded.topics,
        transactionHash: underpaidTxHash,
        logIndex: 0,
        blockNumber: BigInt(startBlockNum),
      } as never,
      {
        address: blockchainClient.contractAddresses.patronageVault,
        data: inactiveEncoded.data,
        topics: inactiveEncoded.topics,
        transactionHash: inactiveTxHash,
        logIndex: 0,
        blockNumber: BigInt(startBlockNum + 1),
      } as never,
    ]);

    try {
      await blockchainClient.pollChainEvents();

      const subsAfterInvalid = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.projectId, proj.id));
      expect(subsAfterInvalid).toHaveLength(0);

      const [underpaidIdx] = await db
        .select()
        .from(indexedEvents)
        .where(eq(indexedEvents.txHash, underpaidTxHash))
        .limit(1);
      expect(underpaidIdx?.eventName).toBe("Subscribed:IGNORED");
      expect((underpaidIdx?.payloadJson as { _ignoredReason?: string })._ignoredReason).toBe(
        "UNDERPAID",
      );

      const [inactiveIdx] = await db
        .select()
        .from(indexedEvents)
        .where(eq(indexedEvents.txHash, inactiveTxHash))
        .limit(1);
      expect(inactiveIdx?.eventName).toBe("Subscribed:IGNORED");
      expect((inactiveIdx?.payloadJson as { _ignoredReason?: string })._ignoredReason).toBe(
        "TIER_INACTIVE",
      );

      // Now deliver valid full-price event and verify expiresAt is ~30 days (ignoring 10-year newExpiry)
      getBlockNumberSpy.mockResolvedValue(BigInt(endBlockNum + 10));
      getLogsSpy.mockResolvedValueOnce([
        {
          address: blockchainClient.contractAddresses.patronageVault,
          data: validEncoded.data,
          topics: validEncoded.topics,
          transactionHash: validTxHash,
          logIndex: 0,
          blockNumber: BigInt(endBlockNum + 1),
        } as never,
      ]);

      await blockchainClient.pollChainEvents();

      const subsAfterValid = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.projectId, proj.id));
      expect(subsAfterValid).toHaveLength(1);
      expect(subsAfterValid[0]!.tierId).toBe(activeTierId);
      const msUntilExpiry = subsAfterValid[0]!.expiresAt.getTime() - Date.now();
      // Must be ~30 days (< 32 days), never 10 years
      expect(msUntilExpiry).toBeGreaterThan(28 * 86400_000);
      expect(msUntilExpiry).toBeLessThan(32 * 86400_000);

      const [subUserRow] = await db
        .select()
        .from(users)
        .where(eq(users.walletAddress, subscriberAddr.toLowerCase()))
        .limit(1);
      if (subUserRow) createdUserIds.push(subUserRow.id);
    } finally {
      getBlockNumberSpy.mockRestore();
      getBlockSpy.mockRestore();
      getLogsSpy.mockRestore();
      if (prevCursor) {
        await db
          .update(onChainCursors)
          .set({
            lastProcessedBlock: prevCursor.lastProcessedBlock,
            blockHash: prevCursor.blockHash,
          })
          .where(eq(onChainCursors.id, prevCursor.id));
      } else {
        await db
          .delete(onChainCursors)
          .where(eq(onChainCursors.id, `forkplay-indexer-${env.CHAIN_ID}`));
      }
    }
  });

  it("CRIT-04: confirmCryptoTransfer ignores body.externalOrderId/txHash, validates Wallet Pay fields, and records custodial liability", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const [whale] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "whale-slam"))
      .limit(1);
    expect(whale).toBeTruthy();

    const orderA = `wpay_ord_a_${randomUUID().slice(0, 8)}`;
    const orderB = `wpay_ord_b_${randomUUID().slice(0, 8)}`;
    const [transferA] = await db
      .insert(cryptoTransfers)
      .values({
        senderId: alice.user.id,
        recipientUserId: bob.user.id,
        projectId: whale!.id,
        rail: "TELEGRAM_WALLET_PAY",
        asset: "USDT",
        amount: "20.000000",
        externalOrderId: orderA,
        memo: "m13-reg-wpay-a",
        status: "PENDING",
      })
      .returning();
    const [transferB] = await db
      .insert(cryptoTransfers)
      .values({
        senderId: alice.user.id,
        recipientUserId: bob.user.id,
        projectId: whale!.id,
        rail: "TELEGRAM_WALLET_PAY",
        asset: "USDT",
        amount: "50.000000",
        externalOrderId: orderB,
        memo: "m13-reg-wpay-b",
        status: "PENDING",
      })
      .returning();

    const prevWpayKey = env.TELEGRAM_WALLET_PAY_API_KEY;
    const realFetch = globalThis.fetch;
    let previewBehavior: "mismatch_external_id" | "underpaid" | "wrong_currency" | "valid_a" =
      "mismatch_external_id";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://pay.wallet.tg/wpay/store-api/v1/order/preview")) {
        const parsedUrl = new URL(url);
        const requestedId = parsedUrl.searchParams.get("id");
        if (requestedId === orderB) {
          // Transfer B is unpaid
          return new Response(
            JSON.stringify({
              data: {
                id: orderB,
                status: "ACTIVE",
                externalId: transferB!.id,
                amount: { currencyCode: "USDT", amount: "50" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (previewBehavior === "mismatch_external_id") {
          return new Response(
            JSON.stringify({
              data: {
                id: orderA,
                status: "PAID",
                externalId: "wrong-transfer-uuid",
                amount: { currencyCode: "USDT", amount: "20" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (previewBehavior === "underpaid") {
          return new Response(
            JSON.stringify({
              data: {
                id: orderA,
                status: "PAID",
                externalId: transferA!.id,
                amount: { currencyCode: "USDT", amount: "1.00" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (previewBehavior === "wrong_currency") {
          return new Response(
            JSON.stringify({
              data: {
                id: orderA,
                status: "PAID",
                externalId: transferA!.id,
                amount: { currencyCode: "TON", amount: "20" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              id: orderA,
              status: "PAID",
              externalId: transferA!.id,
              amount: { currencyCode: "USDT", amount: "20.00" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });

    try {
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY =
        "wpay-test-key";

      const [aliceUser] = await db.select().from(users).where(eq(users.id, alice.user.id)).limit(1);

      // 1. Transfer B cannot be confirmed by passing Transfer A's externalOrderId or forged txHash
      await expect(
        confirmCryptoTransfer(aliceUser!, transferB!.id, {
          externalOrderId: orderA,
          txHash: "forged_hash_123",
        }),
      ).rejects.toMatchObject({ statusCode: 402 });

      // 2. Transfer A rejects mismatched externalId, underpaid amount, and wrong currency
      previewBehavior = "mismatch_external_id";
      await expect(confirmCryptoTransfer(aliceUser!, transferA!.id, {})).rejects.toMatchObject({
        statusCode: 400,
      });

      previewBehavior = "underpaid";
      await expect(confirmCryptoTransfer(aliceUser!, transferA!.id, {})).rejects.toMatchObject({
        statusCode: 400,
      });

      previewBehavior = "wrong_currency";
      await expect(confirmCryptoTransfer(aliceUser!, transferA!.id, {})).rejects.toMatchObject({
        statusCode: 400,
      });

      // 3. Valid confirmation ignores forged body.txHash, sets canonical wpay_<orderA>, and records custodial metadata + ledger
      previewBehavior = "valid_a";
      const res = await confirmCryptoTransfer(aliceUser!, transferA!.id, {
        txHash: "attacker_forged_tx_hash",
      });
      expect(res.transfer.status).toBe("CONFIRMED");
      expect(res.transfer.txHash).toBe(`wpay_${orderA}`);
      createdTxHashes.push(`wpay_${orderA}`);

      const [dbRow] = await db
        .select()
        .from(cryptoTransfers)
        .where(eq(cryptoTransfers.id, transferA!.id))
        .limit(1);
      expect(dbRow?.metadataJson).toMatchObject({
        custodialEscrow: true,
        settledToPlatformTreasury: true,
      });
      expect(
        (dbRow?.metadataJson as Record<string, unknown> | null)?.payableToRecipientUserId,
      ).toBeUndefined();

      const [obligationRow] = await db
        .select()
        .from(custodialObligations)
        .where(eq(custodialObligations.transferId, transferA!.id))
        .limit(1);
      expect(obligationRow).toBeTruthy();
      expect(obligationRow?.beneficiaryUserId).toBe(bob.user.id);
      expect(obligationRow?.status).toBe("ACCRUED");

      const ledgerRows = await db
        .select()
        .from(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, transferA!.id));
      expect(ledgerRows).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = prevWpayKey;
    }
  });

  it("CRIT-05: enforces buyerId/curatorRefId checkout binding, atomic consumePayment rollback, real Stripe adapter routing, and hardened Stripe/Tribute webhooks", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const eve = await devLogin("eve-shadow");

    const [coral] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    const [coralTier] = await db
      .select()
      .from(projectTiers)
      .where(and(eq(projectTiers.projectId, coral!.id), eq(projectTiers.isActive, true)))
      .limit(1);

    // 1. Victim (bob) creates and completes a SUBSCRIPTION checkout session; attacker (eve) cannot hijack it
    const bobCheckout = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/checkout-session",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { kind: "SUBSCRIPTION", tierId: coralTier!.id },
    });
    expect(bobCheckout.statusCode).toBe(201);
    const bobPayId = bobCheckout.json().externalPaymentId as string;
    createdSessionIds.push(bobPayId);

    await app.inject({
      method: "POST",
      url: "/api/dev/mock-stripe/complete",
      payload: { externalPaymentId: bobPayId },
    });

    const eveHijackSub = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/subscribe",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        tierId: coralTier!.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: bobPayId,
      },
    });
    expect(eveHijackSub.statusCode).toBe(402);

    // 2. Atomic consumePayment inside db.transaction rolls back when transaction fails
    await expect(
      db.transaction(async (tx) => {
        const consumed = await defaultPaymentAdapter.consumePayment(bobPayId, tx);
        expect(consumed).toBe(true);
        throw new Error("simulated transaction failure");
      }),
    ).rejects.toThrow("simulated transaction failure");

    // Session MUST still be unconsumed & usable by real buyer bob
    const bobRedeem = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/subscribe",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        tierId: coralTier!.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: bobPayId,
      },
    });
    expect(bobRedeem.statusCode).toBe(201);

    // 3. StripePaymentAdapter routes ONLY FIAT_ADAPTER when STRIPE_SECRET_KEY is set; TELEGRAM_TRIBUTE stays on PG store
    const prevStripeKey = env.STRIPE_SECRET_KEY;
    const prevStripeWhSecret = env.STRIPE_WEBHOOK_SECRET;
    const prevNodeEnv = env.NODE_ENV;
    const realFetch = globalThis.fetch;
    const stripeSessionId = `cs_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    createdSessionIds.push(stripeSessionId);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://api.stripe.com/v1/checkout/sessions") {
        return new Response(
          JSON.stringify({
            id: stripeSessionId,
            url: `https://checkout.stripe.com/c/pay/${stripeSessionId}`,
            currency: "usd",
            amount_total: 1500,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `https://api.stripe.com/v1/checkout/sessions/${stripeSessionId}`) {
        return new Response(
          JSON.stringify({
            id: stripeSessionId,
            payment_status: "paid",
            payment_intent: "pi_test_12345",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://api.stripe.com/v1/refunds") {
        return new Response(JSON.stringify({ id: "re_test_12345", status: "succeeded" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return realFetch(input, init);
    });

    try {
      (env as { STRIPE_SECRET_KEY: string }).STRIPE_SECRET_KEY = "sk_test_mock_key";
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

      const stripeSession = await defaultPaymentAdapter.createCheckoutSession({
        kind: "DONATION",
        provider: "FIAT_ADAPTER",
        projectId: coral!.id,
        amountUsdc: "15.000000",
        buyerId: alice.user.id,
      });
      expect(stripeSession.provider).toBe("stripe");
      expect(stripeSession.externalPaymentId).toBe(stripeSessionId);

      // TELEGRAM_TRIBUTE must NOT route through Stripe even when STRIPE_SECRET_KEY is set
      const tributeSession = await defaultPaymentAdapter.createCheckoutSession({
        kind: "DONATION",
        provider: "TELEGRAM_TRIBUTE",
        projectId: coral!.id,
        amountUsdc: "15.000000",
        buyerId: alice.user.id,
      });
      createdSessionIds.push(tributeSession.externalPaymentId);
      expect(tributeSession.provider).toBe("telegram-tribute");
      expect(tributeSession.externalPaymentId.startsWith("tribute_")).toBe(true);

      // Stripe webhook: reject expired timestamp (>300s)
      const stalePayload = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: stripeSessionId,
            payment_status: "paid",
            currency: "usd",
            amount_total: 1500,
          },
        },
      });
      const staleTs = Math.floor(Date.now() / 1000) - 600;
      const staleRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeHeader(stalePayload, "whsec_test_secret", staleTs),
        },
        payload: stalePayload,
      });
      expect(staleRes.statusCode).toBe(401);

      // Stripe webhook: reject underpaid amount_total
      const nowSec = Math.floor(Date.now() / 1000);
      const underpaidPayload = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: stripeSessionId,
            payment_status: "paid",
            currency: "usd",
            amount_total: 100,
          },
        },
      });
      const underpaidRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: {
          "content-type": "application/json",
          "stripe-signature": signStripeHeader(underpaidPayload, "whsec_test_secret", nowSec),
        },
        payload: underpaidPayload,
      });
      expect(underpaidRes.statusCode).toBe(402);

      // Stripe webhook: valid checkout.session.completed + replay deduplication
      const validPayload = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: stripeSessionId,
            payment_status: "paid",
            currency: "usd",
            amount_total: 1500,
          },
        },
      });
      const validSig = signStripeHeader(validPayload, "whsec_test_secret", nowSec);
      const okStripeRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: { "content-type": "application/json", "stripe-signature": validSig },
        payload: validPayload,
      });
      expect(okStripeRes.statusCode).toBe(200);
      expect(okStripeRes.json().completedSessionId).toBe(stripeSessionId);

      const dupStripeRes = await app.inject({
        method: "POST",
        url: "/api/webhooks/stripe",
        headers: { "content-type": "application/json", "stripe-signature": validSig },
        payload: validPayload,
      });
      expect(dupStripeRes.statusCode).toBe(200);
      expect(dupStripeRes.json().duplicate).toBe(true);

      // Production fail-closed when STRIPE_SECRET_KEY is unset
      (env as { STRIPE_SECRET_KEY: string }).STRIPE_SECRET_KEY = "";
      (env as { NODE_ENV: string }).NODE_ENV = "production";
      await expect(
        defaultPaymentAdapter.createCheckoutSession({
          kind: "DONATION",
          provider: "FIAT_ADAPTER",
          projectId: coral!.id,
          amountUsdc: "10.000000",
          buyerId: alice.user.id,
        }),
      ).rejects.toMatchObject({ statusCode: 501 });
    } finally {
      fetchSpy.mockRestore();
      (env as { STRIPE_SECRET_KEY: string }).STRIPE_SECRET_KEY = prevStripeKey;
      (env as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET = prevStripeWhSecret;
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
    }

    // 4. Tribute webhook: long external_id (>180 chars) does not 500, event kind mismatch rejected,
    // and renewed_subscription updates totalRaisedUsdc + split_ledger_entries
    const prevTributeKey = env.TRIBUTE_API_KEY;
    const tributeSecret = "test_tribute_m13_secret";
    try {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = tributeSecret;

      const longExtId = `tribute_long_${"x".repeat(200)}`;
      const longBody = Buffer.from(
        JSON.stringify({
          name: "new_donation",
          created_at: new Date().toISOString(),
          payload: { external_id: longExtId, amount: 500, currency: "usd" },
        }),
        "utf8",
      );
      const longSig = createHmac("sha256", tributeSecret).update(longBody).digest("hex");
      const longRes = await handleTributeWebhook({
        signatureHeader: longSig,
        rawBody: longBody,
        body: JSON.parse(longBody.toString("utf8")),
      });
      expect(longRes.ok).toBe(true);

      // Event type mismatch against SUBSCRIPTION checkout session
      const subSess = await defaultPaymentAdapter.createCheckoutSession({
        kind: "SUBSCRIPTION",
        provider: "TELEGRAM_TRIBUTE",
        projectId: coral!.id,
        tierId: coralTier!.id,
        amountUsdc: coralTier!.priceUsdc,
        buyerId: eve.user.id,
      });
      createdSessionIds.push(subSess.externalPaymentId);

      const mismatchBody = Buffer.from(
        JSON.stringify({
          name: "new_donation",
          created_at: new Date().toISOString(),
          payload: {
            external_id: subSess.externalPaymentId,
            amount: 500,
            currency: "usd",
          },
        }),
        "utf8",
      );
      const mismatchSig = createHmac("sha256", tributeSecret).update(mismatchBody).digest("hex");
      await expect(
        handleTributeWebhook({
          signatureHeader: mismatchSig,
          rawBody: mismatchBody,
          body: JSON.parse(mismatchBody.toString("utf8")),
        }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // renewed_subscription updates totalRaisedUsdc & split_ledger_entries
      const extSubId = `tribute_renew_${randomUUID().slice(0, 10)}`;
      const [subRow] = await db
        .insert(subscriptions)
        .values({
          projectId: coral!.id,
          tierId: coralTier!.id,
          subscriberId: eve.user.id,
          paymentRail: "TELEGRAM_TRIBUTE",
          amountUsdc: coralTier!.priceUsdc,
          externalSubscriptionId: extSubId,
          status: "ACTIVE",
          startedAt: new Date(),
          expiresAt: new Date(Date.now() + 86400_000),
        })
        .returning();

      const [beforeProj] = await db
        .select({ totalRaisedUsdc: projects.totalRaisedUsdc })
        .from(projects)
        .where(eq(projects.id, coral!.id))
        .limit(1);

      const renewBody = Buffer.from(
        JSON.stringify({
          name: "renewed_subscription",
          created_at: new Date().toISOString(),
          payload: {
            subscription_id: extSubId,
            period_id: "period_2",
            amount: Math.round(Number(coralTier!.priceUsdc) * 100),
            currency: "usd",
          },
        }),
        "utf8",
      );
      const renewSig = createHmac("sha256", tributeSecret).update(renewBody).digest("hex");
      const renewRes = await handleTributeWebhook({
        signatureHeader: renewSig,
        rawBody: renewBody,
        body: JSON.parse(renewBody.toString("utf8")),
      });
      expect(renewRes.ok).toBe(true);
      expect(renewRes.subscriptionId).toBe(subRow!.id);

      const [afterProj] = await db
        .select({ totalRaisedUsdc: projects.totalRaisedUsdc })
        .from(projects)
        .where(eq(projects.id, coral!.id))
        .limit(1);
      expect(Number(afterProj!.totalRaisedUsdc)).toBeGreaterThan(
        Number(beforeProj!.totalRaisedUsdc),
      );

      const renewalLedger = await db
        .select()
        .from(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, subRow!.id));
      expect(renewalLedger.length).toBeGreaterThanOrEqual(1);

      await db.delete(splitLedgerEntries).where(eq(splitLedgerEntries.paymentId, subRow!.id));
      await db.delete(subscriptions).where(eq(subscriptions.id, subRow!.id));
    } finally {
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTributeKey;
    }
  });

  it("CRIT-06: protects bounty creation-sig, contribute wallet ownership, skipped CI checks, and merged PR authorship", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const mod = await devLogin("forkplay-mod");

    // 1. User without walletAddress gets bountyCreationSig: null on POST /api/bounties
    const [walletlessUser] = await db
      .insert(users)
      .values({
        displayName: "Walletless Creator",
        githubLogin: `walletless-${randomUUID().slice(0, 6)}`,
        reputationScore: 60,
      })
      .returning();
    createdUserIds.push(walletlessUser!.id);
    const walletlessLogin = await devLogin(walletlessUser!.githubLogin!);

    const issueNum1 = Math.floor(100_000 + Math.random() * 800_000);
    const noWalletBountyRes = await app.inject({
      method: "POST",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${walletlessLogin.token}` },
      payload: {
        projectSlug: "coral-drift",
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: issueNum1,
        title: "Walletless Bounty",
        description: "Must not return deployer address as creator sig.",
        deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
      },
    });
    expect(noWalletBountyRes.statusCode).toBe(201);
    expect(noWalletBountyRes.json().bountyCreationSig).toBeNull();
    const walletlessBountyId = noWalletBountyRes.json().bounty.id as string;
    createdBountyIds.push(walletlessBountyId);

    // /creation-sig rejects non-creator (403) and rejects walletless creator even when called by mod (400)
    const nonCreatorSig = await app.inject({
      method: "POST",
      url: `/api/bounties/${walletlessBountyId}/creation-sig`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {},
    });
    expect(nonCreatorSig.statusCode).toBe(403);

    const modSigForWalletless = await app.inject({
      method: "POST",
      url: `/api/bounties/${walletlessBountyId}/creation-sig`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {},
    });
    expect(modSigForWalletless.statusCode).toBe(400);

    // 2. Bounty created by alice: bob cannot request /creation-sig (403), alice succeeds (200)
    const issueNum2 = Math.floor(100_000 + Math.random() * 800_000);
    const aliceBountyRes = await app.inject({
      method: "POST",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        projectSlug: "coral-drift",
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: issueNum2,
        title: "CRIT-06 Authored Bounty",
        description: "Testing contribute wallet check, skipped CI, and merged PR authorship.",
        deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
      },
    });
    expect(aliceBountyRes.statusCode).toBe(201);
    const bountyId = aliceBountyRes.json().bounty.id as string;
    createdBountyIds.push(bountyId);

    const bobCreationSig = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/creation-sig`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {},
    });
    expect(bobCreationSig.statusCode).toBe(403);

    const aliceCreationSig = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/creation-sig`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(aliceCreationSig.statusCode).toBe(200);

    // 3. /contribute rejects if BountyFunded event contributor != user.walletAddress
    const fakeContribTx = `0x${randomUUID().replace(/-/g, "").padEnd(64, "e")}` as Hex;
    const onChainBountyId = computeOnChainBountyId("nora-reef", "coral-drift", issueNum2);
    const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 12,
      contractAddress: blockchainClient.contractAddresses.bountyEscrow,
      eventName: "BountyFunded",
      args: {
        bountyId: onChainBountyId,
        contributor: alice.user.walletAddress!,
        amount: "50000000",
      },
    });
    try {
      const bobStealContrib = await app.inject({
        method: "POST",
        url: `/api/bounties/${bountyId}/contribute`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { amountUsdc: "50.000000", txHash: fakeContribTx },
      });
      expect(bobStealContrib.statusCode).toBe(403);
    } finally {
      verifySpy.mockRestore();
    }

    // 4. Submit PR as bob (githubLogin: "sol-whale"), verify skipped/neutral check_suite does NOT mark PASSING,
    // and merged PR by attacker-gh cannot claim bob's submission
    const prNumber = Math.floor(10_000 + Math.random() * 80_000);
    const bobAccount = privateKeyToAccount(SEED_ACCOUNTS.bob.privateKey);
    const prSig = await bobAccount.signMessage({
      message: buildBountyPrSigningMessage(bountyId, prNumber, bobAccount.address),
    });

    const subRes = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/submissions`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        prNumber,
        prUrl: `https://github.com/nora-reef/coral-drift/pull/${prNumber}`,
        prAuthorWallet: bobAccount.address,
        signature: prSig,
      },
    });
    expect(subRes.statusCode).toBe(201);

    const skippedSuite = {
      action: "completed",
      repository: { name: "coral-drift", owner: { login: "nora-reef" } },
      check_suite: {
        status: "completed",
        conclusion: "skipped",
        pull_requests: [{ number: prNumber }],
      },
    };
    const skippedRaw = JSON.stringify(skippedSuite);
    const skippedRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "check_suite",
        "x-hub-signature-256": signGithubPayload(skippedRaw, env.GITHUB_WEBHOOK_SECRET),
        "x-github-delivery": `skip-${randomUUID()}`,
      },
      payload: skippedRaw,
    });
    expect(skippedRes.statusCode).toBe(200);
    expect(skippedRes.json().details.ciStatus).toBe("PENDING");

    // Mark PASSING with success
    const passSuite = {
      action: "completed",
      repository: { name: "coral-drift", owner: { login: "nora-reef" } },
      check_suite: {
        status: "completed",
        conclusion: "success",
        pull_requests: [{ number: prNumber }],
      },
    };
    const passRaw = JSON.stringify(passSuite);
    await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "check_suite",
        "x-hub-signature-256": signGithubPayload(passRaw, env.GITHUB_WEBHOOK_SECRET),
        "x-github-delivery": `pass-${randomUUID()}`,
      },
      payload: passRaw,
    });

    // Attacker PR merged with user.login !== "sol-whale" MUST fail with 403
    const hijackedMerge = {
      action: "closed",
      repository: { name: "coral-drift", owner: { login: "nora-reef" } },
      sender: { login: "nora-reef" },
      pull_request: {
        number: prNumber,
        merged: true,
        merged_at: new Date().toISOString(),
        body: `Fixes #${issueNum2}`,
        user: { login: "attacker-gh" },
        merged_by: { login: "nora-reef" },
      },
    };
    const hijackedRaw = JSON.stringify(hijackedMerge);
    const hijackedRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": signGithubPayload(hijackedRaw, env.GITHUB_WEBHOOK_SECRET),
        "x-github-delivery": `hijack-${randomUUID()}`,
      },
      payload: hijackedRaw,
    });
    expect(hijackedRes.statusCode).toBe(403);

    // Production without GITHUB_TOKEN fails closed on /submissions
    const prevNodeEnv = env.NODE_ENV;
    const prevGhToken = env.GITHUB_TOKEN;
    try {
      (env as { NODE_ENV: string }).NODE_ENV = "production";
      (env as { GITHUB_TOKEN: string }).GITHUB_TOKEN = "";
      const prSigNext = await bobAccount.signMessage({
        message: buildBountyPrSigningMessage(bountyId, prNumber + 1, bobAccount.address),
      });
      const prodSubRes = await app.inject({
        method: "POST",
        url: `/api/bounties/${bountyId}/submissions`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          prNumber: prNumber + 1,
          prUrl: `https://github.com/nora-reef/coral-drift/pull/${prNumber + 1}`,
          prAuthorWallet: bobAccount.address,
          signature: prSigNext,
        },
      });
      expect(prodSubRes.statusCode).toBe(501);
    } finally {
      (env as { NODE_ENV: string }).NODE_ENV = prevNodeEnv;
      (env as { GITHUB_TOKEN: string }).GITHUB_TOKEN = prevGhToken;
    }
  });

  it("CRIT-07 & CRIT-10: new projects start with githubRepoVerified=false, verify-github enforces admin permissions, and scoped operational signers work", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `crit07-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "CRIT-07 Repo Verify Test",
        description: "Testing githubRepoVerified default false and verify-github endpoint.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().project.githubRepoVerified).toBe(false);
    createdProjectIds.push(createRes.json().project.id as string);

    // Non-creator cannot verify-github
    const bobVerify = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/verify-github`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { oauthToken: "gho_fake" },
    });
    expect(bobVerify.statusCode).toBe(403);

    // Mock GitHub /repos response for creator's verify-github
    const realFetch = globalThis.fetch;
    let adminFlag = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `https://api.github.com/repos/nora-reef/${slug}`) {
        return new Response(
          JSON.stringify({
            id: 987654,
            permissions: { admin: adminFlag, maintain: false, pull: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return realFetch(input, init);
    });

    try {
      adminFlag = false;
      const nonAdminVerify = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/verify-github`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { oauthToken: "gho_non_admin" },
      });
      expect(nonAdminVerify.statusCode).toBe(403);

      adminFlag = true;
      const adminVerify = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/verify-github`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { oauthToken: "gho_valid_admin" },
      });
      expect(adminVerify.statusCode).toBe(200);
      expect(adminVerify.json().verified).toBe(true);
      expect(adminVerify.json().project.githubRepoVerified).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }

    // CRIT-10: scoped registrar/locker keys resolve distinctly from deployer key
    const prevReg = env.REGISTRAR_PRIVATE_KEY;
    const prevLock = env.LOCKER_PRIVATE_KEY;
    try {
      const regKey = `0x${"3".repeat(64)}`;
      const lockKey = `0x${"4".repeat(64)}`;
      (env as { REGISTRAR_PRIVATE_KEY: string }).REGISTRAR_PRIVATE_KEY = regKey;
      (env as { LOCKER_PRIVATE_KEY: string }).LOCKER_PRIVATE_KEY = lockKey;

      expect(blockchainClient.getRegistrarAccount().address).toBe(
        privateKeyToAccount(regKey as Hex).address,
      );
      expect(blockchainClient.getLockerAccount().address).toBe(
        privateKeyToAccount(lockKey as Hex).address,
      );
      expect(blockchainClient.getRegistrarAccount().address).not.toBe(
        blockchainClient.getDeployerAccount().address,
      );

      // Anvil #0 key in REGISTRAR_PRIVATE_KEY / LOCKER_PRIVATE_KEY must be rejected in production
      expect(() =>
        loadEnv({
          NODE_ENV: "production",
          CHAIN_ID: "8453",
          DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
          ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
          REGISTRAR_PRIVATE_KEY:
            "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
          SESSION_SECRET: "a-very-secure-random-production-session-secret-64chars",
          GITHUB_WEBHOOK_SECRET: "prod-github-webhook-hmac-secret",
          GITHUB_TOKEN: "ghp_prod_token_123",
          ENABLE_DEV_AUTH: "false",
          ENABLE_WEBHOOK_SIMULATOR: "false",
        }),
      ).toThrow(/REGISTRAR_PRIVATE_KEY/);
    } finally {
      (env as { REGISTRAR_PRIVATE_KEY: string }).REGISTRAR_PRIVATE_KEY = prevReg;
      (env as { LOCKER_PRIVATE_KEY: string }).LOCKER_PRIVATE_KEY = prevLock;
    }
  });
});
