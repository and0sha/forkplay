import { createHmac, generateKeyPairSync, randomUUID, sign as cryptoSign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, or } from "drizzle-orm";
import { encodeEventTopics, encodeAbiParameters, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { beginCell, Cell, contractAddress, storeStateInit } from "@ton/core";
import {
  bountyEscrowAbi,
  buildBountyPrSigningMessage,
  computeOnChainBountyId,
  computeOnChainProjectId,
  patronageVaultAbi,
  ZERO_ADDRESS,
} from "@forkplay/shared";
import { signGithubPayload } from "@forkplay/provenance";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
  closeDb,
  creatorProfiles,
  curationEntries,
  curationLists,
  db,
  donations,
  forkEdges,
  indexedEvents,
  leaderboardEntries,
  notifications,
  projectLeaderboards,
  projects,
  projectTiers,
  slugReservations,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptionPayments,
  subscriptions,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import { recordSplitLedgerEntries } from "../src/services/payments/adapter.js";
import {
  buildTonProofSigningDigest,
  disconnectTelegramWallet,
  handleTributeWebhook,
  handleWalletPayWebhook,
  verifyTelegramWebAppInitData,
} from "../src/services/telegram-wallet.js";
import { processGithubWebhookEvent } from "../src/routes/webhooks.js";
import { buildCreatorPayoutSigningMessage } from "../src/routes/creators.js";

const WALLET_V4R2_CODE_BASE64 =
  "te6ccgECFAEAAtQAART/APSkE/S88sgLAQIBIAIDAgFIBAUE+PKDCNcYINMf0x/THwL4I7vyZO1E0NMf0x/T//QE0VFDuvKhUVG68qIF+QFUEGT5EPKj+AAkpMjLH1JAyx9SMMv/UhD0AMntVPgPAdMHIcAAn2xRkyDXSpbTB9QC+wDoMOAhwAHjACHAAuMAAcADkTDjDQOkyMsfEssfy/8QERITAubQAdDTAyFxsJJfBOAi10nBIJJfBOAC0x8hghBwbHVnvSKCEGRzdHK9sJJfBeAD+kAwIPpEAcjKB8v/ydDtRNCBAUDXIfQEMFyBAQj0Cm+hMbOSXwfgBdM/yCWCEHBsdWe6kjgw4w0DghBkc3RyupJfBuMNBgcCASAICQB4AfoA9AQw+CdvIjBQCqEhvvLgUIIQcGx1Z4MesXCAGFAEywUmzxZY+gIZ9ADLaRfLH1Jgyz8gyYBA+wAGAIpQBIEBCPRZMO1E0IEBQNcgyAHPFvQAye1UAXKwjiOCEGRzdHKDHrFwgBhQBcsFUAPPFiP6AhPLassfyz/JgED7AJJfA+ICASAKCwBZvSQrb2omhAgKBrkPoCGEcNQICEekk30pkQzmkD6f+YN4EoAbeBAUiYcVnzGEAgFYDA0AEbjJftRNDXCx+AA9sp37UTQgQFA1yH0BDACyMoHy//J0AGBAQj0Cm+hMYAIBIA4PABmtznaiaEAga5Drhf/AABmvHfaiaEAQa5DrhY/AAG7SB/oA1NQi+QAFyMoHFcv/ydB3dIAYyMsFywIizxZQBfoCFMtrEszMyXP7AMhAFIEBCPRR8qcCAHCBAQjXGPoA0z/IVCBHgQEI9FHyp4IQbm90ZXB0gBjIywXLAlAGzxZQBPoCFMtqEssfyz/Jc/sAAgBsgQEI1xj6ANM/MFIkgQEI9Fnyp4IQZHN0cnB0gBjIywXLAlAFzxZQA/oCE8tqyx8Syz/Jc/sAAAr0AMntVA==";

function buildCustomTonWallet(customCodeTag?: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPubkey = spkiDer.subarray(spkiDer.length - 32);

  const code = customCodeTag
    ? beginCell().storeUint(0xdeadbeef, 32).storeStringTail(customCodeTag).endCell()
    : Cell.fromBase64(WALLET_V4R2_CODE_BASE64);
  const data = beginCell()
    .storeUint(0, 32)
    .storeUint(698983191, 32)
    .storeBuffer(rawPubkey, 32)
    .endCell();

  const stateInit = { code, data };
  const stateInitCell = beginCell().store(storeStateInit(stateInit)).endCell();
  const addr = contractAddress(0, stateInit);

  return {
    privateKey,
    rawPubkeyHex: rawPubkey.toString("hex"),
    tonAddress: addr.toString({ urlSafe: true, bounceable: true }),
    parsedAddress: addr,
    walletStateInitBase64: stateInitCell.toBoc().toString("base64"),
  };
}

function signTonProof(params: {
  wallet: ReturnType<typeof buildCustomTonWallet>;
  nonce: string;
  domain?: string;
}) {
  const domainValue = params.domain ?? "localhost:3000";
  const lengthBytes = Buffer.byteLength(domainValue, "utf8");
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = buildTonProofSigningDigest({
    address: params.wallet.parsedAddress,
    domainLengthBytes: lengthBytes,
    domainValue,
    timestamp,
    payload: params.nonce,
  });
  const sig = cryptoSign(null, digest, params.wallet.privateKey);
  return {
    timestamp,
    domain: { lengthBytes, value: domainValue },
    signature: sig.toString("base64"),
    payload: params.nonce,
  };
}

function buildSignedTelegramInitData(params: {
  botToken: string;
  userId: number;
  username: string;
  authDate?: number;
}) {
  const authDate = params.authDate ?? Math.floor(Date.now() / 1000);
  const userJson = JSON.stringify({
    id: params.userId,
    first_name: "Wave3",
    last_name: "Tester",
    username: params.username,
  });
  const entries: Array<[string, string]> = [
    ["auth_date", String(authDate)],
    ["query_id", `AA_${randomUUID().slice(0, 12)}`],
    ["user", userJson],
  ];
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(params.botToken).digest();
  const hash = createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const search = new URLSearchParams();
  for (const [k, v] of entries) search.set(k, v);
  search.set("hash", hash);
  return search.toString();
}

describe("Wave 3 Milestone M3.3b Security Regression Suite (MED-02, MED-11..MED-17, LOW-03..LOW-05)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  const createdBountyIds: string[] = [];
  const createdListIds: string[] = [];
  const createdTxHashes: string[] = [];
  const createdSlugs: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (createdSlugs.length > 0) {
      await db.delete(slugReservations).where(inArray(slugReservations.slug, createdSlugs));
    }
    await db.delete(bounties).where(eq(bounties.title, "Mismatched Deadline Bounty"));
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
      const strayProjectBounties = await db
        .select({ id: bounties.id })
        .from(bounties)
        .where(inArray(bounties.projectId, createdProjectIds));
      const strayBountyIds = strayProjectBounties.map((b) => b.id);
      if (strayBountyIds.length > 0) {
        await db
          .delete(bountySubmissions)
          .where(inArray(bountySubmissions.bountyId, strayBountyIds));
        await db
          .delete(bountyContributions)
          .where(inArray(bountyContributions.bountyId, strayBountyIds));
        await db.delete(bounties).where(inArray(bounties.id, strayBountyIds));
      }
    }
    if (createdListIds.length > 0) {
      await db.delete(curationEntries).where(inArray(curationEntries.listId, createdListIds));
      await db.delete(curationLists).where(inArray(curationLists.id, createdListIds));
    }
    if (createdProjectIds.length > 0) {
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
      await db
        .delete(subscriptionPayments)
        .where(inArray(subscriptionPayments.projectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
      await db
        .delete(projectLeaderboards)
        .where(inArray(projectLeaderboards.projectId, createdProjectIds));
      await db.delete(curationEntries).where(inArray(curationEntries.projectId, createdProjectIds));
      await db
        .delete(forkEdges)
        .where(
          or(
            inArray(forkEdges.parentProjectId, createdProjectIds),
            inArray(forkEdges.childProjectId, createdProjectIds),
          ),
        );
      await db
        .delete(splitRecipients)
        .where(inArray(splitRecipients.recipientProjectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdTxHashes.length > 0) {
      await db.delete(indexedEvents).where(inArray(indexedEvents.txHash, createdTxHashes));
    }
    if (createdUserIds.length > 0) {
      await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, createdUserIds));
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

  it("MED-02: enforces centralized visibility across creators, projects, curatorSlug, PENDING_BOND, forks, bounties, lineage leaderboards, and payouts/history", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const mod = await devLogin("forkplay-mod");
    const suffix = randomUUID().slice(0, 8);

    const pendingSlug = `m33b-pend-${suffix}`;
    const draftSlug = `m33b-draft-${suffix}`;
    const pubSlug = `m33b-pub-${suffix}`;

    const [pubProj] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: pubSlug,
        title: "M33b Public Root",
        description: "Public root project for MED-02 visibility tests.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: pubSlug,
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
      })
      .returning();
    const [pendingProj] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: pendingSlug,
        title: "M33b Pending Bond Fork",
        description: "Pending bond project hidden from non-owners.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: pendingSlug,
        discoveryStatus: "PENDING_BOND",
        listingBondStatus: "NONE",
      })
      .returning();
    const [draftProj] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: draftSlug,
        title: "M33b Secret Draft",
        description: "Draft project hidden from non-owners.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: draftSlug,
        discoveryStatus: "DRAFT",
        listingBondStatus: "NONE",
      })
      .returning();
    createdProjectIds.push(pubProj!.id, pendingProj!.id, draftProj!.id);

    // 1. GET /api/creators/:handleOrId hides DRAFT & PENDING_BOND from non-owners, shows to owner & mod
    const anonCreatorRes = await app.inject({ method: "GET", url: "/api/creators/nora-reef" });
    expect(anonCreatorRes.statusCode).toBe(200);
    const anonCreatorSlugs = (anonCreatorRes.json().projects as Array<{ slug: string }>).map(
      (p) => p.slug,
    );
    expect(anonCreatorSlugs).toContain(pubSlug);
    expect(anonCreatorSlugs).not.toContain(pendingSlug);
    expect(anonCreatorSlugs).not.toContain(draftSlug);

    const ownerCreatorRes = await app.inject({
      method: "GET",
      url: "/api/creators/nora-reef",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    const ownerCreatorSlugs = (ownerCreatorRes.json().projects as Array<{ slug: string }>).map(
      (p) => p.slug,
    );
    expect(ownerCreatorSlugs).toContain(pendingSlug);
    expect(ownerCreatorSlugs).toContain(draftSlug);

    // 2. GET /api/projects?status=PENDING_BOND hides non-owned PENDING_BOND projects
    const anonPendList = await app.inject({
      method: "GET",
      url: "/api/projects?status=PENDING_BOND",
    });
    expect(anonPendList.statusCode).toBe(200);
    expect(anonPendList.json().projects).toHaveLength(0);

    const bobPendList = await app.inject({
      method: "GET",
      url: "/api/projects?status=PENDING_BOND",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(
      (bobPendList.json().projects as Array<{ slug: string }>).some((p) => p.slug === pendingSlug),
    ).toBe(false);

    const ownerPendList = await app.inject({
      method: "GET",
      url: "/api/projects?status=PENDING_BOND",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(
      (ownerPendList.json().projects as Array<{ slug: string }>).some(
        (p) => p.slug === pendingSlug,
      ),
    ).toBe(true);

    // 3. GET /api/projects?curatorSlug= gates private curation lists to owner/moderator
    const privListSlug = `priv-list-${suffix}`;
    const [privList] = await db
      .insert(curationLists)
      .values({
        curatorId: alice.user.id,
        slug: privListSlug,
        title: "Private List",
        description: "Hidden from other users.",
        isPublic: false,
      })
      .returning();
    createdListIds.push(privList!.id);
    await db.insert(curationEntries).values({
      listId: privList!.id,
      projectId: pubProj!.id,
      curatorId: alice.user.id,
      curatorSplitBps: 0,
      status: "ACTIVE",
    });

    const bobCurRes = await app.inject({
      method: "GET",
      url: `/api/projects?curatorSlug=${privListSlug}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobCurRes.json().projects).toHaveLength(0);

    const aliceCurRes = await app.inject({
      method: "GET",
      url: `/api/projects?curatorSlug=${privListSlug}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(
      (aliceCurRes.json().projects as Array<{ slug: string }>).some((p) => p.slug === pubSlug),
    ).toBe(true);

    // 4. GET /api/projects/:slug & forks routes gate PENDING_BOND
    for (const url of [
      `/api/projects/${pendingSlug}`,
      `/api/projects/${pendingSlug}/fork-graph`,
      `/api/projects/${pendingSlug}/agent-context`,
      `/api/projects/${pendingSlug}/license`,
    ]) {
      const bobRes = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      expect(bobRes.statusCode).toBe(404);
      const ownerRes = await app.inject({
        method: "GET",
        url,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(ownerRes.statusCode).toBe(200);
    }

    // 5. Bounties on DRAFT/PENDING_BOND hidden from non-owners
    const [pendingBounty] = await db
      .insert(bounties)
      .values({
        projectId: pendingProj!.id,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: pendingSlug,
        githubIssueNumber: Math.floor(50000 + Math.random() * 40000),
        title: "Secret Pending Bounty",
        description: "Should not appear to non-owners.",
        deadline: new Date(Date.now() + 86400_000),
      })
      .returning();
    createdBountyIds.push(pendingBounty!.id);

    const bobBountyGet = await app.inject({
      method: "GET",
      url: `/api/bounties/${pendingBounty!.id}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobBountyGet.statusCode).toBe(404);
    const bobBountiesList = await app.inject({
      method: "GET",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(
      (bobBountiesList.json().bounties as Array<{ id: string }>).some(
        (b) => b.id === pendingBounty!.id,
      ),
    ).toBe(false);

    // 6. queryBoardScores(scope="lineage") excludes unverifiedLineage and non-PUBLIC forks
    const verifiedChildSlug = `m33b-ver-${suffix}`;
    const unverifiedChildSlug = `m33b-unver-${suffix}`;
    const [verChild] = await db
      .insert(projects)
      .values({
        creatorId: bob.user.id,
        slug: verifiedChildSlug,
        title: "Verified Child",
        description: "Verified PUBLIC child.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "sol-whale",
        githubRepo: verifiedChildSlug,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    const [unverChild] = await db
      .insert(projects)
      .values({
        creatorId: bob.user.id,
        slug: unverifiedChildSlug,
        title: "Unverified Child",
        description: "Unverified lineage child.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "sol-whale",
        githubRepo: unverifiedChildSlug,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    createdProjectIds.push(verChild!.id, unverChild!.id);

    await db.insert(forkEdges).values([
      {
        parentProjectId: pubProj!.id,
        childProjectId: verChild!.id,
        forkType: "MOD",
        verifiedLineage: true,
        upstreamBps: 1500,
      },
      {
        parentProjectId: pubProj!.id,
        childProjectId: unverChild!.id,
        forkType: "MOD",
        verifiedLineage: false,
        upstreamBps: 1500,
      },
    ]);

    const [board] = await db
      .insert(projectLeaderboards)
      .values({
        projectId: pubProj!.id,
        boardKey: "high-score",
        title: "High Score",
        unit: "pts",
        sortDirection: "DESC",
      })
      .returning();

    await db.insert(leaderboardEntries).values([
      { leaderboardId: board!.id, userId: alice.user.id, projectId: pubProj!.id, score: 100 },
      { leaderboardId: board!.id, userId: bob.user.id, projectId: verChild!.id, score: 250 },
      { leaderboardId: board!.id, userId: mod.user.id, projectId: unverChild!.id, score: 999 },
    ]);

    const lineageRes = await app.inject({
      method: "GET",
      url: `/api/projects/${pubSlug}/leaderboards/high-score/scores?scope=lineage`,
    });
    expect(lineageRes.statusCode).toBe(200);
    expect(lineageRes.json().total).toBe(2);
    const lbSlugs = (lineageRes.json().entries as Array<{ projectSlug: string }>).map(
      (e) => e.projectSlug,
    );
    expect(lbSlugs).toEqual([verifiedChildSlug, pubSlug]);
    expect(lbSlugs).not.toContain(unverifiedChildSlug);

    // 7. /api/payouts/history requires auth, enforces wallet ownership, and never mixes other users' payouts
    const unauthPayouts = await app.inject({
      method: "GET",
      url: `/api/payouts/history?wallet=${alice.user.walletAddress}`,
    });
    expect(unauthPayouts.statusCode).toBe(401);

    const bobSpoofPayouts = await app.inject({
      method: "GET",
      url: `/api/payouts/history?wallet=${alice.user.walletAddress}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobSpoofPayouts.statusCode).toBe(403);

    // Insert a FIAT_ADAPTER ledger row belonging to another recipientUserId but sharing alice's walletAddress
    await db.insert(splitLedgerEntries).values({
      paymentType: "DONATION",
      paymentId: randomUUID(),
      projectId: pubProj!.id,
      recipientAddress: alice.user.walletAddress!.toLowerCase(),
      recipientUserId: bob.user.id, // belongs to Bob, not Alice
      role: "CREATOR",
      amountUsdc: "77.000000",
      paymentRail: "FIAT_ADAPTER",
    });

    const alicePayouts = await app.inject({
      method: "GET",
      url: `/api/payouts/history?wallet=${alice.user.walletAddress}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(alicePayouts.statusCode).toBe(200);
    expect(
      (alicePayouts.json().ledgerEntries as Array<{ amountUsdc: string }>).some(
        (e) => e.amountUsdc === "77.000000",
      ),
    ).toBe(false);

    const modPayouts = await app.inject({
      method: "GET",
      url: `/api/payouts/history?wallet=${alice.user.walletAddress}`,
      headers: { authorization: `Bearer ${mod.token}` },
    });
    expect(modPayouts.statusCode).toBe(200);
  });

  it("MED-11: rejects non-ASCII timingSafeEqual headers with 401 (never 500 RangeError) and dedups Wallet Pay without eventId via SHA-256", async () => {
    const prevWpayKey = env.TELEGRAM_WALLET_PAY_API_KEY;
    const prevTributeKey = env.TRIBUTE_API_KEY;
    try {
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY =
        "wpay-secret-med11";
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = "tribute-secret-med11";

      // Non-ASCII headers matching UTF-16 code unit lengths (44 for base64, 64 for hex)
      const unicode44 = "é".repeat(44);
      const unicode64 = "é".repeat(64);
      const rawBody = Buffer.from(JSON.stringify([{ type: "ORDER_PAID", payload: { id: "x" } }]));

      await expect(
        handleWalletPayWebhook({
          method: "POST",
          uriPath: "/api/webhooks/telegram-wallet-pay",
          timestampHeader: String(Math.floor(Date.now() / 1000)),
          signatureHeader: unicode44,
          rawBody,
          body: JSON.parse(rawBody.toString("utf8")),
        }),
      ).rejects.toMatchObject({ statusCode: 401 });

      await expect(
        handleTributeWebhook({
          signatureHeader: unicode64,
          rawBody: Buffer.from(JSON.stringify({ name: "new_donation", payload: {} })),
          body: { name: "new_donation", payload: {} },
        }),
      ).rejects.toMatchObject({ statusCode: 401 });

      // Wallet Pay event without eventId deduplicates via SHA-256 fallback key
      const evt = [
        {
          type: "ORDER_PAID",
          payload: { id: `no-evtid-${randomUUID()}`, status: "PAID" },
        },
      ];
      const evtBuf = Buffer.from(JSON.stringify(evt), "utf8");
      const ts = String(Math.floor(Date.now() / 1000));
      const signingPayload = `POST./api/webhooks/telegram-wallet-pay.${ts}.${evtBuf.toString("base64")}`;
      const sig = createHmac("sha256", "wpay-secret-med11").update(signingPayload).digest("base64");

      const first = await handleWalletPayWebhook({
        method: "POST",
        uriPath: "/api/webhooks/telegram-wallet-pay",
        timestampHeader: ts,
        signatureHeader: sig,
        rawBody: evtBuf,
        body: evt,
      });
      expect(first.ok).toBe(true);
      expect(first.duplicate).toBeUndefined();

      const second = await handleWalletPayWebhook({
        method: "POST",
        uriPath: "/api/webhooks/telegram-wallet-pay",
        timestampHeader: ts,
        signatureHeader: sig,
        rawBody: evtBuf,
        body: evt,
      });
      expect(second.ok).toBe(true);
      expect(second.duplicate).toBe(true);
    } finally {
      (env as { TELEGRAM_WALLET_PAY_API_KEY: string }).TELEGRAM_WALLET_PAY_API_KEY = prevWpayKey;
      (env as { TRIBUTE_API_KEY: string }).TRIBUTE_API_KEY = prevTributeKey;
    }
  });

  it("MED-12: checks TON wallet v1-v5 code hashes (else TonAPI get_public_key), blocks WebApp initData replay, and forbids disconnecting last auth method", async () => {
    const prevTonApi = env.TON_API_URL;
    const prevBotToken = env.TELEGRAM_BOT_TOKEN;
    let mockServer: Server | null = null;

    try {
      // 1. Non-standard StateInit code fails 401 when TON_API_URL is unset
      (env as { TON_API_URL: string }).TON_API_URL = "";
      const customWallet = buildCustomTonWallet(`custom-code-${randomUUID()}`);

      const ch1 = await app.inject({ method: "POST", url: "/api/telegram/wallet/challenge" });
      const resNoApi = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: {
          mode: "ton_connect",
          tonAddress: customWallet.tonAddress,
          walletStateInit: customWallet.walletStateInitBase64,
          publicKey: customWallet.rawPubkeyHex,
          tonProof: signTonProof({ wallet: customWallet, nonce: ch1.json().nonce }),
        },
      });
      expect(resNoApi.statusCode).toBe(401);

      // 2. Non-standard StateInit code succeeds when live TonAPI returns matching get_public_key
      mockServer = createServer((req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url?.includes("/methods/get_public_key")) {
          res.end(JSON.stringify({ decoded: { public_key: `0x${customWallet.rawPubkeyHex}` } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not found" }));
      });
      await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", () => resolve()));
      const port = (mockServer.address() as AddressInfo).port;
      (env as { TON_API_URL: string }).TON_API_URL = `http://127.0.0.1:${port}`;

      const ch2 = await app.inject({ method: "POST", url: "/api/telegram/wallet/challenge" });
      const resWithApi = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: {
          mode: "ton_connect",
          tonAddress: customWallet.tonAddress,
          walletStateInit: customWallet.walletStateInitBase64,
          publicKey: customWallet.rawPubkeyHex,
          tonProof: signTonProof({ wallet: customWallet, nonce: ch2.json().nonce }),
        },
      });
      expect(resWithApi.statusCode).toBe(200);
      const customUserId = resWithApi.json().user.id as string;
      const firstToken = resWithApi.json().token as string;
      createdUserIds.push(customUserId);

      // Challenger Finding-01: logout bumps tokenVersion >= 1, re-login via Telegram wallet/connect must embed tokenVersion so /api/auth/me returns 200
      const logoutRes = await app.inject({
        method: "POST",
        url: "/api/auth/logout",
        headers: { authorization: `Bearer ${firstToken}` },
      });
      expect(logoutRes.statusCode).toBe(200);

      const oldMeRes = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { authorization: `Bearer ${firstToken}` },
      });
      expect(oldMeRes.statusCode).toBe(200);
      expect(oldMeRes.json().user).toBeNull();

      const oldNotifRes = await app.inject({
        method: "GET",
        url: "/api/notifications",
        headers: { authorization: `Bearer ${firstToken}` },
      });
      expect(oldNotifRes.statusCode).toBe(401);

      const chReauth = await app.inject({ method: "POST", url: "/api/telegram/wallet/challenge" });
      const reauthRes = await app.inject({
        method: "POST",
        url: "/api/telegram/wallet/connect",
        payload: {
          mode: "ton_connect",
          tonAddress: customWallet.tonAddress,
          walletStateInit: customWallet.walletStateInitBase64,
          publicKey: customWallet.rawPubkeyHex,
          tonProof: signTonProof({ wallet: customWallet, nonce: chReauth.json().nonce }),
        },
      });
      expect(reauthRes.statusCode).toBe(200);
      const reauthToken = reauthRes.json().token as string;
      expect(reauthToken).toBeTruthy();

      const reauthMeRes = await app.inject({
        method: "GET",
        url: "/api/auth/me",
        headers: { authorization: `Bearer ${reauthToken}` },
      });
      expect(reauthMeRes.statusCode).toBe(200);
      expect(reauthMeRes.json().user.id).toBe(customUserId);

      // 3. Disconnecting the user's last auth method is rejected with 400
      await expect(disconnectTelegramWallet(customUserId)).rejects.toMatchObject({
        statusCode: 400,
      });

      // Linking an EVM wallet allows disconnect
      await db
        .update(users)
        .set({ walletAddress: `0x${randomUUID().replace(/-/g, "").padEnd(40, "b")}` })
        .where(eq(users.id, customUserId));
      const disconnected = await disconnectTelegramWallet(customUserId);
      expect(disconnected.tonWalletAddress).toBeNull();

      // 4. Telegram WebApp initData replay within 15-min window is rejected
      const botToken = "999888:MED12_TEST_BOT_TOKEN";
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = botToken;
      const initData = buildSignedTelegramInitData({
        botToken,
        userId: Math.floor(500_000_000 + Math.random() * 400_000_000),
        username: `tg_replay_${randomUUID().slice(0, 6)}`,
      });
      const firstTg = verifyTelegramWebAppInitData(initData);
      expect(firstTg.telegramUserId).toBeTruthy();
      expect(() => verifyTelegramWebAppInitData(initData)).toThrow(/already been used/i);
    } finally {
      if (mockServer) {
        await new Promise<void>((resolve) => mockServer!.close(() => resolve()));
      }
      (env as { TON_API_URL: string }).TON_API_URL = prevTonApi;
      (env as { TELEGRAM_BOT_TOKEN: string }).TELEGRAM_BOT_TOKEN = prevBotToken;
    }
  });

  it("MED-13: bounty cancel detects indexed external contributors (contributorId IS NULL), requires BountyCancelled txHash when funded, and webhooks handle statusEnum=3/0n", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const mod = await devLogin("forkplay-mod");

    const issueNum = Math.floor(100_000 + Math.random() * 800_000);
    const onChainBountyId = computeOnChainBountyId("nora-reef", "coral-drift", issueNum);
    const [bounty] = await db
      .insert(bounties)
      .values({
        projectId: (
          await db.select().from(projects).where(eq(projects.slug, "coral-drift")).limit(1)
        )[0]!.id,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: issueNum,
        title: "MED-13 Cancel Test Bounty",
        description: "Tests NULL contributorId and cancelled webhook handling.",
        deadline: new Date(Date.now() + 7 * 86400_000),
        status: "OPEN",
        totalEscrowedUsdc: "25.000000",
        onChainBountyId,
      })
      .returning();
    createdBountyIds.push(bounty!.id);

    // Indexed external contribution with contributorId = NULL and external wallet
    await db.insert(bountyContributions).values({
      bountyId: bounty!.id,
      contributorId: null,
      contributorWallet: bob.user.walletAddress!.toLowerCase(),
      amountUsdc: "25.000000",
      txHash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "1")}`,
      refunded: false,
    });

    // Creator cancel MUST be blocked (409) because indexed external contributor exists
    const blockedCancel = await app.inject({
      method: "POST",
      url: `/api/bounties/${bounty!.id}/cancel`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {},
    });
    expect(blockedCancel.statusCode).toBe(409);

    // Even as moderator, cancelling funded on-chain bounty without BountyCancelled txHash fails (400)
    const missingTxCancel = await app.inject({
      method: "POST",
      url: `/api/bounties/${bounty!.id}/cancel`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {},
    });
    expect(missingTxCancel.statusCode).toBe(400);

    // Supplying verified BountyCancelled txHash succeeds
    const cancelTxHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "2")}` as Hex;
    createdTxHashes.push(cancelTxHash);
    const verifySpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 42,
      contractAddress: blockchainClient.contractAddresses.bountyEscrow,
      eventName: "BountyCancelled",
      args: { bountyId: onChainBountyId, caller: mod.user.walletAddress! },
    });
    try {
      const okCancel = await app.inject({
        method: "POST",
        url: `/api/bounties/${bounty!.id}/cancel`,
        headers: { authorization: `Bearer ${mod.token}` },
        payload: { txHash: cancelTxHash },
      });
      expect(okCancel.statusCode).toBe(200);
      expect(okCancel.json().bounty.status).toBe("CANCELLED");
    } finally {
      verifySpy.mockRestore();
    }

    // Webhook pr_merged with on-chain statusEnum === 3 (Cancelled) must NOT mark CLAIMED
    const issueNum2 = Math.floor(100_000 + Math.random() * 800_000);
    const prNumber2 = Math.floor(20_000 + Math.random() * 70_000);
    const onChainBountyId2 = computeOnChainBountyId("nora-reef", "coral-drift", issueNum2);
    const [bounty2] = await db
      .insert(bounties)
      .values({
        projectId: bounty!.projectId,
        creatorId: alice.user.id,
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: issueNum2,
        title: "MED-13 Cancelled On-Chain Bounty",
        description: "Tests webhook statusEnum=3 handling.",
        deadline: new Date(Date.now() + 7 * 86400_000),
        status: "OPEN",
        totalEscrowedUsdc: "10.000000",
        onChainBountyId: onChainBountyId2,
      })
      .returning();
    createdBountyIds.push(bounty2!.id);

    const bobAcc = privateKeyToAccount(SEED_ACCOUNTS.bob.privateKey);
    const prSig = await bobAcc.signMessage({
      message: buildBountyPrSigningMessage(bounty2!.id, prNumber2, bobAcc.address),
    });
    await db.insert(bountySubmissions).values({
      bountyId: bounty2!.id,
      submitterId: bob.user.id,
      prNumber: prNumber2,
      prUrl: `https://github.com/nora-reef/coral-drift/pull/${prNumber2}`,
      prAuthorWallet: bobAcc.address.toLowerCase(),
      signature: prSig,
      ciStatus: "PASSING",
      status: "PENDING",
    });

    const rpcSpy = vi
      .spyOn(blockchainClient, "isRpcAvailable")
      .mockResolvedValue({ ok: true, blockNumber: 100 });
    const readSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockResolvedValueOnce([0n, 0n, ZERO_ADDRESS, 3, false, 0n] as never);

    try {
      const hookRes = await processGithubWebhookEvent({
        eventName: "pull_request",
        payload: {
          action: "closed",
          repository: { name: "coral-drift", owner: { login: "nora-reef" } },
          sender: { login: "nora-reef" },
          pull_request: {
            number: prNumber2,
            merged: true,
            merged_at: new Date().toISOString(),
            body: `Fixes #${issueNum2}`,
            user: { login: bob.user.githubLogin! },
            merged_by: { login: "nora-reef" },
          },
        },
      });
      expect(hookRes.details.matched).toBe(false);
      expect(hookRes.details.status).toBe("CANCELLED");

      const [refreshed] = await db.select().from(bounties).where(eq(bounties.id, bounty2!.id));
      expect(refreshed?.status).toBe("CANCELLED");
    } finally {
      rpcSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it("MED-14: validates ProjectRegistered fields, BountyCreated deadline, unconditional curator/donor verification, and UpstreamSplitAttached defaultMinUpstreamBps ordering", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const dave = await devLogin("dave-curator");

    // 1. POST /api/projects rejects ProjectRegistered with non-zero parentId
    const badRootSlug = `m33b-badroot-${randomUUID().slice(0, 8)}`;
    const badRootId = computeOnChainProjectId(badRootSlug);
    const badTx = `0x${randomUUID().replace(/-/g, "").padEnd(64, "3")}` as Hex;

    const verifyProjSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 10,
      contractAddress: blockchainClient.contractAddresses.revenueSplitDag,
      eventName: "ProjectRegistered",
      args: {
        projectId: badRootId,
        payout: alice.user.walletAddress!,
        parentId: `0x${"1".repeat(64)}`, // non-zero parentId for root!
        upstreamBps: 0,
        minUpstreamBps: 1000,
      },
    });
    try {
      const badRootRes = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          slug: badRootSlug,
          title: "Bad Root",
          description: "Should fail parentId == ZERO_BYTES32 check.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "nora-reef",
          githubRepo: badRootSlug,
          txHash: badTx,
        },
      });
      expect(badRootRes.statusCode).toBe(400);

      // 1b. POST /api/projects omitting defaultMinUpstreamBps adopts ProjectRegistered event minUpstreamBps (1500)
      const adoptedSlug = `m33b-adopt-${randomUUID().slice(0, 8)}`;
      const adoptedTx = `0x${randomUUID().replace(/-/g, "").padEnd(64, "9")}` as Hex;
      createdSlugs.push(adoptedSlug);
      createdTxHashes.push(adoptedTx);
      verifyProjSpy.mockResolvedValueOnce({
        receipt: {} as never,
        log: {} as never,
        logIndex: 0,
        blockNumber: 12,
        contractAddress: blockchainClient.contractAddresses.revenueSplitDag,
        eventName: "ProjectRegistered",
        args: {
          projectId: computeOnChainProjectId(adoptedSlug),
          parentId: "0x" + "00".repeat(32),
          payout: alice.user.walletAddress!,
          upstreamBps: 0,
          minUpstreamBps: 1500,
        },
      });
      const adoptRes = await app.inject({
        method: "POST",
        url: "/api/projects",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          slug: adoptedSlug,
          title: "Adopted MinUpstream",
          description: "Omits defaultMinUpstreamBps so it adopts event minUpstreamBps.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "nora-reef",
          githubRepo: adoptedSlug,
          txHash: adoptedTx,
        },
      });
      expect(adoptRes.statusCode).toBe(201);
      const adoptedProject = adoptRes.json().project as {
        id: string;
        defaultMinUpstreamBps: number;
      };
      createdProjectIds.push(adoptedProject.id);
      expect(adoptedProject.defaultMinUpstreamBps).toBe(1500);

      // 1c. R3-SEC-LOW-08: Non-creators get uniform 404 on PENDING_BOND projects in POST /forks, POST /bounties, and GET /bounties/:id; FROZEN rejects with 403
      const onChainPendSlug = `m33b-onchain-pend-${randomUUID().slice(0, 8)}`;
      const onChainPendId = computeOnChainProjectId(onChainPendSlug);
      const [onChainPendProj] = await db
        .insert(projects)
        .values({
          creatorId: alice.user.id,
          slug: onChainPendSlug,
          title: "On-Chain Pending Bond Project",
          description: "Visible only to creator/moderator before bond posting.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "nora-reef",
          githubRepo: onChainPendSlug,
          discoveryStatus: "PENDING_BOND",
          listingBondStatus: "NONE",
          defaultMinUpstreamBps: 1000,
          onChainProjectId: onChainPendId,
        })
        .returning();
      createdProjectIds.push(onChainPendProj!.id);

      const pendForkSlug = `m33b-pend-fork-${randomUUID().slice(0, 8)}`;
      const pendForkRes = await app.inject({
        method: "POST",
        url: `/api/projects/${onChainPendSlug}/forks`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          slug: pendForkSlug,
          title: "Fork on On-Chain Pending Bond",
          description: "Non-creator must get 404 on PENDING_BOND even with onChainProjectId.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "sol-whale",
          githubRepo: pendForkSlug,
          forkType: "MOD",
          upstreamBps: 1000,
          defaultMinUpstreamBps: 1000,
        },
      });
      expect(pendForkRes.statusCode).toBe(404);

      const pendBountyNonCreatorRes = await app.inject({
        method: "POST",
        url: "/api/bounties",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: onChainPendSlug,
          githubIssueOwner: "nora-reef",
          githubIssueRepo: onChainPendSlug,
          githubIssueNumber: Math.floor(100_000 + Math.random() * 800_000),
          title: "Bounty on On-Chain Pending Bond",
          description: "Non-creator must get 404 on PENDING_BOND.",
          deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
        },
      });
      expect(pendBountyNonCreatorRes.statusCode).toBe(404);

      const pendBountyRes = await app.inject({
        method: "POST",
        url: "/api/bounties",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          projectSlug: onChainPendSlug,
          githubIssueOwner: "nora-reef",
          githubIssueRepo: onChainPendSlug,
          githubIssueNumber: Math.floor(100_000 + Math.random() * 800_000),
          title: "Creator Bounty on On-Chain Pending Bond",
          description: "Creator can create on PENDING_BOND, non-creator still gets 404.",
          deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
        },
      });
      expect(pendBountyRes.statusCode).toBe(201);
      const pendBountyId = pendBountyRes.json().bounty.id as string;
      createdBountyIds.push(pendBountyId);

      const pendBountyGetNonCreator = await app.inject({
        method: "GET",
        url: `/api/bounties/${pendBountyId}`,
        headers: { authorization: `Bearer ${dave.token}` },
      });
      expect(pendBountyGetNonCreator.statusCode).toBe(404);

      const pendBountyGetCreator = await app.inject({
        method: "GET",
        url: `/api/bounties/${pendBountyId}`,
        headers: { authorization: `Bearer ${alice.token}` },
      });
      expect(pendBountyGetCreator.statusCode).toBe(200);

      const frozenSlug = `m33b-frozen-${randomUUID().slice(0, 8)}`;
      const [frozenProj] = await db
        .insert(projects)
        .values({
          creatorId: alice.user.id,
          slug: frozenSlug,
          title: "Frozen Project",
          description: "Forking and bounties rejected with 403.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "nora-reef",
          githubRepo: frozenSlug,
          discoveryStatus: "FROZEN",
        })
        .returning();
      createdProjectIds.push(frozenProj!.id);

      const frozenForkRes = await app.inject({
        method: "POST",
        url: `/api/projects/${frozenSlug}/forks`,
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          slug: `m33b-frz-fork-${randomUUID().slice(0, 8)}`,
          title: "Fork Frozen",
          description: "Rejected with 403.",
          engine: "Godot 4",
          language: "GDScript",
          githubOwner: "sol-whale",
          githubRepo: "fork-frz",
          forkType: "MOD",
          upstreamBps: 1000,
          defaultMinUpstreamBps: 1000,
        },
      });
      expect(frozenForkRes.statusCode).toBe(403);

      const frozenBountyRes = await app.inject({
        method: "POST",
        url: "/api/bounties",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: {
          projectSlug: frozenSlug,
          githubIssueOwner: "nora-reef",
          githubIssueRepo: frozenSlug,
          githubIssueNumber: Math.floor(100_000 + Math.random() * 800_000),
          title: "Bounty Frozen",
          description: "Rejected with 403.",
          deadline: new Date(Date.now() + 7 * 86400_000).toISOString(),
        },
      });
      expect(frozenBountyRes.statusCode).toBe(403);
    } finally {
      verifyProjSpy.mockRestore();
    }

    // 2. POST /api/bounties validates deadline against BountyCreated event
    const deadlineIso = new Date(Date.now() + 5 * 86400_000).toISOString();
    const issueNum = Math.floor(100_000 + Math.random() * 800_000);
    const bountyIdHex = computeOnChainBountyId("nora-reef", "coral-drift", issueNum);
    const bountyTopics = encodeEventTopics({
      abi: bountyEscrowAbi,
      eventName: "BountyCreated",
      args: { bountyId: bountyIdHex, creator: alice.user.walletAddress as Hex },
    });
    const bountyData = encodeAbiParameters(
      [
        { name: "deadline", type: "uint64" },
        { name: "initialAmount", type: "uint256" },
      ],
      [BigInt(Math.floor(Date.now() / 1000) + 999), 10_000_000n], // mismatched deadline!
    );
    const badDeadlineSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValueOnce({
      receipt: {
        logs: [
          {
            address: blockchainClient.contractAddresses.bountyEscrow,
            topics: bountyTopics,
            data: bountyData,
            logIndex: 0,
          },
        ],
      } as never,
      log: {} as never,
      logIndex: 1,
      blockNumber: 15,
      contractAddress: blockchainClient.contractAddresses.bountyEscrow,
      eventName: "BountyFunded",
      args: {
        bountyId: bountyIdHex,
        contributor: alice.user.walletAddress!,
        amount: "10000000",
      },
    });
    try {
      const badDeadlineRes = await app.inject({
        method: "POST",
        url: "/api/bounties",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: {
          projectSlug: "coral-drift",
          githubIssueOwner: "nora-reef",
          githubIssueRepo: "coral-drift",
          githubIssueNumber: issueNum,
          title: "Mismatched Deadline Bounty",
          description: "Must fail BountyCreated deadline check.",
          deadline: deadlineIso,
          txHash: badTx,
        },
      });
      expect(badDeadlineRes.statusCode).toBe(400);
    } finally {
      badDeadlineSpy.mockRestore();
    }

    // 3. /donate derives curator from Donated event when curatorRefId omitted and rejects unauth hijack
    const donTx = `0x${randomUUID().replace(/-/g, "").padEnd(64, "4")}` as Hex;
    createdTxHashes.push(donTx);
    const [coral] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    const donSpy = vi.spyOn(blockchainClient, "verifyTxEvent").mockResolvedValue({
      receipt: {} as never,
      log: {} as never,
      logIndex: 0,
      blockNumber: 20,
      contractAddress: blockchainClient.contractAddresses.patronageVault,
      eventName: "Donated",
      args: {
        projectId: coral!.onChainProjectId!,
        donor: bob.user.walletAddress!,
        amount: "10000000",
        curator: dave.user.walletAddress!,
        curatorBps: 200,
        protocolFee: "250000",
      },
    });
    try {
      // Unauthenticated without donorWallet -> 401
      const unauthDon = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/donate",
        payload: { paymentRail: "USDC_ONCHAIN", amountUsdc: "10", txHash: donTx },
      });
      expect(unauthDon.statusCode).toBe(401);

      // Authenticated as bob without curatorRefId -> derives Dave from event AND deducts 250000 protocolFee (MED-15)!
      const bobDon = await app.inject({
        method: "POST",
        url: "/api/projects/coral-drift/donate",
        headers: { authorization: `Bearer ${bob.token}` },
        payload: { paymentRail: "USDC_ONCHAIN", amountUsdc: "10", txHash: donTx },
      });
      expect(bobDon.statusCode).toBe(201);
      expect(bobDon.json().donation.curatorRefId).toBe(dave.user.id);
      const ledger = bobDon.json().ledgerEntries as Array<{ role: string; amountUsdc: string }>;
      const curRow = ledger.find((r) => r.role === "CURATOR_POOL");
      expect(curRow?.amountUsdc).toBe("0.195000"); // 2% of (10.00 - 0.25) = 0.195000
      await db
        .delete(splitLedgerEntries)
        .where(eq(splitLedgerEntries.paymentId, bobDon.json().donation.id));
      await db.delete(donations).where(eq(donations.id, bobDon.json().donation.id));
    } finally {
      donSpy.mockRestore();
    }

    // 4. applyUpstreamSplitAttachedTx updates childProj.defaultMinUpstreamBps BEFORE recomputeDescendantSplits
    const suffix = randomUUID().slice(0, 8);
    const [pParent] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: `m14-par-${suffix}`,
        title: "M14 Parent",
        description: "Parent with 2000 minUpstreamBps.",
        engine: "Godot",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: `m14-par-${suffix}`,
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        defaultMinUpstreamBps: 2000,
      })
      .returning();
    const [pChild] = await db
      .insert(projects)
      .values({
        creatorId: bob.user.id,
        slug: `m14-ch-${suffix}`,
        title: "M14 Child",
        description: "Child initially 500 bps before attach.",
        engine: "Godot",
        language: "GDScript",
        githubOwner: "sol-whale",
        githubRepo: `m14-ch-${suffix}`,
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        defaultMinUpstreamBps: 500,
      })
      .returning();
    const [pGrand] = await db
      .insert(projects)
      .values({
        creatorId: dave.user.id,
        slug: `m14-gr-${suffix}`,
        title: "M14 Grand",
        description: "Pre-existing grandchild of child.",
        engine: "Godot",
        language: "GDScript",
        githubOwner: "dave-curator",
        githubRepo: `m14-gr-${suffix}`,
        discoveryStatus: "PUBLIC",
        listingBondStatus: "BONDED",
        defaultMinUpstreamBps: 500,
      })
      .returning();
    createdProjectIds.push(pParent!.id, pChild!.id, pGrand!.id);

    await db.insert(forkEdges).values({
      parentProjectId: pChild!.id,
      childProjectId: pGrand!.id,
      forkType: "FORK",
      verifiedLineage: true,
      upstreamBps: 2500,
    });

    await db.transaction(async (tx) => {
      await blockchainClient.applyUpstreamSplitAttachedTx(tx, {
        childProj: pChild!,
        parentProj: pParent!,
        upstreamBps: 2500,
        txHash: `0x${"a".repeat(64)}`,
      });
    });

    const [updatedChild] = await db.select().from(projects).where(eq(projects.id, pChild!.id));
    const [updatedGrand] = await db.select().from(projects).where(eq(projects.id, pGrand!.id));
    expect(updatedChild?.defaultMinUpstreamBps).toBe(2000);
    expect(updatedGrand?.defaultMinUpstreamBps).toBe(2000);
  });

  it("MED-15: resolves creatorProfiles.payoutAddress for recipientUserId and verifies protocolFeeBps() compatibility", async () => {
    const customAccount = privateKeyToAccount(generatePrivateKey());
    const [u] = await db
      .insert(users)
      .values({
        githubLogin: `med15-${randomUUID().slice(0, 6)}`,
        displayName: "Med15 Creator",
        walletAddress: privateKeyToAccount(generatePrivateKey()).address.toLowerCase(),
      })
      .returning();
    createdUserIds.push(u!.id);

    // Creator sets a separate payoutAddress via PUT /api/creators/me with valid EIP-191 proof
    const sig = await customAccount.signMessage({
      message: buildCreatorPayoutSigningMessage(u!.id, customAccount.address),
    });
    const token = (await import("../src/services/auth/session.js")).createSessionToken(u!.id);
    const putRes = await app.inject({
      method: "PUT",
      url: "/api/creators/me",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        bio: "Separate payout wallet",
        payoutAddress: customAccount.address,
        payoutSignature: sig,
      },
    });
    expect(putRes.statusCode).toBe(200);

    const [proj] = await db
      .insert(projects)
      .values({
        creatorId: u!.id,
        slug: `med15-proj-${randomUUID().slice(0, 8)}`,
        title: "MED15 Payout Project",
        description: "Tests payoutAddress resolution and protocolFeeBaseUnits.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "med15",
        githubRepo: "proj",
        discoveryStatus: "PUBLIC",
      })
      .returning();
    createdProjectIds.push(proj!.id);

    const payId = randomUUID();
    await recordSplitLedgerEntries(db, {
      paymentType: "DONATION",
      paymentId: payId,
      projectId: proj!.id,
      splitConfigId: null,
      fallbackRecipientAddress: customAccount.address.toLowerCase(),
      amountUsdc: "100.000000",
      paymentRail: "USDC_ONCHAIN",
      protocolFeeBaseUnits: 2_500_000n, // 2.50 USDC from event
    });

    const [ledgerRow] = await db
      .select()
      .from(splitLedgerEntries)
      .where(eq(splitLedgerEntries.paymentId, payId));
    expect(ledgerRow?.recipientUserId).toBe(u!.id);
    expect(ledgerRow?.amountUsdc).toBe("97.500000");

    // verifyProtocolFeeCompatibility detects on-chain mismatch cleanly
    const readSpy = vi
      .spyOn(blockchainClient.publicClient, "readContract")
      .mockResolvedValueOnce(250 as never);
    try {
      const compat = await blockchainClient.verifyProtocolFeeCompatibility({ force: true });
      expect(compat.onChainBps).toBe(250);
      expect(compat.mismatch).toBe(compat.envBps !== 250);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("MED-16: uses subscriptionPayments for renewals/windows, separates earned vs paidOut curator fees, and sums all payouts via SQL", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const dave = await devLogin("dave-curator");
    const suffix = randomUUID().slice(0, 8);

    const [aliceProj] = await db
      .insert(projects)
      .values({
        creatorId: alice.user.id,
        slug: `med16-a-${suffix}`,
        title: "MED16 Alice Game",
        description: "Tests subscriptionPayments and curator fee separation.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: `med16-a-${suffix}`,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    const [bobProj] = await db
      .insert(projects)
      .values({
        creatorId: bob.user.id,
        slug: `med16-b-${suffix}`,
        title: "MED16 Bob Game",
        description: "Alice curates this game to earn curator fees.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "sol-whale",
        githubRepo: `med16-b-${suffix}`,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    createdProjectIds.push(aliceProj!.id, bobProj!.id);

    const [tier] = await db
      .insert(projectTiers)
      .values({
        projectId: aliceProj!.id,
        name: "Supporter",
        description: "Monthly sub",
        priceUsdc: "10.000000",
      })
      .returning();

    const nowMs = Date.now();
    // Subscription started 60d ago (outside 30d window), renewed 5d ago (inside 30d window)
    const [sub] = await db
      .insert(subscriptions)
      .values({
        projectId: aliceProj!.id,
        tierId: tier!.id,
        subscriberId: bob.user.id,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "10.000000",
        curatorRefId: dave.user.id,
        status: "ACTIVE",
        startedAt: new Date(nowMs - 60 * 86400_000),
        expiresAt: new Date(nowMs + 25 * 86400_000),
        createdAt: new Date(nowMs - 60 * 86400_000),
      })
      .returning();

    await db.insert(subscriptionPayments).values([
      {
        subscriptionId: sub!.id,
        projectId: aliceProj!.id,
        tierId: tier!.id,
        subscriberId: bob.user.id,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "10.000000",
        curatorRefId: dave.user.id,
        externalPaymentId: `m16_old_${suffix}`,
        createdAt: new Date(nowMs - 60 * 86400_000),
      },
      {
        subscriptionId: sub!.id,
        projectId: aliceProj!.id,
        tierId: tier!.id,
        subscriberId: bob.user.id,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "10.000000",
        curatorRefId: dave.user.id,
        externalPaymentId: `m16_new_${suffix}`,
        createdAt: new Date(nowMs - 5 * 86400_000),
      },
    ]);

    const projAnalytics30d = await app.inject({
      method: "GET",
      url: `/api/projects/${aliceProj!.slug}/analytics?window=30d`,
    });
    expect(projAnalytics30d.statusCode).toBe(200);
    expect(projAnalytics30d.json().summary.curatorReferredGrossUsdc).toBe("10.000000");

    const projAnalyticsAll = await app.inject({
      method: "GET",
      url: `/api/projects/${aliceProj!.slug}/analytics?window=all`,
    });
    expect(projAnalyticsAll.json().summary.curatorReferredGrossUsdc).toBe("20.000000");

    // Alice pays out 0.20 CURATOR_POOL to Dave on aliceProj, and earns 1.50 CURATOR_POOL on bobProj
    await db.insert(splitLedgerEntries).values([
      {
        paymentType: "SUBSCRIPTION",
        paymentId: sub!.id,
        projectId: aliceProj!.id,
        recipientAddress: dave.user.walletAddress!.toLowerCase(),
        recipientUserId: dave.user.id,
        role: "CURATOR_POOL",
        amountUsdc: "0.200000",
        paymentRail: "FIAT_ADAPTER",
      },
      {
        paymentType: "DONATION",
        paymentId: randomUUID(),
        projectId: bobProj!.id,
        recipientAddress: alice.user.walletAddress!.toLowerCase(),
        recipientUserId: alice.user.id,
        role: "CURATOR_POOL",
        amountUsdc: "1.500000",
        paymentRail: "FIAT_ADAPTER",
      },
    ]);

    const creatorRes = await app.inject({
      method: "GET",
      url: `/api/analytics/creator/${alice.user.id}?window=30d`,
    });
    expect(creatorRes.statusCode).toBe(200);
    const summary = creatorRes.json().summary;
    expect(Number(summary.earnedCuratorFeesUsdc)).toBeGreaterThanOrEqual(1.5);
    expect(Number(summary.paidOutCuratorFeesUsdc)).toBeGreaterThanOrEqual(0.2);

    // /api/payouts/history sums across > 200 rows using SQL SUM (not capped at LIMIT 200)
    const [sumUser] = await db
      .insert(users)
      .values({
        githubLogin: `med16-sum-${suffix}`,
        displayName: "Med16 Sum User",
        walletAddress: privateKeyToAccount(generatePrivateKey()).address.toLowerCase(),
      })
      .returning();
    createdUserIds.push(sumUser!.id);
    const sumToken = (await import("../src/services/auth/session.js")).createSessionToken(
      sumUser!.id,
    );

    const bulkEntries = Array.from({ length: 205 }, () => ({
      paymentType: "DONATION",
      paymentId: randomUUID(),
      projectId: bobProj!.id,
      recipientAddress: sumUser!.walletAddress!,
      recipientUserId: sumUser!.id,
      role: "CREATOR" as const,
      amountUsdc: "1.000000",
      paymentRail: "FIAT_ADAPTER" as const,
    }));
    await db.insert(splitLedgerEntries).values(bulkEntries);

    const sumHistoryRes = await app.inject({
      method: "GET",
      url: "/api/payouts/history",
      headers: { authorization: `Bearer ${sumToken}` },
    });
    expect(sumHistoryRes.statusCode).toBe(200);
    expect(sumHistoryRes.json().ledgerEntries).toHaveLength(200);
    expect(sumHistoryRes.json().summary.totalLedgerUsdc).toBe("205.000000");
  });

  it("MED-17: withDeployerTxLock serializes cleanly with PG advisory lock and findMatchingEventInReceipt filters multi-event logs by predicate", async () => {
    const order: string[] = [];
    await Promise.all([
      blockchainClient.withDeployerTxLock(async () => {
        order.push("start-1");
        await new Promise((r) => setTimeout(r, 25));
        order.push("end-1");
      }),
      blockchainClient.withDeployerTxLock(async () => {
        order.push("start-2");
        await new Promise((r) => setTimeout(r, 10));
        order.push("end-2");
      }),
    ]);
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);

    // Batch receipt containing 2 Donated events for different projectIds
    const projId1 = computeOnChainProjectId("batch-proj-1");
    const projId2 = computeOnChainProjectId("batch-proj-2");
    const donorAddr = privateKeyToAccount(SEED_ACCOUNTS.alice.privateKey).address;

    const topics1 = encodeEventTopics({
      abi: patronageVaultAbi,
      eventName: "Donated",
      args: { projectId: projId1, donor: donorAddr },
    });
    const topics2 = encodeEventTopics({
      abi: patronageVaultAbi,
      eventName: "Donated",
      args: { projectId: projId2, donor: donorAddr },
    });
    const data1 = encodeAbiParameters(
      [
        { name: "amount", type: "uint256" },
        { name: "curator", type: "address" },
        { name: "curatorBps", type: "uint16" },
        { name: "protocolFee", type: "uint256" },
      ],
      [1_000_000n, ZERO_ADDRESS as Hex, 0, 0n],
    );
    const data2 = encodeAbiParameters(
      [
        { name: "amount", type: "uint256" },
        { name: "curator", type: "address" },
        { name: "curatorBps", type: "uint16" },
        { name: "protocolFee", type: "uint256" },
      ],
      [9_000_000n, ZERO_ADDRESS as Hex, 0, 225_000n],
    );

    const matched2 = blockchainClient.findMatchingEventInReceipt({
      receipt: {
        blockNumber: 55n,
        logs: [
          {
            address: blockchainClient.contractAddresses.patronageVault,
            topics: topics1,
            data: data1,
            logIndex: 0,
          },
          {
            address: blockchainClient.contractAddresses.patronageVault,
            topics: topics2,
            data: data2,
            logIndex: 1,
          },
        ],
      } as never,
      contractAddress: blockchainClient.contractAddresses.patronageVault,
      abi: patronageVaultAbi,
      expectedEventNames: ["Donated"],
      predicate: (args) =>
        typeof args.projectId === "string" &&
        args.projectId.toLowerCase() === projId2.toLowerCase(),
    });
    expect(matched2).not.toBeNull();
    expect(matched2?.logIndex).toBe(1);
    expect(matched2?.args.amount).toBe("9000000");
    expect(matched2?.args.protocolFee).toBe("225000");
  });

  it("LOW-03, LOW-04, LOW-05: caps slugReservations to 5/user, gates /api/transfers/recipients with auth + omits wallets, and requires X-GitHub-Delivery", async () => {
    const alice = await devLogin("nora-reef");

    // LOW-03: 5 slug reservations succeed, 6th returns 429
    const [capUser] = await db
      .insert(users)
      .values({
        githubLogin: `low03-${randomUUID().slice(0, 6)}`,
        displayName: "Low03 Cap User",
        walletAddress: privateKeyToAccount(generatePrivateKey()).address.toLowerCase(),
      })
      .returning();
    createdUserIds.push(capUser!.id);
    const capToken = (await import("../src/services/auth/session.js")).createSessionToken(
      capUser!.id,
    );

    for (let i = 0; i < 5; i++) {
      const slug = `low03-cap-${i}-${randomUUID().slice(0, 6)}`;
      createdSlugs.push(slug);
      const res = await app.inject({
        method: "POST",
        url: "/api/projects/registration-sig",
        headers: { authorization: `Bearer ${capToken}` },
        payload: { slug, upstreamBps: 0, minUpstreamBps: 1000 },
      });
      expect(res.statusCode).toBe(200);
    }

    const sixthSlug = `low03-cap-5-${randomUUID().slice(0, 6)}`;
    createdSlugs.push(sixthSlug);
    const sixthRes = await app.inject({
      method: "POST",
      url: "/api/projects/registration-sig",
      headers: { authorization: `Bearer ${capToken}` },
      payload: { slug: sixthSlug, upstreamBps: 0, minUpstreamBps: 1000 },
    });
    expect(sixthRes.statusCode).toBe(429);

    // LOW-04: /api/transfers/recipients requires auth and omits sensitive wallet fields
    const unauthRecip = await app.inject({
      method: "GET",
      url: "/api/transfers/recipients?q=sol",
    });
    expect(unauthRecip.statusCode).toBe(401);

    const authRecip = await app.inject({
      method: "GET",
      url: "/api/transfers/recipients?q=sol_ton",
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(authRecip.statusCode).toBe(200);
    const recips = authRecip.json().recipients as Array<Record<string, unknown>>;
    expect(recips.length).toBeGreaterThanOrEqual(1);
    for (const r of recips) {
      expect(r.walletAddress).toBeUndefined();
      expect(r.tonWalletAddress).toBeUndefined();
    }

    // LOW-05: POST /api/webhooks/github without X-GitHub-Delivery returns 400
    const bodyStr = JSON.stringify({
      repository: { name: "coral-drift", owner: { login: "nora-reef" } },
    });
    const sig = signGithubPayload(bodyStr, env.GITHUB_WEBHOOK_SECRET);
    const missingDeliveryRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "fork",
        "x-hub-signature-256": sig,
      },
      payload: bodyStr,
    });
    expect(missingDeliveryRes.statusCode).toBe(400);
  });
});
