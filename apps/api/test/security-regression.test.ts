import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, like, or } from "drizzle-orm";
import { privateKeyToAccount } from "viem/accounts";
import { buildBountyPrSigningMessage } from "@forkplay/shared";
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
  featureProposals,
  forkEdges,
  malwareReports,
  notifications,
  playtimeSessions,
  projects,
  projectTiers,
  projectVouches,
  provenanceReports,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  subscriptions,
} from "../src/db/index.js";
import { runSeed, SEED_ACCOUNTS } from "../src/db/seed.js";

describe("ForkPlay Security & Concurrency Regression Suite", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    const testBountyRows = await db
      .select({ id: bounties.id })
      .from(bounties)
      .where(inArray(bounties.title, ["Bounty One", "Bounty Two"]));
    const testProjectRows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(
        or(
          like(projects.slug, "sec-leak-%"),
          like(projects.slug, "sec-branch-%"),
          like(projects.slug, "sec-priv-%"),
          like(projects.slug, "sec-unbonded-%"),
          like(projects.slug, "sec-race-%"),
          like(projects.slug, "sec-sybil-%"),
          like(projects.slug, "sec-freeze-%"),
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
      .where(like(curationLists.slug, "eve-priv-%"));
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

  async function createAndCompleteCheckout(params: {
    token?: string;
    slug: string;
    kind: "SUBSCRIPTION" | "DONATION";
    tierId?: string;
    amountUsdc?: string;
  }): Promise<string> {
    const checkoutRes = await app.inject({
      method: "POST",
      url: `/api/projects/${params.slug}/checkout-session`,
      headers: params.token ? { authorization: `Bearer ${params.token}` } : undefined,
      payload: {
        kind: params.kind,
        ...(params.tierId ? { tierId: params.tierId } : {}),
        ...(params.amountUsdc ? { amountUsdc: params.amountUsdc } : {}),
      },
    });
    expect(checkoutRes.statusCode).toBe(201);
    const { externalPaymentId } = checkoutRes.json() as { externalPaymentId: string };
    const completeRes = await app.inject({
      method: "POST",
      url: "/api/dev/mock-stripe/complete",
      payload: { externalPaymentId },
    });
    expect(completeRes.statusCode).toBe(200);
    return externalPaymentId;
  }

  it("does not leak gated release url or githubBranch in GET /api/projects/:slug and enforces grantsPrivateBranch / expiry / freeze", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const carol = await devLogin("kevin-juniwick");
    const eve = await devLogin("eve-shadow");

    const slug = `sec-leak-${randomUUID().slice(0, 8)}`;
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Security Leak Probe",
        description: "Verifying gated release URL and private branch masking.",
        engine: "Rust/wgpu",
        language: "Rust",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(createProj.statusCode).toBe(201);
    const projectId = createProj.json().project.id as string;

    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {},
    });

    const buildsOnlyTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Builds Only",
        description: "Gated builds without private branch access",
        priceUsdc: "5.000000",
        grantsPrivateBranch: false,
        grantsGatedBuilds: true,
      },
    });
    expect(buildsOnlyTierRes.statusCode).toBe(201);
    const buildsOnlyTierId = buildsOnlyTierRes.json().tier.id as string;

    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        versionTag: "v0.1.0-private",
        title: "Private Dev Branch",
        kind: "DEV_BRANCH",
        url: "https://github.com/nora-reef/secret-repo/tree/secret-dev-branch",
        isGated: true,
        unlockConditionType: "TIME",
        unlockAt: new Date(Date.now() + 86400_000).toISOString(),
        githubBranch: "secret-dev-branch",
      },
    });
    expect(releaseRes.statusCode).toBe(201);
    const assetId = releaseRes.json().asset.id as string;

    // 1. Unauthenticated caller must not receive url OR githubBranch
    const unauthProj = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}`,
    });
    expect(unauthProj.statusCode).toBe(200);
    expect(unauthProj.json().releases[0].url).toBeNull();
    expect(unauthProj.json().releases[0].githubBranch).toBeNull();

    // 2. Non-patron caller must not receive url OR githubBranch
    const nonPatronProj = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}`,
      headers: { authorization: `Bearer ${eve.token}` },
    });
    expect(nonPatronProj.statusCode).toBe(200);
    expect(nonPatronProj.json().releases[0].url).toBeNull();
    expect(nonPatronProj.json().releases[0].githubBranch).toBeNull();

    // 3. Expired subscription must be rejected with 403
    const subPayId = await createAndCompleteCheckout({
      token: carol.token,
      slug,
      kind: "SUBSCRIPTION",
      tierId: buildsOnlyTierId,
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${carol.token}` },
      payload: {
        tierId: buildsOnlyTierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: subPayId,
      },
    });
    await db
      .update(subscriptions)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(
        and(eq(subscriptions.projectId, projectId), eq(subscriptions.subscriberId, carol.user.id)),
      );
    const expiredAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(expiredAccess.statusCode).toBe(403);

    // 4. FROZEN & BANNED projects block /access with 403 and mask url + githubBranch
    await db.update(projects).set({ discoveryStatus: "FROZEN" }).where(eq(projects.id, projectId));
    const frozenAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(frozenAccess.statusCode).toBe(403);
    expect(frozenAccess.json().error.code).toBe("PROJECT_FROZEN");

    const frozenDetail = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(frozenDetail.json().releases[0].url).toBeNull();
    expect(frozenDetail.json().releases[0].githubBranch).toBeNull();

    await db.update(projects).set({ discoveryStatus: "BANNED" }).where(eq(projects.id, projectId));
    const bannedAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(bannedAccess.statusCode).toBe(403);
    expect(bannedAccess.json().error.code).toBe("PROJECT_FROZEN");
  });

  it("enforces tier grantsPrivateBranch=false on DEV_BRANCH releases in GET /api/releases/:assetId/access", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const carol = await devLogin("kevin-juniwick");
    const eve = await devLogin("eve-shadow");

    const slug = `sec-branch-${randomUUID().slice(0, 8)}`;
    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Branch Permission Probe",
        description: "Verifying grantsPrivateBranch enforcement on DEV_BRANCH assets.",
        engine: "Rust/wgpu",
        language: "Rust",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Builds Only",
        description: "Allows gated builds, denies private dev branch",
        priceUsdc: "5.000000",
        grantsPrivateBranch: false,
        grantsGatedBuilds: true,
      },
    });
    const tierId = tierRes.json().tier.id as string;

    const fullTierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Full Source Patron",
        description: "Allows gated builds and private dev branch",
        priceUsdc: "10.000000",
        grantsPrivateBranch: true,
        grantsGatedBuilds: true,
      },
    });
    const fullTierId = fullTierRes.json().tier.id as string;

    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        versionTag: "v0.1.0-dev",
        title: "Private Dev Branch",
        kind: "DEV_BRANCH",
        url: "https://github.com/nora-reef/secret-repo/tree/private-dev",
        isGated: true,
        githubBranch: "private-dev",
      },
    });
    const assetId = releaseRes.json().asset.id as string;

    // CRIT-09: Non-creators receive 404 on DRAFT project release access
    const draftAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(draftAccess.statusCode).toBe(404);

    // Publish project to PUBLIC before testing patron-gated release access
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.slug, slug));

    const subPayId2 = await createAndCompleteCheckout({
      token: carol.token,
      slug,
      kind: "SUBSCRIPTION",
      tierId,
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${carol.token}` },
      payload: {
        tierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: subPayId2,
      },
    });

    const nonPatronAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${eve.token}` },
    });
    expect(nonPatronAccess.statusCode).toBe(403);

    const devBranchAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${carol.token}` },
    });
    expect(devBranchAccess.statusCode).toBe(403);

    const fullSubPayId = await createAndCompleteCheckout({
      token: bob.token,
      slug,
      kind: "SUBSCRIPTION",
      tierId: fullTierId,
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        tierId: fullTierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: fullSubPayId,
      },
    });
    const activePatronAccess = await app.inject({
      method: "GET",
      url: `/api/releases/${assetId}/access`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(activePatronAccess.statusCode).toBe(200);
  });

  it("rejects missing, malformed, length-mismatched, and invalid X-Hub-Signature-256 on GitHub webhooks", async () => {
    const payload = { repository: { name: "coral-drift", owner: { login: "nora-reef" } } };
    const invalidHeaders: Array<Record<string, string>> = [
      {},
      { "x-hub-signature-256": "" },
      { "x-hub-signature-256": `sha1=${"a".repeat(40)}` },
      { "x-hub-signature-256": "sha256=deadbeef" },
      { "x-hub-signature-256": `sha256=${"a".repeat(66)}` },
      { "x-hub-signature-256": `sha256=${"z".repeat(64)}` },
      { "x-hub-signature-256": `sha256=${"0".repeat(64)}` },
    ];

    for (const extraHeaders of invalidHeaders) {
      const res = await app.inject({
        method: "POST",
        url: "/api/webhooks/github",
        headers: { "x-github-event": "fork", ...extraHeaders },
        payload,
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it("prevents SIWE nonce replay via cookie and rejects client-forged nonces", async () => {
    const aliceAcc = privateKeyToAccount(SEED_ACCOUNTS.alice.privateKey);
    const nonceRes = await app.inject({ method: "POST", url: "/api/auth/siwe/nonce" });
    expect(nonceRes.statusCode).toBe(200);
    const { nonce } = nonceRes.json() as { nonce: string };

    const message = [
      "localhost:3000 wants you to sign in with your Ethereum account:",
      aliceAcc.address,
      "",
      "Sign in to ForkPlay",
      "",
      "URI: http://localhost:3000",
      "Version: 1",
      "Chain ID: 31337",
      `Nonce: ${nonce}`,
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");
    const signature = await aliceAcc.signMessage({ message });

    const firstVerify = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      headers: { cookie: `forkplay_siwe_nonce=${nonce}` },
      payload: { message, signature },
    });
    expect(firstVerify.statusCode).toBe(200);

    // Replaying the exact same SIWE signature with the cookie must be rejected
    const replayVerify = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      headers: { cookie: `forkplay_siwe_nonce=${nonce}` },
      payload: { message, signature },
    });
    expect(replayVerify.statusCode).toBe(401);

    // Forging an arbitrary nonce not issued by /api/auth/siwe/nonce must be rejected
    const forgedMsg = [
      "localhost:3000 wants you to sign in with your Ethereum account:",
      aliceAcc.address,
      "",
      "Sign in to ForkPlay",
      "",
      "URI: http://localhost:3000",
      "Version: 1",
      "Chain ID: 31337",
      "Nonce: forgedclientnonce123",
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");
    const forgedSig = await aliceAcc.signMessage({ message: forgedMsg });
    const forgedVerify = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      headers: { cookie: "forkplay_siwe_nonce=forgedclientnonce123" },
      payload: { message: forgedMsg, signature: forgedSig },
    });
    expect(forgedVerify.statusCode).toBe(401);
  });

  it("rejects SIWE verify without matching nonce cookie or with non-allowlisted domain", async () => {
    const aliceAcc = privateKeyToAccount(SEED_ACCOUNTS.alice.privateKey);
    const nonceRes = await app.inject({ method: "POST", url: "/api/auth/siwe/nonce" });
    const { nonce } = nonceRes.json() as { nonce: string };

    const validMsg = [
      "localhost:3000 wants you to sign in with your Ethereum account:",
      aliceAcc.address,
      "",
      "Sign in to ForkPlay",
      "",
      "URI: http://localhost:3000",
      "Version: 1",
      "Chain ID: 31337",
      `Nonce: ${nonce}`,
      `Issued At: ${new Date().toISOString()}`,
    ].join("\n");
    const validSig = await aliceAcc.signMessage({ message: validMsg });

    // Missing cookie must fail
    const noCookie = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      payload: { message: validMsg, signature: validSig },
    });
    expect(noCookie.statusCode).toBe(401);

    // Wrong domain must fail
    const evilMsg = validMsg
      .replace("localhost:3000", "evil-phish.example")
      .replace("http://localhost:3000", "https://evil-phish.example");
    const evilSig = await aliceAcc.signMessage({ message: evilMsg });
    const badDomain = await app.inject({
      method: "POST",
      url: "/api/auth/siwe/verify",
      headers: { cookie: `forkplay_siwe_nonce=${nonce}` },
      payload: { message: evilMsg, signature: evilSig },
    });
    expect(badDomain.statusCode).toBe(401);
  });

  it("rejects PATCH /api/auth/me attempts to edit githubLogin (400)", async () => {
    const eve = await devLogin("eve-shadow");
    const res = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: { githubLogin: "nora-reef" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("enforces moderator, verified-voucher, and creator-only authorization boundaries", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const eve = await devLogin("eve-shadow");

    const slug = `sec-priv-${randomUUID().slice(0, 8)}`;
    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Privilege Boundary Game",
        description: "Testing role and ownership enforcement.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        name: "Patron",
        description: "Access",
        priceUsdc: "10.000000",
        grantsPrivateBranch: true,
      },
    });
    const tierId = tierRes.json().tier.id as string;

    // CRIT-07: Non-PUBLIC (DRAFT) projects reject patron access requests
    const draftAccessReqRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { githubUsername: "sol-whale" },
    });
    expect(draftAccessReqRes.statusCode).toBe(403);

    // Publish project (still githubRepoVerified=false), then bob subscribes
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.slug, slug));

    const subPayId = await createAndCompleteCheckout({
      token: bob.token,
      slug,
      kind: "SUBSCRIPTION",
      tierId,
    });
    const subRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        tierId,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: subPayId,
      },
    });
    expect(subRes.statusCode).toBe(201);

    const accessReqRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { githubUsername: "sol-whale" },
    });
    expect(accessReqRes.statusCode).toBe(201);
    const requestId = accessReqRes.json().accessRequest.id as string;

    const nonCreatorApprove = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${eve.token}` },
    });
    expect(nonCreatorApprove.statusCode).toBe(403);

    // CRIT-07: Even creator cannot approve while githubRepoVerified !== true
    const unverifiedRepoApprove = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(unverifiedRepoApprove.statusCode).toBe(403);

    // Once PUBLIC and githubRepoVerified=true, creator can approve
    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC", githubRepoVerified: true })
      .where(eq(projects.slug, slug));
    const creatorApprove = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(creatorApprove.statusCode).toBe(200);
    expect(creatorApprove.json().accessRequest.status).toBe("APPROVED");

    const nonCreatorTierAdd = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: { name: "Hijack", description: "No", priceUsdc: "1.000000" },
    });
    expect(nonCreatorTierAdd.statusCode).toBe(403);

    const nonCreatorTierEdit = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: { id: tierId, name: "Hijack", description: "No", priceUsdc: "0.010000" },
    });
    expect(nonCreatorTierEdit.statusCode).toBe(403);

    const nonCreatorRelease = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        versionTag: "v9.9.9",
        title: "Unauthorized",
        kind: "SOURCE_ARCHIVE",
        url: "https://github.com/eve/evil/archive/main.zip",
      },
    });
    expect(nonCreatorRelease.statusCode).toBe(403);

    const unverifiedVouch = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {},
    });
    expect(unverifiedVouch.statusCode).toBe(403);

    const disputeRes = await app.inject({
      method: "POST",
      url: "/api/disputes",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        projectSlug: slug,
        reason: "Testing moderator-only resolution check.",
      },
    });
    expect(disputeRes.statusCode).toBe(201);
    const disputeId = disputeRes.json().dispute.id as string;

    const nonModResolve = await app.inject({
      method: "POST",
      url: `/api/disputes/${disputeId}/resolve`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { outcome: "DISMISSED", resolution: "Not a mod" },
    });
    expect(nonModResolve.statusCode).toBe(403);
  });

  it("blocks unbonded forks from default discovery, rejects SSRF webhooks, and stops bounty signature replay", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");

    // 1. Unbonded/unvouched fork excluded from default discovery
    const forkSlug = `sec-unbonded-${randomUUID().slice(0, 8)}`;
    const forkRes = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/forks",
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        slug: forkSlug,
        title: "Unbonded Slop Fork",
        description: "Must not enter default discovery without bond or vouch.",
        engine: "C++/SDL2",
        language: "C++",
        githubOwner: "sol-whale",
        githubRepo: forkSlug,
        forkType: "MOD",
        upstreamBps: 2000,
        defaultMinUpstreamBps: 1500,
      },
    });
    expect(forkRes.statusCode).toBe(201);
    expect(forkRes.json().project.discoveryStatus).toBe("PENDING_BOND");

    const catalog = await app.inject({ method: "GET", url: "/api/projects" });
    expect(catalog.json().projects.some((p: { slug: string }) => p.slug === forkSlug)).toBe(false);

    // 2. SSRF webhook URLs (including CGNAT & single-label) rejected
    for (const ssrfUrl of [
      "http://127.0.0.1:3001/admin",
      "https://169.254.169.254/latest/meta-data",
      "https://100.100.100.200/latest/meta-data",
      "https://[::1]:3001/admin",
      "https://[::ffff:127.0.0.1]:3001/admin",
      "https://2130706433:3001/admin",
      "https://redis:6379/",
      "https://metadata.google.internal/computeMetadata/v1/",
    ]) {
      const res = await app.inject({
        method: "PUT",
        url: "/api/notifications/channels",
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { channel: "WEBHOOK", endpointOrTarget: ssrfUrl, enabled: true },
      });
      expect(res.statusCode).toBe(400);
    }

    // 3. Bounty PR signature replay across bounties/PRs rejected
    const b1Res = await app.inject({
      method: "POST",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        projectSlug: "coral-drift",
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: Math.floor(10_000 + Math.random() * 80_000),
        title: "Bounty One",
        description: "First bounty for replay defense check.",
        deadline: new Date(Date.now() + 86400_000).toISOString(),
      },
    });
    const b2Res = await app.inject({
      method: "POST",
      url: "/api/bounties",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        projectSlug: "coral-drift",
        githubIssueOwner: "nora-reef",
        githubIssueRepo: "coral-drift",
        githubIssueNumber: Math.floor(10_000 + Math.random() * 80_000),
        title: "Bounty Two",
        description: "Second bounty for replay defense check.",
        deadline: new Date(Date.now() + 86400_000).toISOString(),
      },
    });
    const bountyA = b1Res.json().bounty.id as string;
    const bountyB = b2Res.json().bounty.id as string;

    const bobAcc = privateKeyToAccount(SEED_ACCOUNTS.bob.privateKey);
    const sigA1 = await bobAcc.signMessage({
      message: buildBountyPrSigningMessage(bountyA, 1, bobAcc.address),
    });

    const replayOtherBounty = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyB}/submissions`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        prNumber: 1,
        prUrl: "https://github.com/nora-reef/repo/pull/1",
        prAuthorWallet: bobAcc.address,
        signature: sigA1,
      },
    });
    expect(replayOtherBounty.statusCode).toBe(401);

    const replayOtherPr = await app.inject({
      method: "POST",
      url: `/api/bounties/${bountyA}/submissions`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        prNumber: 2,
        prUrl: "https://github.com/nora-reef/repo/pull/2",
        prAuthorWallet: bobAcc.address,
        signature: sigA1,
      },
    });
    expect(replayOtherPr.statusCode).toBe(401);
  });

  it("handles concurrent duplicate malware reports and proposal votes cleanly with 409 (no 500 or index bypass)", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");

    const slug = `sec-race-${randomUUID().slice(0, 8)}`;
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Concurrency Safety Game",
        description: "Testing concurrent duplicate reports and proposal votes.",
        engine: "Godot 4",
        language: "GDScript",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    const projectId = projRes.json().project.id as string;
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));

    const tierRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/tiers`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { name: "Patron", description: "Vote", priceUsdc: "5.000000" },
    });
    const tierId = tierRes.json().tier.id as string;
    const subPayId = await createAndCompleteCheckout({
      token: bob.token,
      slug,
      kind: "SUBSCRIPTION",
      tierId,
    });
    const subRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/subscribe`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { tierId, paymentRail: "FIAT_ADAPTER", externalPaymentId: subPayId },
    });
    expect(subRes.statusCode).toBe(201);

    const propRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/proposals`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { title: "Concurrent Vote Test", description: "Must allow only 1 vote per user." },
    });
    const proposalId = propRes.json().proposal.id as string;

    // Concurrent malware reports via real HTTP socket
    const baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    const malwareResponses = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fetch(`${baseUrl}/api/projects/${slug}/malware-reports`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bob.token}`,
          },
          body: JSON.stringify({ reason: `Concurrent report #${idx + 1} for race verification.` }),
        }),
      ),
    );
    const malwareStatuses = malwareResponses.map((r) => r.status);
    expect(malwareStatuses.filter((s) => s === 201)).toHaveLength(1);
    expect(malwareStatuses.every((s) => s === 201 || s === 409)).toBe(true);

    const openReports = await db
      .select()
      .from(malwareReports)
      .where(
        and(eq(malwareReports.projectId, projectId), eq(malwareReports.reporterId, bob.user.id)),
      );
    expect(openReports).toHaveLength(1);

    // Concurrent votes via real HTTP socket
    const voteResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${baseUrl}/api/proposals/${proposalId}/vote`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${bob.token}`,
          },
          body: JSON.stringify({ support: true }),
        }),
      ),
    );
    const voteStatuses = voteResponses.map((r) => r.status);
    expect(voteStatuses.filter((s) => s === 200)).toHaveLength(1);
    expect(voteStatuses.every((s) => s === 200 || s === 409)).toBe(true);

    const [updatedProposal] = await db
      .select()
      .from(featureProposals)
      .where(eq(featureProposals.id, proposalId))
      .limit(1);
    expect(updatedProposal?.totalVotesWeight).toBe(1);
  });

  it("blocks 3 fresh Sybil accounts from auto-freezing a project, ignores BROKEN_DOWNLOAD for freeze, and allows moderator unfreeze", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const carol = await devLogin("kevin-juniwick");
    const dave = await devLogin("dave-curator");
    const mod = await devLogin("forkplay-mod");

    const slug = `sec-sybil-${randomUUID().slice(0, 8)}`;
    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Sybil Freeze Defense Game",
        description: "Testing Sybil-resistant malware report auto-freeze and moderator unfreeze.",
        engine: "Rust/wgpu",
        language: "Rust",
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/vouch`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {},
    });

    // 3 brand-new unverified Sybil wallets (reputationScore=20, no githubId, no subscriptions)
    for (let i = 0; i < 3; i += 1) {
      const sybilWallet = `0x000000000000000000000000000000000000100${i + 1}`;
      const loginRes = await app.inject({
        method: "POST",
        url: "/api/auth/dev-login",
        payload: { walletAddress: sybilWallet, handle: `sybil-${i}` },
      });
      expect(loginRes.statusCode).toBe(200);
      const sybilToken = loginRes.json().token as string;
      const reportRes = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/malware-reports`,
        headers: { authorization: `Bearer ${sybilToken}` },
        payload: { category: "MALWARE", reason: "Sybil brigading attempt against clean game." },
      });
      expect(reportRes.statusCode).toBe(201);
      expect(reportRes.json().frozen).toBe(false);
    }

    // BROKEN_DOWNLOAD by verified users must not trigger malware auto-freeze
    const brokenRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/malware-reports`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { category: "BROKEN_DOWNLOAD", reason: "Download mirror returned HTTP 404." },
    });
    expect(brokenRes.statusCode).toBe(201);
    expect(brokenRes.json().frozen).toBe(false);

    // Rejects inline provenance scan files from non-creator/non-mod
    const nonCreatorScan = await app.inject({
      method: "POST",
      url: "/api/provenance/scan",
      headers: { authorization: `Bearer ${carol.token}` },
      payload: {
        candidateProjectSlug: slug,
        files: [{ path: "src/spoof.rs", content: "fn spoof() {}" }],
      },
    });
    expect(nonCreatorScan.statusCode).toBe(403);

    // 3 eligible verified reporters DO auto-freeze (carol, dave, plus bob needs a new project or alice/mod)
    const slug2 = `sec-freeze-${randomUUID().slice(0, 8)}`;
    await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: slug2,
        title: "Verified Freeze Test",
        description: "Testing 3 eligible reporters auto-freeze and unfreeze.",
        engine: "Rust/wgpu",
        language: "Rust",
        githubOwner: "nora-reef",
        githubRepo: slug2,
      },
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug2}/vouch`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {},
    });

    await app.inject({
      method: "POST",
      url: `/api/projects/${slug2}/malware-reports`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { category: "MALWARE", reason: "Verified reporter 1 malware confirmation." },
    });
    await app.inject({
      method: "POST",
      url: `/api/projects/${slug2}/malware-reports`,
      headers: { authorization: `Bearer ${carol.token}` },
      payload: { category: "MALWARE", reason: "Verified reporter 2 malware confirmation." },
    });
    const r3 = await app.inject({
      method: "POST",
      url: `/api/projects/${slug2}/malware-reports`,
      headers: { authorization: `Bearer ${dave.token}` },
      payload: { category: "MALWARE", reason: "Verified reporter 3 malware confirmation." },
    });
    expect(r3.json().frozen).toBe(true);

    // Moderator unfreeze restores PUBLIC
    const unfreezeRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug2}/unfreeze`,
      headers: { authorization: `Bearer ${mod.token}` },
      payload: {
        resolution: "Verified clean SHA-256 build; false alarm dismissed.",
        targetStatus: "PUBLIC",
        dismissReports: true,
      },
    });
    expect(unfreezeRes.statusCode).toBe(200);
    expect(unfreezeRes.json().project.discoveryStatus).toBe("PUBLIC");
    expect(unfreezeRes.json().dismissedReportsCount).toBe(3);
  });

  it("blocks zero-stake curation fee theft and curator self-referral across split-preview, donate, and subscribe", async () => {
    const eve = await devLogin("eve-shadow");
    const dave = await devLogin("dave-curator");

    // 1. Eve creates a private curation list and adds a 0-stake bookmark entry on coral-drift
    const listRes = await app.inject({
      method: "POST",
      url: "/api/curations",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        slug: `eve-priv-${randomUUID().slice(0, 8)}`,
        title: "Eve Private Bookmark List",
        description: "Attempting zero-stake 2% referral extraction.",
        isPublic: false,
      },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = listRes.json().curationList.id as string;

    // Explicit curatorSplitBps > 0 with 0 stake must be rejected
    const explicitZeroSplit = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        projectSlug: "coral-drift",
        note: "Attempt 2% fee on 0 stake",
        stakeAmountUsdc: "0",
        curatorSplitBps: 200,
      },
    });
    expect(explicitZeroSplit.statusCode).toBe(400);

    // Bookmark entry (0 stake, no curatorSplitBps) succeeds with forced curatorSplitBps = 0
    const bookmarkRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        projectSlug: "coral-drift",
        note: "Bookmark only",
        stakeAmountUsdc: "0",
      },
    });
    expect(bookmarkRes.statusCode).toBe(201);
    expect(bookmarkRes.json().entry.curatorSplitBps).toBe(0);

    // Zero-stake entry must NOT earn CURATOR_POOL bps in /split-preview, /donate, or /subscribe
    const zeroPreview = await app.inject({
      method: "GET",
      url: `/api/projects/coral-drift/split-preview?amountUsdc=100&curatorId=${eve.user.id}`,
    });
    expect(zeroPreview.statusCode).toBe(400);

    const ironPayId = await createAndCompleteCheckout({
      token: dave.token,
      slug: "coral-drift",
      kind: "DONATION",
      amountUsdc: "100.000000",
    });
    const zeroDonate = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/donate",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        amountUsdc: "100.000000",
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: ironPayId,
        curatorRefId: eve.user.id,
      },
    });
    expect(zeroDonate.statusCode).toBe(400);

    const [ironProj] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    const [ironTier] = await db
      .select()
      .from(projectTiers)
      .where(eq(projectTiers.projectId, ironProj!.id))
      .limit(1);
    const ironSubPayId = await createAndCompleteCheckout({
      token: dave.token,
      slug: "coral-drift",
      kind: "SUBSCRIPTION",
      tierId: ironTier!.id,
    });
    const zeroSub = await app.inject({
      method: "POST",
      url: "/api/projects/coral-drift/subscribe",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        tierId: ironTier!.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: ironSubPayId,
        curatorRefId: eve.user.id,
      },
    });
    expect(zeroSub.statusCode).toBe(400);

    // 2. Self-referral on an otherwise valid staked public curation (dave on juniwick-planets) must return 400
    const selfPreview = await app.inject({
      method: "GET",
      url: `/api/projects/juniwick-planets/split-preview?amountUsdc=100&curatorId=${dave.user.id}`,
      headers: { authorization: `Bearer ${dave.token}` },
    });
    expect(selfPreview.statusCode).toBe(400);

    const selfCheckout = await app.inject({
      method: "POST",
      url: "/api/projects/juniwick-planets/checkout-session",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        kind: "DONATION",
        amountUsdc: "100.000000",
        curatorRefId: dave.user.id,
      },
    });
    expect(selfCheckout.statusCode).toBe(400);

    const neonDonatePayId = await createAndCompleteCheckout({
      token: dave.token,
      slug: "juniwick-planets",
      kind: "DONATION",
      amountUsdc: "100.000000",
    });
    const selfDonate = await app.inject({
      method: "POST",
      url: "/api/projects/juniwick-planets/donate",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        amountUsdc: "100.000000",
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: neonDonatePayId,
        curatorRefId: dave.user.id,
      },
    });
    expect(selfDonate.statusCode).toBe(400);

    const [neonProj] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "juniwick-planets"))
      .limit(1);
    const [neonTier] = await db
      .select()
      .from(projectTiers)
      .where(eq(projectTiers.projectId, neonProj!.id))
      .limit(1);
    const neonSubPayId = await createAndCompleteCheckout({
      token: dave.token,
      slug: "juniwick-planets",
      kind: "SUBSCRIPTION",
      tierId: neonTier!.id,
    });
    const selfSub = await app.inject({
      method: "POST",
      url: "/api/projects/juniwick-planets/subscribe",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        tierId: neonTier!.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: neonSubPayId,
        curatorRefId: dave.user.id,
      },
    });
    expect(selfSub.statusCode).toBe(400);
  });

  it("enforces HTTP 429 rate limiting when request threshold is exceeded", async () => {
    const limitedApp = await buildApp({ logger: false, rateLimitMax: 3 });
    await limitedApp.ready();
    try {
      const r1 = await limitedApp.inject({ method: "GET", url: "/api/projects" });
      const r2 = await limitedApp.inject({ method: "GET", url: "/api/projects" });
      const r3 = await limitedApp.inject({ method: "GET", url: "/api/projects" });
      const r4 = await limitedApp.inject({ method: "GET", url: "/api/projects" });
      expect(r1.statusCode).toBe(200);
      expect(r2.statusCode).toBe(200);
      expect(r3.statusCode).toBe(200);
      expect(r4.statusCode).toBe(429);
    } finally {
      await limitedApp.close();
    }
  });
});
