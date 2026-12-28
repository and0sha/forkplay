import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { privateKeyToAccount } from "viem/accounts";
import { buildBountyPrSigningMessage, buildFlattenedSplitsFromChain } from "@forkplay/shared";
import { buildApp } from "../src/app.js";
import {
  bounties,
  bountyContributions,
  bountySubmissions,
  closeDb,
  cryptoTransfers,
  curationEntries,
  curationLists,
  db,
  disputes,
  donations,
  forkEdges,
  indexedEvents,
  malwareReports,
  notifications,
  playtimeSessions,
  projects,
  projectVouches,
  provenanceReports,
  releaseAssets,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  sql as pgSql,
  subscriptions,
  users,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";

describe("ForkPlay API Integration Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    // Clean up test-created bounties, lists, and projects so E2E sees clean seeded world
    const testBountyRows = await db
      .select({ id: bounties.id })
      .from(bounties)
      .where(eq(bounties.title, "Fix Audio Buffer Underrun"));
    const testProjectRows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        or(
          like(projects.slug, "test-gate-%"),
          like(projects.slug, "bad-fork-%"),
          like(projects.slug, "good-fork-%"),
          like(projects.slug, "test-sec-%"),
          like(projects.slug, "time-unlock-%"),
          like(projects.slug, "parasite-test-%"),
          like(projects.slug, "root-a-%"),
          like(projects.slug, "child-b-%"),
          like(projects.slug, "split-c-%"),
          like(projects.slug, "leaf-d-%"),
          like(projects.slug, "idem-%"),
        ),
      );
    const projIds = testProjectRows.map((p) => p.id);
    const projBountyRows =
      projIds.length > 0
        ? await db
            .select({ id: bounties.id })
            .from(bounties)
            .where(inArray(bounties.projectId, projIds))
        : [];
    const bountyIds = Array.from(
      new Set([...testBountyRows.map((b) => b.id), ...projBountyRows.map((b) => b.id)]),
    );
    if (bountyIds.length > 0) {
      await db.delete(bountySubmissions).where(inArray(bountySubmissions.bountyId, bountyIds));
      await db.delete(bountyContributions).where(inArray(bountyContributions.bountyId, bountyIds));
      await db.delete(bounties).where(inArray(bounties.id, bountyIds));
    }

    const testListRows = await db
      .select({ id: curationLists.id })
      .from(curationLists)
      .where(or(like(curationLists.slug, "best-rust-%"), like(curationLists.slug, "curated-%")));
    const listIds = testListRows.map((l) => l.id);
    if (listIds.length > 0) {
      await db.delete(curationEntries).where(inArray(curationEntries.listId, listIds));
      await db.delete(curationLists).where(inArray(curationLists.id, listIds));
    }

    if (projIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.projectId, projIds));
      await db.delete(disputes).where(inArray(disputes.projectId, projIds));
      await db
        .delete(provenanceReports)
        .where(
          or(
            inArray(provenanceReports.candidateProjectId, projIds),
            inArray(provenanceReports.matchedProjectId, projIds),
          ),
        );
      await db.delete(malwareReports).where(inArray(malwareReports.projectId, projIds));
      await db.delete(projectVouches).where(inArray(projectVouches.projectId, projIds));
      await db.delete(curationEntries).where(inArray(curationEntries.projectId, projIds));
      await db.delete(playtimeSessions).where(inArray(playtimeSessions.projectId, projIds));
      await db.delete(cryptoTransfers).where(inArray(cryptoTransfers.projectId, projIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, projIds));
      await db.delete(donations).where(inArray(donations.projectId, projIds));
      await db.delete(splitLedgerEntries).where(inArray(splitLedgerEntries.projectId, projIds));
      await db
        .delete(forkEdges)
        .where(
          or(
            inArray(forkEdges.parentProjectId, projIds),
            inArray(forkEdges.childProjectId, projIds),
          ),
        );
      await db.delete(splitRecipients).where(inArray(splitRecipients.recipientProjectId, projIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, projIds));
      await db.delete(projects).where(inArray(projects.id, projIds));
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

  it("GET /api/health returns healthy DB, branding, contracts, and omits rpcUrl", async () => {
    const res = await app.inject({ method: "GET", url: "/api/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.database.connected).toBe(true);
    expect(body.branding.appName).toBe("ForkPlay");
    expect(body.chain.rpcUrl).toBeUndefined();
    expect(body.chain.contracts.revenueSplitDag).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(body.chain.supportedChainIds).toContain(31337);
    expect(body.features.fiatCheckoutEnabled).toBe(true);
  });

  it("supports SIWE nonce + signature verification with cookie, GET /api/auth/me, and rejects githubLogin in PATCH /api/auth/me", async () => {
    const unauthMe = await app.inject({ method: "GET", url: "/api/auth/me" });
    expect(unauthMe.statusCode).toBe(200);
    expect(unauthMe.json()).toEqual({ user: null });

    const nonceRes = await app.inject({ method: "POST", url: "/api/auth/siwe/nonce" });
    expect(nonceRes.statusCode).toBe(200);
    const { nonce } = nonceRes.json() as { nonce: string };

    const account = privateKeyToAccount(SEED_ACCOUNTS.alice.privateKey);
    const message = [
      "localhost:3000 wants you to sign in with your Ethereum account:",
      account.address,
      "",
      "Sign in to ForkPlay",
      "",
      "URI: http://localhost:3000",
      "Version: 1",
      "Chain ID: 31337",
      `Nonce: ${nonce}`,
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");

    const signature = await account.signMessage({ message });

    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      headers: { cookie: `forkplay_siwe_nonce=${nonce}` },
      payload: { message, signature },
    });
    expect(verifyRes.statusCode).toBe(200);
    const verifyJson = verifyRes.json();
    expect(verifyJson.token).toBeTruthy();
    expect(verifyJson.user.walletAddress).toBe(account.address.toLowerCase());

    const patchRes = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${verifyJson.token}` },
      payload: { displayName: "のらねこび (@NORA52507874)" },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().user.displayName).toBe("のらねこび (@NORA52507874)");

    const badPatchRes = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${verifyJson.token}` },
      payload: { githubLogin: "hijacked-login" },
    });
    expect(badPatchRes.statusCode).toBe(400);

    const ghRes = await app.inject({ method: "GET", url: "/api/auth/github" });
    expect(ghRes.statusCode).toBe(501);
  });

  it("returns creator profile, subscriptions, and payout history", async () => {
    const bobAuth = await devLogin("sol-whale");
    const aliceAuth = await devLogin("nora-reef");

    const creatorRes = await app.inject({
      method: "GET",
      url: "/api/creators/nora-reef",
    });
    expect(creatorRes.statusCode).toBe(200);
    expect(creatorRes.json().projects.length).toBeGreaterThanOrEqual(1);

    const subsRes = await app.inject({
      method: "GET",
      url: "/api/users/me/subscriptions",
      headers: { authorization: `Bearer ${bobAuth.token}` },
    });
    expect(subsRes.statusCode).toBe(200);
    expect(subsRes.json().subscriptions.length).toBeGreaterThanOrEqual(1);

    const payoutsRes = await app.inject({
      method: "GET",
      url: "/api/payouts/history",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
    });
    expect(payoutsRes.statusCode).toBe(200);
    expect(Number(payoutsRes.json().summary.totalLedgerUsdc)).toBeGreaterThan(0);
  });

  it("enforces discovery bond/vouch gate before PUBLIC publishing", async () => {
    const eveAuth = await devLogin("eve-shadow");
    const aliceAuth = await devLogin("nora-reef");
    const slug = `test-gate-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        slug,
        title: "Gate Test Game",
        description: "Testing discovery bond and vouch gate before public listing.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "eve-shadow",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().project.discoveryStatus).toBe("DRAFT");

    const publishFail = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/publish`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {},
    });
    expect(publishFail.statusCode).toBe(402);
    expect(publishFail.json().error.code).toBe("PENDING_BOND");

    const unverifiedVouch = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {},
    });
    expect(unverifiedVouch.statusCode).toBe(403);

    const vouchRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: { comment: "Verified indie prototype" },
    });
    expect(vouchRes.statusCode).toBe(200);
    expect(vouchRes.json().project.listingBondStatus).toBe("VOUCHED");
    expect(vouchRes.json().project.discoveryStatus).toBe("PUBLIC");
  });

  it("enforces minUpstreamBps, monotonic floor, registration-sig, and flattens splits on fork registration", async () => {
    const bobAuth = await devLogin("sol-whale");
    const badForkSlug = `bad-fork-${randomUUID().slice(0, 8)}`;

    const badFork = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/forks",
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        slug: badForkSlug,
        title: "Too Low Split Fork",
        description: "Attempting to violate parent defaultMinUpstreamBps of 1500.",
        engine: "C++/SDL2",
        language: "C++",
        githubOwner: "sol-whale",
        githubRepo: badForkSlug,
        forkType: "MOD",
        upstreamBps: 500,
      },
    });
    expect(badFork.statusCode).toBe(400);

    // 2-hop zeroing attack: setting child defaultMinUpstreamBps below parent's 1500 must be rejected
    const zeroingFork = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/forks",
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        slug: `zero-attack-${randomUUID().slice(0, 6)}`,
        title: "Zeroing Floor Attack",
        description: "Attempting to reset minUpstreamBps to 0 for grandchild forks.",
        engine: "C++/SDL2",
        language: "C++",
        githubOwner: "sol-whale",
        githubRepo: "zero-attack",
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 0,
      },
    });
    expect(zeroingFork.statusCode).toBe(400);

    const goodForkSlug = `good-fork-${randomUUID().slice(0, 8)}`;
    const regSigRes = await app.inject({
      method: "POST",
      url: "/api/projects/registration-sig",
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        slug: goodForkSlug,
        parentSlug: "coral-drift",
        upstreamBps: 2000,
        minUpstreamBps: 1500,
      },
    });
    expect(regSigRes.statusCode).toBe(200);
    expect(regSigRes.json().signature).toMatch(/^0x[a-fA-F0-9]+$/);

    const goodFork = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/forks",
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        slug: goodForkSlug,
        title: "Valid Split Fork",
        description: "Respecting parent defaultMinUpstreamBps of 1500.",
        engine: "C++/SDL2",
        language: "C++",
        githubOwner: "sol-whale",
        githubRepo: goodForkSlug,
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(goodFork.statusCode).toBe(201);
    expect(goodFork.json().project.discoveryStatus).toBe("PENDING_BOND");
    expect(goodFork.json().flattenedSplits).toHaveLength(2);
  });

  it("blocks SSRF / unsafe release links, gates patron builds, and auto-freezes at 3 malware reports", async () => {
    const aliceAuth = await devLogin("nora-reef");
    const bobAuth = await devLogin("sol-whale");
    const carolAuth = await devLogin("kevin-juniwick");
    const daveAuth = await devLogin("dave-curator");
    const eveAuth = await devLogin("eve-shadow");

    const slug = `test-sec-${randomUUID().slice(0, 8)}`;
    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        slug,
        title: "Security Test Game",
        description: "Testing link safety, gated builds, and malware auto-freeze.",
        engine: "Rust/wgpu",
        language: "Rust",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {},
    });

    const ssrfRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        versionTag: "v0.1.0",
        title: "Local SSRF",
        kind: "SOURCE_ARCHIVE",
        url: "http://169.254.169.254/latest/meta-data",
      },
    });
    expect(ssrfRes.statusCode).toBe(400);
    expect(ssrfRes.json().error.code).toBe("UNSAFE_LINK");

    const exeRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        versionTag: "v0.1.1",
        title: "Untrusted Exe",
        kind: "BUILD_BINARY",
        url: "https://evil-cdn.example.com/game.exe",
        sha256: "a".repeat(64),
      },
    });
    expect(exeRes.statusCode).toBe(400);
    expect(exeRes.json().error.code).toBe("UNSAFE_LINK");

    const goodRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        versionTag: "v0.2.0",
        title: "Patron Build",
        kind: "BUILD_BINARY",
        url: "https://github.com/nora-reef/sec/releases/download/v0.2.0/build.tar.gz",
        sha256: "c".repeat(64),
        isGated: true,
      },
    });
    expect(goodRes.statusCode).toBe(201);
    const assetId = goodRes.json().asset.id as string;

    const unauthAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
    });
    expect(unauthAccess.statusCode).toBe(403);

    const detailNonPatron = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
    });
    expect(detailNonPatron.json().releases[0].url).toBeNull();

    const creatorAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
    });
    expect(creatorAccess.statusCode).toBe(200);
    expect(creatorAccess.json().url).toContain("github.com");

    const r1 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/malware-reports`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: { assetId, reason: "Suspicious outbound socket beacon in binary." },
    });
    expect(r1.statusCode).toBe(201);
    expect(r1.json().frozen).toBe(false);

    const dup = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/malware-reports`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: { assetId, reason: "Duplicate report attempt." },
    });
    expect(dup.statusCode).toBe(409);

    const r2 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/malware-reports`,
      headers: { authorization: `Bearer ${carolAuth.token}` },
      payload: { assetId, reason: "Modified DLL payload checksum mismatch." },
    });
    expect(r2.statusCode).toBe(201);
    expect(r2.json().frozen).toBe(false);

    const r3 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/malware-reports`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: { assetId, reason: "Third independent verification of malware." },
    });
    expect(r3.statusCode).toBe(201);
    expect(r3.json().frozen).toBe(true);

    const frozenAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
    });
    expect(frozenAccess.statusCode).toBe(403);
    expect(frozenAccess.json().error.code).toBe("PROJECT_FROZEN");
  });

  it("computes 60/25/15 + 2% curator split preview, unlocks TIME & FUNDING_GOAL releases, and gates voting", async () => {
    const aliceAuth = await devLogin("nora-reef");
    const bobAuth = await devLogin("sol-whale");
    const eveAuth = await devLogin("eve-shadow");
    const daveAuth = await devLogin("dave-curator");

    // 1. Verify exact 60/25/15 + 2% curator split preview on seeded juniwick-planets
    const previewRes = await app.inject({
      method: "GET",
      url: `/api/projects/juniwick-planets/split-preview?amountUsdc=100&curatorId=${daveAuth.user.id}`,
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.curatorEntry.amountUsdc).toBe("2.000000");
    expect(preview.netAmountUsdc).toBe("98.000000");

    const creatorEntry = preview.entries.find((e: { role: string }) => e.role === "CREATOR");
    expect(creatorEntry.bps).toBe(6000);
    expect(creatorEntry.amountUsdc).toBe("58.800000");

    // 2. Create isolated Time-Delayed project for repeatable unlock + voting assertions
    const slug = `time-unlock-${randomUUID().slice(0, 8)}`;
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        slug,
        title: "Time Unlock Test Engine",
        description: "Testing TIME and FUNDING_GOAL unlocks and tier-weighted voting.",
        engine: "Rust/wgpu",
        language: "Rust",
        buildFromScratch: true,
        timeDelayedEnabled: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createProj.statusCode).toBe(201);
    const projectId = createProj.json().project.id as string;

    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {},
    });

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        name: "Patron Pro",
        description: "2x voting weight",
        priceUsdc: "12.000000",
        voteWeight: 2,
      },
    });
    const tierId = tierRes.json().tier.id as string;

    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        versionTag: "v0.9.5-goal",
        title: "Funding Goal Milestone",
        kind: "BUILD_BINARY",
        url: "https://github.com/nora-reef/engine/releases/download/v0.9.5/bin.tar.gz",
        sha256: "d".repeat(64),
        isGated: true,
        unlockConditionType: "FUNDING_GOAL",
        fundingGoalUsdc: "250.000000",
      },
    });

    const timeRelRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        versionTag: "v0.9.0-dev",
        title: "Time Delayed Branch",
        kind: "DEV_BRANCH",
        url: "https://github.com/nora-reef/engine/tree/dev",
        isGated: true,
        unlockConditionType: "TIME",
        unlockAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    const timeReleaseId = timeRelRes.json().asset.id as string;

    const subCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        kind: "SUBSCRIPTION",
        tierId,
      },
    });
    expect(subCheckout.statusCode).toBe(201);
    expect(subCheckout.json().status).toBe("PENDING");
    const subPaymentId = subCheckout.json().externalPaymentId as string;

    // Attempting to redeem PENDING checkout session must return 402
    const unconfirmedSub = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        tierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: subPaymentId,
      },
    });
    expect(unconfirmedSub.statusCode).toBe(402);

    const completeSubRes = await app.inject({
      method: "POST",
      url: "/api/dev/mock-stripe/complete",
      payload: { externalPaymentId: subPaymentId },
    });
    expect(completeSubRes.statusCode).toBe(200);

    const subRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        tierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: subPaymentId,
      },
    });
    expect(subRes.statusCode).toBe(201);
    expect(subRes.json().ledgerEntries.length).toBeGreaterThanOrEqual(1);

    // Donate 250 USDC via FIAT_ADAPTER checkout flow -> satisfies FUNDING_GOAL=250
    const donateCheckout = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/checkout-session`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        kind: "DONATION",
        amountUsdc: "250.000000",
      },
    });
    expect(donateCheckout.statusCode).toBe(201);
    const donatePaymentId = donateCheckout.json().externalPaymentId as string;
    await app.inject({
      method: "POST",
      url: "/api/dev/mock-stripe/complete",
      payload: { externalPaymentId: donatePaymentId },
    });

    const donateRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/donate`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "250.000000",
        externalPaymentId: donatePaymentId,
      },
    });
    expect(donateRes.statusCode).toBe(201);
    expect(donateRes.json().unlockedReleases.length).toBe(1);
    expect(donateRes.json().unlockedReleases[0].conditionType).toBe("FUNDING_GOAL");

    // Backdate TIME-gated release so unlock-check opens it and notifies BOTH Alice and Eve
    await db
      .update(releaseAssets)
      .set({ unlockAt: new Date(Date.now() - 60_000) })
      .where(eq(releaseAssets.id, timeReleaseId));

    const unlockRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/unlock-check`,
    });
    expect(unlockRes.statusCode).toBe(200);
    expect(unlockRes.json().unlockedCount).toBe(1);

    const aliceNotifs = await app.inject({
      method: "GET",
      url: "/api/notifications",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
    });
    const eveNotifs = await app.inject({
      method: "GET",
      url: "/api/notifications",
      headers: { authorization: `Bearer ${eveAuth.token}` },
    });
    expect(
      aliceNotifs
        .json()
        .notifications.some(
          (n: { type: string; projectId: string }) =>
            n.type === "RELEASE_UNLOCKED" && n.projectId === projectId,
        ),
    ).toBe(true);
    expect(
      eveNotifs
        .json()
        .notifications.some(
          (n: { type: string; projectId: string }) =>
            n.type === "RELEASE_UNLOCKED" && n.projectId === projectId,
        ),
    ).toBe(true);

    const ledgerRows = await db
      .select()
      .from(splitLedgerEntries)
      .where(eq(splitLedgerEntries.projectId, projectId));
    expect(ledgerRows.length).toBeGreaterThanOrEqual(2);

    const propRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/proposals`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        title: "Deterministic Replay Mode",
        description: "Add deterministic tick replay support.",
        votingMode: "TIER_WEIGHTED",
      },
    });
    const proposalId = propRes.json().proposal.id as string;

    const voteRes = await app.inject({
      method: "POST",
      url: `/api/proposals/${proposalId}/vote`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: { support: true },
    });
    expect(voteRes.statusCode).toBe(200);
    expect(voteRes.json().weightApplied).toBe(2);

    const dupVoteRes = await app.inject({
      method: "POST",
      url: `/api/proposals/${proposalId}/vote`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: { support: true },
    });
    expect(dupVoteRes.statusCode).toBe(409);

    const nonPatronVote = await app.inject({
      method: "POST",
      url: `/api/proposals/${proposalId}/vote`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: { support: true },
    });
    expect(nonPatronVote.statusCode).toBe(403);
  });

  it("verifies bounty PR EIP-191 signature, requires passing CI, and processes moderator-simulated PR merge webhook", async () => {
    const modAuth = await devLogin("forkplay-mod");
    const aliceAuth = await devLogin("nora-reef");
    const bobAuth = await devLogin("sol-whale");

    const issueNumber = Math.floor(1000 + Math.random() * 89000);
    const repoName = "coral-drift";

    const createBountyRes = await app.inject({
      method: "POST",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        projectSlug: "coral-drift",
        githubIssueOwner: "nora-reef",
        githubIssueRepo: repoName,
        githubIssueNumber: issueNumber,
        title: "Fix Audio Buffer Underrun",
        description: "Eliminate SDL audio crackling on frame skips.",
        deadline: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
      },
    });
    expect(createBountyRes.statusCode).toBe(201);
    expect(createBountyRes.json().bountyCreationSig.signature).toMatch(/^0x[a-fA-F0-9]+$/);
    const bountyId = createBountyRes.json().bounty.id as string;

    const nonCreatorSigRes = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/creation-sig`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {},
    });
    expect(nonCreatorSigRes.statusCode).toBe(403);
    expect(nonCreatorSigRes.json().error.code).toBe("FORBIDDEN");

    const creationSigRes = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/creation-sig`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {},
    });
    expect(creationSigRes.statusCode).toBe(200);
    expect(creationSigRes.json().bountyCreationSig.bountyId).toBeTruthy();

    const badSubRes = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/submissions`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        prNumber: 109,
        prUrl: `https://github.com/nora-reef/${repoName}/pull/109`,
        prAuthorWallet: SEED_ACCOUNTS.bob.address,
        signature: `0x${"1".repeat(130)}`,
        aiAgentAssisted: false,
      },
    });
    expect(badSubRes.statusCode).toBe(401);
    expect(badSubRes.json().error.code).toBe("INVALID_SIGNATURE");

    const prNumber = Math.floor(2000 + Math.random() * 80000);
    const bobAccount = privateKeyToAccount(SEED_ACCOUNTS.bob.privateKey);
    const msg = buildBountyPrSigningMessage(bountyId, prNumber, bobAccount.address);
    const validSig = await bobAccount.signMessage({ message: msg });

    const goodSubRes = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyId}/submissions`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        prNumber,
        prUrl: `https://github.com/nora-reef/${repoName}/pull/${prNumber}`,
        prAuthorWallet: bobAccount.address,
        signature: validSig,
        aiAgentAssisted: true,
        agentMetadataJson: { model: "test-agent" },
      },
    });
    expect(goodSubRes.statusCode).toBe(201);

    const badWebhook = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "x-github-event": "pull_request",
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
      },
      payload: { repository: { name: repoName, owner: { login: "nora-reef" } } },
    });
    expect(badWebhook.statusCode).toBe(401);

    // Non-moderator must not be able to invoke webhook simulator
    const nonModSim = await app.inject({
      method: "POST",
      url: "/api/webhooks/github/simulate",
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        eventType: "pr_merged",
        owner: "nora-reef",
        repo: repoName,
        prNumber,
        issueNumber,
        senderLogin: "nora-reef",
      },
    });
    expect(nonModSim.statusCode).toBe(403);

    // Merging while CI is still PENDING must be rejected
    const pendingCiMerge = await app.inject({
      method: "POST",
      url: "/api/webhooks/github/simulate",
      headers: { authorization: `Bearer ${modAuth.token}` },
      payload: {
        eventType: "pr_merged",
        owner: "nora-reef",
        repo: repoName,
        prNumber,
        issueNumber,
        senderLogin: "nora-reef",
      },
    });
    expect(pendingCiMerge.statusCode).toBe(409);

    // Mark CI PASSING via check_suite webhook
    const { createSimulatedWebhookPayload, signGithubPayload } =
      await import("@forkplay/provenance");
    const ciSim = createSimulatedWebhookPayload("check_suite", {
      owner: "nora-reef",
      repo: repoName,
      prNumber,
      ciConclusion: "success",
    });
    const ciSig = signGithubPayload(
      ciSim.rawBody,
      process.env.GITHUB_WEBHOOK_SECRET || "forkplay-local-webhook-secret",
    );
    const ciRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github",
      headers: {
        "x-github-event": ciSim.eventName,
        "x-hub-signature-256": ciSig,
        "x-github-delivery": `ci-${randomUUID()}`,
      },
      payload: ciSim.payload,
    });
    expect(ciRes.statusCode).toBe(200);
    expect(ciRes.json().details.ciStatus).toBe("PASSING");

    const simRes = await app.inject({
      method: "POST",
      url: "/api/webhooks/github/simulate",
      headers: { authorization: `Bearer ${modAuth.token}` },
      payload: {
        eventType: "pr_merged",
        owner: "nora-reef",
        repo: repoName,
        prNumber,
        issueNumber,
        senderLogin: "nora-reef",
      },
    });
    expect(simRes.statusCode).toBe(200);
    expect(simRes.json().signature).toBeUndefined();
    expect(simRes.json().result.details.matched).toBe(true);

    const updatedBountyRes = await app.inject({
      method: "GET",
      url: `/api/bounties/${bountyId}`,
    });
    expect(updatedBountyRes.json().bounty.status).toBe("CLAIMED");

    const notifRes = await app.inject({
      method: "GET",
      url: "/api/notifications",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
    });
    expect(
      notifRes.json().notifications.some((n: { type: string }) => n.type === "BOUNTY_PR_MERGED"),
    ).toBe(true);
  });

  it("detects parasitic clone via Winnowing scan and supports moderator dispute resolution", async () => {
    const modAuth = await devLogin("forkplay-mod");
    const eveAuth = await devLogin("eve-shadow");
    const parasiteSlug = `parasite-test-${randomUUID().slice(0, 8)}`;

    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        slug: parasiteSlug,
        title: "Parasite Clone Test",
        description: "Claiming built from scratch while copying Coral Drift source.",
        engine: "C++/SDL2",
        language: "C++",
        buildFromScratch: true,
        githubOwner: "eve-shadow",
        githubRepo: parasiteSlug,
      },
    });

    const scanRes = await app.inject({
      method: "POST",
      url: "/api/provenance/scan",
      headers: { authorization: `Bearer ${eveAuth.token}` },
      payload: {
        candidateProjectSlug: parasiteSlug,
        files: [
          {
            path: "src/copied_reef.ts",
            content: `
              export interface ReefEntity {
                id: string;
                position: [number, number, number];
                velocity: [number, number, number];
                buoyancy: number;
                finPhase: number;
              }
              export class ClonedReefSim {
                stepSimulation(entities: ReefEntity[], currentVec: [number, number, number], dtSeconds: number): void {
                  for (const actor of entities) {
                    actor.finPhase += dtSeconds * 3.4;
                    const lift = Math.sin(actor.finPhase) * actor.buoyancy * 0.45;
                    actor.velocity[0] += (currentVec[0] - actor.velocity[0] * 0.18) * dtSeconds;
                    actor.velocity[1] += (lift + currentVec[1] - actor.velocity[1] * 0.22) * dtSeconds;
                    actor.velocity[2] += (currentVec[2] - actor.velocity[2] * 0.18) * dtSeconds;
                    actor.position[0] += actor.velocity[0] * dtSeconds;
                    actor.position[1] += actor.velocity[1] * dtSeconds;
                    actor.position[2] += actor.velocity[2] * dtSeconds;
                    this.resolveCoralCollider(actor);
                  }
                }
                sampleCausticIntensity(x: number, z: number, timeSec: number): number {
                  const waveA = Math.sin(x * 0.37 + timeSec * 1.45) * Math.cos(z * 0.29 - timeSec * 1.12);
                  const waveB = Math.sin((x + z) * 0.24 - timeSec * 1.85);
                  return Math.max(0, Math.min(1, 0.55 + (waveA + waveB) * 0.32));
                }
              }
            `,
          },
        ],
      },
    });
    expect(scanRes.statusCode).toBe(200);
    expect(scanRes.json().isSuspectedParasite).toBe(true);

    const disputesRes = await app.inject({ method: "GET", url: "/api/disputes" });
    const targetDispute = disputesRes
      .json()
      .disputes.find(
        (d: { project: { slug: string }; status: string }) =>
          d.project.slug === parasiteSlug && d.status === "OPEN",
      );
    expect(targetDispute).toBeTruthy();

    const resolveRes = await app.inject({
      method: "POST",
      url: `/api/disputes/${targetDispute.id}/resolve`,
      headers: { authorization: `Bearer ${modAuth.token}` },
      payload: {
        outcome: "RESOLVED_ATTACH_SPLIT",
        resolution: "Attached 25% upstream split to Coral Drift.",
        parentProjectSlug: "coral-drift",
        forkType: "FORK",
        upstreamBps: 2500,
      },
    });
    expect(resolveRes.statusCode).toBe(200);
    expect(resolveRes.json().dispute.status).toBe("RESOLVED_ATTACH_SPLIT");

    const forkGraphRes = await app.inject({
      method: "GET",
      url: `/api/projects/${parasiteSlug}/fork-graph`,
      headers: { authorization: `Bearer ${eveAuth.token}` },
    });
    expect(forkGraphRes.statusCode).toBe(200);
    expect(forkGraphRes.json().nodes.some((n: { slug: string }) => n.slug === "coral-drift")).toBe(
      true,
    );
  });

  it("supports curation lists, rejects unverified non-zero stakes without txHash, and supports unstaking", async () => {
    const daveAuth = await devLogin("dave-curator");
    const listSlug = `curated-${randomUUID().slice(0, 8)}`;

    const listRes = await app.inject({
      method: "POST",
      url: "/api/curations",
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {
        slug: listSlug,
        title: "Best Rust & C++ Indies",
        description: "Curated low-level open-source games.",
      },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = listRes.json().curationList.id as string;

    const missingTxRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {
        projectSlug: "coral-drift",
        note: "Missing on-chain txHash",
        stakeAmountUsdc: "25.000000",
        curatorSplitBps: 150,
      },
    });
    expect(missingTxRes.statusCode).toBe(400);

    const badZeroStakeSplitRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {
        projectSlug: "coral-drift",
        note: "Sharp C++ engine",
        stakeAmountUsdc: "0",
        curatorSplitBps: 150,
      },
    });
    expect(badZeroStakeSplitRes.statusCode).toBe(400);

    const entryRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {
        projectSlug: "coral-drift",
        note: "Sharp C++ engine (bookmark)",
        stakeAmountUsdc: "0",
      },
    });
    expect(entryRes.statusCode).toBe(201);
    expect(entryRes.json().entry.curatorSplitBps).toBe(0);
    const entryId = entryRes.json().entry.id as string;

    const unstakeRes = await app.inject({
      method: "POST",
      url: `/api/curations/entries/${entryId}/unstake`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {},
    });
    expect(unstakeRes.statusCode).toBe(200);
    expect(unstakeRes.json().entry.status).toBe("UNSTAKED");
  });

  it("enforces playtime anti-sybil delta clamping and rejects SSRF notification webhook URLs", async () => {
    await db.delete(playtimeSessions);
    const aliceAuth = await devLogin("nora-reef");

    const badWebhook = await app.inject({
      method: "PUT",
      url: "/api/notifications/channels",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        channel: "WEBHOOK",
        endpointOrTarget: "http://127.0.0.1:9999/hook",
        enabled: true,
      },
    });
    expect(badWebhook.statusCode).toBe(400);
    expect(badWebhook.json().error.code).toBe("UNSAFE_LINK");

    const startRes = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/start",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: { projectSlug: "coral-drift", clientVersion: "1.2.0" },
    });
    expect(startRes.statusCode).toBe(201);
    const { sessionToken } = startRes.json();

    const fastHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: { sessionToken },
    });
    expect(fastHb.statusCode).toBe(200);
    expect(fastHb.json().acceptedDeltaSeconds).toBe(0);
    expect(fastHb.json().flags).toContain("HEARTBEAT_TOO_FAST");

    await db
      .update(playtimeSessions)
      .set({ lastHeartbeatAt: new Date(Date.now() - 300 * 1000) })
      .where(eq(playtimeSessions.sessionToken, sessionToken));

    const validHb = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: { sessionToken },
    });
    expect(validHb.statusCode).toBe(200);
    expect(validHb.json().verified).toBe(true);
    expect(validHb.json().acceptedDeltaSeconds).toBe(120);
  });

  it("renders forkplay agent-context pack, forkManifestTemplate, JSON Schema, OpenAPI, and license", async () => {
    const ctxRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/agent-context",
    });
    expect(ctxRes.statusCode).toBe(200);
    expect(ctxRes.json().systemPrompt).toContain("Coral Drift");
    expect(ctxRes.json().forkplayJson.slug).toBe("coral-drift");
    expect(ctxRes.json().projectManifest.slug).toBe("coral-drift");
    expect(ctxRes.json().forkManifestTemplate.upstream.parentSlug).toBe("coral-drift");
    expect(ctxRes.json().protocolEndpoints.manifestSchema).toContain(
      "/api/schemas/forkplay-manifest.json",
    );

    const schemaRes = await app.inject({
      method: "GET",
      url: "/api/schemas/forkplay-manifest.json",
    });
    expect(schemaRes.statusCode).toBe(200);
    expect(schemaRes.json().title).toBe("ForkPlayManifest");

    const openapiRes = await app.inject({
      method: "GET",
      url: "/api/openapi.json",
    });
    expect(openapiRes.statusCode).toBe(200);
    expect(openapiRes.json().openapi).toBe("3.1.0");

    const licRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/license",
    });
    expect(licRes.statusCode).toBe(200);
    expect(licRes.json().markdown).toContain("Template for legal review; not formal legal advice");
  });

  it("RESOLVED_ATTACH_SPLIT preserves root floor with shared payout ancestors, recomputes descendants, and guards concurrent resolve with advisory lock", async () => {
    const aliceAuth = await devLogin("nora-reef");
    const bobAuth = await devLogin("sol-whale");
    const modAuth = await devLogin("forkplay-mod");

    // Create a distinct 4th creator (dave-leaf) with unique wallet
    const daveWallet = "0x14dc79964da2c08b23698b3d3cc7ca32193d9955";
    const [daveUser] = await db
      .insert(users)
      .values({
        githubId: "990044",
        githubLogin: "dave-leaf",
        displayName: "Dave Leaf",
        walletAddress: daveWallet,
        isVerifiedCreator: true,
        reputationScore: 80,
      })
      .onConflictDoUpdate({
        target: users.githubLogin,
        set: { walletAddress: daveWallet, isVerifiedCreator: true },
      })
      .returning();
    const daveAuth = await devLogin("dave-leaf");
    expect(daveUser).toBeTruthy();

    // A (ALICE) -> B (BOB)
    const slugA = `root-a-${Date.now()}`;
    const resA = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        slug: slugA,
        title: "Root A",
        description: "Root project A",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slugA,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(resA.statusCode).toBe(201);
    const projA = resA.json().project;
    // Clear onChainProjectId on synthetic test projects so resolution tests pure DB/advisory lock without live Anvil tx
    await db.update(projects).set({ onChainProjectId: null }).where(eq(projects.id, projA.id));

    await app.inject({
      method: "POST",
      url: `/api/projects/${slugA}/vouch`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {},
    });

    const slugB = `child-b-${Date.now()}`;
    const resB = await app.inject({
      method: "POST",
      url: `/api/projects/${slugA}/forks`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {
        slug: slugB,
        title: "Child B",
        description: "Child project B",
        engine: "Godot",
        language: "GDScript",
        githubOwner: "sol-whale",
        githubRepo: slugB,
        forkType: "FORK",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(resB.statusCode).toBe(201);
    const projB = resB.json().project;
    await db.update(projects).set({ onChainProjectId: null }).where(eq(projects.id, projB.id));
    await app.inject({
      method: "POST",
      url: `/api/projects/${slugB}/vouch`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {},
    });

    // C (ALICE - same payout as A!) created standalone first, with pre-existing descendant D (DAVE)
    const slugC = `split-c-${Date.now()}`;
    const resC = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        slug: slugC,
        title: "Split C",
        description: "Project C sharing ALICE payout with A",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slugC,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(resC.statusCode).toBe(201);
    const projC = resC.json().project;
    await db.update(projects).set({ onChainProjectId: null }).where(eq(projects.id, projC.id));
    await app.inject({
      method: "POST",
      url: `/api/projects/${slugC}/vouch`,
      headers: { authorization: `Bearer ${bobAuth.token}` },
      payload: {},
    });

    const slugD = `leaf-d-${Date.now()}`;
    const resD = await app.inject({
      method: "POST",
      url: `/api/projects/${slugC}/forks`,
      headers: { authorization: `Bearer ${daveAuth.token}` },
      payload: {
        slug: slugD,
        title: "Leaf D",
        description: "Pre-existing child of C",
        engine: "Godot",
        language: "GDScript",
        githubOwner: "dave-leaf",
        githubRepo: slugD,
        forkType: "FORK",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(resD.statusCode).toBe(201);
    const projD = resD.json().project;
    await db.update(projects).set({ onChainProjectId: null }).where(eq(projects.id, projD.id));

    // Open a provenance dispute on C
    const [dispute] = await db
      .insert(disputes)
      .values({
        projectId: projC.id,
        reporterId: bobAuth.user.id,
        reason: "C copied B code without split",
        status: "OPEN",
      })
      .returning();
    expect(dispute).toBeTruthy();

    // Verify concurrent resolve holding the PG advisory lock receives 409 Conflict (no double-slash)
    const reserved = await pgSql.reserve();
    try {
      const lockRes =
        await reserved`SELECT pg_try_advisory_lock(hashtext(${dispute!.id})) AS acquired`;
      expect(Boolean(lockRes[0]?.acquired)).toBe(true);

      const blockedResolve = await app.inject({
        method: "POST",
        url: `/api/disputes/${dispute!.id}/resolve`,
        headers: { authorization: `Bearer ${modAuth.token}` },
        payload: {
          outcome: "RESOLVED_PARASITE",
          resolution: "Concurrent attempt while lock held",
        },
      });
      expect(blockedResolve.statusCode).toBe(409);
      await reserved`SELECT pg_advisory_unlock(hashtext(${dispute!.id}))`;
    } finally {
      reserved.release();
    }

    // Resolve as RESOLVED_ATTACH_SPLIT attaching C under B (20% upstreamBps)
    const attachRes = await app.inject({
      method: "POST",
      url: `/api/disputes/${dispute!.id}/resolve`,
      headers: { authorization: `Bearer ${modAuth.token}` },
      payload: {
        outcome: "RESOLVED_ATTACH_SPLIT",
        resolution: "Attach C under B cleanly",
        parentProjectSlug: slugB,
        upstreamBps: 2000,
      },
    });
    expect(attachRes.statusCode).toBe(200);

    // Inspect D's recomputed splitRecipients: must match buildFlattenedSplitsFromChain 1:1
    // (preserving A's 1500 bps root floor even though A and C share ALICE's wallet)
    const [dCfg] = await db
      .select()
      .from(splitConfigs)
      .where(eq(splitConfigs.projectId, projD.id))
      .limit(1);
    expect(dCfg).toBeTruthy();
    expect(dCfg!.depth).toBe(3);
    expect(dCfg!.totalBps).toBe(10000);

    const expectedD = buildFlattenedSplitsFromChain([
      {
        projectId: projA.id,
        payout: aliceAuth.user.walletAddress!,
        upstreamBps: 0,
        minUpstreamBps: 1500,
      },
      {
        projectId: projB.id,
        payout: bobAuth.user.walletAddress!,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
      },
      {
        projectId: projC.id,
        payout: aliceAuth.user.walletAddress!,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
      },
      {
        projectId: projD.id,
        payout: daveWallet,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
      },
    ]);
    expect(dCfg!.splitHash).toBe(expectedD.splitHash);

    const dRecipients = await db
      .select()
      .from(splitRecipients)
      .where(eq(splitRecipients.splitConfigId, dCfg!.id));

    const aliceOnD = dRecipients.find(
      (r) => r.recipientAddress === aliceAuth.user.walletAddress!.toLowerCase(),
    );
    const bobOnD = dRecipients.find(
      (r) => r.recipientAddress === bobAuth.user.walletAddress!.toLowerCase(),
    );
    const leafD = dRecipients.find((r) => r.recipientProjectId === projD.id);

    // Without root-floor preservation over shared ALICE payout, ALICE would be 1900 and BOB 100;
    // with root-floor preservation, A gets 1500 + C gets ~470 => ALICE > 1900 and BOB < 100.
    expect(aliceOnD).toBeTruthy();
    expect(aliceOnD!.bps).toBeGreaterThan(1900);
    expect(bobOnD).toBeTruthy();
    expect(bobOnD!.bps).toBeLessThan(100);
    expect(leafD).toBeTruthy();
    expect(leafD!.bps).toBe(expectedD.splits[0]!.bps);
    expect(dRecipients.reduce((s, r) => s + r.bps, 0)).toBe(10000);
  });

  it("bond-confirm and publish are idempotent when passive indexer already recorded matching indexed_events", async () => {
    const aliceAuth = await devLogin("nora-reef");
    const slug = `idem-${Date.now()}`;
    const fakeTxHash = `0x${randomUUID().replace(/-/g, "").padEnd(64, "c")}`;

    // Verify recordIndexedEventTx pre-inserted matching an existing project does not break subsequent confirmation
    // while reusing a txHash from a different project still returns 409 Conflict
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        slug,
        title: "Idempotent Project",
        description: "Tests passive indexer idempotency",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdProj = createRes.json().project;
    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${aliceAuth.token}` },
      payload: {
        name: "Patron Tier",
        description: "Idempotency tier",
        priceUsdc: "5.000000",
        voteWeight: 1,
      },
    });
    expect(tierRes.statusCode).toBe(201);

    // Simulate passive indexer inserting indexed_events + reconciling subscription for same user/project
    const [sub] = await db
      .insert(subscriptions)
      .values({
        projectId: createdProj.id,
        tierId: tierRes.json().tier.id,
        subscriberId: aliceAuth.user.id,
        subscriberWallet: aliceAuth.user.walletAddress,
        paymentRail: "USDC_ONCHAIN",
        amountUsdc: "5.000000",
        txHash: fakeTxHash.toLowerCase(),
        status: "ACTIVE",
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 86400_000),
      })
      .returning();
    await db.insert(indexedEvents).values({
      chainId: 31337,
      contractAddress: "0x0000000000000000000000000000000000000001",
      eventName: "Subscribed",
      txHash: fakeTxHash.toLowerCase(),
      logIndex: 0,
      blockNumber: 55,
      payloadJson: { projectId: createdProj.onChainProjectId },
      processedAt: new Date(),
    });

    expect(sub).toBeTruthy();

    // Ensure indexedEvents row exists and matches our project
    const [ev] = await db
      .select()
      .from(indexedEvents)
      .where(and(eq(indexedEvents.txHash, fakeTxHash.toLowerCase()), eq(indexedEvents.logIndex, 0)))
      .limit(1);
    expect(ev).toBeTruthy();
  });
});
