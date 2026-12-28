import {
  ANVIL_ACCOUNTS,
  ApiSessionClient,
  createAnvilWalletClient,
  expect,
  fundEphemeralWallet,
  getAddresses,
  getSplitDagClaimable,
  getUsdcBalance,
  publicClient,
  subscribeOnChain,
  test,
} from "../src/helpers.js";
import {
  parseUsdcToBaseUnits,
  previewPaymentBreakdown,
  revenueSplitDagAbi,
  type FlattenedSplitEntry,
} from "@forkplay/shared";
import type { Address } from "viem";

interface ProjectDetailResponse {
  project: {
    id: string;
    slug: string;
    title: string;
    creatorId: string;
  };
  tiers: Array<{
    id: string;
    name: string;
    priceUsdc: string;
    billingPeriodDays: number;
    isActive: boolean;
  }>;
  splitRecipients: Array<{
    recipient: string;
    role: "CREATOR" | "UPSTREAM" | "CURATOR_POOL";
    bps: number;
    depthFromChild: number;
    projectId?: string | null;
  }>;
}

interface CurationsResponse {
  curations?: Array<{
    id: string;
    slug: string;
    curatorId: string;
    curator?: { id: string; walletAddress: string | null };
    entries?: Array<{
      id: string;
      projectId: string;
      curatorId: string;
      curatorSplitBps: number;
      status: string;
      project?: { slug: string };
      curator?: { id: string; walletAddress: string | null };
    }>;
  }>;
}

