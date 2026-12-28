import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeDb, db, notificationChannelConfigs, notifications } from "../src/db/index.js";
import { recordIndexedEventTx } from "../src/services/blockchain/client.js";
import {
  deliverExternalNotification,
  dispatchNotification,
  getLocalNotificationOutbox,
} from "../src/services/notifications/dispatcher.js";
import { ssrfSafeFetch } from "@forkplay/provenance";
import { defaultPaymentAdapter, MockStripeAdapter } from "../src/services/payments/adapter.js";
import { loadEnv } from "../src/config/env.js";
import { runSeed } from "../src/db/seed.js";
import { users } from "../src/db/schema.js";

describe("ForkPlay Services Unit & Integration Tests", () => {
  afterAll(async () => {
    await closeDb();
  });

  it("loadEnv fails fast in production on default keys/secrets or dev flags and enforces >=3 confirmations on live L2s", () => {
    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        CHAIN_ID: "8453",
        ENABLE_DEV_AUTH: "true",
      }),
    ).toThrow(/Unsafe production environment/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        CHAIN_ID: "8453",
        DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
        ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
        SESSION_SECRET: "a-very-secure-random-production-session-secret-64chars",
        GITHUB_WEBHOOK_SECRET: "prod-github-webhook-hmac-secret",
        GITHUB_TOKEN: "",
        ENABLE_DEV_AUTH: "false",
        ENABLE_WEBHOOK_SIMULATOR: "false",
      }),
    ).toThrow(/GITHUB_TOKEN/);

    const defaultEnv = loadEnv({});
    expect(defaultEnv.ENABLE_DEV_AUTH).toBe(false);
    expect(defaultEnv.ENABLE_WEBHOOK_SIMULATOR).toBe(false);

    const prodContracts = {
      USDC_ADDRESS: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      REVENUE_SPLIT_DAG_ADDRESS: "0x1000000000000000000000000000000000000001",
      PATRONAGE_VAULT_ADDRESS: "0x2000000000000000000000000000000000000002",
      BOUNTY_ESCROW_ADDRESS: "0x3000000000000000000000000000000000000003",
      LISTING_AND_CURATION_STAKE_ADDRESS: "0x4000000000000000000000000000000000000004",
    };

    const prodEnv = loadEnv({
      NODE_ENV: "production",
      CHAIN_ID: "8453",
      ...prodContracts,
      DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
      ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
      REGISTRAR_PRIVATE_KEY: `0x${"3".repeat(64)}`,
      LOCKER_PRIVATE_KEY: `0x${"4".repeat(64)}`,
      ARBITRATOR_PRIVATE_KEY: `0x${"5".repeat(64)}`,
      SLASHER_PRIVATE_KEY: `0x${"6".repeat(64)}`,
      RESOLVER_PRIVATE_KEY: `0x${"7".repeat(64)}`,
      MANIFEST_SIGNING_PRIVATE_KEY: "test-prod-ed25519-manifest-key",
      SESSION_SECRET: "a-very-secure-random-production-session-secret-64chars",
      GITHUB_WEBHOOK_SECRET: "prod-github-webhook-hmac-secret",
      GITHUB_TOKEN: "ghp_prod_token_1234567890",
      ENABLE_DEV_AUTH: "false",
      ENABLE_WEBHOOK_SIMULATOR: "false",
      INDEXER_CONFIRMATIONS: "1",
    });
    expect(prodEnv.INDEXER_CONFIRMATIONS).toBe(3);
    expect(prodEnv.REGISTRAR_PRIVATE_KEY).toBe(`0x${"3".repeat(64)}`);
    expect(prodEnv.LOCKER_PRIVATE_KEY).toBe(`0x${"4".repeat(64)}`);
    expect(prodEnv.ARBITRATOR_PRIVATE_KEY).toBe(`0x${"5".repeat(64)}`);
    expect(prodEnv.SLASHER_PRIVATE_KEY).toBe(`0x${"6".repeat(64)}`);
    expect(prodEnv.RESOLVER_PRIVATE_KEY).toBe(`0x${"7".repeat(64)}`);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        CHAIN_ID: "31337",
        DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
        ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
        SESSION_SECRET: "a-very-secure-random-production-session-secret-64chars",
        GITHUB_WEBHOOK_SECRET: "prod-github-webhook-hmac-secret",
        GITHUB_TOKEN: "ghp_prod_token_1234567890",
        ENABLE_DEV_AUTH: "false",
        ENABLE_WEBHOOK_SIMULATOR: "false",
      }),
    ).toThrow(/31337/);

    expect(() =>
      loadEnv({
        NODE_ENV: "production",
        CHAIN_ID: "8453",
        DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
        ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
        SESSION_SECRET: "a-very-secure-random-production-session-secret-64chars",
        GITHUB_WEBHOOK_SECRET: "prod-github-webhook-hmac-secret",
        GITHUB_TOKEN: "ghp_prod_token_1234567890",
        ENABLE_DEV_AUTH: "false",
        ENABLE_WEBHOOK_SIMULATOR: "false",
      }),
    ).toThrow(/contract addresses/i);
  });

  it("MockStripeAdapter enforces PENDING -> CONFIRMED binding, buyerId/curatorRefId, blocks forged IDs, and prevents replay", async () => {
    const projectId = randomUUID();
    const buyerId = randomUUID();
    const session = await defaultPaymentAdapter.createCheckoutSession({
      kind: "DONATION",
      projectId,
      amountUsdc: "25.000000",
      buyerId,
    });
    expect(session.status).toBe("PENDING");
    expect(session.fiatAmountMinor).toBe(2500);

    // Must not confirm while still PENDING
    const pendingCheck = await defaultPaymentAdapter.verifyPayment(session.externalPaymentId, {
      kind: "DONATION",
      projectId,
      buyerId,
      amountUsdc: "25.000000",
    });
    expect(pendingCheck.confirmed).toBe(false);

    // Forged / unknown session IDs must always fail
    const forgedCheck = await defaultPaymentAdapter.verifyPayment("mock_stripe_forged123456");
    expect(forgedCheck.confirmed).toBe(false);

    // Complete checkout session
    const completed = await defaultPaymentAdapter.completeCheckoutSession(
      session.externalPaymentId,
    );
    expect(completed.confirmed).toBe(true);

    // Wrong project/amount/buyer binding must fail
    const wrongBinding = await defaultPaymentAdapter.verifyPayment(session.externalPaymentId, {
      kind: "DONATION",
      projectId: randomUUID(),
      buyerId,
      amountUsdc: "25.000000",
    });
    expect(wrongBinding.confirmed).toBe(false);

    const wrongBuyer = await defaultPaymentAdapter.verifyPayment(session.externalPaymentId, {
      kind: "DONATION",
      projectId,
      buyerId: randomUUID(),
      amountUsdc: "25.000000",
    });
    expect(wrongBuyer.confirmed).toBe(false);

    // Correct binding succeeds on a fresh adapter instance (proves PostgreSQL persistence)
    const freshAdapter = new MockStripeAdapter();
    const verified = await freshAdapter.verifyPayment(session.externalPaymentId, {
      kind: "DONATION",
      projectId,
      buyerId,
      amountUsdc: "25.000000",
    });
    expect(verified.confirmed).toBe(true);

    // Consuming atomically returns true once, false on replay across instances; refunding also invalidates
    const firstConsume = await defaultPaymentAdapter.consumePayment(session.externalPaymentId);
    expect(firstConsume).toBe(true);
    const secondConsume = await freshAdapter.consumePayment(session.externalPaymentId);
    expect(secondConsume).toBe(false);
    const afterConsume = await freshAdapter.verifyPayment(session.externalPaymentId);
    expect(afterConsume.confirmed).toBe(false);

    const buyerId2 = randomUUID();
    const session2 = await defaultPaymentAdapter.createCheckoutSession({
      kind: "DONATION",
      projectId,
      amountUsdc: "10.000000",
      buyerId: buyerId2,
    });
    await defaultPaymentAdapter.completeCheckoutSession(session2.externalPaymentId);
    const refunded = await defaultPaymentAdapter.refund(session2.externalPaymentId);
    expect(refunded.refunded).toBe(true);
    const afterRefund = await defaultPaymentAdapter.verifyPayment(session2.externalPaymentId, {
      kind: "DONATION",
      projectId,
      buyerId: buyerId2,
    });
    expect(afterRefund.confirmed).toBe(false);
  });

  it("recordIndexedEventTx deduplicates identical (chainId, txHash, logIndex) atomically", async () => {
    const txHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "a")}`;
    const first = await db.transaction((tx) =>
      recordIndexedEventTx(tx, {
        chainId: 31337,
        contractAddress: "0x5fbdb2315678afecb367f032d93f642f64180aa3",
        eventName: "PaymentRouted",
        txHash,
        logIndex: 0,
        blockNumber: 123,
        payloadJson: { amount: "10000000" },
      }),
    );
    expect(first.inserted).toBe(true);

    const second = await db.transaction((tx) =>
      recordIndexedEventTx(tx, {
        chainId: 31337,
        contractAddress: "0x5fbdb2315678afecb367f032d93f642f64180aa3",
        eventName: "PaymentRouted",
        txHash,
        logIndex: 0,
        blockNumber: 123,
        payloadJson: { amount: "10000000" },
      }),
    );
    expect(second.inserted).toBe(false);
  });

  it("NotificationDispatcher delivers IN_APP, TELEGRAM local outbox, EMAIL local outbox, and blocks SSRF WEBHOOK", async () => {
    await runSeed({ withBlockchain: false });
    const [alice] = await db
      .select()
      .from(users)
      .where(eq(users.githubLogin, "nora-reef"))
      .limit(1);
    expect(alice).toBeTruthy();

    const verifiedNow = new Date();
    await db
      .insert(notificationChannelConfigs)
      .values([
        {
          userId: alice!.id,
          channel: "TELEGRAM",
          endpointOrTarget: "@alice_tg",
          enabled: true,
          verifiedAt: verifiedNow,
        },
        {
          userId: alice!.id,
          channel: "EMAIL",
          endpointOrTarget: "alice@example.com",
          enabled: true,
          verifiedAt: verifiedNow,
        },
        {
          userId: alice!.id,
          channel: "WEBHOOK",
          endpointOrTarget: "http://127.0.0.1:9999/ssrf",
          enabled: true,
          verifiedAt: verifiedNow,
        },
      ])
      .onConflictDoUpdate({
        target: [notificationChannelConfigs.userId, notificationChannelConfigs.channel],
        set: { enabled: true, verifiedAt: verifiedNow },
      });

    await dispatchNotification({
      userId: alice!.id,
      type: "SUBSCRIPTION_CREATED",
      title: "Dispatcher Test",
      body: "Testing multi-channel dispatch",
    });

    const outbox = getLocalNotificationOutbox();
    expect(outbox.some((o) => o.channel === "TELEGRAM" && o.target === "@alice_tg")).toBe(true);
    expect(outbox.some((o) => o.channel === "EMAIL" && o.target === "alice@example.com")).toBe(
      true,
    );

    const rows = await db.select().from(notifications).where(eq(notifications.userId, alice!.id));
    expect(
      rows.some(
        (r) =>
          r.channel === "WEBHOOK" && r.deliveryStatus === "FAILED" && r.title === "Dispatcher Test",
      ),
    ).toBe(true);
  });

  it("outbound WEBHOOK delivery uses ssrfSafeFetch (undici) without invalid onRequestStart method error", async () => {
    await runSeed({ withBlockchain: false });
    const [alice] = await db
      .select()
      .from(users)
      .where(eq(users.githubLogin, "nora-reef"))
      .limit(1);
    expect(alice).toBeTruthy();

    // Verify real ssrfSafeFetch + createSsrfSafeDispatcher() does not throw Node global-fetch/undici mismatch
    let realFetchError = "";
    try {
      await ssrfSafeFetch("https://nonexistent.forkplay.invalid/webhook", {
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(1500),
      });
    } catch (err) {
      realFetchError =
        err instanceof Error ? `${err.message} ${String(err.cause ?? "")}` : String(err);
    }
    expect(realFetchError).not.toMatch(/invalid onRequestStart method/i);

    let capturedSig: string | undefined;
    await deliverExternalNotification(
      {
        userId: alice!.id,
        projectId: null,
        type: "SUBSCRIPTION_CREATED",
        title: "Webhook Delivered Test",
        body: "Testing outbound webhook dispatch",
        payload: { event: "test" },
        channel: "WEBHOOK",
        endpointOrTarget: "https://hooks.example.com/forkplay",
        secretOrToken: "webhook-secret-123",
      },
      db,
      {
        skipDnsPrecheck: true,
        webhookFetch: async (_url, init) => {
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          capturedSig = hdrs["x-forkplay-signature"];
          return { ok: true, status: 200 };
        },
      },
    );

    expect(capturedSig).toMatch(/^sha256=[a-f0-9]{64}$/);
    const rows = await db.select().from(notifications).where(eq(notifications.userId, alice!.id));
    expect(
      rows.some(
        (r) =>
          r.channel === "WEBHOOK" &&
          r.deliveryStatus === "DELIVERED" &&
          r.title === "Webhook Delivered Test",
      ),
    ).toBe(true);
  });
});
