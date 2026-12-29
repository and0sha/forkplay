import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Address } from "@ton/core";
import { eq, inArray } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bountyEscrowAbi, patronageVaultAbi } from "@forkplay/shared";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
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
  onChainCursors,
  pendingSplitAttachments,
  projects,
  projectTiers,
  provenanceReports,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptionPayments,
  subscriptions,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";
import { buildCreatorPayoutSigningMessage } from "../src/routes/creators.js";
import { getCreatorAnalytics } from "../src/services/analytics.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import { confirmCryptoTransfer, createCryptoTransfer } from "../src/services/telegram-wallet.js";
import * as visualSearch from "../src/services/visual-search.js";
import {
  backgroundScheduler,
  runBountyFinalizationJob,
  runScheduledSplitAttachmentsJob,
  runVisualEmbeddingBackfillJob,
} from "../src/workers/scheduler.js";

const TON_USDT_JETTON_MASTER = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";

function randomHex32(): Hex {
  return `0x${randomBytes(32).toString("hex")}` as Hex;
}

function mockDecodedEvent(params: {
  blockNumber: number;
  logIndex: number;
  eventName: string;
  args: Record<string, unknown>;
  contractAddress?: `0x${string}`;
}) {
  return {
    blockNumber: params.blockNumber,
    logIndex: params.logIndex,
    eventName: params.eventName,
    args: params.args,
    contractAddress:
      params.contractAddress ?? ("0x0000000000000000000000000000000000000000" as `0x${string}`),
    receipt: { from: "0x0000000000000000000000000000000000000000" } as never,
    log: {} as never,
  };
}

function encodeBountyChallengeResolvedLog(params: { bountyId: Hex; claimRejected: boolean }) {
  const topics = encodeEventTopics({
    abi: bountyEscrowAbi,
    eventName: "BountyChallengeResolved",
    args: {
      bountyId: params.bountyId,
    },
  });
  const data = encodeAbiParameters([{ type: "bool" }], [params.claimRejected]);
  return { topics, data };
}

