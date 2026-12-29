import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { env, loadEnv } from "../src/config/env.js";
import {
  closeDb,
  creatorProfiles,
  cryptoTransfers,
  custodialObligations,
  db,
  forkEdges,
  notifications,
  projects,
  splitConfigs,
  splitRecipients,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";
import { readSandboxBundleBuffer } from "../src/services/sandbox-builds.js";
import * as storageAdapterModule from "../src/services/storage/adapter.js";
import { createCryptoTransfer } from "../src/services/telegram-wallet.js";

describe("Round 4 Storage, Wallet, Custodial Payouts & Env Regression Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdTransferIds: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdTransferIds.length > 0) {
      await db
        .delete(custodialObligations)
        .where(inArray(custodialObligations.transferId, createdTransferIds));
      await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.id, createdTransferIds));
    }
    if (createdProjectIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      const cfgs = await db
        .select({ id: splitConfigs.id })
        .from(splitConfigs)
        .where(inArray(splitConfigs.projectId, createdProjectIds));
      if (cfgs.length > 0) {
        await db.delete(splitRecipients).where(
          inArray(
            splitRecipients.splitConfigId,
            cfgs.map((c) => c.id),
          ),
        );
      }
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(forkEdges).where(inArray(forkEdges.childProjectId, createdProjectIds));
      await db.delete(forkEdges).where(inArray(forkEdges.parentProjectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
      await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await app.close();
    await closeDb();
  });

  async function loginAs(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      token: string;
      user: { id: string; githubLogin: string; walletAddress: string };
    };
  }

  it("R4-SEC-HIGH-03: readSandboxBundleBuffer in s3 mode delegates to getStorageAdapter().getObjectStream (private bucket)", async () => {
    const origBackend = env.STORAGE_BACKEND;
    const origEndpoint = env.S3_ENDPOINT;
    const origBucket = env.S3_BUCKET;
    const origPrivBucket = env.S3_PRIVATE_BUCKET;
    const origPrivEndpoint = env.S3_PRIVATE_ENDPOINT;
    const origKeyId = env.S3_ACCESS_KEY_ID;
    const origSecret = env.S3_SECRET_ACCESS_KEY;

    const sampleZip = Buffer.from("PK\x03\x04sandbox-bundle-bytes");
    const fetchUrls: string[] = [];

    const s3Adapter = new storageAdapterModule.S3R2StorageAdapter({
      endpoint: "https://s3-pub.example.test",
      bucket: "public-bucket",
      privateBucket: "private-bucket",
      privateEndpoint: "https://s3-priv.example.test",
      region: "auto",
      accessKeyId: "AKIA_TEST",
      secretAccessKey: "SECRET_TEST",
      publicBaseUrl: "https://cdn.example.test",
    });

    const getObjectStreamSpy = vi.spyOn(s3Adapter, "getObjectStream");
    const adapterSpy = vi
      .spyOn(storageAdapterModule, "getStorageAdapter")
      .mockReturnValue(s3Adapter);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchUrls.push(url);
      return new Response(sampleZip, {
        status: 200,
        headers: { "content-type": "application/zip" },
      });
    });

    env.STORAGE_BACKEND = "s3";
    env.S3_ENDPOINT = "https://s3-pub.example.test";
    env.S3_BUCKET = "public-bucket";
    env.S3_PRIVATE_BUCKET = "private-bucket";
    env.S3_PRIVATE_ENDPOINT = "https://s3-priv.example.test";
    env.S3_ACCESS_KEY_ID = "AKIA_TEST";
    env.S3_SECRET_ACCESS_KEY = "SECRET_TEST";

    try {
      const buf = await readSandboxBundleBuffer("clean/sandbox_bundle/2026-12/test.zip");
      expect(adapterSpy).toHaveBeenCalledTimes(1);
      expect(getObjectStreamSpy).toHaveBeenCalledWith("clean/sandbox_bundle/2026-12/test.zip");
      expect(buf?.equals(sampleZip)).toBe(true);
      expect(fetchUrls).toHaveLength(1);
      expect(fetchUrls[0]).toContain("https://s3-priv.example.test/private-bucket/");
      expect(fetchUrls[0]).not.toContain("/public-bucket/");

      // Verify null propagation when adapter returns null
      getObjectStreamSpy.mockResolvedValueOnce({
        buffer: Buffer.alloc(0),
        stream: Readable.from([]),
        contentType: "application/zip",
        sizeBytes: 0,
      });
      const emptyBuf = await readSandboxBundleBuffer("clean/sandbox_bundle/2026-12/empty.zip");
      expect(emptyBuf?.length).toBe(0);

      getObjectStreamSpy.mockResolvedValueOnce(null);
      const missingBuf = await readSandboxBundleBuffer("clean/sandbox_bundle/2026-12/missing.zip");
      expect(missingBuf).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      adapterSpy.mockRestore();
      env.STORAGE_BACKEND = origBackend;
      env.S3_ENDPOINT = origEndpoint;
      env.S3_BUCKET = origBucket;
      env.S3_PRIVATE_BUCKET = origPrivBucket;
      env.S3_PRIVATE_ENDPOINT = origPrivEndpoint;
      env.S3_ACCESS_KEY_ID = origKeyId;
      env.S3_SECRET_ACCESS_KEY = origSecret;
    }
  });

  it("R4-SEC-LOW-03: EVM_USDC_P2P accepts projectPayoutAddress for multisig creators, /api/payouts/history exposes custodialObligations, and /settle atomically settles them", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const mod = await loginAs(SEED_ACCOUNTS.moderator.handle);

    const creatorEoa = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const multisigPayout = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const randomOtherAddr = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();

    const [msUser] = await db
      .insert(users)
      .values({
        githubId: String(996000 + Math.floor(Math.random() * 100_000)),
        githubLogin: `r4-ms-${randomUUID().slice(0, 8)}`,
        displayName: "Multisig Creator",
        walletAddress: creatorEoa,
      })
      .returning();
    createdUserIds.push(msUser!.id);

    await db.insert(creatorProfiles).values({
      userId: msUser!.id,
      bio: "Uses Safe multisig payout",
      payoutAddress: multisigPayout,
    });

    const msLogin = await loginAs(msUser!.githubLogin!);
    const projSlug = `r4-ms-proj-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${msLogin.token}` },
      payload: {
        slug: projSlug,
        title: "Multisig Payout Project",
        description: "Testing multisig projectPayoutAddress on EVM_USDC_P2P",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "ms-org",
        githubRepo: projSlug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const msProj = createRes.json().project as { id: string };
    createdProjectIds.push(msProj.id);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, msProj.id));

    const [aliceUserRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, alice.user.id))
      .limit(1);

    // 1. EVM_USDC_P2P with projectSlug + recipientUserId + multisig payout address succeeds
    const msTransfer = await createCryptoTransfer(aliceUserRow!, {
      rail: "EVM_USDC_P2P",
      asset: "USDC",
      amount: "14.000000",
      projectSlug: projSlug,
      recipientUserId: msUser!.id,
      recipientAddress: multisigPayout,
    });
    createdTransferIds.push(msTransfer.transfer.id);
    expect(msTransfer.transfer.recipientAddress).toBe(multisigPayout);

    // Unrelated random address still fails with 400
    await expect(
      createCryptoTransfer(aliceUserRow!, {
        rail: "EVM_USDC_P2P",
        asset: "USDC",
        amount: "14.000000",
        projectSlug: projSlug,
        recipientUserId: msUser!.id,
        recipientAddress: randomOtherAddr,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });

    // 2. Custodial obligations visibility in /api/payouts/history & atomic moderator settlement
    const [custTransfer] = await db
      .insert(cryptoTransfers)
      .values({
        senderId: msUser!.id,
        recipientUserId: alice.user.id,
        projectId: msProj.id,
        rail: "TELEGRAM_TRIBUTE",
        asset: "USDT",
        amount: "22.500000",
        status: "CONFIRMED",
        externalOrderId: `tribute_test_${randomUUID().slice(0, 12)}`,
      })
      .returning();
    createdTransferIds.push(custTransfer!.id);

    const [obligation] = await db
      .insert(custodialObligations)
      .values({
        transferId: custTransfer!.id,
        projectId: msProj.id,
        beneficiaryUserId: alice.user.id,
        rail: "TELEGRAM_TRIBUTE",
        asset: "USDT",
        amount: "22.500000",
        status: "ACCRUED",
      })
      .returning();

    const histBeforeRes = await app.inject({
      method: "GET",
      url: "/api/payouts/history",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(histBeforeRes.statusCode).toBe(200);
    const histBefore = histBeforeRes.json() as {
      custodialObligations: Array<{ id: string; status: string; amount: string }>;
      summary: {
        accruedCustodialByAsset?: Record<string, string>;
        settledCustodialByAsset?: Record<string, string>;
      };
    };
    const foundAccrued = histBefore.custodialObligations.find((o) => o.id === obligation!.id);
    expect(foundAccrued?.status).toBe("ACCRUED");
    expect(Number(histBefore.summary.accruedCustodialByAsset?.USDT ?? 0)).toBeGreaterThanOrEqual(
      22.5,
    );

    // Non-moderator cannot settle -> 403
    const nonModSettle = await app.inject({
      method: "POST",
      url: `/api/payouts/custodial-obligations/${obligation!.id}/settle`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(nonModSettle.statusCode).toBe(403);

    // Nonexistent obligation -> 404
    const missingSettle = await app.inject({
      method: "POST",
      url: `/api/payouts/custodial-obligations/${randomUUID()}/settle`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {},
    });
    expect(missingSettle.statusCode).toBe(404);

    // Moderator settles -> 200 SETTLED
    const okSettle = await app.inject({
      method: "POST",
      url: `/api/payouts/custodial-obligations/${obligation!.id}/settle`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: { txHash: `0x${randomBytes(32).toString("hex")}`, note: "Settled via bank/TON" },
    });
    expect(okSettle.statusCode).toBe(200);
    expect(okSettle.json().obligation.status).toBe("SETTLED");
    expect(okSettle.json().obligation.settledAt).toBeTruthy();

    // Double-settle -> 409
    const dupSettle = await app.inject({
      method: "POST",
      url: `/api/payouts/custodial-obligations/${obligation!.id}/settle`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {},
    });
    expect(dupSettle.statusCode).toBe(409);

    const histAfterRes = await app.inject({
      method: "GET",
      url: "/api/payouts/history",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(histAfterRes.statusCode).toBe(200);
    const histAfter = histAfterRes.json() as {
      custodialObligations: Array<{ id: string; status: string }>;
      summary: { settledCustodialByAsset?: Record<string, string> };
    };
    expect(histAfter.custodialObligations.find((o) => o.id === obligation!.id)?.status).toBe(
      "SETTLED",
    );
    expect(Number(histAfter.summary.settledCustodialByAsset?.USDT ?? 0)).toBeGreaterThanOrEqual(
      22.5,
    );
  });

  it("R4-SEC-LOW-04: TELEGRAM_TRIBUTE P2P payLink includes external_id= query parameter", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const [aliceRow] = await db.select().from(users).where(eq(users.id, alice.user.id)).limit(1);

    const tributeWallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const [tributeCreator] = await db
      .insert(users)
      .values({
        githubId: String(998000 + Math.floor(Math.random() * 100_000)),
        githubLogin: `r4-trib-${randomUUID().slice(0, 8)}`,
        displayName: "Tribute Test Creator",
        walletAddress: tributeWallet,
      })
      .returning();
    createdUserIds.push(tributeCreator!.id);

    await db.insert(creatorProfiles).values({
      userId: tributeCreator!.id,
      bio: "Tribute creator",
      payoutAddress: tributeWallet,
      tributeDonateUrl: "https://t.me/tribute/app?startapp=d_r4_custom",
    });

    const res = await createCryptoTransfer(aliceRow!, {
      rail: "TELEGRAM_TRIBUTE",
      asset: "USDT",
      amount: "9.000000",
      recipientUserId: tributeCreator!.id,
    });
    createdTransferIds.push(res.transfer.id);

    expect(res.payLink).toBeTruthy();
    const parsed = new URL(res.payLink!);
    expect(parsed.searchParams.get("startapp")).toBe("d_r4_custom");
    expect(parsed.searchParams.get("external_id")).toBe(res.transfer.externalOrderId);
    expect(res.telegramDeepLink).toBe(res.payLink);

    // Fallback URL without custom tribute link also includes external_id=
    const resHandle = await createCryptoTransfer(aliceRow!, {
      rail: "TELEGRAM_TRIBUTE",
      asset: "USDT",
      amount: "5.000000",
      recipientTelegramUsername: `unlinked_tg_${randomUUID().slice(0, 6)}`,
    });
    createdTransferIds.push(resHandle.transfer.id);
    const parsedHandle = new URL(resHandle.payLink!);
    expect(parsedHandle.searchParams.get("external_id")).toBe(resHandle.transfer.externalOrderId);
  });

  it("R4-SEC-LOW-05: POST /api/projects/:slug/saves/migrate returns 404 (not 403) when probing hidden DRAFT or PENDING_BOND source slug", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);

    const targetSlug = `r4-save-target-${randomUUID().slice(0, 8)}`;
    const draftSlug = `r4-save-draft-${randomUUID().slice(0, 8)}`;
    const pendingSlug = `r4-save-pend-${randomUUID().slice(0, 8)}`;

    for (const [slug, status] of [
      [targetSlug, "PUBLIC"],
      [draftSlug, "DRAFT"],
      [pendingSlug, "PENDING_BOND"],
    ] as const) {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          slug,
          title: `Save ${slug}`,
          description: "Testing R4-SEC-LOW-05 hidden source slug 404",
          engine: "HTML5",
          language: "TypeScript",
          githubOwner: "nora-reef",
          githubRepo: slug,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const id = createRes.json().project.id as string;
      createdProjectIds.push(id);
      if (status !== "DRAFT") {
        await db.update(projects).set({ discoveryStatus: status }).where(eq(projects.id, id));
      }
    }

    for (const hiddenSlug of [draftSlug, pendingSlug]) {
      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${targetSlug}/saves/migrate`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          sourceProjectSlug: hiddenSlug,
          sourceSlotKey: "slot-1",
        },
      });
      expect(res.statusCode).toBe(404);
    }
  });

  it("R4-SEC-LOW-07: validateProductionEnv rejects missing S3 keys and S3_PRIVATE_BUCKET === S3_BUCKET without distinct S3_PRIVATE_ENDPOINT", () => {
    const nonZeroAddr = "0x1111111111111111111111111111111111111111";
    const validKey1 = `0x${"11".repeat(32)}`;
    const validKey2 = `0x${"22".repeat(32)}`;
    const validKey3 = `0x${"33".repeat(32)}`;
    const validKey4 = `0x${"44".repeat(32)}`;
    const validKey5 = `0x${"55".repeat(32)}`;

    const baseProdEnv: Record<string, string> = {
      NODE_ENV: "production",
      CHAIN_ID: "8453",
      RPC_URL: "https://mainnet.base.org",
      DATABASE_URL: "postgresql://user:pass@db.example.com:5432/forkplay",
      SESSION_SECRET: "a-very-long-production-session-secret-32chars",
      GITHUB_TOKEN: "ghp_prod_token_12345",
      GITHUB_WEBHOOK_SECRET: "prod-webhook-secret-98765",
      MANIFEST_SIGNING_PRIVATE_KEY: validKey1,
      ORACLE_PRIVATE_KEY: validKey1,
      REGISTRAR_PRIVATE_KEY: validKey2,
      LOCKER_PRIVATE_KEY: validKey3,
      ARBITRATOR_PRIVATE_KEY: validKey4,
      SLASHER_PRIVATE_KEY: validKey5,
      ENABLE_DEV_AUTH: "false",
      ENABLE_WEBHOOK_SIMULATOR: "false",
      USDC_ADDRESS: nonZeroAddr,
      REVENUE_SPLIT_DAG_ADDRESS: nonZeroAddr,
      PATRONAGE_VAULT_ADDRESS: nonZeroAddr,
      BOUNTY_ESCROW_ADDRESS: nonZeroAddr,
      LISTING_AND_CURATION_STAKE_ADDRESS: nonZeroAddr,
      STORAGE_BACKEND: "s3",
    };

    // 1. Missing all S3 required keys -> throws
    expect(() => loadEnv(baseProdEnv)).toThrow(/S3_ENDPOINT|S3_BUCKET|S3_ACCESS_KEY_ID/);

    // 2. S3_PRIVATE_BUCKET === S3_BUCKET without distinct S3_PRIVATE_ENDPOINT -> throws
    expect(() =>
      loadEnv({
        ...baseProdEnv,
        S3_ENDPOINT: "https://s3.example.com",
        S3_BUCKET: "shared-bucket",
        S3_PRIVATE_BUCKET: "shared-bucket",
        S3_ACCESS_KEY_ID: "AKIA_PROD",
        S3_SECRET_ACCESS_KEY: "SECRET_PROD",
      }),
    ).toThrow(/S3_PRIVATE_BUCKET|S3_PRIVATE_ENDPOINT/);

    // 3. S3_PRIVATE_BUCKET === S3_BUCKET with same S3_PRIVATE_ENDPOINT === S3_ENDPOINT -> throws
    expect(() =>
      loadEnv({
        ...baseProdEnv,
        S3_ENDPOINT: "https://s3.example.com",
        S3_PRIVATE_ENDPOINT: "https://s3.example.com",
        S3_BUCKET: "shared-bucket",
        S3_PRIVATE_BUCKET: "shared-bucket",
        S3_ACCESS_KEY_ID: "AKIA_PROD",
        S3_SECRET_ACCESS_KEY: "SECRET_PROD",
      }),
    ).toThrow(/S3_PRIVATE_BUCKET|S3_PRIVATE_ENDPOINT/);

    // 4. Distinct S3_PRIVATE_BUCKET -> succeeds
    expect(() =>
      loadEnv({
        ...baseProdEnv,
        S3_ENDPOINT: "https://s3.example.com",
        S3_BUCKET: "public-bucket",
        S3_PRIVATE_BUCKET: "private-bucket",
        S3_ACCESS_KEY_ID: "AKIA_PROD",
        S3_SECRET_ACCESS_KEY: "SECRET_PROD",
      }),
    ).not.toThrow();

    // 5. Same bucket name but distinct S3_PRIVATE_ENDPOINT -> succeeds
    expect(() =>
      loadEnv({
        ...baseProdEnv,
        S3_ENDPOINT: "https://s3-pub.example.com",
        S3_PRIVATE_ENDPOINT: "https://s3-priv.example.com",
        S3_BUCKET: "bucket-name",
        S3_PRIVATE_BUCKET: "bucket-name",
        S3_ACCESS_KEY_ID: "AKIA_PROD",
        S3_SECRET_ACCESS_KEY: "SECRET_PROD",
      }),
    ).not.toThrow();
  });

  it("R4-SEC-MED-04: all --hash=sha256 entries in apps/api/python/requirements-ml.txt are valid 64-hex digests", () => {
    const reqPath = path.resolve(process.cwd(), "python", "requirements-ml.txt");
    const fallbackPath = path.resolve(
      process.cwd(),
      "apps",
      "api",
      "python",
      "requirements-ml.txt",
    );
    let content: string;
    try {
      content = readFileSync(reqPath, "utf8");
    } catch {
      content = readFileSync(fallbackPath, "utf8");
    }

    const hashes = Array.from(content.matchAll(/--hash=sha256:([a-zA-Z0-9]+)/g)).map((m) => m[1]!);
    expect(hashes.length).toBeGreaterThanOrEqual(39);
    for (const digest of hashes) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(content).toContain(
      "--hash=sha256:2a0d60c172f83ac6ab31e4554906c0f3b3588d37b5cb939b1c061f4907e278e0",
    );
  });
});
