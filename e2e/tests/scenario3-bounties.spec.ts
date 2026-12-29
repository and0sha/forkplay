import {
  ANVIL_ACCOUNTS,
  ApiSessionClient,
  advanceAnvilTime,
  createAnvilWalletClient,
  expect,
  fundBountyOnChain,
  fundEphemeralWallet,
  getAddresses,
  getBountyEscrowClaimable,
  getUsdcBalance,
  postListingBondOnChain,
  publicClient,
  registerProjectOnChain,
  revertAnvil,
  signGithubWebhookPayload,
  snapshotAnvil,
  test,
  uniqueSuffix,
} from "../src/helpers.js";
import {
  bountyEscrowAbi,
  buildBountyPrSigningMessage,
  computeOnChainBountyId,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
} from "@forkplay/shared";
import { privateKeyToAccount } from "viem/accounts";

test.describe("Scenario 3: Issue-to-PR Bounty Crowdfunding & Auto-Payout on Merge", () => {
  test("verifies seeded 500 USDC bounty and executes 500 MockUSDC crowdfund -> EIP-191 AI-Agent PR -> CI + pr_merged -> settlement & withdraw", async () => {
    test.setTimeout(90_000);

    // 1. Verify seeded 500 USDC bounty is visible in /api/bounties
    const anon = new ApiSessionClient();
    const seededListRes = await anon.request<{
      bounties?: Array<{
        id: string;
        totalEscrowedUsdc: string;
        project?: { slug: string };
        submissions?: Array<{ aiAgentAssisted: boolean }>;
      }>;
    }>("/api/bounties?projectSlug=coral-drift");
    expect(seededListRes.ok).toBe(true);
    const seededList = Array.isArray(seededListRes.data)
      ? seededListRes.data
      : (seededListRes.data.bounties ?? []);
    expect(
      seededList.some((b: { totalEscrowedUsdc: string }) => Number(b.totalEscrowedUsdc) >= 500),
      "Expected seeded 500 USDC bounty on coral-drift",
    ).toBe(true);

    // 2. Set up moderator, creator, 2 crowdfunders, and 1 AI-agent PR author
    const creatorWallet = await fundEphemeralWallet("100");
    const backer1Wallet = await fundEphemeralWallet("300");
    const backer2Wallet = await fundEphemeralWallet("400");
    const prAuthorWallet = await fundEphemeralWallet("10");

    const moderator = new ApiSessionClient();
    const creator = new ApiSessionClient();
    const backer1 = new ApiSessionClient();
    const backer2 = new ApiSessionClient();
    const prAuthor = new ApiSessionClient();

    await Promise.all([
      moderator.devLogin({ walletAddress: ANVIL_ACCOUNTS[0].address }),
      creator.siweLogin(creatorWallet.privateKey),
      backer1.siweLogin(backer1Wallet.privateKey),
      backer2.siweLogin(backer2Wallet.privateKey),
      prAuthor.siweLogin(prAuthorWallet.privateKey),
    ]);

    const maintainerHandle = uniqueSuffix("maint");
    const slug = uniqueSuffix("bounty-game");
    const issueNumber = 400 + Math.floor(Math.random() * 5000);
    const prNumber = 800 + Math.floor(Math.random() * 5000);

    // Verify PATCH /api/auth/me rejects manual githubLogin mutation (OAuth-only in v2)
    const rejectGhPatch = await creator.request("/api/auth/me", {
      method: "PATCH",
      body: JSON.stringify({ githubLogin: maintainerHandle }),
    });
    expect(rejectGhPatch.status).toBe(400);

    const updateMeRes = await creator.request("/api/auth/me", {
      method: "PATCH",
      body: JSON.stringify({
        displayName: `Maintainer ${maintainerHandle}`,
      }),
    });
    expect(updateMeRes.ok).toBe(true);

    const registerTx = await registerProjectOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
      upstreamBps: 0,
      minUpstreamBps: 1000,
      apiClient: creator,
    });

    const projectRes = await creator.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug,
        title: "Bounty Arena Game",
        description: "Open-source multiplayer action roguelike for bounty payout testing.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        genre: "Action",
        githubOwner: maintainerHandle,
        githubRepo: slug,
        defaultBranch: "main",
        txHash: registerTx,
      }),
    });
    expect(projectRes.status).toBeLessThan(300);

    // Bond and publish project so non-creator backers can create bounties (R3-SEC-LOW-08)
    const bondTx = await postListingBondOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
      amountUsdc: "10",
    });
    const bondConfirmRes = await creator.request(`/api/projects/${slug}/bond-confirm`, {
      method: "POST",
      body: JSON.stringify({ txHash: bondTx }),
    });
    expect(bondConfirmRes.ok).toBe(true);
    const pubProjectRes = await creator.request(`/api/projects/${slug}/publish`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(pubProjectRes.ok).toBe(true);

    // Give prAuthor an active platform subscription via FIAT_ADAPTER checkout so anti-spam gate passes
    const ironHollowRes = await anon.request<{
      tiers: Array<{ id: string; isActive: boolean }>;
    }>("/api/projects/coral-drift");
    expect(ironHollowRes.ok).toBe(true);
    const ironTier =
      ironHollowRes.data.tiers.find((t) => t.isActive) ?? ironHollowRes.data.tiers[0]!;
    const checkoutRes = await prAuthor.request<{ externalPaymentId: string }>(
      "/api/projects/coral-drift/checkout-session",
      {
        method: "POST",
        body: JSON.stringify({ kind: "SUBSCRIPTION", tierId: ironTier.id }),
      },
    );
    expect(checkoutRes.status).toBe(201);
    const completeRes = await prAuthor.request("/api/dev/mock-stripe/complete", {
      method: "POST",
      body: JSON.stringify({ externalPaymentId: checkoutRes.data.externalPaymentId }),
    });
    expect(completeRes.ok).toBe(true);
    const subRes = await prAuthor.request("/api/projects/coral-drift/subscribe", {
      method: "POST",
      body: JSON.stringify({
        tierId: ironTier.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: checkoutRes.data.externalPaymentId,
      }),
    });
    expect(subRes.status).toBeLessThan(300);

    // 3. Create bounty via API (issues oracle bountyCreationSig), then crowdfund 500 USDC on-chain
    const deadlineIso = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const createBountyRes = await backer1.request<{
      bounty: { id: string; totalEscrowedUsdc: string; status: string };
      bountyCreationSig: { signature: string } | null;
    }>("/api/bounties", {
      method: "POST",
      body: JSON.stringify({
        projectSlug: slug,
        githubIssueOwner: maintainerHandle,
        githubIssueRepo: slug,
        githubIssueNumber: issueNumber,
        title: "Add 4-player netcode rollback",
        description: "Implement deterministic rollback netcode for 4-player co-op.",
        deadline: deadlineIso,
      }),
    });
    expect(createBountyRes.status).toBe(201);
    expect(createBountyRes.data.bountyCreationSig?.signature).toMatch(/^0x[a-fA-F0-9]+$/);
    const bountyId = createBountyRes.data.bounty.id;

    // First funder uses createBountyWithSig via /creation-sig
    const fundTx1 = await fundBountyOnChain({
      contributorPrivateKey: backer1Wallet.privateKey,
      owner: maintainerHandle,
      repo: slug,
      issueNumber,
      amountUsdc: "200.000000",
      bountyUuid: bountyId,
      apiClient: backer1,
    });
    const contrib1Res = await backer1.request<{ bounty: { totalEscrowedUsdc: string } }>(
      `/api/bounties/${bountyId}/contribute`,
      {
        method: "POST",
        body: JSON.stringify({
          amountUsdc: "200.000000",
          txHash: fundTx1,
        }),
      },
    );
    expect(contrib1Res.status).toBeLessThan(300);

    // Second funder uses fundBounty on existing on-chain bounty
    const fundTx2 = await fundBountyOnChain({
      contributorPrivateKey: backer2Wallet.privateKey,
      owner: maintainerHandle,
      repo: slug,
      issueNumber,
      amountUsdc: "300.000000",
    });

    const contributeRes = await backer2.request<{
      bounty: { totalEscrowedUsdc: string };
    }>(`/api/bounties/${bountyId}/contribute`, {
      method: "POST",
      body: JSON.stringify({
        amountUsdc: "300.000000",
        txHash: fundTx2,
      }),
    });
    expect(contributeRes.status).toBeLessThan(300);
    expect(Number(contributeRes.data.bounty.totalEscrowedUsdc)).toBe(500);

    // 4. Submit competing PR with EIP-191 signature + aiAgentAssisted: true
    const prAuthorAccount = privateKeyToAccount(prAuthorWallet.privateKey);
    const signingMessage = buildBountyPrSigningMessage(bountyId, prNumber, prAuthorAccount.address);
    const signature = await prAuthorAccount.signMessage({ message: signingMessage });

    const submitPrRes = await prAuthor.request<{
      submission: { id: string; aiAgentAssisted: boolean; status: string };
    }>(`/api/bounties/${bountyId}/submissions`, {
      method: "POST",
      body: JSON.stringify({
        prNumber,
        prUrl: `https://github.com/${maintainerHandle}/${slug}/pull/${prNumber}`,
        prAuthorWallet: prAuthorAccount.address,
        signature,
        aiAgentAssisted: true,
        agentMetadataJson: {
          agent: "ForkPlay-Coder",
          model: "gemini-2.5-pro",
        },
        coAuthorsJson: [],
      }),
    });
    expect(submitPrRes.status).toBeLessThan(300);
    expect(submitPrRes.data.submission.aiAgentAssisted).toBe(true);
    expect(submitPrRes.data.submission.status).toBe("PENDING");

    // Mark PR CI status PASSING via signed check_suite webhook
    const ciPayload = JSON.stringify({
      action: "completed",
      repository: {
        name: slug,
        full_name: `${maintainerHandle}/${slug}`,
        owner: { login: maintainerHandle },
      },
      check_suite: {
        status: "completed",
        conclusion: "success",
        pull_requests: [{ number: prNumber }],
      },
    });
    const ciRes = await anon.request("/api/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "check_suite",
        "x-hub-signature-256": signGithubWebhookPayload(ciPayload),
        "x-github-delivery": `e2e-ci-${uniqueSuffix()}`,
      },
      body: ciPayload,
    });
    expect(ciRes.ok).toBe(true);

    // Non-moderator cannot invoke webhook simulator
    const unauthSimRes = await creator.request("/api/webhooks/github/simulate", {
      method: "POST",
      body: JSON.stringify({
        eventType: "pr_merged",
        owner: maintainerHandle,
        repo: slug,
        prNumber,
        issueNumber,
        senderLogin: maintainerHandle,
      }),
    });
    expect(unauthSimRes.status).toBe(403);

    // Snapshot PR author's USDC balance prior to merge webhook
    const balanceBefore = await getUsdcBalance(prAuthorAccount.address);

    // 5. Invoke local GitHub webhook simulator (`pr_merged`) as moderator
    const simRes = await moderator.request<Record<string, unknown>>(
      "/api/webhooks/github/simulate",
      {
        method: "POST",
        body: JSON.stringify({
          eventType: "pr_merged",
          owner: maintainerHandle,
          repo: slug,
          prNumber,
          issueNumber,
          senderLogin: maintainerHandle,
        }),
      },
    );
    expect(simRes.status).toBeLessThan(300);

    // 6. Handle PendingSettlement challenge window -> finalizeBountyClaim -> pull withdraw()
    const addresses = getAddresses();
    const onChainBountyId = computeOnChainBountyId(maintainerHandle, slug, issueNumber);
    let onChainBounty = (await publicClient.readContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "bounties",
      args: [onChainBountyId],
    })) as readonly [bigint, bigint, string, number, boolean, bigint];

    // v2 BountyStatus: 0 = Open, 1 = PendingSettlement, 2 = Claimed, 3 = Cancelled
    const snapshotId = onChainBounty[3] === 1 ? await snapshotAnvil() : null;
    try {
      if (onChainBounty[3] === 1) {
        const pending = (await publicClient.readContract({
          address: addresses.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "getPendingClaim",
          args: [onChainBountyId],
        })) as readonly [readonly string[], readonly number[], bigint, bigint, boolean];

        const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
        const executableAt = pending[3];
        const delta =
          executableAt > latestBlock.timestamp
            ? Number(executableAt - latestBlock.timestamp) + 5
            : 5;
        await advanceAnvilTime(delta);

        const prAuthorClient = createAnvilWalletClient(prAuthorWallet.privateKey);
        const finalizeTx = await prAuthorClient.writeContract({
          address: addresses.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "finalizeBountyClaim",
          args: [onChainBountyId],
        });
        await publicClient.waitForTransactionReceipt({ hash: finalizeTx });

        onChainBounty = (await publicClient.readContract({
          address: addresses.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "bounties",
          args: [onChainBountyId],
        })) as readonly [bigint, bigint, string, number, boolean, bigint];
      }

      expect(onChainBounty[0]).toBe(0n);
      expect(onChainBounty[3]).toBe(2); // Claimed

      // Winner withdraws from BountyEscrow pull balance
      const claimableBeforeWithdraw = await getBountyEscrowClaimable(prAuthorAccount.address);
      expect(claimableBeforeWithdraw).toBe(parseUsdcToBaseUnits("500"));

      const prAuthorClient = createAnvilWalletClient(prAuthorWallet.privateKey);
      const withdrawTx = await prAuthorClient.writeContract({
        address: addresses.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "withdraw",
        args: [],
      });
      await publicClient.waitForTransactionReceipt({ hash: withdrawTx });

      const balanceAfter = await getUsdcBalance(prAuthorAccount.address);
      expect(balanceAfter - balanceBefore).toBe(parseUsdcToBaseUnits("500"));

      // Verify DB reflects CLAIMED (either immediately if challengeWindow == 0, or via indexer poll)
      await expect
        .poll(
          async () => {
            const res = await creator.request<{
              bounty: { status: string; payoutTxHash: string | null };
            }>(`/api/bounties/${bountyId}`);
            return res.data.bounty.status;
          },
          { timeout: 20_000, intervals: [500, 1000, 2000] },
        )
        .toBe("CLAIMED");

      const detailRes = await creator.request<{
        bounty: { status: string; payoutTxHash: string | null };
        submissions: Array<{ prNumber: number; status: string }>;
      }>(`/api/bounties/${bountyId}`);
      expect(detailRes.ok).toBe(true);
      expect(detailRes.data.bounty.payoutTxHash).toMatch(/^0x[a-fA-F0-9]{64}$/);
      const winningSub = detailRes.data.submissions.find((s) => s.prNumber === prNumber);
      expect(winningSub?.status).toBe("MERGED_PAID");
    } finally {
      // Restore Anvil block.timestamp so subsequent EIP-712 deadline checks stay synced with Date.now()
      if (snapshotId) {
        await revertAnvil(snapshotId);
      }
    }
  });

  test("R2-HIGH-18: cancel requires txHash when funded and challenge requires challengeBondUsdc approval", async () => {
    test.setTimeout(90_000);

    const creatorWallet = await fundEphemeralWallet("100");
    const backerWallet = await fundEphemeralWallet("300");
    const prAuthorWallet = await fundEphemeralWallet("20");

    const moderator = new ApiSessionClient();
    const creator = new ApiSessionClient();
    const backer = new ApiSessionClient();
    const prAuthor = new ApiSessionClient();
    const anon = new ApiSessionClient();

    await Promise.all([
      moderator.devLogin({ walletAddress: ANVIL_ACCOUNTS[0].address }),
      creator.siweLogin(creatorWallet.privateKey),
      backer.siweLogin(backerWallet.privateKey),
      prAuthor.siweLogin(prAuthorWallet.privateKey),
    ]);

    const maintainerHandle = uniqueSuffix("maint-r2");
    const slug = uniqueSuffix("bounty-r2");
    const issueA = 2100 + Math.floor(Math.random() * 5000);
    const issueB = issueA + 1;
    const prNumber = 3100 + Math.floor(Math.random() * 5000);

    const registerTx = await registerProjectOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
      upstreamBps: 0,
      minUpstreamBps: 1000,
      apiClient: creator,
    });

    const projectRes = await creator.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug,
        title: "Bounty Cancel & Challenge Game",
        description:
          "Regression check for funded bounty cancel txHash and challenge bond approval.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        genre: "Action",
        githubOwner: maintainerHandle,
        githubRepo: slug,
        defaultBranch: "main",
        txHash: registerTx,
      }),
    });
    expect(projectRes.status).toBeLessThan(300);

    // Bond and publish project so non-creator backers can create bounties (R3-SEC-LOW-08)
    const bondTx = await postListingBondOnChain({
      creatorPrivateKey: creatorWallet.privateKey,
      slug,
      amountUsdc: "10",
    });
    const bondConfirmRes = await creator.request(`/api/projects/${slug}/bond-confirm`, {
      method: "POST",
      body: JSON.stringify({ txHash: bondTx }),
    });
    expect(bondConfirmRes.ok).toBe(true);
    const pubProjectRes = await creator.request(`/api/projects/${slug}/publish`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(pubProjectRes.ok).toBe(true);

    // 1. Funded bounty cancel MUST fail without txHash and succeed with on-chain BountyCancelled txHash
    const deadlineIso = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const createCancelBounty = await backer.request<{ bounty: { id: string } }>("/api/bounties", {
      method: "POST",
      body: JSON.stringify({
        projectSlug: slug,
        githubIssueOwner: maintainerHandle,
        githubIssueRepo: slug,
        githubIssueNumber: issueA,
        title: "Cancelable funded bounty",
        description: "Verify cancel API enforces txHash and accepts on-chain cancel txHash.",
        deadline: deadlineIso,
      }),
    });
    expect(createCancelBounty.status).toBe(201);
    const cancelBountyId = createCancelBounty.data.bounty.id;

    const fundCancelTx = await fundBountyOnChain({
      contributorPrivateKey: backerWallet.privateKey,
      owner: maintainerHandle,
      repo: slug,
      issueNumber: issueA,
      amountUsdc: "50.000000",
      bountyUuid: cancelBountyId,
      apiClient: backer,
    });
    const contribCancelRes = await backer.request(`/api/bounties/${cancelBountyId}/contribute`, {
      method: "POST",
      body: JSON.stringify({ amountUsdc: "50.000000", txHash: fundCancelTx }),
    });
    expect(contribCancelRes.status).toBeLessThan(300);

    const cancelWithoutTx = await backer.request(`/api/bounties/${cancelBountyId}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(cancelWithoutTx.status).toBe(400);

    const addresses = getAddresses();
    const backerClient = createAnvilWalletClient(backerWallet.privateKey);
    const onChainCancelId = computeOnChainBountyId(maintainerHandle, slug, issueA);
    const cancelTx = await backerClient.writeContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "cancelBounty",
      args: [onChainCancelId],
    });
    await publicClient.waitForTransactionReceipt({ hash: cancelTx });

    const cancelWithTx = await backer.request<{ bounty: { status: string } }>(
      `/api/bounties/${cancelBountyId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ txHash: cancelTx }),
      },
    );
    expect(cancelWithTx.ok).toBe(true);
    expect(cancelWithTx.data.bounty.status).toBe("CANCELLED");

    // 2. PendingSettlement challenge requires challengeBondUsdc approval before challengeBountyClaim
    const coralRes = await anon.request<{ tiers: Array<{ id: string; isActive: boolean }> }>(
      "/api/projects/coral-drift",
    );
    expect(coralRes.ok).toBe(true);
    const coralTier = coralRes.data.tiers.find((t) => t.isActive) ?? coralRes.data.tiers[0]!;
    const checkoutRes = await prAuthor.request<{ externalPaymentId: string }>(
      "/api/projects/coral-drift/checkout-session",
      {
        method: "POST",
        body: JSON.stringify({ kind: "SUBSCRIPTION", tierId: coralTier.id }),
      },
    );
    expect(checkoutRes.status).toBe(201);
    const completeRes = await prAuthor.request("/api/dev/mock-stripe/complete", {
      method: "POST",
      body: JSON.stringify({ externalPaymentId: checkoutRes.data.externalPaymentId }),
    });
    expect(completeRes.ok).toBe(true);
    const subRes = await prAuthor.request("/api/projects/coral-drift/subscribe", {
      method: "POST",
      body: JSON.stringify({
        tierId: coralTier.id,
        paymentRail: "FIAT_ADAPTER",
        externalPaymentId: checkoutRes.data.externalPaymentId,
      }),
    });
    expect(subRes.status).toBeLessThan(300);

    const createChallengeBounty = await backer.request<{ bounty: { id: string } }>(
      "/api/bounties",
      {
        method: "POST",
        body: JSON.stringify({
          projectSlug: slug,
          githubIssueOwner: maintainerHandle,
          githubIssueRepo: slug,
          githubIssueNumber: issueB,
          title: "Challenge bond approval bounty",
          description: "Verify challengeBondUsdc approve precedes challengeBountyClaim.",
          deadline: deadlineIso,
        }),
      },
    );
    expect(createChallengeBounty.status).toBe(201);
    const challengeBountyId = createChallengeBounty.data.bounty.id;

    const fundChallengeTx = await fundBountyOnChain({
      contributorPrivateKey: backerWallet.privateKey,
      owner: maintainerHandle,
      repo: slug,
      issueNumber: issueB,
      amountUsdc: "100.000000",
      bountyUuid: challengeBountyId,
      apiClient: backer,
    });
    const contribChallengeRes = await backer.request(
      `/api/bounties/${challengeBountyId}/contribute`,
      {
        method: "POST",
        body: JSON.stringify({ amountUsdc: "100.000000", txHash: fundChallengeTx }),
      },
    );
    expect(contribChallengeRes.status).toBeLessThan(300);

    const prAuthorAccount = privateKeyToAccount(prAuthorWallet.privateKey);
    const prSig = await prAuthorAccount.signMessage({
      message: buildBountyPrSigningMessage(challengeBountyId, prNumber, prAuthorAccount.address),
    });
    const submitPr = await prAuthor.request(`/api/bounties/${challengeBountyId}/submissions`, {
      method: "POST",
      body: JSON.stringify({
        prNumber,
        prUrl: `https://github.com/${maintainerHandle}/${slug}/pull/${prNumber}`,
        prAuthorWallet: prAuthorAccount.address,
        signature: prSig,
        aiAgentAssisted: false,
        coAuthorsJson: [],
      }),
    });
    expect(submitPr.status).toBeLessThan(300);

    const ciPayload = JSON.stringify({
      action: "completed",
      repository: {
        name: slug,
        full_name: `${maintainerHandle}/${slug}`,
        owner: { login: maintainerHandle },
      },
      check_suite: {
        status: "completed",
        conclusion: "success",
        pull_requests: [{ number: prNumber }],
      },
    });
    const ciRes = await anon.request("/api/webhooks/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": "check_suite",
        "x-hub-signature-256": signGithubWebhookPayload(ciPayload),
        "x-github-delivery": `e2e-ci-r2-${uniqueSuffix()}`,
      },
      body: ciPayload,
    });
    expect(ciRes.ok).toBe(true);

    const simMerge = await moderator.request("/api/webhooks/github/simulate", {
      method: "POST",
      body: JSON.stringify({
        eventType: "pr_merged",
        owner: maintainerHandle,
        repo: slug,
        prNumber,
        issueNumber: issueB,
        senderLogin: maintainerHandle,
      }),
    });
    expect(simMerge.status).toBeLessThan(300);

    const onChainChallengeId = computeOnChainBountyId(maintainerHandle, slug, issueB);
    const bond = (await publicClient.readContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "challengeBondUsdc",
    })) as bigint;
    expect(bond).toBeGreaterThan(0n);

    // Without allowance, challengeBountyClaim MUST revert
    await expect(
      backerClient.writeContract({
        address: addresses.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "challengeBountyClaim",
        args: [onChainChallengeId],
      }),
    ).rejects.toThrow();

    // After approving challengeBondUsdc, challengeBountyClaim succeeds
    const approveBondTx = await backerClient.writeContract({
      address: addresses.mockUsdc,
      abi: mockUsdcAbi,
      functionName: "approve",
      args: [addresses.bountyEscrow, bond],
    });
    await publicClient.waitForTransactionReceipt({ hash: approveBondTx });

    const challengeTx = await backerClient.writeContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "challengeBountyClaim",
      args: [onChainChallengeId],
    });
    await publicClient.waitForTransactionReceipt({ hash: challengeTx });

    const pending = (await publicClient.readContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "getPendingClaim",
      args: [onChainChallengeId],
    })) as readonly [readonly string[], readonly number[], bigint, bigint, boolean];
    expect(pending[4]).toBe(true); // challenged === true
  });
});
