import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  bountyEscrowAbi,
  computeOnChainBountyId,
  computeOnChainProjectId,
  computeOnChainStakeIdV2,
  computeRecipientsHash,
  patronageVaultAbi,
  revenueSplitDagAbi,
  ZERO_ADDRESS,
} from "@forkplay/shared";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  bounties,
  bountyContributions,
  closeDb,
  creatorProfiles,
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
  projectVouches,
  provenanceReports,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";
import { getProjectPayoutAddress } from "../src/routes/helpers.js";
import * as blockchainClient from "../src/services/blockchain/client.js";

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

describe("Round 4 Chain, Provenance & Splits Regression Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdBountyIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdDisputeIds: string[] = [];
  const createdListIds: string[] = [];
  const createdTxHashes: string[] = [];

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
      await db
        .delete(provenanceReports)
        .where(inArray(provenanceReports.matchedProjectId, createdProjectIds));
      await db.delete(projectVouches).where(inArray(projectVouches.projectId, createdProjectIds));
      await db.delete(curationEntries).where(inArray(curationEntries.projectId, createdProjectIds));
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
        .delete(bountyContributions)
        .where(inArray(bountyContributions.bountyId, createdBountyIds));
      await db.delete(bounties).where(inArray(bounties.id, createdBountyIds));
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

  async function createProject(
    token: string,
    opts?: {
      status?: "DRAFT" | "PENDING_BOND" | "PUBLIC" | "SUSPECTED_PARASITE" | "FROZEN";
      bondStatus?: "NONE" | "BONDED" | "VOUCHED" | "RELEASED" | "SLASHED";
      minUpstreamBps?: number;
    },
  ) {
    const slug = `r4-cp-${randomUUID().slice(0, 8)}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        slug,
        title: `R4 Project ${slug}`,
        description: "Round 4 chain and provenance regression test project.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
        defaultMinUpstreamBps: opts?.minUpstreamBps ?? 1000,
      },
    });
    expect(res.statusCode).toBe(201);
    const proj = res.json().project as {
      id: string;
      slug: string;
      onChainProjectId: string;
      creatorId: string;
    };
    createdProjectIds.push(proj.id);

    if (opts?.status || opts?.bondStatus) {
      await db
        .update(projects)
        .set({
          ...(opts.status ? { discoveryStatus: opts.status } : {}),
          ...(opts.bondStatus ? { listingBondStatus: opts.bondStatus } : {}),
        })
        .where(eq(projects.id, proj.id));
    }
    return proj;
  }

  it("R4-SEC-HIGH-01: RESOLVED_PARASITE routes slashed bond and stakes strictly to PROTOCOL_TREASURY_ADDRESS (never victim payout) and fails closed in prod without treasury", async () => {
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);
    const mod = await loginAs(SEED_ACCOUNTS.moderator.handle);

    const victimHandle = `r4-victim-${randomUUID().slice(0, 8)}`;
    const victimWallet = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const victimDistinctPayout = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
    const [victimUser] = await db
      .insert(users)
      .values({
        githubId: String(997000 + Math.floor(Math.random() * 100_000)),
        githubLogin: victimHandle,
        displayName: "R4 Victim Creator",
        walletAddress: victimWallet,
      })
      .returning();
    createdUserIds.push(victimUser!.id);
    await db.insert(creatorProfiles).values({
      userId: victimUser!.id,
      bio: "Victim creator",
      payoutAddress: victimDistinctPayout,
    });
    const victim = await loginAs(victimHandle);

    const victimProj = await createProject(victim.token, {
      status: "PUBLIC",
      bondStatus: "BONDED",
    });
    const parasiteProj = await createProject(bob.token, {
      status: "SUSPECTED_PARASITE",
      bondStatus: "BONDED",
    });

    const [report] = await db
      .insert(provenanceReports)
      .values({
        candidateProjectId: parasiteProj.id,
        matchedProjectId: victimProj.id,
        jaccardScore: 0.91,
        simhashDistance: 2,
        matchedFileCount: 12,
        verdict: "SUSPECTED_PARASITE",
      })
      .returning();

    const [listRow] = await db
      .insert(curationLists)
      .values({
        curatorId: bob.user.id,
        slug: `r4-h01-list-${randomUUID().slice(0, 8)}`,
        title: "R4 H01 List",
        description: "Test list",
      })
      .returning();
    createdListIds.push(listRow!.id);

    const stakeId = randomHex32();
    await db.insert(curationEntries).values({
      listId: listRow!.id,
      projectId: parasiteProj.id,
      curatorId: bob.user.id,
      stakeAmountUsdc: "25.000000",
      status: "ACTIVE",
      onChainStakeId: stakeId,
    });

    const [dispute] = await db
      .insert(disputes)
      .values({
        projectId: parasiteProj.id,
        provenanceReportId: report!.id,
        reporterId: victim.user.id,
        reason: "Exact clone of victim project",
        evidenceJson: { claimType: "PARASITE_COPY" },
        status: "OPEN",
      })
      .returning();
    createdDisputeIds.push(dispute!.id);

    const treasuryAddr = privateKeyToAccount(generatePrivateKey()).address;
    const origTreasury = env.PROTOCOL_TREASURY_ADDRESS;
    const origNodeEnv = env.NODE_ENV;

    // 1. In production without treasury -> 501 NOT_CONFIGURED
    env.NODE_ENV = "production";
    env.PROTOCOL_TREASURY_ADDRESS = "";
    try {
      const noTreasuryRes = await app.inject({
        method: "POST",
        url: `/api/disputes/${dispute!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "RESOLVED_PARASITE", resolution: "Prod check" },
      });
      expect(noTreasuryRes.statusCode).toBe(501);
    } finally {
      env.NODE_ENV = origNodeEnv;
      env.PROTOCOL_TREASURY_ADDRESS = origTreasury;
    }

    // 2. With treasury set -> routes both listing bond and curation stake slashes strictly to treasuryAddr
    env.PROTOCOL_TREASURY_ADDRESS = treasuryAddr;
    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: false, error: "offline" });
    const slashBondSpy = vi
      .spyOn(blockchainClient, "executeSlashListingBond")
      .mockResolvedValue(randomHex32());
    const slashCurationSpy = vi
      .spyOn(blockchainClient, "executeSlashCurationWithReceipt")
      .mockResolvedValue({
        txHash: randomHex32(),
        curator: bob.user.walletAddress as `0x${string}`,
        slashAmount: 12_500_000n,
        refundAmount: 12_500_000n,
        withdrawableRefundTotal: 12_500_000n,
      });

    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/disputes/${dispute!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: {
          outcome: "RESOLVED_PARASITE",
          resolution: "Confirmed clone; slash to protocol treasury",
        },
      });
      expect(res.statusCode).toBe(200);

      expect(slashBondSpy).toHaveBeenCalledTimes(1);
      expect(slashBondSpy.mock.calls[0]?.[0]?.recipient.toLowerCase()).toBe(
        treasuryAddr.toLowerCase(),
      );
      expect(slashBondSpy.mock.calls[0]?.[0]?.recipient.toLowerCase()).not.toBe(
        victimDistinctPayout,
      );

      expect(slashCurationSpy).toHaveBeenCalledTimes(1);
      expect(slashCurationSpy.mock.calls[0]?.[0]?.recipient.toLowerCase()).toBe(
        treasuryAddr.toLowerCase(),
      );
      expect(slashCurationSpy.mock.calls[0]?.[0]?.recipient.toLowerCase()).not.toBe(
        victimDistinctPayout,
      );
    } finally {
      env.PROTOCOL_TREASURY_ADDRESS = origTreasury;
      rpcSpy.mockRestore();
      slashBondSpy.mockRestore();
      slashCurationSpy.mockRestore();
    }
  });

  it("R4-SEC-HIGH-02: BountyClaimChallenged preserves executableAt, BountyChallengeResolved(false) before executableAt keeps PENDING_SETTLEMENT, and BountyClaimed marks CLAIMED", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const proj = await createProject(alice.token, { status: "PUBLIC", bondStatus: "BONDED" });
    const issueNum = 700 + Math.floor(Math.random() * 10000);
    const onChainBountyId = computeOnChainBountyId("nora-reef", proj.slug, issueNum);
    const initialExecAt = new Date(Date.now() + 3600_000);

    const [bounty] = await db
      .insert(bounties)
      .values({
        projectId: proj.id,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: proj.slug,
        githubIssueNumber: issueNum,
        title: "R4 Challenge Grace Window Bounty",
        description: "Verify challenge & upheld resolution preserves PENDING_SETTLEMENT",
        deadline: new Date(Date.now() + 7 * 86_400_000),
        status: "PENDING_SETTLEMENT",
        totalEscrowedUsdc: "50.000000",
        onChainBountyId,
        executableAt: initialExecAt,
      })
      .returning();
    createdBountyIds.push(bounty!.id);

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
        lastProcessedBlock: 999,
        blockHash: null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 999, blockHash: null, updatedAt: new Date() },
      });

    const origConf = env.INDEXER_CONFIRMATIONS;
    env.INDEXER_CONFIRMATIONS = 0;

    const challengedTx = randomHex32();
    const resolvedTx = randomHex32();
    const claimedTx = randomHex32();
    createdTxHashes.push(challengedTx, resolvedTx, claimedTx);

    const challengedTopics = encodeEventTopics({
      abi: bountyEscrowAbi,
      eventName: "BountyClaimChallenged",
      args: {
        bountyId: onChainBountyId,
        challenger: SEED_ACCOUNTS.bob.address as `0x${string}`,
      },
    });
    const resolvedTopics = encodeEventTopics({
      abi: bountyEscrowAbi,
      eventName: "BountyChallengeResolved",
      args: { bountyId: onChainBountyId },
    });
    const resolvedData = encodeAbiParameters([{ type: "bool" }], [false]);
    const claimedTopics = encodeEventTopics({
      abi: bountyEscrowAbi,
      eventName: "BountyClaimed",
      args: { bountyId: onChainBountyId, prNumber: 12n },
    });
    const claimedData = encodeAbiParameters(
      [{ type: "uint256" }, { type: "address[]" }, { type: "uint16[]" }],
      [50_000_000n, [SEED_ACCOUNTS.bob.address as `0x${string}`], [10_000]],
    );

    let step: "challenged" | "resolved_pending" | "claimed" = "challenged";
    const futureExecSec = BigInt(Math.floor(initialExecAt.getTime() / 1000));

    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockImplementation(async () =>
        step === "challenged" ? 1001n : step === "resolved_pending" ? 1002n : 1003n,
      );
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"44".repeat(32)}` } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getBlock>
      >);
    const readContractSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockImplementation(async (args) => {
        if (args.functionName === "bounties") {
          // statusEnum = 1 (PendingSettlement) during resolved_pending
          return [50_000_000n, futureExecSec + 86400n, alice.user.walletAddress, 1, true, 1n];
        }
        if (args.functionName === "getPendingClaim") {
          return [[SEED_ACCOUNTS.bob.address], [10000], 12n, futureExecSec, false];
        }
        return undefined as never;
      });
    const getLogsSpy = vi
      .spyOn(blockchainClient.publicClient, "getLogs")
      .mockImplementation(async () => {
        if (step === "challenged") {
          return [
            {
              address: blockchainClient.contractAddresses.bountyEscrow,
              topics: challengedTopics as [`0x${string}`, ...`0x${string}`[]],
              data: "0x",
              blockNumber: 1000n,
              transactionHash: challengedTx,
              logIndex: 0,
              transactionIndex: 0,
              blockHash: `0x${"44".repeat(32)}`,
              removed: false,
            },
          ] as unknown as Awaited<ReturnType<typeof blockchainClient.publicClient.getLogs>>;
        }
        if (step === "resolved_pending") {
          return [
            {
              address: blockchainClient.contractAddresses.bountyEscrow,
              topics: resolvedTopics as [`0x${string}`, ...`0x${string}`[]],
              data: resolvedData,
              blockNumber: 1002n,
              transactionHash: resolvedTx,
              logIndex: 0,
              transactionIndex: 0,
              blockHash: `0x${"44".repeat(32)}`,
              removed: false,
            },
          ] as unknown as Awaited<ReturnType<typeof blockchainClient.publicClient.getLogs>>;
        }
        return [
          {
            address: blockchainClient.contractAddresses.bountyEscrow,
            topics: claimedTopics as [`0x${string}`, ...`0x${string}`[]],
            data: claimedData,
            blockNumber: 1003n,
            transactionHash: claimedTx,
            logIndex: 0,
            transactionIndex: 0,
            blockHash: `0x${"44".repeat(32)}`,
            removed: false,
          },
        ] as unknown as Awaited<ReturnType<typeof blockchainClient.publicClient.getLogs>>;
      });

    try {
      // Step 1: BountyClaimChallenged must NOT null executableAt
      step = "challenged";
      await blockchainClient.pollChainEvents();
      const [afterChallenged] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
      expect(afterChallenged?.status).toBe("PENDING_SETTLEMENT");
      expect(afterChallenged?.executableAt).not.toBeNull();
      expect(Math.floor(afterChallenged!.executableAt!.getTime() / 1000)).toBe(
        Number(futureExecSec),
      );

      // Step 2: BountyChallengeResolved(..., false) before executableAt keeps PENDING_SETTLEMENT & executableAt
      step = "resolved_pending";
      await blockchainClient.pollChainEvents();
      const [afterResolved] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
      expect(afterResolved?.status).toBe("PENDING_SETTLEMENT");
      expect(afterResolved?.executableAt).not.toBeNull();
      expect(Math.floor(afterResolved!.executableAt!.getTime() / 1000)).toBe(Number(futureExecSec));

      // Step 3: BountyClaimed marks CLAIMED and sets payoutTxHash
      step = "claimed";
      await blockchainClient.pollChainEvents();
      const [afterClaimed] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
      expect(afterClaimed?.status).toBe("CLAIMED");
      expect(afterClaimed?.payoutTxHash).toBe(claimedTx.toLowerCase());
    } finally {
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
      getLogsSpy.mockRestore();
      readContractSpy.mockRestore();
      getBlockSpy.mockRestore();
      blockNumSpy.mockRestore();
    }
  });

  it("R4-SEC-MED-01: RESOLVED_PARASITE pre-checks SLASH_LOCK_DELAY across bond + stakes without partial slashes, and /bond-release rejects missing txHash (403 creator / 400 mod)", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);
    const mod = await loginAs(SEED_ACCOUNTS.moderator.handle);

    const proj = await createProject(alice.token, { status: "PUBLIC", bondStatus: "BONDED" });
    const [listRow] = await db
      .insert(curationLists)
      .values({
        curatorId: bob.user.id,
        slug: `r4-m01-list-${randomUUID().slice(0, 8)}`,
        title: "R4 M01 List",
        description: "Lock delay pre-check test",
      })
      .returning();
    createdListIds.push(listRow!.id);

    const stakeId = randomHex32();
    await db.insert(curationEntries).values({
      listId: listRow!.id,
      projectId: proj.id,
      curatorId: bob.user.id,
      stakeAmountUsdc: "25.000000",
      status: "ACTIVE",
      onChainStakeId: stakeId,
    });

    const [dispute] = await db
      .insert(disputes)
      .values({
        projectId: proj.id,
        reporterId: bob.user.id,
        reason: "Testing SLASH_LOCK_DELAY pre-check",
        evidenceJson: {},
        status: "OPEN",
      })
      .returning();
    createdDisputeIds.push(dispute!.id);

    // 1. /bond-release without txHash -> 403 for creator, 400 for moderator (never calls SLASHER_PRIVATE_KEY)
    const creatorNoTx = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/bond-release`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(creatorNoTx.statusCode).toBe(403);

    const slasherWriteSpy = vi
      .spyOn(blockchainClient.slasherWalletClient, "writeContract")
      .mockRejectedValue(new Error("Should never invoke SLASHER_PRIVATE_KEY for bond release"));

    const modNoTx = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/bond-release`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {},
    });
    expect(modNoTx.statusCode).toBe(400);
    expect(slasherWriteSpy).not.toHaveBeenCalled();
    slasherWriteSpy.mockRestore();

    // 2. RESOLVED_PARASITE pre-check: bond locked earlier (ready), stake NOT yet locked -> locks stake, quarantines project, returns 409 + slashEligibleAt, zero partial slashes
    const nowSec = 1_700_000_000n;
    const lockDelay = 86_400n;
    let currentNowSec = nowSec;
    let stakeLocked = false;
    let stakeLockedAt = 0n;

    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: true, blockNumber: 2000 });
    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(2000n);
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockImplementation(
        async () =>
          ({ timestamp: currentNowSec }) as unknown as Awaited<
            ReturnType<typeof blockchainClient.publicClient.getBlock>
          >,
      );
    const readContractSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockImplementation(async (args) => {
        if (args.functionName === "SLASH_LOCK_DELAY") return lockDelay;
        if (args.functionName === "listingBonds") {
          // active=true, locked=true
          return [alice.user.walletAddress, 10_000_000n, nowSec - 100_000n, true, true, false];
        }
        if (args.functionName === "listingBondLockedAt") {
          return nowSec - 90_000n; // bond already past delay
        }
        if (args.functionName === "curationStakes") {
          return [
            bob.user.walletAddress,
            proj.onChainProjectId,
            25_000_000n,
            0n,
            true,
            stakeLocked,
            false,
          ];
        }
        if (args.functionName === "curationStakeLockedAt") {
          return stakeLockedAt;
        }
        return undefined as never;
      });
    const lockerWriteSpy = vi
      .spyOn(blockchainClient.lockerWalletClient, "writeContract")
      .mockImplementation(async (args) => {
        if (args.functionName === "setCurationLock") {
          stakeLocked = true;
          stakeLockedAt = currentNowSec;
        }
        return randomHex32();
      });
    const waitReceiptSpy = vi
      .spyOn(blockchainClient.publicClient, "waitForTransactionReceipt")
      .mockResolvedValue({ status: "success", logs: [], blockNumber: 2001n } as never);
    const slashBondSpy = vi
      .spyOn(blockchainClient, "executeSlashListingBond")
      .mockResolvedValue(randomHex32());
    const slashCurationSpy = vi
      .spyOn(blockchainClient, "executeSlashCurationWithReceipt")
      .mockResolvedValue({
        txHash: randomHex32(),
        curator: bob.user.walletAddress as `0x${string}`,
        slashAmount: 12_500_000n,
        refundAmount: 12_500_000n,
        withdrawableRefundTotal: 12_500_000n,
      });

    try {
      const earlyRes = await app.inject({
        method: "POST",
        url: `/api/disputes/${dispute!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "RESOLVED_PARASITE", resolution: "Pre-check delay" },
      });
      expect(earlyRes.statusCode).toBe(409);
      const earlyBody = earlyRes.json() as { error: { details?: { slashEligibleAt?: string } } };
      expect(earlyBody.error.details?.slashEligibleAt).toBe(
        new Date(Number(nowSec + lockDelay) * 1000).toISOString(),
      );
      // Zero partial slashes!
      expect(slashBondSpy).not.toHaveBeenCalled();
      expect(slashCurationSpy).not.toHaveBeenCalled();
      expect(lockerWriteSpy).toHaveBeenCalled();

      // Project is immediately quarantined to SUSPECTED_PARASITE and dispute remains UNDER_REVIEW
      const [quarantinedProj] = await db.select().from(projects).where(eq(projects.id, proj.id));
      expect(quarantinedProj?.discoveryStatus).toBe("SUSPECTED_PARASITE");
      const [reviewDispute] = await db.select().from(disputes).where(eq(disputes.id, dispute!.id));
      expect(reviewDispute?.status).toBe("UNDER_REVIEW");

      // Advance past SLASH_LOCK_DELAY -> resolves cleanly
      currentNowSec = nowSec + lockDelay + 10n;
      const readyRes = await app.inject({
        method: "POST",
        url: `/api/disputes/${dispute!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "RESOLVED_PARASITE", resolution: "Delay elapsed; slash all" },
      });
      expect(readyRes.statusCode).toBe(200);
      expect(slashBondSpy).toHaveBeenCalledTimes(1);
      expect(slashCurationSpy).toHaveBeenCalledTimes(1);
    } finally {
      rpcSpy.mockRestore();
      blockNumSpy.mockRestore();
      getBlockSpy.mockRestore();
      readContractSpy.mockRestore();
      lockerWriteSpy.mockRestore();
      waitReceiptSpy.mockRestore();
      slashBondSpy.mockRestore();
      slashCurationSpy.mockRestore();
    }
  });

  it("R4-SEC-MED-02: dismissing or attaching split on one dispute keeps SUSPECTED_PARASITE while another OPEN/UNDER_REVIEW dispute or SCHEDULED attachment remains", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);
    const mod = await loginAs(SEED_ACCOUNTS.moderator.handle);

    const parentProj = await createProject(alice.token, { status: "PUBLIC", bondStatus: "BONDED" });
    const childProj = await createProject(bob.token, {
      status: "SUSPECTED_PARASITE",
      bondStatus: "BONDED",
    });

    const [d1, d2] = await db
      .insert(disputes)
      .values([
        {
          projectId: childProj.id,
          reporterId: alice.user.id,
          reason: "First open dispute",
          evidenceJson: {},
          status: "OPEN",
        },
        {
          projectId: childProj.id,
          reporterId: mod.user.id,
          reason: "Second open dispute",
          evidenceJson: {},
          status: "OPEN",
        },
      ])
      .returning();
    createdDisputeIds.push(d1!.id, d2!.id);

    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: false, error: "offline" });
    const setBondLockSpy = vi
      .spyOn(blockchainClient, "executeSetListingBondLock")
      .mockResolvedValue(null);

    try {
      // 1. Dismissing d1 while d2 is OPEN must keep SUSPECTED_PARASITE
      const dismiss1 = await app.inject({
        method: "POST",
        url: `/api/disputes/${d1!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "DISMISSED", resolution: "Dismiss d1 only" },
      });
      expect(dismiss1.statusCode).toBe(200);
      const [afterD1] = await db.select().from(projects).where(eq(projects.id, childProj.id));
      expect(afterD1?.discoveryStatus).toBe("SUSPECTED_PARASITE");

      // 2. Attaching split via applyUpstreamSplitAttachedTx while d2 is still OPEN must also preserve SUSPECTED_PARASITE
      await db.transaction(async (tx) => {
        await blockchainClient.applyUpstreamSplitAttachedTx(tx, {
          childProj: afterD1!,
          parentProj: (await db.select().from(projects).where(eq(projects.id, parentProj.id)))[0]!,
          upstreamBps: 1500,
          txHash: randomHex32(),
        });
      });
      const [afterAttachWithOpenD2] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, childProj.id));
      expect(afterAttachWithOpenD2?.discoveryStatus).toBe("SUSPECTED_PARASITE");

      // 3. Dismissing d2 when a SCHEDULED attachment exists must still keep SUSPECTED_PARASITE
      await db.insert(pendingSplitAttachments).values({
        disputeId: d2!.id,
        childProjectId: childProj.id,
        parentProjectId: parentProj.id,
        onChainChildId: childProj.onChainProjectId,
        onChainParentId: parentProj.onChainProjectId,
        upstreamBps: 1500,
        executeAfter: new Date(Date.now() + 3600_000),
        status: "SCHEDULED",
      });

      const dismiss2 = await app.inject({
        method: "POST",
        url: `/api/disputes/${d2!.id}/resolve`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { outcome: "DISMISSED", resolution: "Dismiss d2 with scheduled attachment" },
      });
      expect(dismiss2.statusCode).toBe(200);
      const [afterD2WithSched] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, childProj.id));
      expect(afterD2WithSched?.discoveryStatus).toBe("SUSPECTED_PARASITE");

      // 4. Once scheduled attachment is executed via applyUpstreamSplitAttachedTx and no OPEN/UNDER_REVIEW disputes remain -> PUBLIC
      await db.transaction(async (tx) => {
        await blockchainClient.applyUpstreamSplitAttachedTx(tx, {
          childProj: afterD2WithSched!,
          parentProj: (await db.select().from(projects).where(eq(projects.id, parentProj.id)))[0]!,
          upstreamBps: 1500,
          txHash: randomHex32(),
        });
      });
      const [finalProj] = await db.select().from(projects).where(eq(projects.id, childProj.id));
      expect(finalProj?.discoveryStatus).toBe("PUBLIC");
    } finally {
      rpcSpy.mockRestore();
      setBondLockSpy.mockRestore();
    }
  });

  it("R4-SEC-MED-03: multicall two Donated & two BountyFunded events in one txHash persist all rows, and PayoutAddressUpdated rebuilds splitConfigs & propagates to descendants", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);
    const carol = await loginAs(SEED_ACCOUNTS.carol.handle);

    const rootProj = await createProject(alice.token, {
      status: "PUBLIC",
      bondStatus: "BONDED",
      minUpstreamBps: 1000,
    });
    const childProj = await createProject(bob.token, {
      status: "PUBLIC",
      bondStatus: "BONDED",
      minUpstreamBps: 1000,
    });

    const rootInitialPayout = alice.user.walletAddress.toLowerCase();
    const childPayout = bob.user.walletAddress.toLowerCase();
    const newRootPayout = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();

    await db.insert(forkEdges).values({
      parentProjectId: rootProj.id,
      childProjectId: childProj.id,
      forkType: "FORK",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps: 1500,
    });

    await db
      .delete(splitConfigs)
      .where(inArray(splitConfigs.projectId, [rootProj.id, childProj.id]));

    const [rootCfg] = await db
      .insert(splitConfigs)
      .values({
        projectId: rootProj.id,
        onChainSplitId: rootProj.onChainProjectId,
        splitHash: computeRecipientsHash([rootInitialPayout as `0x${string}`], [10_000]),
        depth: 0,
        totalBps: 10_000,
      })
      .returning();
    await db.insert(splitRecipients).values({
      splitConfigId: rootCfg!.id,
      recipientProjectId: rootProj.id,
      recipientAddress: rootInitialPayout,
      role: "CREATOR",
      bps: 10_000,
      depthFromChild: 0,
    });

    const [childCfg] = await db
      .insert(splitConfigs)
      .values({
        projectId: childProj.id,
        onChainSplitId: childProj.onChainProjectId,
        splitHash: computeRecipientsHash(
          [childPayout as `0x${string}`, rootInitialPayout as `0x${string}`],
          [8500, 1500],
        ),
        depth: 1,
        totalBps: 10_000,
      })
      .returning();
    await db.insert(splitRecipients).values([
      {
        splitConfigId: childCfg!.id,
        recipientProjectId: childProj.id,
        recipientAddress: childPayout,
        role: "CREATOR",
        bps: 8500,
        depthFromChild: 0,
      },
      {
        splitConfigId: childCfg!.id,
        recipientProjectId: rootProj.id,
        recipientAddress: rootInitialPayout,
        role: "UPSTREAM",
        bps: 1500,
        depthFromChild: 1,
      },
    ]);

    const issueNum = 800 + Math.floor(Math.random() * 10000);
    const onChainBountyId = computeOnChainBountyId("nora-reef", rootProj.slug, issueNum);
    const [bounty] = await db
      .insert(bounties)
      .values({
        projectId: rootProj.id,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: rootProj.slug,
        githubIssueNumber: issueNum,
        title: "R4 Multicall Bounty",
        description: "Test two BountyFunded events in one txHash",
        deadline: new Date(Date.now() + 7 * 86_400_000),
        status: "OPEN",
        totalEscrowedUsdc: "0.000000",
        onChainBountyId,
      })
      .returning();
    createdBountyIds.push(bounty!.id);

    const multicallTx = randomHex32();
    const payoutTx = randomHex32();
    createdTxHashes.push(multicallTx, payoutTx);

    const donTopics = encodeEventTopics({
      abi: patronageVaultAbi,
      eventName: "Donated",
      args: {
        projectId: rootProj.onChainProjectId as Hex,
        donor: carol.user.walletAddress as `0x${string}`,
      },
    });
    const donData1 = encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint16" }, { type: "uint256" }],
      [10_000_000n, ZERO_ADDRESS, 0, 0n],
    );
    const donData2 = encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "uint16" }, { type: "uint256" }],
      [25_000_000n, ZERO_ADDRESS, 0, 0n],
    );

    const bfTopics = encodeEventTopics({
      abi: bountyEscrowAbi,
      eventName: "BountyFunded",
      args: {
        bountyId: onChainBountyId,
        contributor: carol.user.walletAddress as `0x${string}`,
      },
    });
    const bfData1 = encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint64" }],
      [15_000_000n, 15_000_000n, BigInt(Math.floor(Date.now() / 1000) + 86400)],
    );
    const bfData2 = encodeAbiParameters(
      [{ type: "uint256" }, { type: "uint256" }, { type: "uint64" }],
      [35_000_000n, 50_000_000n, BigInt(Math.floor(Date.now() / 1000) + 86400)],
    );

    const payoutTopics = encodeEventTopics({
      abi: revenueSplitDagAbi,
      eventName: "PayoutAddressUpdated",
      args: {
        projectId: rootProj.onChainProjectId as Hex,
        oldPayout: rootInitialPayout as `0x${string}`,
        newPayout: newRootPayout as `0x${string}`,
      },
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
        lastProcessedBlock: 1199,
        blockHash: null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: onChainCursors.id,
        set: { lastProcessedBlock: 1199, blockHash: null, updatedAt: new Date() },
      });

    const origConf = env.INDEXER_CONFIRMATIONS;
    env.INDEXER_CONFIRMATIONS = 0;

    const blockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(1205n);
    const getBlockSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlock")
      .mockResolvedValue({ hash: `0x${"55".repeat(32)}` } as unknown as Awaited<
        ReturnType<typeof blockchainClient.publicClient.getBlock>
      >);
    const getLogsSpy = vi.spyOn(blockchainClient.publicClient, "getLogs").mockResolvedValue([
      {
        address: blockchainClient.contractAddresses.patronageVault,
        topics: donTopics as [`0x${string}`, ...`0x${string}`[]],
        data: donData1,
        blockNumber: 1200n,
        transactionHash: multicallTx,
        logIndex: 1,
        transactionIndex: 0,
        blockHash: `0x${"55".repeat(32)}`,
        removed: false,
      },
      {
        address: blockchainClient.contractAddresses.patronageVault,
        topics: donTopics as [`0x${string}`, ...`0x${string}`[]],
        data: donData2,
        blockNumber: 1200n,
        transactionHash: multicallTx,
        logIndex: 2,
        transactionIndex: 0,
        blockHash: `0x${"55".repeat(32)}`,
        removed: false,
      },
      {
        address: blockchainClient.contractAddresses.bountyEscrow,
        topics: bfTopics as [`0x${string}`, ...`0x${string}`[]],
        data: bfData1,
        blockNumber: 1200n,
        transactionHash: multicallTx,
        logIndex: 3,
        transactionIndex: 0,
        blockHash: `0x${"55".repeat(32)}`,
        removed: false,
      },
      {
        address: blockchainClient.contractAddresses.bountyEscrow,
        topics: bfTopics as [`0x${string}`, ...`0x${string}`[]],
        data: bfData2,
        blockNumber: 1200n,
        transactionHash: multicallTx,
        logIndex: 4,
        transactionIndex: 0,
        blockHash: `0x${"55".repeat(32)}`,
        removed: false,
      },
      {
        address: blockchainClient.contractAddresses.revenueSplitDag,
        topics: payoutTopics as [`0x${string}`, ...`0x${string}`[]],
        data: "0x",
        blockNumber: 1201n,
        transactionHash: payoutTx,
        logIndex: 0,
        transactionIndex: 0,
        blockHash: `0x${"55".repeat(32)}`,
        removed: false,
      },
    ] as unknown as Awaited<ReturnType<typeof blockchainClient.publicClient.getLogs>>);

    try {
      await blockchainClient.pollChainEvents();

      const donRows = await db
        .select()
        .from(donations)
        .where(eq(donations.txHash, multicallTx.toLowerCase()));
      expect(donRows).toHaveLength(2);
      const donSum = donRows.reduce((s, r) => s + Number(r.amountUsdc), 0);
      expect(donSum).toBeCloseTo(35, 4);

      const bfRows = await db
        .select()
        .from(bountyContributions)
        .where(eq(bountyContributions.txHash, multicallTx.toLowerCase()));
      expect(bfRows).toHaveLength(2);
      const [updatedBounty] = await db.select().from(bounties).where(eq(bounties.id, bounty!.id));
      expect(Number(updatedBounty?.totalEscrowedUsdc)).toBeCloseTo(50, 4);

      // PayoutAddressUpdated rebuilt root splitConfig & propagated to child
      const [newRootCfg] = await db
        .select()
        .from(splitConfigs)
        .where(eq(splitConfigs.projectId, rootProj.id));
      expect(newRootCfg?.splitHash).toBe(
        computeRecipientsHash([newRootPayout as `0x${string}`], [10_000]),
      );
      const rootRecips = await db
        .select()
        .from(splitRecipients)
        .where(eq(splitRecipients.splitConfigId, newRootCfg!.id));
      expect(rootRecips[0]?.recipientAddress).toBe(newRootPayout);

      const [newChildCfg] = await db
        .select()
        .from(splitConfigs)
        .where(eq(splitConfigs.projectId, childProj.id));
      const childRecips = await db
        .select()
        .from(splitRecipients)
        .where(eq(splitRecipients.splitConfigId, newChildCfg!.id));
      const upstreamRecip = childRecips.find((r) => r.role === "UPSTREAM");
      expect(upstreamRecip?.recipientAddress).toBe(newRootPayout);
      expect(newChildCfg?.splitHash).toBe(
        computeRecipientsHash(
          [childPayout as `0x${string}`, newRootPayout as `0x${string}`],
          [8500, 1500],
        ),
      );
    } finally {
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
      getLogsSpy.mockRestore();
      getBlockSpy.mockRestore();
      blockNumSpy.mockRestore();
    }
  });

  it("R4-SEC-LOW-01 & R4-SEC-LOW-02: curation records liveStake.amount & checks live curator/projectId; DRAFT tiers sync after ProjectRegistered outside FOR UPDATE", async () => {
    const alice = await loginAs(SEED_ACCOUNTS.alice.handle);
    const bob = await loginAs(SEED_ACCOUNTS.bob.handle);

    const proj = await createProject(alice.token, { status: "DRAFT", bondStatus: "NONE" });

    // 1. R4-SEC-LOW-02: Create tier while project is DRAFT (not yet registered on-chain)
    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${proj.slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Founder Draft Tier",
        description: "Created before ProjectRegistered",
        priceUsdc: "12.000000",
        billingPeriodDays: 30,
        voteWeight: 2,
        sortOrder: 0,
        isActive: true,
      },
    });
    expect(tierRes.statusCode).toBe(201);

    // Add a vouch so /publish can proceed after ProjectRegistered
    await db.insert(projectVouches).values({
      projectId: proj.id,
      voucherId: bob.user.id,
      comment: "R4 L02 vouch",
    });

    const regTx = randomHex32();
    createdTxHashes.push(regTx);
    const expectedProjPayout = await getProjectPayoutAddress(proj.id, alice.user.id);
    const verifyRegSpy = vi
      .spyOn(blockchainClient, "verifyTxEvent")
      .mockImplementation(async (params) => {
        if (params.expectedEventName !== "ProjectRegistered") {
          throw new Error(`Not ${params.expectedEventName}`);
        }
        return mockDecodedEvent({
          blockNumber: 1300,
          logIndex: 0,
          eventName: "ProjectRegistered",
          args: {
            projectId: proj.onChainProjectId,
            payout: expectedProjPayout,
            parentId: `0x${"00".repeat(32)}`,
            upstreamBps: 0,
            minUpstreamBps: 1000,
          },
        });
      });
    const pubBlockNumSpy = vi
      .spyOn(blockchainClient.publicClient, "getBlockNumber")
      .mockResolvedValue(1301n);
    const pubGetCodeSpy = vi
      .spyOn(blockchainClient.publicClient, "getCode")
      .mockResolvedValue("0x6001" as Hex);
    const pubReadContractSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockImplementation(async (args) => {
        if (args.functionName === "nodes") {
          return [
            alice.user.walletAddress,
            `0x${"00".repeat(32)}`,
            `0x${"00".repeat(32)}`,
            0,
            1000,
            0,
            true,
          ];
        }
        return undefined as never;
      });
    const registrarWriteSpy = vi
      .spyOn(blockchainClient.registrarWalletClient, "writeContract")
      .mockResolvedValue(randomHex32());
    const pubWaitReceiptSpy = vi
      .spyOn(blockchainClient.publicClient, "waitForTransactionReceipt")
      .mockResolvedValue({ status: "success", logs: [], blockNumber: 1302n } as never);

    try {
      const pubRes = await app.inject({
        method: "POST",
        url: `/api/projects/${proj.slug}/publish`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { txHash: regTx },
      });
      expect(pubRes.statusCode, JSON.stringify(pubRes.json())).toBe(200);
      expect(registrarWriteSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          functionName: "setTierConfig",
          args: [proj.onChainProjectId, 1n, 12_000_000n, BigInt(30 * 86400), true],
        }),
      );
    } finally {
      verifyRegSpy.mockRestore();
      pubBlockNumSpy.mockRestore();
      pubGetCodeSpy.mockRestore();
      pubReadContractSpy.mockRestore();
      registrarWriteSpy.mockRestore();
      pubWaitReceiptSpy.mockRestore();
    }

    // 2. R4-SEC-LOW-01: Curation validates liveStake.curator & liveStake.projectId and records liveStake.amount
    const [listRow] = await db
      .insert(curationLists)
      .values({
        curatorId: bob.user.id,
        slug: `r4-l01-list-${randomUUID().slice(0, 8)}`,
        title: "R4 L01 List",
        description: "Test liveStake validation",
      })
      .returning();
    createdListIds.push(listRow!.id);

    const onChainProjectId = (
      proj.onChainProjectId ?? computeOnChainProjectId(proj.slug)
    ).toLowerCase();
    const expectedStakeId = computeOnChainStakeIdV2(
      bob.user.walletAddress,
      onChainProjectId,
      listRow!.slug,
    ).toLowerCase();

    const stakeTx = randomHex32();
    createdTxHashes.push(stakeTx);
    const verifyStakeSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue(
      mockDecodedEvent({
        blockNumber: 1310,
        logIndex: 0,
        eventName: "CurationStaked",
        args: {
          projectId: onChainProjectId,
          stakeId: expectedStakeId,
          curator: bob.user.walletAddress,
          amount: "50000000", // 50 USDC in historical event
        },
      }),
    );
    const liveStakeSpy = vi.spyOn(blockchainClient, "readOnChainCurationStake").mockResolvedValue({
      curator: alice.user.walletAddress as `0x${string}`, // mismatch curator!
      projectId: onChainProjectId as `0x${string}`,
      amount: 25_000_000n,
      unbondingEndsAt: 0n,
      active: true,
      locked: false,
      slashed: false,
    });

    try {
      const wrongCuratorRes = await app.inject({
        method: "POST",
        url: `/api/curations/${listRow!.id}/entries`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: proj.slug,
          stakeAmountUsdc: "25.000000",
          curatorSplitBps: 150,
          txHash: stakeTx,
        },
      });
      expect(wrongCuratorRes.statusCode).toBe(403);

      // Mismatch liveStake.projectId -> 400
      liveStakeSpy.mockResolvedValue({
        curator: bob.user.walletAddress as `0x${string}`,
        projectId: `0x${"99".repeat(32)}` as `0x${string}`,
        amount: 25_000_000n,
        unbondingEndsAt: 0n,
        active: true,
        locked: false,
        slashed: false,
      });
      const wrongProjectRes = await app.inject({
        method: "POST",
        url: `/api/curations/${listRow!.id}/entries`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: proj.slug,
          stakeAmountUsdc: "25.000000",
          curatorSplitBps: 150,
          txHash: stakeTx,
        },
      });
      expect(wrongProjectRes.statusCode).toBe(400);

      // Valid liveStake with 25 USDC (differs from 50 USDC eventAmount) -> persists liveStake.amount (25.000000)
      liveStakeSpy.mockResolvedValue({
        curator: bob.user.walletAddress as `0x${string}`,
        projectId: onChainProjectId as `0x${string}`,
        amount: 25_000_000n,
        unbondingEndsAt: 0n,
        active: true,
        locked: false,
        slashed: false,
      });
      const okRes = await app.inject({
        method: "POST",
        url: `/api/curations/${listRow!.id}/entries`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: proj.slug,
          stakeAmountUsdc: "25.000000",
          curatorSplitBps: 150,
          txHash: stakeTx,
        },
      });
      expect(okRes.statusCode).toBe(201);
      expect(okRes.json().entry.stakeAmountUsdc).toBe("25.000000");
    } finally {
      verifyStakeSpy.mockRestore();
      liveStakeSpy.mockRestore();
    }
  });
});
