import { getAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  buildFlattenedSplitsFromChain,
  computeFlattenedSplits,
  computeOnChainProjectId,
  computeOnChainStakeIdV2,
  MAX_DAG_DEPTH,
  MAX_UPSTREAM_BPS,
  MIN_DIRECT_PARENT_BPS,
  previewPaymentBreakdown,
  previewPaymentBreakdownUsdc,
  TOTAL_BPS,
} from "../src/index.js";

const ALICE = getAddress("0x000000000000000000000000000000000000A11C");
const BOB = getAddress("0x0000000000000000000000000000000000000B0B");
const CHARLIE = getAddress("0x000000000000000000000000000000000000C4A7");
const DAVE = getAddress("0x000000000000000000000000000000000000DA7E");
const EVE = getAddress("0x0000000000000000000000000000000000000E7E");
const FRANK = getAddress("0x000000000000000000000000000000000000F4A9");
const CURATOR = getAddress("0x000000000000000000000000000000000000C0A7");
const TREASURY = getAddress("0x0000000000000000000000000000000000007EA5");

describe("RevenueSplitDAG v2 differential parity suite", () => {
  it("matches RevenueSplitDAG.t.sol 5-hop root-floor preservation and omits 0-bps dust entries", () => {
    // Mirrors test_Prevents2HopZeroingAndPreservesRootFloorAt5Hops in RevenueSplitDAG.t.sol
    expect(() =>
      buildFlattenedSplitsFromChain([
        { projectId: "iron-hollow", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
        { projectId: "iron-hollow-coop", payout: BOB, upstreamBps: 2000, minUpstreamBps: 0 },
      ]),
    ).toThrow(/Insufficient minUpstreamBps/);

    const depth5 = buildFlattenedSplitsFromChain([
      { projectId: "iron-hollow", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "iron-hollow-coop", payout: BOB, upstreamBps: 2000, minUpstreamBps: 1500 },
      { projectId: "neon-hollow-2099", payout: CHARLIE, upstreamBps: 2000, minUpstreamBps: 1500 },
      { projectId: "fork-4", payout: DAVE, upstreamBps: 1600, minUpstreamBps: 1500 },
      { projectId: "fork-5", payout: EVE, upstreamBps: 2500, minUpstreamBps: 1500 },
      { projectId: "fork-6", payout: FRANK, upstreamBps: 3000, minUpstreamBps: 1500 },
    ]);

    expect(depth5.depth).toBe(5);
    expect(depth5.totalBps).toBe(TOTAL_BPS);

    // Exact Solidity output (with MIN_DIRECT_PARENT_BPS = 100):
    expect(depth5.splits.map((s) => ({ recipient: s.recipient, bps: s.bps }))).toEqual([
      { recipient: FRANK, bps: 7002 },
      { recipient: EVE, bps: 1335 },
      { recipient: DAVE, bps: 162 },
      { recipient: CHARLIE, bps: 1 },
      { recipient: ALICE, bps: 1500 },
    ]);

    for (const entry of depth5.splits) {
      expect(entry.bps).toBeGreaterThan(0);
    }
  });

  it("matches Solidity internal-split + coalesce behavior when ancestor forks descendant", () => {
    // A (ALICE, min 1500) -> B (BOB, 3000) -> C (ALICE, 5000) -> D (DAVE, 2000)
    const chain = buildFlattenedSplitsFromChain([
      { projectId: "p-a", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "p-b", payout: BOB, upstreamBps: 3000, minUpstreamBps: 1500 },
      { projectId: "p-c", payout: ALICE, upstreamBps: 5000, minUpstreamBps: 1500 },
      { projectId: "p-d", payout: DAVE, upstreamBps: 2000, minUpstreamBps: 1500 },
    ]);

    expect(chain.splits.map((s) => ({ recipient: s.recipient, bps: s.bps }))).toEqual([
      { recipient: DAVE, bps: 8001 },
      { recipient: ALICE, bps: 1835 },
      { recipient: BOB, bps: 164 },
    ]);

    // Guard: passing coalesced parentSplits without parentInternalSplits when rootProjectId was merged throws
    const stepC = buildFlattenedSplitsFromChain([
      { projectId: "p-a", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "p-b", payout: BOB, upstreamBps: 3000, minUpstreamBps: 1500 },
      { projectId: "p-c", payout: ALICE, upstreamBps: 5000, minUpstreamBps: 1500 },
    ]);
    expect(() =>
      computeFlattenedSplits({
        projectId: "p-d",
        payout: DAVE,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
        parentSplits: stepC.splits,
        parentDepth: stepC.depth,
        parentMinUpstreamBps: 1500,
        rootProjectId: "p-a",
        rootMinUpstreamBps: 1500,
      }),
    ).toThrow(/coalesced parentSplits/);
  });

  it("enforces MAX_UPSTREAM_BPS = 5000 and MAX_DAG_DEPTH = 8 identically to Solidity", () => {
    const root = computeFlattenedSplits({
      projectId: "root",
      payout: ALICE,
      upstreamBps: 0,
      minUpstreamBps: 1500,
    });

    expect(() =>
      computeFlattenedSplits({
        projectId: "too-high",
        payout: BOB,
        upstreamBps: MAX_UPSTREAM_BPS + 1,
        minUpstreamBps: 1500,
        parentSplits: root.splits,
        parentDepth: root.depth,
        parentMinUpstreamBps: 1500,
      }),
    ).toThrow(/5000/);

    let current = root;
    for (let d = 1; d <= MAX_DAG_DEPTH; d += 1) {
      const payout = `0x000000000000000000000000000000000000100${d}`;
      current = computeFlattenedSplits({
        projectId: `depth-${d}`,
        payout,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
        parentSplits: current.splits,
        parentInternalSplits: current.internalSplits,
        parentDepth: current.depth,
        parentMinUpstreamBps: 1500,
        rootProjectId: "root",
        rootMinUpstreamBps: 1500,
      });
      expect(current.depth).toBe(d);
      expect(current.splits.reduce((acc, s) => acc + s.bps, 0)).toBe(TOTAL_BPS);
      const rootShare = current.splits.find((s) => s.recipient === ALICE);
      expect(rootShare?.bps).toBeGreaterThanOrEqual(1500);
    }

    expect(() =>
      computeFlattenedSplits({
        projectId: "depth-9",
        payout: CHARLIE,
        upstreamBps: 2000,
        minUpstreamBps: 1500,
        parentSplits: current.splits,
        parentDepth: current.depth,
        parentMinUpstreamBps: 1500,
      }),
    ).toThrow(/Max DAG depth/);
  });

  it("matches PatronageVault v2 + RevenueSplitDAG v2 payment breakdown with protocolFeeBps", () => {
    const chain = buildFlattenedSplitsFromChain([
      { projectId: "iron-hollow", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "iron-hollow-coop", payout: BOB, upstreamBps: 3750, minUpstreamBps: 1500 },
      { projectId: "neon-hollow-2099", payout: CHARLIE, upstreamBps: 4000, minUpstreamBps: 1500 },
    ]);

    // 100 USDC, 250 bps (2.5%) protocol fee -> 2.50 USDC fee, 97.50 USDC routed to RevenueSplitDAG
    // Curator 200 bps (2.0%) of 97.50 USDC = 1.95 USDC; net to DAG = 95.55 USDC
    // Splits: C=60% (57.33), B=25% (23.8875), A=15% (14.3325)
    const breakdown = previewPaymentBreakdownUsdc({
      flattenedSplits: chain.splits,
      amountUsdc: "100",
      curator: CURATOR,
      curatorBps: 200,
      protocolFeeBps: 250,
      protocolTreasury: TREASURY,
    });

    expect(breakdown.protocolFeeBaseUnits).toBe(2_500_000n);
    expect(breakdown.protocolFeeEntry?.recipient).toBe(TREASURY);
    expect(breakdown.curatorEntry?.amountBaseUnits).toBe(1_950_000n);
    expect(breakdown.netAmountBaseUnits).toBe(95_550_000n);
    expect(breakdown.splitEntries[0]?.amountBaseUnits).toBe(57_330_000n);
    expect(breakdown.splitEntries[1]?.amountBaseUnits).toBe(23_887_500n);
    expect(breakdown.splitEntries[2]?.amountBaseUnits).toBe(14_332_500n);
    expect(breakdown.totalAllocatedBaseUnits).toBe(100_000_000n);

    // Prime dust amounts with protocolFeeBps = 333 and curatorBps = 175
    for (const amountBaseUnits of [1n, 7n, 999n, 1_000_003n, 123_456_789n]) {
      const primeRes = previewPaymentBreakdown({
        flattenedSplits: chain.splits,
        amountBaseUnits,
        curator: CURATOR,
        curatorBps: 175,
        protocolFeeBps: 333,
        protocolTreasury: TREASURY,
      });
      expect(primeRes.totalAllocatedBaseUnits).toBe(amountBaseUnits);
    }

    expect(() =>
      previewPaymentBreakdown({
        flattenedSplits: chain.splits,
        amountBaseUnits: 1_000_000n,
        protocolFeeBps: 501,
        protocolTreasury: TREASURY,
      }),
    ).toThrow(/protocolFeeBps/);
  });

  it("derives v2 stakeId cleanly from projectIdBytes32", () => {
    const projectId = computeOnChainProjectId("iron-hollow");
    const stakeId = computeOnChainStakeIdV2(CURATOR, projectId, "top-roguelikes");
    expect(stakeId).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("matches Solidity RevenueSplitDAG.previewSplit bit-for-bit on 8-hop prime chain and 997 base units", () => {
    const ups = [0, 1501, 2333, 3777, 4999, 1600, 2777, 3333, 1999];
    const chain = ups.map((upstreamBps, idx) => ({
      projectId: `prime-8hop-${idx}`,
      payout: getAddress(`0x000000000000000000000000000000000000100${idx}`),
      upstreamBps,
      minUpstreamBps: 1500,
    }));

    const flattened = buildFlattenedSplitsFromChain(chain);
    expect(flattened.splits.map((s) => ({ recipient: s.recipient, bps: s.bps }))).toEqual([
      { recipient: getAddress("0x0000000000000000000000000000000000001008"), bps: 8002 },
      { recipient: getAddress("0x0000000000000000000000000000000000001007"), bps: 413 },
      { recipient: getAddress("0x0000000000000000000000000000000000001006"), bps: 73 },
      { recipient: getAddress("0x0000000000000000000000000000000000001005"), bps: 12 },
      { recipient: getAddress("0x0000000000000000000000000000000000001000"), bps: 1500 },
    ]);

    const breakdown = previewPaymentBreakdown({
      flattenedSplits: flattened.splits,
      amountBaseUnits: 997n,
      curator: CURATOR,
      curatorBps: 175,
    });
    expect(
      breakdown.entries.map((e) => ({ recipient: e.recipient, amount: e.amountBaseUnits })),
    ).toEqual([
      { recipient: getAddress("0x0000000000000000000000000000000000001008"), amount: 785n },
      { recipient: getAddress("0x0000000000000000000000000000000000001007"), amount: 40n },
      { recipient: getAddress("0x0000000000000000000000000000000000001006"), amount: 7n },
      { recipient: getAddress("0x0000000000000000000000000000000000001005"), amount: 1n },
      { recipient: getAddress("0x0000000000000000000000000000000000001000"), amount: 147n },
      { recipient: CURATOR, amount: 17n },
    ]);
  });

  it("HIGH-14: 2-hop root-floor pinning preserves direct parent's share (MIN_DIRECT_PARENT_BPS = 100)", () => {
    expect(MIN_DIRECT_PARENT_BPS).toBe(100);

    // 2-hop fork attempting upstreamBps == rootFloor (1500) would zero out BOB -> rejected
    expect(() =>
      buildFlattenedSplitsFromChain([
        { projectId: "a", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
        { projectId: "b", payout: BOB, upstreamBps: 2000, minUpstreamBps: 1500 },
        { projectId: "c", payout: CHARLIE, upstreamBps: 1500, minUpstreamBps: 1500 },
      ]),
    ).toThrow(/Insufficient upstreamBps/);

    // Registering at rootFloor + MIN_DIRECT_PARENT_BPS (1600) preserves BOB >= 100 bps
    const res = buildFlattenedSplitsFromChain([
      { projectId: "a", payout: ALICE, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "b", payout: BOB, upstreamBps: 2000, minUpstreamBps: 1500 },
      { projectId: "c", payout: CHARLIE, upstreamBps: 1600, minUpstreamBps: 1500 },
    ]);

    expect(res.splits.map((s) => ({ recipient: s.recipient, bps: s.bps }))).toEqual([
      { recipient: CHARLIE, bps: 8400 },
      { recipient: BOB, bps: 100 },
      { recipient: ALICE, bps: 1500 },
    ]);
  });
});