describe("Wave 2 Milestone M2.5 Security & Integration Regression Suite (HIGH-09, HIGH-13..18)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdBountyIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdTxHashes: string[] = [];
  const createdTransferIds: string[] = [];
  const createdDisputeIds: string[] = [];
  const createdListIds: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdDisputeIds.length > 0) {
      await db
        .delete(pendingSplitAttachments)
        .where(inArray(pendingSplitAttachments.disputeId, createdDisputeIds));
      await db.delete(disputes).where(inArray(disputes.id, createdDisputeIds));
    }
    if (createdProjectIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      await db
        .delete(pendingSplitAttachments)
        .where(inArray(pendingSplitAttachments.childProjectId, createdProjectIds));
      await db.delete(disputes).where(inArray(disputes.projectId, createdProjectIds));
      await db
        .delete(provenanceReports)
        .where(inArray(provenanceReports.candidateProjectId, createdProjectIds));
      await db.delete(curationEntries).where(inArray(curationEntries.projectId, createdProjectIds));
      await db
        .delete(subscriptionPayments)
        .where(inArray(subscriptionPayments.projectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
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
    }
    if (createdListIds.length > 0) {
      await db.delete(curationEntries).where(inArray(curationEntries.listId, createdListIds));
      await db.delete(curationLists).where(inArray(curationLists.id, createdListIds));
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
    if (createdTransferIds.length > 0) {
      await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.id, createdTransferIds));
    }
    if (createdProjectIds.length > 0) {
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
      await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    if (createdTxHashes.length > 0) {
      await db.delete(indexedEvents).where(
        inArray(
          indexedEvents.txHash,
          createdTxHashes.map((h) => h.toLowerCase()),
        ),
      );
    }
    await app.close();
    await closeDb();
  });

  async function loginAsSeedUser(seedAccount: { handle: string; address: string }) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: seedAccount.handle },
    });
    expect(res.statusCode).toBe(200);
    return {
      token: res.json().token as string,
      user: res.json().user as { id: string; githubLogin: string; walletAddress: string },
    };
  }

  it("HIGH-09: enforces strict TonAPI /v2/events verification (no out_msgs fallback, canonical hex dedup, timestamp check) and sender wallet binding on EVM_USDC_P2P & /donate", async () => {
    const alice = await loginAsSeedUser(SEED_ACCOUNTS.alice);
    const bob = await loginAsSeedUser(SEED_ACCOUNTS.bob);

    const origNodeEnv = env.NODE_ENV;
    const origTonApiUrl = env.TON_API_URL;
    const origConfirmations = env.INDEXER_CONFIRMATIONS;

    const senderTonAddr = Address.parse(`0:${randomBytes(32).toString("hex")}`).toString({
      urlSafe: true,
      bounceable: true,
    });
    const recipientTonAddr = Address.parse(`0:${randomBytes(32).toString("hex")}`).toString({
      urlSafe: true,
      bounceable: true,
    });

    const [tonSender] = await db
      .insert(users)
      .values({
        githubId: String(990001 + Math.floor(Math.random() * 100_000)),
        githubLogin: `ton-sender-${randomUUID().slice(0, 6)}`,
        displayName: "Ton Sender",
        walletAddress: null,
        tonWalletAddress: senderTonAddr,
        telegramUserId: `tg_${randomUUID().slice(0, 8)}`,
        telegramUsername: `tonsender_${randomUUID().slice(0, 6)}`,
      })
      .returning();
    createdUserIds.push(tonSender!.id);

    const [tonRecipient] = await db
      .insert(users)
      .values({
        githubId: String(990002 + Math.floor(Math.random() * 100_000)),
        githubLogin: `ton-recip-${randomUUID().slice(0, 6)}`,
        displayName: "Ton Recipient",
        walletAddress: null,
        tonWalletAddress: recipientTonAddr,
        telegramUserId: `tg_${randomUUID().slice(0, 8)}`,
        telegramUsername: `tonrecip_${randomUUID().slice(0, 6)}`,
      })
      .returning();
    createdUserIds.push(tonRecipient!.id);

    env.NODE_ENV = "production";
    env.TON_API_URL = "https://tonapi.example.test";
    env.INDEXER_CONFIRMATIONS = 0;

    const hexHash = randomBytes(32).toString("hex");
    const base64UrlHash = Buffer.from(hexHash, "hex").toString("base64url");
    createdTxHashes.push(hexHash);

    let mockMode:
      "in_progress" | "failed_action" | "empty_actions_with_out_msgs" | "stale_ts" | "ok" =
      "in_progress";
    let createdSec = Math.floor(Date.now() / 1000);

    const origFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/v2/accounts/") && url.includes("/jettons/")) {
          return new Response(JSON.stringify({ wallet_address: { address: senderTonAddr } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.startsWith("https://tonapi.example.test/v2/events/")) {
          if (mockMode === "in_progress") {
            return new Response(
              JSON.stringify({
                event_id: hexHash.toUpperCase(),
                in_progress: true,
                timestamp: createdSec + 5,
                actions: [
                  {
                    type: "JettonTransfer",
                    status: "ok",
                    JettonTransfer: {
                      amount: "12500000",
                      sender: { address: senderTonAddr },
                      recipient: { address: recipientTonAddr },
                      jetton: { address: TON_USDT_JETTON_MASTER },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (mockMode === "failed_action") {
            return new Response(
              JSON.stringify({
                event_id: hexHash,
                in_progress: false,
                timestamp: createdSec + 5,
                actions: [
                  {
                    type: "JettonTransfer",
                    status: "failed",
                    JettonTransfer: {
                      amount: "12500000",
                      sender: { address: senderTonAddr },
                      recipient: { address: recipientTonAddr },
                      jetton: { address: TON_USDT_JETTON_MASTER },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (mockMode === "empty_actions_with_out_msgs") {
            return new Response(
              JSON.stringify({
                event_id: hexHash,
                in_progress: false,
                timestamp: createdSec + 5,
                actions: [],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (mockMode === "stale_ts") {
            return new Response(
              JSON.stringify({
                event_id: hexHash,
                in_progress: false,
                timestamp: createdSec - 300,
                actions: [
                  {
                    type: "JettonTransfer",
                    status: "ok",
                    JettonTransfer: {
                      amount: "12500000",
                      sender: { address: senderTonAddr },
                      recipient: { address: recipientTonAddr },
                      jetton: { address: TON_USDT_JETTON_MASTER },
                    },
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              event_id: hexHash.toUpperCase(),
              tx_hash: hexHash.toUpperCase(),
              in_progress: false,
              timestamp: createdSec + 5,
              actions: [
                {
                  type: "JettonTransfer",
                  status: "ok",
                  JettonTransfer: {
                    amount: "12500000",
                    sender: { address: senderTonAddr },
                    recipient: { address: recipientTonAddr },
                    jetton: { address: TON_USDT_JETTON_MASTER },
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("https://tonapi.example.test/v2/blockchain/transactions/")) {
          // Even if raw out_msgs has 0xf8a7ea5, fallback is removed
          return new Response(
            JSON.stringify({
              out_msgs: [{ op_code: "0xf8a7ea5", destination: { address: recipientTonAddr } }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return origFetch(input as string, init);
      });

    try {
      const transfer1 = await createCryptoTransfer(tonSender!, {
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "12.500000",
        recipientUserId: tonRecipient!.id,
      });
      createdTransferIds.push(transfer1.transfer.id);
      createdSec = Math.floor(new Date(transfer1.transfer.createdAt).getTime() / 1000);

      // 1. Rejects in_progress: true
      mockMode = "in_progress";
      await expect(
        confirmCryptoTransfer(tonSender!, transfer1.transfer.id, { txHash: hexHash }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // 2. Rejects action status !== "ok"
      mockMode = "failed_action";
      await expect(
        confirmCryptoTransfer(tonSender!, transfer1.transfer.id, { txHash: hexHash }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // 3. Rejects when /v2/events has no matching JettonTransfer (never uses 0xf8a7ea5 out_msgs fallback)
      mockMode = "empty_actions_with_out_msgs";
      await expect(
        confirmCryptoTransfer(tonSender!, transfer1.transfer.id, { txHash: hexHash }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // 4. Rejects historical replay where txTimestamp < transfer.createdAt - 60_000
      mockMode = "stale_ts";
      await expect(
        confirmCryptoTransfer(tonSender!, transfer1.transfer.id, { txHash: hexHash }),
      ).rejects.toMatchObject({ statusCode: 400 });

      // 5. Confirms via base64url hash, canonicalizes to lowercase hex, and blocks uppercase hex replay
      mockMode = "ok";
      const okRes = await confirmCryptoTransfer(tonSender!, transfer1.transfer.id, {
        txHash: base64UrlHash,
      });
      expect(okRes.transfer.status).toBe("CONFIRMED");
      expect(okRes.transfer.txHash).toBe(hexHash);

      const transfer2 = await createCryptoTransfer(tonSender!, {
        rail: "TELEGRAM_WALLET_USDT",
        asset: "USDT",
        amount: "12.500000",
        recipientUserId: tonRecipient!.id,
      });
      createdTransferIds.push(transfer2.transfer.id);

      await expect(
        confirmCryptoTransfer(tonSender!, transfer2.transfer.id, {
          txHash: hexHash.toUpperCase(),
        }),
      ).rejects.toMatchObject({ statusCode: 409 });

      // 6. EVM_USDC_P2P requires linked user.walletAddress matching tx.from
      const evmTransfer = await createCryptoTransfer(tonSender!, {
        rail: "EVM_USDC_P2P",
        asset: "USDC",
        amount: "5.000000",
        recipientAddress: SEED_ACCOUNTS.alice.address,
      });
      createdTransferIds.push(evmTransfer.transfer.id);

      const evmTxHash = randomHex32();
      createdTxHashes.push(evmTxHash);
      const verifyEvtSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(
        mockDecodedEvent({
          blockNumber: 120,
          logIndex: 0,
          eventName: "Transfer",
          args: {
            from: SEED_ACCOUNTS.alice.address,
            to: SEED_ACCOUNTS.alice.address,
            value: 5_000_000n,
          },
        }),
      );
      try {
        await expect(
          confirmCryptoTransfer(tonSender!, evmTransfer.transfer.id, { txHash: evmTxHash }),
        ).rejects.toMatchObject({ statusCode: 400 });
      } finally {
        verifyEvtSpy.mockRestore();
      }

      // 7. /api/projects/:slug/donate rejects unauth null wallet hijack and mismatched donors
      const slug = `m25-donate-${randomUUID().slice(0, 8)}`;
      const createRes = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          slug,
          title: "M25 Donate Project",
          tagline: "Testing HIGH-09 donate wallet binding",
          description: "Testing donate route wallet binding",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "alice-dev",
          githubRepo: slug,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const proj = createRes.json().project as { id: string; onChainProjectId: string };
      createdProjectIds.push(proj.id);
      await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

      const donateTx = randomHex32();
      createdTxHashes.push(donateTx);
      const donateVerifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(
        mockDecodedEvent({
          blockNumber: 125,
          logIndex: 0,
          eventName: "Donated",
          args: {
            projectId: proj.onChainProjectId,
            donor: alice.user.walletAddress,
            netAmount: 10_000_000n,
          },
        }),
      );
      try {
        // Unauth with no donorWallet -> rejected (401)
        const unauthNullRes = await app.inject({
          method: "POST",
          url: `/api/projects/${slug}/donate`,
          payload: { paymentRail: "USDC_ONCHAIN", txHash: donateTx, amountUsdc: "10.000000" },
        });
        expect(unauthNullRes.statusCode).toBe(401);

        // Unauth with mismatched donorWallet -> rejected (403)
        const unauthWrongRes = await app.inject({
          method: "POST",
          url: `/api/projects/${slug}/donate`,
          payload: {
            paymentRail: "USDC_ONCHAIN",
            txHash: donateTx,
            amountUsdc: "10.000000",
            donorWallet: bob.user.walletAddress,
          },
        });
        expect(unauthWrongRes.statusCode).toBe(403);

        // Authenticated as Bob while tx donor is Alice -> rejected (403)
        const wrongUserRes = await app.inject({
          method: "POST",
          url: `/api/projects/${slug}/donate`,
          headers: { authorization: `Bearer ${bob.token}` },
          payload: { paymentRail: "USDC_ONCHAIN", txHash: donateTx, amountUsdc: "10.000000" },
        });
        expect(wrongUserRes.statusCode).toBe(403);

        // Unauth with matching donorWallet -> succeeds (201)
        const okDonateRes = await app.inject({
          method: "POST",
          url: `/api/projects/${slug}/donate`,
          payload: {
            paymentRail: "USDC_ONCHAIN",
            txHash: donateTx,
            amountUsdc: "10.000000",
            donorWallet: alice.user.walletAddress,
          },
        });
        expect(okDonateRes.statusCode).toBe(201);
        expect(okDonateRes.json().donation.donorWallet).toBe(
          alice.user.walletAddress.toLowerCase(),
        );
      } finally {
        donateVerifySpy.mockRestore();
      }
    } finally {
      fetchSpy.mockRestore();
      env.NODE_ENV = origNodeEnv;
      env.TON_API_URL = origTonApiUrl;
      env.INDEXER_CONFIRMATIONS = origConfirmations;
    }
  });

  it("HIGH-13 & HIGH-18: execution helpers throw on failure, timelocked split attachment schedules & executes via scheduler, BountyChallengeResolved + bounty finalization + visual backfill + in-process retry + pull refunds work", async () => {
    const alice = await loginAsSeedUser(SEED_ACCOUNTS.alice);
    const mod = await loginAsSeedUser(SEED_ACCOUNTS.moderator);
    const dummyHexId = `0x${"11".repeat(32)}` as Hex;

    // 1. Execution helpers do NOT swallow RPC/contract errors
    const readSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockRejectedValue(new Error("RPC down"));
    const lockerSpy = vi
      .spyOn(blockchainClient.lockerWalletClient, "writeContract")
      .mockRejectedValue(new Error("Locker tx failed"));
    const deployerSpy = vi
      .spyOn(blockchainClient.deployerWalletClient, "writeContract")
      .mockRejectedValue(new Error("Deployer tx failed"));

    await expect(
      blockchainClient.executeSlashListingBond({
        onChainProjectId: dummyHexId,
        recipient: SEED_ACCOUNTS.moderator.address as `0x${string}`,
      }),
    ).rejects.toThrow();
    await expect(
      blockchainClient.executeSlashCurationWithReceipt({
        onChainStakeId: dummyHexId,
        slashBps: 5000,
        recipient: SEED_ACCOUNTS.moderator.address as `0x${string}`,
      }),
    ).rejects.toThrow();
    await expect(
      blockchainClient.executeAttachUpstreamSplit({
        childId: dummyHexId,
        parentId: `0x${"22".repeat(32)}` as Hex,
        upstreamBps: 1500,
      }),
    ).rejects.toThrow();
    await expect(blockchainClient.executeSetCurationLock(dummyHexId, true)).rejects.toThrow();

    // Seed a BONDED project for executeSetListingBondLock error propagation check
    const bondedSlug = `m25-lock-${randomUUID().slice(0, 8)}`;
    const bondedRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: bondedSlug,
        title: "M25 Bonded Lock",
        tagline: "Testing lock error propagation",
        description: "Testing lock error propagation",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: bondedSlug,
      },
    });
    const bondedProj = bondedRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(bondedProj.id);
    await db
      .update(projects)
      .set({ listingBondStatus: "BONDED" })
      .where(eq(projects.id, bondedProj.id));

    await expect(
      blockchainClient.executeSetListingBondLock(bondedProj.onChainProjectId as Hex, true),
    ).rejects.toThrow();

    readSpy.mockRestore();
    lockerSpy.mockRestore();
    deployerSpy.mockRestore();

    // 2. RESOLVED_ATTACH_SPLIT with timelock schedules pendingSplitAttachments, then runScheduledSplitAttachmentsJob executes it
    const parentSlug = `m25-parent-${randomUUID().slice(0, 8)}`;
    const childSlug = `m25-child-${randomUUID().slice(0, 8)}`;
    const parentRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: parentSlug,
        title: "M25 Parent",
        tagline: "Parent project",
        description: "Parent project for split scheduling",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: parentSlug,
      },
    });
    const childRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: childSlug,
        title: "M25 Child",
        tagline: "Child project",
        description: "Child project for split scheduling",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "bob-dev",
        githubRepo: childSlug,
      },
    });
    const parentProj = parentRes.json().project as { id: string; onChainProjectId: string };
    const childProj = childRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(parentProj.id, childProj.id);

    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC" })
      .where(eq(projects.id, parentProj.id));
    await db
      .update(projects)
      .set({ discoveryStatus: "SUSPECTED_PARASITE", listingBondStatus: "BONDED" })
      .where(eq(projects.id, childProj.id));

    const [splitDispute] = await db
      .insert(disputes)
      .values({
        projectId: childProj.id,
        reporterId: alice.user.id,
        reason: "Missing upstream split",
        evidenceJson: {
          claimType: "UPSTREAM_SPLIT_OMISSION",
          matchedParentProjectId: parentProj.id,
        },
        status: "OPEN",
      })
      .returning();
    createdDisputeIds.push(splitDispute!.id);

    const schedTx = randomHex32();
    const execTx = randomHex32();
    createdTxHashes.push(schedTx, execTx);

    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: true, blockNumber: 250 });
    const attachSpy = vi
      .spyOn(blockchainClient, "executeAttachUpstreamSplitWithReceipt")
      .mockResolvedValue({
        txHash: schedTx,
        scheduled: true,
        executeAfter: new Date(Date.now() - 5000),
        blockNumber: 200,
        logIndex: 0,
      });
    const setBondLockSpy = vi
      .spyOn(blockchainClient, "executeSetListingBondLock")
      .mockResolvedValue(null);
    const setCurationLockSpy = vi
      .spyOn(blockchainClient, "executeSetCurationLock")
      .mockResolvedValue(null);

    const resolveSchedRes = await app.inject({
      method: "POST",
      url: `/api/disputes/${splitDispute!.id}/resolve`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {
        outcome: "RESOLVED_ATTACH_SPLIT",
        resolution: "Timelocked attach split scheduled",
        parentProjectSlug: parentSlug,
        upstreamBps: 1500,
      },
    });
    expect(resolveSchedRes.statusCode).toBe(200);
    expect(resolveSchedRes.json().scheduledAttachment?.status).toBe("SCHEDULED");
    expect(resolveSchedRes.json().dispute.status).toBe("UNDER_REVIEW");

    // Child project & forkEdges must remain pending until executed
    const [childBeforeExec] = await db.select().from(projects).where(eq(projects.id, childProj.id));
    expect(childBeforeExec!.discoveryStatus).toBe("SUSPECTED_PARASITE");
    const edgesBefore = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, childProj.id));
    expect(edgesBefore).toHaveLength(0);

    const [pendingRow] = await db
      .select()
      .from(pendingSplitAttachments)
      .where(eq(pendingSplitAttachments.disputeId, splitDispute!.id));
    expect(pendingRow).toBeTruthy();
    expect(pendingRow!.status).toBe("SCHEDULED");

    const execPendingSpy = vi
      .spyOn(blockchainClient, "executePendingUpstreamSplitOnChain")
      .mockResolvedValue({
        txHash: execTx,
        blockNumber: 251,
        logIndex: 0,
        parentId: parentProj.onChainProjectId as Hex,
        upstreamBps: 1500,
      });

    const executedCount = await runScheduledSplitAttachmentsJob();
    expect(executedCount).toBeGreaterThanOrEqual(1);

    const [childAfterExec] = await db.select().from(projects).where(eq(projects.id, childProj.id));
    expect(childAfterExec!.discoveryStatus).toBe("PUBLIC");
    const [edgeAfter] = await db
      .select()
      .from(forkEdges)
      .where(eq(forkEdges.childProjectId, childProj.id));
    expect(edgeAfter?.upstreamBps).toBe(1500);
    const [pendingAfter] = await db
      .select()
      .from(pendingSplitAttachments)
      .where(eq(pendingSplitAttachments.id, pendingRow!.id));
    expect(pendingAfter?.status).toBe("EXECUTED");
    const [disputeAfter] = await db
      .select()
      .from(disputes)
      .where(eq(disputes.id, splitDispute!.id));
    expect(disputeAfter?.status).toBe("RESOLVED_ATTACH_SPLIT");

    attachSpy.mockRestore();
    execPendingSpy.mockRestore();

    // 3. HIGH-18: RESOLVED_PARASITE slashes ACTIVE and UNBONDING stakes & reports withdrawableRefunds
    const parasiteSlug = `m25-parasite-${randomUUID().slice(0, 8)}`;
    const parasiteRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: parasiteSlug,
        title: "M25 Parasite",
        tagline: "Parasite copy test",
        description: "Testing HIGH-18 pull refund reporting",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: parasiteSlug,
      },
    });
    const parasiteProj = parasiteRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(parasiteProj.id);

    const [listRow1, listRow2] = await db
      .insert(curationLists)
      .values([
        {
          curatorId: alice.user.id,
          slug: `m25-list-a-${randomUUID().slice(0, 8)}`,
          title: "M25 Test List A",
          description: "Curated test list A",
        },
        {
          curatorId: alice.user.id,
          slug: `m25-list-b-${randomUUID().slice(0, 8)}`,
          title: "M25 Test List B",
          description: "Curated test list B",
        },
      ])
      .returning();
    createdListIds.push(listRow1!.id, listRow2!.id);

    const stakeId1 = randomHex32();
    const stakeId2 = randomHex32();
    await db.insert(curationEntries).values([
      {
        listId: listRow1!.id,
        projectId: parasiteProj.id,
        curatorId: alice.user.id,
        stakeAmountUsdc: "20.000000",
        status: "ACTIVE",
        onChainStakeId: stakeId1,
      },
      {
        listId: listRow2!.id,
        projectId: parasiteProj.id,
        curatorId: alice.user.id,
        stakeAmountUsdc: "10.000000",
        status: "UNBONDING",
        onChainStakeId: stakeId2,
      },
    ]);

    const [parasiteDispute] = await db
      .insert(disputes)
      .values({
        projectId: parasiteProj.id,
        reporterId: mod.user.id,
        reason: "Confirmed clone",
        evidenceJson: { claimType: "PARASITE_COPY" },
        status: "OPEN",
      })
      .returning();
    createdDisputeIds.push(parasiteDispute!.id);

    const slashReadySpy = vi
      .spyOn(blockchainClient, "ensureSlashTargetsReady")
      .mockResolvedValue({ ready: true });
    const slashCurationSpy = vi
      .spyOn(blockchainClient, "executeSlashCurationWithReceipt")
      .mockImplementation(async ({ onChainStakeId }) => ({
        txHash: `0x${onChainStakeId.slice(2, 10).repeat(8)}` as Hex,
        blockNumber: 300,
        logIndex: 0,
        curator: alice.user.walletAddress as `0x${string}`,
        slashAmount: 5_000_000n,
        refundAmount: 5_000_000n,
        withdrawableRefundTotal: 10_000_000n,
      }));

    const resolveParasiteRes = await app.inject({
      method: "POST",
      url: `/api/disputes/${parasiteDispute!.id}/resolve`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {
        outcome: "RESOLVED_PARASITE",
        resolution: "Slashed active and unbonding stakes",
      },
    });
    expect(resolveParasiteRes.statusCode).toBe(200);
    const parasiteBody = resolveParasiteRes.json() as {
      slashedCurationTxHashes: string[];
      slashedCurationRefunds: Array<{
        refundMode: string;
        withdrawableRefundTotalUsdc: string | null;
      }>;
    };
    expect(parasiteBody.slashedCurationTxHashes).toHaveLength(2);
    expect(parasiteBody.slashedCurationRefunds).toHaveLength(2);
    expect(parasiteBody.slashedCurationRefunds[0]?.refundMode).toBe("PULL_WITHDRAW_REFUND");
    expect(parasiteBody.slashedCurationRefunds[0]?.withdrawableRefundTotalUsdc).toBe("10.000000");

    slashReadySpy.mockRestore();
    slashCurationSpy.mockRestore();
    setBondLockSpy.mockRestore();
    setCurationLockSpy.mockRestore();

    // 4. BountyChallengeResolved indexer handler & runBountyFinalizationJob & in-process retry & visual backfill
    const onChainBountyId = `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}` as Hex;
    const [bounty] = await db
      .insert(bounties)
      .values({
        projectId: parentProj.id,
        creatorId: alice.user.id,
        title: "M25 Challenge & Finalize Bounty",
        description: "Testing BountyChallengeResolved and finalizeBountyClaim",
        githubIssueOwner: "alice-dev",
        githubIssueRepo: parentSlug,
        githubIssueNumber: 42,
        deadline: new Date(Date.now() + 86_400_000),
        totalEscrowedUsdc: "100.000000",
        status: "PENDING_SETTLEMENT",
        onChainBountyId,
        executableAt: null,
      })
      .returning();
    createdBountyIds.push(bounty!.id);

    const challengeTx = randomHex32();
    createdTxHashes.push(challengeTx);
    const encodedChallenge = encodeBountyChallengeResolvedLog({
      bountyId: onChainBountyId,
      claimRejected: true,
    });

    const cursorId = `forkplay-indexer-${env.CHAIN_ID}`;
    const [prevCursor] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, cursorId))
      .limit(1);

    await db
      .insert(onChainCursors)
      .values({
        id: cursorId,
        chainId: env.CHAIN_ID,
        lastProcessedBlock: 399,
        blockHash: null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 399, blockHash: null, updatedAt: new Date() },
      });

    const origConf = env.INDEXER_CONFIRMATIONS;
    env.INDEXER_CONFIRMATIONS = 0;
    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(410n);
    const getLogsSpy = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([
      {
        address: blockchainClient.contractAddresses.bountyEscrow,
        topics: encodedChallenge.topics as [`0x${string}`, ...`0x${string}`[]],
        data: encodedChallenge.data,
        blockNumber: 400n,
        transactionHash: challengeTx,
        logIndex: 0,
        transactionIndex: 0,
        blockHash: `0x${"88".repeat(32)}`,
        removed: false,
      } as unknown as Awaited<ReturnType<typeof blockchainClient.publicClient.getLogs>>[number],
    ]);
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"88".repeat(32)}` } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getBlock>
      >);

    await blockchainClient.pollChainEvents();

    const [bountyAfterChallenge] = await db
      .select()
      .from(bounties)
      .where(eq(bounties.id, bounty!.id));
    expect(bountyAfterChallenge?.status).toBe("OPEN");
    expect(bountyAfterChallenge?.executableAt).toBeNull();

    // Now test runBountyFinalizationJob for PENDING_SETTLEMENT bounty past executableAt
    const finalTx = randomHex32();
    createdTxHashes.push(finalTx);
    await db
      .update(bounties)
      .set({
        status: "PENDING_SETTLEMENT",
        executableAt: new Date(Date.now() - 10_000),
      })
      .where(eq(bounties.id, bounty!.id));

    const finalizeSpy = vi.spyOn(blockchainClient, "executeFinalizeBountyClaim").mockResolvedValue({
      alreadyClaimed: false,
      txHash: finalTx,
      blockNumber: 405,
      logIndex: 0,
    });

    const finalized = await runBountyFinalizationJob();
    expect(finalized).toBeGreaterThanOrEqual(1);
    const [bountyAfterFinal] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
    expect(bountyAfterFinal?.status).toBe("CLAIMED");
    expect(bountyAfterFinal?.payoutTxHash).toBe(finalTx);

    // 5. In-process retry queue when Redis is disabled + visual embedding backfill delegation
    const enqueued = await backgroundScheduler.enqueueBountyPayoutRetry({
      bountyId: bounty!.id,
      submissionId: randomUUID(),
      claimPayload: {
        bountyId: onChainBountyId,
        recipients: [SEED_ACCOUNTS.bob.address as `0x${string}`],
        bps: [10000],
        prNumber: 42,
        nonce: "1",
        sigExpiry: String(Math.floor(Date.now() / 1000) + 3600),
        signature: `0x${"aa".repeat(65)}` as Hex,
      },
    });
    expect(enqueued).toBe(true);
    expect(backgroundScheduler.getInProcessRetryQueueSize()).toBeGreaterThanOrEqual(1);
    await backgroundScheduler.processInProcessBountyRetries(Date.now() + 10_000);
    expect(backgroundScheduler.getInProcessRetryQueueSize()).toBe(0);

    const visualSpy = vi
      .spyOn(visualSearch, "runVisualEmbeddingBackfillBatch")
      .mockResolvedValue({ processed: 0, indexed: 0, failed: 0 });
    await runVisualEmbeddingBackfillJob();
    expect(visualSpy).toHaveBeenCalledWith(50);

    // Restore cursor & spies
    env.INDEXER_CONFIRMATIONS = origConf;
    if (prevCursor) {
      await db
        .update(onChainCursors)
        .set({
          lastProcessedBlock: prevCursor.lastProcessedBlock,
          blockHash: prevCursor.blockHash,
          updatedAt: new Date(),
        })
        .where(eq(onChainCursors.id, cursorId));
    } else {
      await db.delete(onChainCursors).where(eq(onChainCursors.id, cursorId));
    }
    visualSpy.mockRestore();
    finalizeSpy.mockRestore();
    getLogsSpy.mockRestore();
    getBlockSpy.mockRestore();
    blockNumSpy.mockRestore();
    rpcSpy.mockRestore();
  });

  it("HIGH-14 & HIGH-15: PATCH enforces upstream split floor & FROZEN/BANNED block, and /bond-confirm /publish /bond-release enforce live bond state and dedup conflict rules", async () => {
    const alice = await loginAsSeedUser(SEED_ACCOUNTS.alice);
    const parentSlug = `m25-h14-parent-${randomUUID().slice(0, 8)}`;
    const childSlug = `m25-h14-child-${randomUUID().slice(0, 8)}`;

    const parentRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: parentSlug,
        title: "M25 H14 Parent",
        tagline: "Parent floor",
        description: "Testing upstream split floor",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: parentSlug,
        defaultMinUpstreamBps: 1000,
      },
    });
    const childRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: childSlug,
        title: "M25 H14 Child",
        tagline: "Child floor",
        description: "Testing upstream split floor on child",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: childSlug,
        defaultMinUpstreamBps: 1500,
      },
    });
    const parentProj = parentRes.json().project as { id: string; onChainProjectId: string };
    const childProj = childRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(parentProj.id, childProj.id);

    await db.insert(forkEdges).values({
      parentProjectId: parentProj.id,
      childProjectId: childProj.id,
      forkType: "FORK",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 1500,
    });

    // Lowering defaultMinUpstreamBps below current 1500 -> 400 VALIDATION_ERROR
    const lowerRes = await app.inject({
      method: "PATCH",
      url: `/api/projects/${childSlug}`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { defaultMinUpstreamBps: 1200 },
    });
    expect(lowerRes.statusCode).toBe(400);

    // Increasing defaultMinUpstreamBps to 2000 -> 200 OK
    const raiseRes = await app.inject({
      method: "PATCH",
      url: `/api/projects/${childSlug}`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { defaultMinUpstreamBps: 2000 },
    });
    expect(raiseRes.statusCode).toBe(200);

    // Editing FROZEN project -> 403 FORBIDDEN
    await db
      .update(projects)
      .set({ discoveryStatus: "FROZEN" })
      .where(eq(projects.id, childProj.id));
    const frozenPatch = await app.inject({
      method: "PATCH",
      url: `/api/projects/${childSlug}`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { title: "Should Be Blocked" },
    });
    expect(frozenPatch.statusCode).toBe(403);

    // HIGH-15: /bond-confirm and /bond-release live on-chain verification & dedup conflict enforcement
    const bondTx1 = randomHex32();
    const bondTx2 = randomHex32();
    const releaseTx = randomHex32();
    createdTxHashes.push(bondTx1, bondTx2, releaseTx);

    const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(
      mockDecodedEvent({
        blockNumber: 500,
        logIndex: 0,
        eventName: "ListingBondPosted",
        args: {
          projectId: parentProj.onChainProjectId,
          amount: 25_000_000n,
        },
      }),
    );
    const bondReadSpy = vi.spyOn(blockchainClient, "readOnChainListingBond").mockResolvedValue({
      depositor: alice.user.walletAddress as `0x${string}`,
      amount: 25_000_000n,
      postedAt: 1_700_000_000n,
      active: false,
      locked: false,
      slashed: false,
    });

    try {
      // Live on-chain bond inactive -> 409 CONFLICT
      const inactiveBondRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/bond-confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: bondTx1 },
      });
      expect(inactiveBondRes.statusCode).toBe(409);

      // Live on-chain bond active -> 200 OK & project becomes BONDED
      bondReadSpy.mockResolvedValue({
        depositor: alice.user.walletAddress as `0x${string}`,
        amount: 25_000_000n,
        postedAt: 1_700_000_000n,
        active: true,
        locked: false,
        slashed: false,
      });
      const validBondRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/bond-confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: bondTx2 },
      });
      expect(validBondRes.statusCode).toBe(200);
      expect(validBondRes.json().project.listingBondStatus).toBe("BONDED");

      // Replaying bondTx2 on a different PENDING_BOND project (dedup.inserted === false while target is NOT BONDED) -> 409 CONFLICT
      const replaySlug = `m25-h15-replay-${randomUUID().slice(0, 8)}`;
      const replayCreate = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          slug: replaySlug,
          title: "M25 Replay Bond",
          tagline: "Replay protection",
          description: "Testing bond replay protection",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "alice-dev",
          githubRepo: replaySlug,
        },
      });
      const replayProj = replayCreate.json().project as { id: string; onChainProjectId: string };
      createdProjectIds.push(replayProj.id);
      verifySpy.mockResolvedValue(
        mockDecodedEvent({
          blockNumber: 500,
          logIndex: 0,
          eventName: "ListingBondPosted",
          args: {
            projectId: replayProj.onChainProjectId,
            amount: 25_000_000n,
          },
        }),
      );
      const replayBondRes = await app.inject({
        method: "POST",
        url: `/api/projects/${replaySlug}/bond-confirm`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: bondTx2 },
      });
      expect(replayBondRes.statusCode).toBe(409);

      // /bond-release rejects when live bond is still active -> 409 CONFLICT
      verifySpy.mockResolvedValue(
        mockDecodedEvent({
          blockNumber: 505,
          logIndex: 0,
          eventName: "ListingBondReleased",
          args: { projectId: parentProj.onChainProjectId },
        }),
      );
      const activeReleaseRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/bond-release`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: releaseTx },
      });
      expect(activeReleaseRes.statusCode).toBe(409);
    } finally {
      verifySpy.mockRestore();
      bondReadSpy.mockRestore();
    }
  });

  it("HIGH-16: enforces INDEXER_CONFIRMATIONS (409 CHAIN_TX_PENDING), persists append-only subscriptionPayments, and rolls back reorged blocks in pollChainEvents", async () => {
    const alice = await loginAsSeedUser(SEED_ACCOUNTS.alice);
    const bob = await loginAsSeedUser(SEED_ACCOUNTS.bob);

    // 1. INDEXER_CONFIRMATIONS check in verifyTxEvent & verifyTxAnyEvent
    const origConf = env.INDEXER_CONFIRMATIONS;
    env.INDEXER_CONFIRMATIONS = 3;
    const pendingTx = randomHex32();
    const subTx = randomHex32();
    createdTxHashes.push(pendingTx, subTx);

    const slug = `m25-h16-${randomUUID().slice(0, 8)}`;
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "M25 Reorg & Confirmations",
        tagline: "Testing confirmations & subscriptionPayments",
        description: "Testing HIGH-16 confirmations and reorg rollback",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: slug,
      },
    });
    const proj = projRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, proj.id));

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Supporter",
        description: "15 USDC / 30 days",
        priceUsdc: "15.000000",
        billingPeriodDays: 30,
        sortOrder: 0,
        isActive: true,
      },
    });
    const tierId = tierRes.json().tier.id as string;

    const subTopicData = encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "uint64" },
        { type: "address" },
        { type: "uint16" },
        { type: "uint256" },
      ],
      [
        15_000_000n,
        BigInt(Math.floor(Date.now() / 1000) + 2592000),
        bob.user.walletAddress as `0x${string}`,
        0,
        0n,
      ],
    );
    const subTopics = encodeEventTopics({
      abi: patronageVaultAbi,
      eventName: "Subscribed",
      args: {
        projectId: proj.onChainProjectId as Hex,
        subscriber: bob.user.walletAddress as `0x${string}`,
        tierId: 1n,
      },
    });

    const receiptSpy = vi
      .spyOn(blockchainClient.publicClient, "getTransactionReceipt")
      .mockResolvedValue({
        status: "success",
        blockNumber: 100n,
        from: bob.user.walletAddress as `0x${string}`,
        logs: [
          {
            address: blockchainClient.contractAddresses.patronageVault,
            topics: subTopics as [`0x${string}`, ...`0x${string}`[]],
            data: subTopicData,
            logIndex: 0,
          },
        ],
      } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getTransactionReceipt>
      >);

    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(101n);

    await expect(
      blockchainClient.verifyTxEvent({
        txHash: pendingTx,
        contractAddress: blockchainClient.contractAddresses.patronageVault,
        abi: patronageVaultAbi,
        expectedEventName: "Subscribed",
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "CHAIN_TX_PENDING" });

    await expect(
      blockchainClient.verifyTxAnyEvent({
        txHash: pendingTx,
        contractAddress: blockchainClient.contractAddresses.patronageVault,
        abi: patronageVaultAbi,
        expectedEventNames: ["Subscribed"],
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: "CHAIN_TX_PENDING" });

    receiptSpy.mockRestore();
    blockNumSpy.mockRestore();
    env.INDEXER_CONFIRMATIONS = origConf;

    // 2. /subscribe inserts into append-only subscriptionPayments & pollChainEvents rolls back on reorg
    const verifySubSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(
      mockDecodedEvent({
        blockNumber: 600,
        logIndex: 0,
        eventName: "Subscribed",
        args: {
          projectId: proj.onChainProjectId,
          subscriber: bob.user.walletAddress,
          amount: 15_000_000n,
          newExpiry: BigInt(Math.floor(Date.now() / 1000) + 2592000),
        },
      }),
    );
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"e1".repeat(32)}` } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getBlock>
      >);

    const subRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { paymentRail: "USDC_ONCHAIN", tierId, txHash: subTx },
    });
    expect(subRes.statusCode).toBe(201);
    verifySubSpy.mockRestore();

    const payRows = await db
      .select()
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.txHash, subTx));
    expect(payRows).toHaveLength(1);
    expect(payRows[0]?.amountUsdc).toBe("15.000000");

    // Simulate reorg at block 600: stored cursor hash 0xe1... != live block 600 hash 0xe2...
    const cursorId = `forkplay-indexer-${env.CHAIN_ID}`;
    const [prevCursor] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, cursorId))
      .limit(1);

    await db
      .insert(onChainCursors)
      .values({
        id: cursorId,
        chainId: env.CHAIN_ID,
        lastProcessedBlock: 600,
        blockHash: `0x${"e1".repeat(32)}`,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 600, blockHash: `0x${"e1".repeat(32)}`, updatedAt: new Date() },
      });

    env.INDEXER_CONFIRMATIONS = 0;
    const pollBlockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(610n);
    const logsSpy = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([]);
    getBlockSpy.mockResolvedValue({ hash: `0x${"e2".repeat(32)}` } as unknown as Awaited<
      ReturnType<typeof blockchainClient.publicClient.getBlock>
    >);

    await blockchainClient.pollChainEvents();

    const payAfterReorg = await db
      .select()
      .from(subscriptionPayments)
      .where(eq(subscriptionPayments.txHash, subTx));
    expect(payAfterReorg).toHaveLength(0);

    const subAfterReorg = await db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.projectId, proj.id));
    expect(subAfterReorg).toHaveLength(0);

    const ledgerAfterReorg = await db
      .select()
      .from(splitLedgerEntries)
      .where(eq(splitLedgerEntries.txHash, subTx));
    expect(ledgerAfterReorg).toHaveLength(0);

    const [projAfterReorg] = await db.select().from(projects).where(eq(projects.id, proj.id));
    expect(projAfterReorg?.totalRaisedUsdc).toBe("0.000000");

    env.INDEXER_CONFIRMATIONS = origConf;
    if (prevCursor) {
      await db
        .update(onChainCursors)
        .set({
          lastProcessedBlock: prevCursor.lastProcessedBlock,
          blockHash: prevCursor.blockHash,
          updatedAt: new Date(),
        })
        .where(eq(onChainCursors.id, cursorId));
    } else {
      await db.delete(onChainCursors).where(eq(onChainCursors.id, cursorId));
    }
    logsSpy.mockRestore();
    pollBlockNumSpy.mockRestore();
    getBlockSpy.mockRestore();
  });

  it("HIGH-17: PUT /api/creators/me requires EIP-191 payoutSignature for differing payoutAddress and getCreatorAnalytics ignores unverified payoutAddress & enforces project creatorId ownership on non-PUBLIC projects", async () => {
    const alice = await loginAsSeedUser(SEED_ACCOUNTS.alice);
    const h17Handle = `m25-h17-${randomUUID().slice(0, 8)}`;
    const h17Wallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const [h17User] = await db
      .insert(users)
      .values({
        githubId: String(995000 + Math.floor(Math.random() * 100_000)),
        githubLogin: h17Handle,
        displayName: "H17 Test Creator",
        walletAddress: h17Wallet,
      })
      .returning();
    createdUserIds.push(h17User!.id);
    const bob = await loginAsSeedUser({ handle: h17Handle, address: h17Wallet });

    const payoutPrivKey = generatePrivateKey();
    const payoutAccount = privateKeyToAccount(payoutPrivKey);
    const wrongAccount = privateKeyToAccount(generatePrivateKey());

    // 1. Rejects differing payoutAddress without payoutSignature
    const noSigRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        bio: "Bob bio",
        payoutAddress: payoutAccount.address,
      },
    });
    expect(noSigRes.statusCode).toBe(400);

    // 2. Rejects signature from wrong signer
    const msg = buildCreatorPayoutSigningMessage(bob.user.id, payoutAccount.address);
    const wrongSig = await wrongAccount.signMessage({ message: msg });
    const wrongSigRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        bio: "Bob bio",
        payoutAddress: payoutAccount.address,
        payoutSignature: wrongSig,
      },
    });
    expect(wrongSigRes.statusCode).toBe(403);

    // 3. Accepts valid EIP-191 payoutSignature proving ownership of payoutAddress
    const validSig = await payoutAccount.signMessage({ message: msg });
    const validRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        bio: "Bob verified bio",
        payoutAddress: payoutAccount.address,
        payoutSignature: validSig,
      },
    });
    expect(validRes.statusCode).toBe(200);
    expect(validRes.json().profile.payoutAddress).toBe(payoutAccount.address.toLowerCase());

    // 4. getCreatorAnalytics must NOT include splitLedgerEntries belonging to Alice even if recipientAddress matches Bob's payoutAddress,
    //    and non-PUBLIC descendant projects created by someone else are hidden from Bob
    const aliceSlug = `m25-h17-alice-${randomUUID().slice(0, 8)}`;
    const bobPubSlug = `m25-h17-bob-${randomUUID().slice(0, 8)}`;
    const aliceProjRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: aliceSlug,
        title: "Alice Private Descendant",
        tagline: "Non-public",
        description: "Non-public project by Alice",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "alice-dev",
        githubRepo: aliceSlug,
      },
    });
    const bobProjRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: bobPubSlug,
        title: "Bob Public Root",
        tagline: "Public root",
        description: "Public root owned by Bob",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "bob-dev",
        githubRepo: bobPubSlug,
      },
    });
    const aliceProj = aliceProjRes.json().project as { id: string };
    const bobProj = bobProjRes.json().project as { id: string };
    createdProjectIds.push(aliceProj.id, bobProj.id);

    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, bobProj.id));
    await db
      .update(projects)
      .set({ discoveryStatus: "PENDING_BOND" })
      .where(eq(projects.id, aliceProj.id));

    await db.insert(forkEdges).values({
      parentProjectId: bobProj.id,
      childProjectId: aliceProj.id,
      forkType: "FORK",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 1000,
    });

    const beforeBob = await getCreatorAnalytics({
      handleOrId: bob.user.id,
      window: "all",
      caller: { id: bob.user.id, isModerator: false },
    });

    const ledgerTx = randomHex32();
    createdTxHashes.push(ledgerTx);
    await db.insert(splitLedgerEntries).values([
      {
        projectId: aliceProj.id,
        paymentType: "DONATION" as const,
        paymentId: randomUUID(),
        txHash: ledgerTx,
        paymentRail: "USDC_ONCHAIN" as const,
        recipientUserId: alice.user.id,
        recipientAddress: payoutAccount.address.toLowerCase(),
        role: "CREATOR" as const,
        amountUsdc: "90.000000",
      },
      {
        projectId: aliceProj.id,
        paymentType: "DONATION" as const,
        paymentId: randomUUID(),
        txHash: ledgerTx,
        paymentRail: "USDC_ONCHAIN" as const,
        recipientUserId: bob.user.id,
        recipientAddress: payoutAccount.address.toLowerCase(),
        role: "UPSTREAM" as const,
        amountUsdc: "10.000000",
      },
    ]);

    const bobAnalytics = await getCreatorAnalytics({
      handleOrId: bob.user.id,
      window: "all",
      caller: { id: bob.user.id, isModerator: false },
    });
    expect(bobAnalytics.summary.directCreatorUsdc).toBe(beforeBob.summary.directCreatorUsdc);
    expect(bobAnalytics.summary.forkUpstreamUsdc).toBe(beforeBob.summary.forkUpstreamUsdc);
    expect(bobAnalytics.forkInflows.some((f) => f.projectId === aliceProj.id)).toBe(false);
  });

  it("resets stale on_chain_cursors when local Anvil (CHAIN_ID=31337) restarts at a lower block", async () => {
    const origChainId = env.CHAIN_ID;
    const origConf = env.INDEXER_CONFIRMATIONS;
    const origStartBlock = env.INDEXER_START_BLOCK;
    env.CHAIN_ID = 31337;
    env.INDEXER_CONFIRMATIONS = 0;
    env.INDEXER_START_BLOCK = 0;

    const cursorId = `forkplay-indexer-${env.CHAIN_ID}`;
    const [prevCursor] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, cursorId))
      .limit(1);

    await db
      .insert(onChainCursors)
      .values({
        id: cursorId,
        chainId: 31337,
        lastProcessedBlock: 500,
        blockHash: `0x${"aa".repeat(32)}`,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: {
          lastProcessedBlock: 500,
          blockHash: `0x${"aa".repeat(32)}`,
          updatedAt: new Date(),
        },
      });

    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(5n);
    const getLogsSpy = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([]);
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"bb".repeat(32)}` } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getBlock>
      >);

    try {
      const res = await blockchainClient.pollChainEvents();
      expect(res.latestBlock).toBe(5);
      expect(getLogsSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          fromBlock: 0n,
          toBlock: 5n,
        }),
      );

      const [updatedCursor] = await db
        .select()
        .from(onChainCursors)
        .where(eq(onChainCursors.id, cursorId))
        .limit(1);
      expect(updatedCursor?.lastProcessedBlock).toBe(5);
      expect(updatedCursor?.blockHash).toBe(`0x${"bb".repeat(32)}`);
    } finally {
      getLogsSpy.mockRestore();
      getBlockSpy.mockRestore();
      blockNumSpy.mockRestore();
      env.CHAIN_ID = origChainId;
      env.INDEXER_CONFIRMATIONS = origConf;
      env.INDEXER_START_BLOCK = origStartBlock;
      if (prevCursor) {
        await db
          .update(onChainCursors)
          .set({
            lastProcessedBlock: prevCursor.lastProcessedBlock,
            blockHash: prevCursor.blockHash,
            updatedAt: new Date(),
          })
          .where(eq(onChainCursors.id, cursorId));
      } else {
        await db.delete(onChainCursors).where(eq(onChainCursors.id, cursorId));
      }
    }
  });
});