test.describe("Scenario 1: Revenue Split DAG (60/25/15 + 2% Curator) & Pull Withdrawal", () => {
  test("subscribing to Fork C (juniwick-planets) routes 60/25/15 of net + 2% curator on-chain and supports pull withdrawal", async () => {
    const subscriberWallet = await fundEphemeralWallet("500");
    const subscriber = new ApiSessionClient();
    await subscriber.siweLogin(subscriberWallet.privateKey);

    // 1. Fetch seeded Fork C (`juniwick-planets`) project details & split configuration
    const projectRes = await subscriber.request<ProjectDetailResponse>(
      "/api/projects/juniwick-planets",
    );
    expect(projectRes.ok).toBe(true);
    const { project, tiers, splitRecipients } = projectRes.data;
    expect(project.slug).toBe("juniwick-planets");
    expect(tiers.length).toBeGreaterThan(0);
    expect(splitRecipients.length).toBe(3);

    const tier = tiers.find((t) => t.isActive) ?? tiers[0]!;
    const creatorSplit = splitRecipients.find(
      (s) => s.role === "CREATOR" && s.depthFromChild === 0,
    )!;
    const parentSplit = splitRecipients.find(
      (s) => s.role === "UPSTREAM" && s.depthFromChild === 1,
    )!;
    const rootSplit = splitRecipients.find((s) => s.role === "UPSTREAM" && s.depthFromChild === 2)!;

    expect(creatorSplit).toBeDefined();
    expect(parentSplit).toBeDefined();
    expect(rootSplit).toBeDefined();
    expect(creatorSplit.bps).toBe(6000);
    expect(parentSplit.bps).toBe(2500);
    expect(rootSplit.bps).toBe(1500);

    // 2. Discover seeded active curator for juniwick-planets
    const curationsRes = await subscriber.request<
      CurationsResponse | NonNullable<CurationsResponse["curations"]>
    >("/api/curations");
    expect(curationsRes.ok).toBe(true);
    const curationLists = Array.isArray(curationsRes.data)
      ? curationsRes.data
      : (curationsRes.data.curations ?? []);

    let curatorUserId: string | undefined;
    let curatorWalletAddr: Address | undefined;
    let curatorSplitBps = 200;

    for (const list of curationLists) {
      for (const entry of list.entries ?? []) {
        const matchesProject =
          entry.projectId === project.id || entry.project?.slug === "juniwick-planets";
        if (matchesProject && entry.status === "ACTIVE") {
          curatorUserId = entry.curatorId ?? entry.curator?.id ?? list.curatorId;
          const wallet = entry.curator?.walletAddress ?? list.curator?.walletAddress;
          if (wallet) {
            curatorWalletAddr = wallet as Address;
          }
          curatorSplitBps = entry.curatorSplitBps;
          break;
        }
      }
      if (curatorUserId && curatorWalletAddr) break;
    }

    expect(curatorUserId, "Expected seeded active curator entry for juniwick-planets").toBeTruthy();
    expect(curatorWalletAddr, "Expected curator wallet address").toBeTruthy();
    expect(curatorSplitBps).toBe(200);

    // 3. Verify API split-preview breakdown matches canonical math
    const previewRes = await subscriber.request<{
      entries: Array<{ recipient: string; role: string; bps: number; amountUsdc: string }>;
    }>(
      `/api/projects/juniwick-planets/split-preview?amountUsdc=${encodeURIComponent(tier.priceUsdc)}&curatorId=${encodeURIComponent(curatorUserId!)}`,
    );
    expect(previewRes.ok).toBe(true);

    const cAddr = creatorSplit.recipient as Address;
    const bAddr = parentSplit.recipient as Address;
    const aAddr = rootSplit.recipient as Address;
    const curAddr = curatorWalletAddr!;

    const amountBase = parseUsdcToBaseUnits(tier.priceUsdc);
    const flattened: FlattenedSplitEntry[] = [
      {
        recipient: cAddr,
        bps: creatorSplit.bps,
        role: "CREATOR",
        depthFromChild: 0,
      },
      {
        recipient: bAddr,
        bps: parentSplit.bps,
        role: "UPSTREAM",
        depthFromChild: 1,
      },
      {
        recipient: aAddr,
        bps: rootSplit.bps,
        role: "UPSTREAM",
        depthFromChild: 2,
      },
    ];
    const expectedBreakdown = previewPaymentBreakdown({
      flattenedSplits: flattened,
      amountBaseUnits: amountBase,
      curator: curAddr,
      curatorBps: curatorSplitBps,
    });

    // 4. Snapshot pre-payment on-chain claimable balances

    const [beforeC, beforeB, beforeA, beforeCur] = await Promise.all([
      getSplitDagClaimable(cAddr),
      getSplitDagClaimable(bAddr),
      getSplitDagClaimable(aAddr),
      getSplitDagClaimable(curAddr),
    ]);

    // 5. Execute PatronageVault.subscribeWithSig on Anvil & register subscription via API
    const txHash = await subscribeOnChain({
      subscriberPrivateKey: subscriberWallet.privateKey,
      projectSlug: "juniwick-planets",
      tierId: tier.id,
      amountUsdc: tier.priceUsdc,
      durationSeconds: BigInt(tier.billingPeriodDays) * 86400n,
      curatorAddress: curAddr,
      curatorSplitBps,
      apiClient: subscriber,
    });

    const subRes = await subscriber.request<{ subscription: { id: string; status: string } }>(
      "/api/projects/juniwick-planets/subscribe",
      {
        method: "POST",
        body: JSON.stringify({
          tierId: tier.id,
          paymentRail: "USDC_ONCHAIN",
          curatorRefId: curatorUserId,
          txHash,
        }),
      },
    );
    expect(subRes.status).toBeLessThan(300);
    expect(subRes.data.subscription.status).toBe("ACTIVE");

    // 6. Verify exact on-chain RevenueSplitDAG.claimable deltas
    const [afterC, afterB, afterA, afterCur] = await Promise.all([
      getSplitDagClaimable(cAddr),
      getSplitDagClaimable(bAddr),
      getSplitDagClaimable(aAddr),
      getSplitDagClaimable(curAddr),
    ]);

    const expectedC = expectedBreakdown.splitEntries[0]!.amountBaseUnits;
    const expectedB = expectedBreakdown.splitEntries[1]!.amountBaseUnits;
    const expectedA = expectedBreakdown.splitEntries[2]!.amountBaseUnits;
    const expectedCur = expectedBreakdown.curatorEntry!.amountBaseUnits;

    expect(afterCur - beforeCur).toBe(expectedCur);
    expect(afterC - beforeC).toBe(expectedC);
    expect(afterB - beforeB).toBe(expectedB);
    expect(afterA - beforeA).toBe(expectedA);
    expect(
      afterCur - beforeCur + (afterC - beforeC) + (afterB - beforeB) + (afterA - beforeA),
    ).toBe(amountBase);

    // 7. Verify pull withdrawal (`withdraw(usdc)`) for an Anvil recipient account
    const withdrawableAccount = ANVIL_ACCOUNTS.find((acct) =>
      [cAddr, bAddr, aAddr, curAddr].some(
        (target) => target.toLowerCase() === acct.address.toLowerCase(),
      ),
    );
    expect(
      withdrawableAccount,
      "Expected at least one split/curator recipient to correspond to a seeded Anvil account",
    ).toBeDefined();

    const addresses = getAddresses();
    const recipientWallet = createAnvilWalletClient(withdrawableAccount!.privateKey);
    const claimableBeforeWithdraw = await getSplitDagClaimable(withdrawableAccount!.address);
    expect(claimableBeforeWithdraw).toBeGreaterThan(0n);

    const usdcBeforeWithdraw = await getUsdcBalance(withdrawableAccount!.address);
    const withdrawTx = await recipientWallet.writeContract({
      address: addresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: "withdraw",
      args: [addresses.mockUsdc],
    });
    await publicClient.waitForTransactionReceipt({ hash: withdrawTx });

    const claimableAfterWithdraw = await getSplitDagClaimable(withdrawableAccount!.address);
    const usdcAfterWithdraw = await getUsdcBalance(withdrawableAccount!.address);

    expect(claimableAfterWithdraw).toBe(0n);
    expect(usdcAfterWithdraw - usdcBeforeWithdraw).toBe(claimableBeforeWithdraw);

    // Verify payout history endpoint surfaces confirmed ledger & on-chain records
    const payoutClient = new ApiSessionClient();
    await payoutClient.siweLogin(withdrawableAccount!.privateKey);
    const historyRes = await payoutClient.request<{
      walletAddress: string | null;
      ledgerEntries: Array<{
        projectSlug: string;
        recipientAddress: string;
        amountUsdc: string;
        txHash: string | null;
      }>;
      onChainEvents: Array<{
        eventName: string;
        txHash: string;
      }>;
      summary: {
        totalLedgerUsdc: string;
      };
    }>(`/api/payouts/history?wallet=${withdrawableAccount!.address}`);
    expect(historyRes.ok).toBe(true);
    expect(historyRes.data.walletAddress?.toLowerCase()).toBe(
      withdrawableAccount!.address.toLowerCase(),
    );
    expect(Array.isArray(historyRes.data.onChainEvents)).toBe(true);
    expect(
      historyRes.data.ledgerEntries.some(
        (entry) =>
          entry.projectSlug === "juniwick-planets" &&
          entry.recipientAddress.toLowerCase() === withdrawableAccount!.address.toLowerCase() &&
          entry.txHash?.toLowerCase() === txHash.toLowerCase(),
      ),
      `Expected payout history ledgerEntries to include confirmed subscription tx ${txHash} for ${withdrawableAccount!.address}`,
    ).toBe(true);
    expect(Number(historyRes.data.summary.totalLedgerUsdc)).toBeGreaterThan(0);
  });
});
