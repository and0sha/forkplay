import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { describe, expect, it } from "vitest";
import {
  buildFlattenedSplitsFromChain,
  computeFlattenedSplits,
  computeOnChainBountyId,
  computeOnChainProjectId,
  computeOnChainStakeId,
  computeRecipientsHash,
  deriveBountyId,
  deriveProjectId,
  deriveStakeId,
  formatBaseUnitsToUsdc,
  MAX_DAG_DEPTH,
  parseUsdcToBaseUnits,
  previewPaymentBreakdown,
  previewPaymentBreakdownUsdc,
  TOTAL_BPS,
} from "../src/index.js";

const ADDR_A = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const ADDR_B = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ADDR_C = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ADDR_CURATOR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

describe("Canonical on-chain IDs and hashes", () => {
  it("derives projectId identically to keccak256(toBytes(slug))", () => {
    const id = computeOnChainProjectId("iron-hollow");
    expect(id).toBe(keccak256(toBytes("iron-hollow")));
    expect(deriveProjectId("iron-hollow")).toBe(id);
  });

  it("derives bountyId identically to keccak256(toBytes('owner/repo#issue'))", () => {
    const id = computeOnChainBountyId("forkplay-demos", "iron-hollow", 42);
    expect(id).toBe(keccak256(toBytes("forkplay-demos/iron-hollow#42")));
    expect(deriveBountyId("forkplay-demos", "iron-hollow", 42)).toBe(id);
  });

  it("derives v2 stakeId identically to ListingAndCurationStake.computeStakeId", () => {
    const projectId = computeOnChainProjectId("neon-hollow-2099");
    const salt = keccak256(toBytes("hidden-indie-gems"));
    const expected = keccak256(
      encodeAbiParameters(
        [{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
        [ADDR_CURATOR, projectId, salt],
      ),
    );
    const id1 = computeOnChainStakeId(
      ADDR_CURATOR.toUpperCase().replace("0X", "0x"),
      "neon-hollow-2099",
      "hidden-indie-gems",
    );
    const id2 = computeOnChainStakeId(
      ADDR_CURATOR.toLowerCase(),
      "neon-hollow-2099",
      "hidden-indie-gems",
    );
    expect(id1).toBe(id2);
    expect(id1).toBe(expected);
    expect(deriveStakeId(ADDR_CURATOR, "neon-hollow-2099", "hidden-indie-gems")).toBe(id1);
  });

  it("computes recipientsHash matching Solidity keccak256(abi.encode(recipients, bps))", () => {
    const recipients = [ADDR_C, ADDR_B, ADDR_A] as const;
    const bps = [6000, 2500, 1500] as const;
    const hash = computeRecipientsHash(recipients, bps);
    const expected = keccak256(
      encodeAbiParameters(
        [{ type: "address[]" }, { type: "uint16[]" }],
        [[...recipients], [...bps]],
      ),
    );
    expect(hash).toBe(expected);
  });

  it("rejects invalid IDs and mismatched recipientsHash inputs", () => {
    expect(() => computeOnChainProjectId("   ")).toThrow();
    expect(() => computeOnChainBountyId("owner", "repo", 0)).toThrow();
    expect(() =>
      computeOnChainStakeId("0x0000000000000000000000000000000000000000", "a", "b"),
    ).toThrow();
    expect(() => computeRecipientsHash([ADDR_A], [5000])).toThrow();
    expect(() => computeRecipientsHash([ADDR_A, ADDR_B], [5000])).toThrow();
  });
});

describe("RevenueSplitDAG math mirror", () => {
  it("computes exact 3-level lineage split (60% / 25% / 15%) and 2% curator breakdown", () => {
    const chain = buildFlattenedSplitsFromChain([
      { projectId: "iron-hollow", payout: ADDR_A, upstreamBps: 0, minUpstreamBps: 1500 },
      { projectId: "iron-hollow-coop", payout: ADDR_B, upstreamBps: 3750, minUpstreamBps: 1500 },
      { projectId: "neon-hollow-2099", payout: ADDR_C, upstreamBps: 4000, minUpstreamBps: 1500 },
    ]);

    expect(chain.depth).toBe(2);
    expect(chain.totalBps).toBe(TOTAL_BPS);
    expect(chain.splits.map((s) => ({ recipient: s.recipient, bps: s.bps, role: s.role }))).toEqual(
      [
        { recipient: ADDR_C, bps: 6000, role: "CREATOR" },
        { recipient: ADDR_B, bps: 2500, role: "UPSTREAM" },
        { recipient: ADDR_A, bps: 1500, role: "UPSTREAM" },
      ],
    );

    const breakdown = previewPaymentBreakdownUsdc({
      flattenedSplits: chain.splits,
      amountUsdc: "100",
      curator: ADDR_CURATOR,
      curatorBps: 200,
    });

    expect(breakdown.totalAmountBaseUnits).toBe(100_000_000n);
    expect(breakdown.curatorEntry?.amountBaseUnits).toBe(2_000_000n);
    expect(breakdown.curatorEntry?.amountUsdc).toBe("2.000000");
    expect(breakdown.netAmountBaseUnits).toBe(98_000_000n);

    expect(breakdown.splitEntries[0]?.recipient).toBe(ADDR_C);
    expect(breakdown.splitEntries[0]?.amountBaseUnits).toBe(58_800_000n);
    expect(breakdown.splitEntries[1]?.recipient).toBe(ADDR_B);
    expect(breakdown.splitEntries[1]?.amountBaseUnits).toBe(24_500_000n);
    expect(breakdown.splitEntries[2]?.recipient).toBe(ADDR_A);
    expect(breakdown.splitEntries[2]?.amountBaseUnits).toBe(14_700_000n);
    expect(breakdown.totalAllocatedBaseUnits).toBe(100_000_000n);
  });

  it("coalesces duplicate recipients when an upstream creator forks their own descendant", () => {
    const root = computeFlattenedSplits({ payout: ADDR_A, upstreamBps: 0 });
    const child = computeFlattenedSplits({
      payout: ADDR_B,
      upstreamBps: 3000,
      parentSplits: root.splits,
      parentDepth: root.depth,
    });
    const grandchildByA = computeFlattenedSplits({
      payout: ADDR_A,
      upstreamBps: 5000,
      parentSplits: child.splits,
      parentDepth: child.depth,
    });

    expect(grandchildByA.splits).toHaveLength(2);
    expect(grandchildByA.splits[0]?.recipient).toBe(ADDR_A);
    // 5000 + 50% of 3000 = 6500; B gets 50% of 7000 = 3500
    expect(grandchildByA.splits[0]?.bps).toBe(6500);
    expect(grandchildByA.splits[1]?.recipient).toBe(ADDR_B);
    expect(grandchildByA.splits[1]?.bps).toBe(3500);
  });

  it("enforces MAX_DEPTH = 8, minUpstreamBps, and MAX_CURATOR_BPS = 200", () => {
    let current = computeFlattenedSplits({
      payout: ADDR_A,
      upstreamBps: 0,
    });

    for (let depth = 1; depth <= MAX_DAG_DEPTH; depth += 1) {
      const wallet = `0x${depth.toString(16).padStart(40, "1")}`;
      current = computeFlattenedSplits({
        payout: wallet,
        upstreamBps: 2000,
        parentSplits: current.splits,
        parentDepth: current.depth,
        parentMinUpstreamBps: 1500,
      });
      expect(current.depth).toBe(depth);
      expect(current.splits.reduce((acc, s) => acc + s.bps, 0)).toBe(TOTAL_BPS);
    }

    expect(() =>
      computeFlattenedSplits({
        payout: ADDR_B,
        upstreamBps: 2000,
        parentSplits: current.splits,
        parentDepth: current.depth,
      }),
    ).toThrow(/Max DAG depth/);

    expect(() =>
      computeFlattenedSplits({
        payout: ADDR_B,
        upstreamBps: 1000,
        parentSplits: [{ recipient: ADDR_A, bps: 10000, role: "CREATOR", depthFromChild: 0 }],
        parentDepth: 0,
        parentMinUpstreamBps: 1500,
      }),
    ).toThrow(/Insufficient upstreamBps/);

    expect(() =>
      previewPaymentBreakdown({
        flattenedSplits: [{ recipient: ADDR_A, bps: 10000, role: "CREATOR", depthFromChild: 0 }],
        amountBaseUnits: 1_000_000n,
        curator: ADDR_CURATOR,
        curatorBps: 201,
      }),
    ).toThrow(/curatorBps/);
  });

  it("never loses dust on prime/small USDC base unit amounts", () => {
    const chain = buildFlattenedSplitsFromChain([
      { payout: ADDR_A, upstreamBps: 0 },
      { payout: ADDR_B, upstreamBps: 3333 },
      { payout: ADDR_C, upstreamBps: 3333 },
    ]);

    for (const amountBaseUnits of [1n, 7n, 999n, 1_000_003n, 123_456_789n]) {
      const result = previewPaymentBreakdown({
        flattenedSplits: chain.splits,
        amountBaseUnits,
        curator: ADDR_CURATOR,
        curatorBps: 175,
      });
      expect(result.totalAllocatedBaseUnits).toBe(amountBaseUnits);
    }
  });

  it("parses and formats 6-decimal USDC accurately (including scientific notation)", () => {
    expect(parseUsdcToBaseUnits("12.345678")).toBe(12_345_678n);
    expect(parseUsdcToBaseUnits("500")).toBe(500_000_000n);
    expect(parseUsdcToBaseUnits(1e-6)).toBe(1n);
    expect(parseUsdcToBaseUnits(5e-5)).toBe(50n);
    expect(formatBaseUnitsToUsdc(12_345_678n)).toBe("12.345678");
    expect(formatBaseUnitsToUsdc(500_000_000n, true)).toBe("500");
    expect(() => parseUsdcToBaseUnits("1.1234567")).toThrow();
    expect(() => parseUsdcToBaseUnits(1e-7)).toThrow();
  });
});
