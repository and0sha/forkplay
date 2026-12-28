import {
  ApiSessionClient,
  expect,
  fundEphemeralWallet,
  postListingBondOnChain,
  registerProjectOnChain,
  subscribeOnChain,
  test,
  uniqueSuffix,
} from "../src/helpers.js";
const SAMPLE_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

test.describe("Scenario 2: Time-Delayed Open Source & Gated Access", () => {
  test("denies non-patrons, grants immediate gated build & voting to USDC patrons, and unlocks TIME/FUNDING_GOAL releases to PUBLIC_FORKABLE", async () => {
    const creatorWallet = await fundEphemeralWallet("100");
    const patronWallet = await fundEphemeralWallet("200");
    const outsiderWallet = await fundEphemeralWallet("50");

    const creator = new ApiSessionClient();
    const patron = new ApiSessionClient();
    const outsider = new ApiSessionClient();
    const anon = new ApiSessionClient();

    await Promise.all([
      creator.siweLogin(creatorWallet.privateKey),
      patron.siweLogin(patronWallet.privateKey),
      outsider.siweLogin(outsiderWallet.privateKey),
    ]);

    const slug = uniqueSuffix("time-delayed");

    // 1. Register project on-chain via registerProjectWithSig and create via API
    const registerTx = await registerProjectOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
      upstreamBps: 0,
      minUpstreamBps: 1000,
      apiClient: creator,
    });

    const createRes = await creator.request<{ project: { id: string; slug: string } }>(
      "/api/projects",
      {
        method: "POST",
        body: JSON.stringify({
          slug,
          title: "Chrono Forge Engine",
          description: "Time-delayed open-source voxel engine built in Rust and wgpu.",
          engine: "Custom Rust/wgpu",
          language: "Rust",
          buildFromScratch: true,
          genre: "Sandbox",
          githubOwner: "forkplay-e2e",
          githubRepo: slug,
          defaultBranch: "main",
          timeDelayedEnabled: true,
          defaultMinUpstreamBps: 1000,
          txHash: registerTx,
        }),
      },
    );
    expect(createRes.status).toBeLessThan(300);

    // Post listing bond & publish project to PUBLIC (DRAFT projects are private to creator in v2)
    const bondTx = await postListingBondOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
    });
    const bondConfirmRes = await creator.request(`/api/projects/${slug}/bond-confirm`, {
      method: "POST",
      body: JSON.stringify({ txHash: bondTx }),
    });
    expect(bondConfirmRes.status).toBeLessThan(300);
    const pubRes = await creator.request(`/api/projects/${slug}/publish`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(pubRes.status).toBeLessThan(300);

    // 2. Create patronage tier (15 USDC) & roadmap proposal
    const tierRes = await creator.request<{ tier: { id: string; priceUsdc: string } }>(
      `/api/projects/${slug}/tiers`,
      {
        method: "POST",
        body: JSON.stringify({
          name: "Dev Build Patron",
          description: "Immediate access to gated dev builds and roadmap voting",
          priceUsdc: "15.000000",
          billingPeriodDays: 30,
          voteWeight: 1,
          grantsPrivateBranch: true,
          grantsGatedBuilds: true,
        }),
      },
    );
    expect(tierRes.status).toBeLessThan(300);
    const tierId = tierRes.data.tier.id;

    const proposalRes = await creator.request<{
      proposal: { id: string; totalVotesWeight: number };
    }>(`/api/projects/${slug}/proposals`, {
      method: "POST",
      body: JSON.stringify({
        title: "Add Vulkan async compute renderer",
        description: "Implement async compute culling pipeline for large voxel worlds.",
        votingMode: "ONE_PATRON_ONE_VOTE",
      }),
    });
    expect(proposalRes.status).toBeLessThan(300);
    const proposalId = proposalRes.data.proposal.id;

    // 3. Create two gated releases:
    //    - Release A: FUNDING_GOAL (15 USDC)
    //    - Release B: TIME (unlocks in ~3 seconds)
    const fundingGoalReleaseRes = await creator.request<{
      asset: { id: string; isGated: boolean; unlockStatus: string };
    }>(`/api/projects/${slug}/releases`, {
      method: "POST",
      body: JSON.stringify({
        versionTag: "v0.2.0-dev",
        title: "Nightly Dev Build (Funding Goal 15 USDC)",
        kind: "BUILD_BINARY",
        url: `https://github.com/forkplay-e2e/${slug}/releases/download/v0.2.0-dev/build.zip`,
        sha256: SAMPLE_SHA256,
        sizeBytes: 102400,
        isGated: true,
        unlockConditionType: "FUNDING_GOAL",
        fundingGoalUsdc: "15.000000",
      }),
    });
    expect(fundingGoalReleaseRes.status).toBeLessThan(300);
    const fundingAssetId = fundingGoalReleaseRes.data.asset.id;
    expect(fundingGoalReleaseRes.data.asset.unlockStatus).toBe("GATED");

    const timeUnlockAt = new Date(Date.now() + 3000).toISOString();
    const timeReleaseRes = await creator.request<{
      asset: { id: string; isGated: boolean; unlockStatus: string };
    }>(`/api/projects/${slug}/releases`, {
      method: "POST",
      body: JSON.stringify({
        versionTag: "v0.2.1-dev",
        title: "Time-Locked Source Snapshot",
        kind: "SOURCE_ARCHIVE",
        url: `https://github.com/forkplay-e2e/${slug}/archive/refs/tags/v0.2.1-dev.tar.gz`,
        sha256: SAMPLE_SHA256,
        isGated: true,
        unlockConditionType: "TIME",
        unlockAt: timeUnlockAt,
        githubBranch: "dev-preview",
      }),
    });
    expect(timeReleaseRes.status).toBeLessThan(300);
    const timeAssetId = timeReleaseRes.data.asset.id;
    expect(timeReleaseRes.data.asset.unlockStatus).toBe("GATED");

    // 4. Verify unauthenticated and non-patron access are denied (401/403) and URLs do not leak
    const anonAccessRes = await anon.request(`/api/releases/${timeAssetId}/access`);
    expect([401, 403]).toContain(anonAccessRes.status);

    const outsiderAccessRes = await outsider.request(`/api/releases/${timeAssetId}/access`);
    expect(outsiderAccessRes.status).toBe(403);

    const outsiderVoteRes = await outsider.request(`/api/proposals/${proposalId}/vote`, {
      method: "POST",
      body: JSON.stringify({ support: true }),
    });
    expect([401, 403]).toContain(outsiderVoteRes.status);

    const publicViewRes = await anon.request<Record<string, unknown>>(`/api/projects/${slug}`);
    expect(publicViewRes.ok).toBe(true);
    expect(JSON.stringify(publicViewRes.data)).not.toContain("v0.2.1-dev.tar.gz");

    // 5. Patron subscribes with USDC -> immediate access to gated release + roadmap voting
    const subTxHash = await subscribeOnChain({
      subscriberPrivateKey: patronWallet.privateKey,
      projectSlug: slug,
      tierId,
      amountUsdc: "15.000000",
      apiClient: patron,
    });

    const subRes = await patron.request<{ subscription: { id: string; status: string } }>(
      `/api/projects/${slug}/subscribe`,
      {
        method: "POST",
        body: JSON.stringify({
          tierId,
          paymentRail: "USDC_ONCHAIN",
          txHash: subTxHash,
        }),
      },
    );
    expect(subRes.status).toBeLessThan(300);
    expect(subRes.data.subscription.status).toBe("ACTIVE");

    // Immediate access to TIME-gated release as active patron
    const patronAccessRes = await patron.request<{
      url?: string;
      release?: { url?: string };
      sha256?: string;
    }>(`/api/releases/${timeAssetId}/access`);
    expect(patronAccessRes.status).toBe(200);
    const returnedUrl = patronAccessRes.data.url ?? patronAccessRes.data.release?.url;
    expect(returnedUrl).toContain("v0.2.1-dev.tar.gz");

    // Patron roadmap voting succeeds
    const patronVoteRes = await patron.request<{
      proposal?: { totalVotesWeight: number };
      vote?: { weight: number };
    }>(`/api/proposals/${proposalId}/vote`, {
      method: "POST",
      body: JSON.stringify({ support: true }),
    });
    expect(patronVoteRes.status).toBeLessThan(300);

    // FUNDING_GOAL release (15 USDC) should now be PUBLIC_FORKABLE (either immediately or on unlock-check)
    await new Promise((resolve) => setTimeout(resolve, 3500));

    // 6. Trigger unlock-check after TIME deadline passes
    const unlockRes = await creator.request<{
      unlockedCount?: number;
      unlockedReleases?: Array<{ id: string; unlockStatus: string }>;
    }>(`/api/projects/${slug}/unlock-check`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(unlockRes.status).toBeLessThan(300);

    // Both releases must now be PUBLIC_FORKABLE and accessible to non-patrons
    const publicFundingAccess = await anon.request(`/api/releases/${fundingAssetId}/access`);
    expect(publicFundingAccess.status).toBe(200);

    const publicTimeAccess = await anon.request(`/api/releases/${timeAssetId}/access`);
    expect(publicTimeAccess.status).toBe(200);

    // 7. Verify RELEASE_UNLOCKED notifications delivered to BOTH creator and patron
    const [creatorNotifRes, patronNotifRes] = await Promise.all([
      creator.request<{
        notifications?: Array<{ type: string; projectId?: string | null }>;
      }>("/api/notifications"),
      patron.request<{
        notifications?: Array<{ type: string; projectId?: string | null }>;
      }>("/api/notifications"),
    ]);
    expect(creatorNotifRes.ok).toBe(true);
    expect(patronNotifRes.ok).toBe(true);

    const creatorNotifs = Array.isArray(creatorNotifRes.data)
      ? creatorNotifRes.data
      : (creatorNotifRes.data.notifications ?? []);
    const patronNotifs = Array.isArray(patronNotifRes.data)
      ? patronNotifRes.data
      : (patronNotifRes.data.notifications ?? []);

    expect(creatorNotifs.some((n: { type: string }) => n.type === "RELEASE_UNLOCKED")).toBe(true);
    expect(patronNotifs.some((n: { type: string }) => n.type === "RELEASE_UNLOCKED")).toBe(true);
  });
});
