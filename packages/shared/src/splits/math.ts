import { getAddress, type Address, type Hex } from "viem";
import type { SplitRole } from "../schemas/api.js";
import { ETHEREUM_ADDRESS_REGEX, ZERO_ADDRESS } from "../schemas/forkplay-manifest.js";
import { computeRecipientsHash } from "./ids.js";

export const TOTAL_BPS = 10_000;
export const MAX_DAG_DEPTH = 8;
export const MAX_CURATOR_BPS = 200;
export const MAX_UPSTREAM_BPS = 5_000;
export const MIN_DIRECT_PARENT_BPS = 100;
export const MAX_PROTOCOL_FEE_BPS = 500;
export const USDC_BASE_UNIT = 1_000_000n;
export const USDC_DECIMALS = 6;

export interface FlattenedSplitEntry {
  recipient: Address;
  bps: number;
  role: SplitRole;
  depthFromChild: number;
  projectId?: string;
}

export interface ComputeFlattenedSplitsInput {
  payout: string;
  projectId?: string;
  upstreamBps: number;
  minUpstreamBps?: number;
  parentSplits?: readonly FlattenedSplitEntry[];
  parentInternalSplits?: readonly FlattenedSplitEntry[];
  parentDepth?: number;
  parentMinUpstreamBps?: number;
  rootProjectId?: string;
  rootMinUpstreamBps?: number;
}

export interface ComputedFlattenedSplits {
  splits: FlattenedSplitEntry[];
  internalSplits: FlattenedSplitEntry[];
  depth: number;
  totalBps: number;
  splitHash: Hex;
}

export interface DagChainNodeInput {
  payout: string;
  projectId?: string;
  upstreamBps: number;
  minUpstreamBps?: number;
}

export interface PaymentBreakdownEntry {
  recipient: Address;
  role: SplitRole;
  bps: number;
  depthFromChild?: number;
  projectId?: string;
  amountBaseUnits: bigint;
  amountUsdc: string;
}

export interface ProtocolFeeBreakdownEntry {
  recipient: Address;
  role: "PROTOCOL_FEE";
  bps: number;
  amountBaseUnits: bigint;
  amountUsdc: string;
}

export interface PaymentBreakdown {
  totalAmountBaseUnits: bigint;
  totalAmountUsdc: string;
  protocolFeeBaseUnits: bigint;
  protocolFeeUsdc: string;
  protocolFeeEntry: ProtocolFeeBreakdownEntry | null;
  netAmountBaseUnits: bigint;
  netAmountUsdc: string;
  curatorEntry: PaymentBreakdownEntry | null;
  splitEntries: PaymentBreakdownEntry[];
  entries: PaymentBreakdownEntry[];
  totalAllocatedBaseUnits: bigint;
}

function normalizeValidAddress(addr: string): Address {
  if (!ETHEREUM_ADDRESS_REGEX.test(addr) || addr.toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`Invalid non-zero Ethereum address: ${addr}`);
  }
  return getAddress(addr);
}

/**
 * Converts a decimal USDC amount (string, number, or bigint base units if bigint)
 * into exact 6-decimal base units (1 USDC = 1_000_000n).
 */
export function parseUsdcToBaseUnits(amount: string | number | bigint): bigint {
  if (typeof amount === "bigint") {
    if (amount < 0n) {
      throw new Error("USDC amount must be non-negative");
    }
    return amount;
  }

  let raw: string;
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`Invalid USDC number: ${amount}`);
    }
    const asString = amount.toString();
    if (/[eE]/.test(asString)) {
      if (amount > 0 && amount < 1e-6) {
        throw new Error(`USDC supports at most ${USDC_DECIMALS} decimal places: ${asString}`);
      }
      raw = amount.toFixed(USDC_DECIMALS);
    } else {
      raw = asString;
    }
  } else {
    raw = amount.trim();
  }

  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new Error(`Invalid USDC decimal format: ${raw}`);
  }

  const [wholePart = "0", fracPart = ""] = raw.split(".");
  if (fracPart.length > USDC_DECIMALS) {
    throw new Error(`USDC supports at most ${USDC_DECIMALS} decimal places: ${raw}`);
  }

  const paddedFrac = fracPart.padEnd(USDC_DECIMALS, "0");
  return BigInt(wholePart) * USDC_BASE_UNIT + BigInt(paddedFrac);
}

/**
 * Formats 6-decimal USDC base units into a canonical decimal string with 6 fractional digits
 * (or trimmed if requested).
 */
export function formatBaseUnitsToUsdc(amountBaseUnits: bigint, trimTrailingZeros = false): string {
  if (amountBaseUnits < 0n) {
    throw new Error("USDC base units must be non-negative");
  }
  const whole = amountBaseUnits / USDC_BASE_UNIT;
  const frac = (amountBaseUnits % USDC_BASE_UNIT).toString().padStart(USDC_DECIMALS, "0");
  if (!trimTrailingZeros) {
    return `${whole.toString()}.${frac}`;
  }
  const trimmedFrac = frac.replace(/0+$/, "");
  return trimmedFrac.length > 0 ? `${whole.toString()}.${trimmedFrac}` : whole.toString();
}

function findRootEntry(
  parentSource: readonly FlattenedSplitEntry[],
  parentDepth: number,
  rootProjectId?: string,
): FlattenedSplitEntry | undefined {
  if (rootProjectId) {
    return parentSource.find((entry) => entry.projectId === rootProjectId);
  }
  if (parentDepth === 0) {
    return parentSource[0];
  }
  const atRootDepth = parentSource.filter((entry) => entry.depthFromChild === parentDepth);
  return atRootDepth.length === 1 ? atRootDepth[0] : undefined;
}

export function computeRequiredUpstreamBps(
  depth: number,
  parentEffectiveMin: number,
  rootFloor: number,
): number {
  let required = parentEffectiveMin;
  if (depth >= 2 && rootFloor > 0) {
    const rootPlusDirect = Math.min(MAX_UPSTREAM_BPS, rootFloor + MIN_DIRECT_PARENT_BPS);
    if (rootPlusDirect > required) {
      required = rootPlusDirect;
    }
  }
  return required;
}

/**
 * Exact TypeScript mirror of `RevenueSplitDAG.sol` v2 flattened split calculation.
 * Guarantees:
 * - `upstreamBps` and `minUpstreamBps` capped at `MAX_UPSTREAM_BPS` (5000 = 50%)
 * - Monotonic `minUpstreamBps >= parentMinUpstreamBps` and `upstreamBps >= parentMinUpstreamBps`
 * - Root-floor preservation across multi-hop forks up to `MAX_DAG_DEPTH` (8)
 * - Zero `0 bps` dust entries stored
 * - `splits[0].recipient === payout` with unique coalesced recipients
 * - `sum(entry.bps) === 10_000` (remainder added to index 0)
 *
 * Note for multi-hop DB ancestry callers (`forks.ts` / `provenance.ts`): if any ancestor
 * shares a payout address with the root (coalesced in `split_recipients`), pass
 * `parentInternalSplits` or call `buildFlattenedSplitsFromChain(ancestryChain)` to preserve
 * exact 1:1 parity with `RevenueSplitDAG._internalSplits`.
 */
export function computeFlattenedSplits(
  input: ComputeFlattenedSplitsInput,
): ComputedFlattenedSplits {
  const payout = normalizeValidAddress(input.payout);

  if (
    !Number.isInteger(input.upstreamBps) ||
    input.upstreamBps < 0 ||
    input.upstreamBps > MAX_UPSTREAM_BPS
  ) {
    throw new Error(`upstreamBps must be an integer between 0 and ${MAX_UPSTREAM_BPS}`);
  }

  if (
    input.minUpstreamBps !== undefined &&
    (!Number.isInteger(input.minUpstreamBps) ||
      input.minUpstreamBps < 0 ||
      input.minUpstreamBps > MAX_UPSTREAM_BPS)
  ) {
    throw new Error(`minUpstreamBps must be an integer between 0 and ${MAX_UPSTREAM_BPS}`);
  }

  const parentSource =
    input.parentInternalSplits && input.parentInternalSplits.length > 0
      ? input.parentInternalSplits
      : input.parentSplits;
  const isRoot = !parentSource || parentSource.length === 0;

  if (isRoot) {
    if (input.upstreamBps !== 0) {
      throw new Error("Root project must have upstreamBps === 0");
    }
    const entry: FlattenedSplitEntry = {
      recipient: payout,
      bps: TOTAL_BPS,
      role: "CREATOR",
      depthFromChild: 0,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    };
    return {
      splits: [entry],
      internalSplits: [{ ...entry }],
      depth: 0,
      totalBps: TOTAL_BPS,
      splitHash: computeRecipientsHash([payout], [TOTAL_BPS]),
    };
  }

  const parentDepth = input.parentDepth ?? 0;
  if (!Number.isInteger(parentDepth) || parentDepth < 0) {
    throw new Error(`Invalid parentDepth: ${parentDepth}`);
  }
  const depth = parentDepth + 1;
  if (depth > MAX_DAG_DEPTH) {
    throw new Error(`Max DAG depth (${MAX_DAG_DEPTH}) exceeded at depth ${depth}`);
  }

  if (
    input.rootMinUpstreamBps !== undefined &&
    (!Number.isInteger(input.rootMinUpstreamBps) ||
      input.rootMinUpstreamBps < 0 ||
      input.rootMinUpstreamBps > MAX_UPSTREAM_BPS)
  ) {
    throw new Error(`rootMinUpstreamBps must be an integer between 0 and ${MAX_UPSTREAM_BPS}`);
  }

  let parentEffectiveMin = 0;
  if (input.parentMinUpstreamBps !== undefined) {
    if (
      !Number.isInteger(input.parentMinUpstreamBps) ||
      input.parentMinUpstreamBps < 0 ||
      input.parentMinUpstreamBps > MAX_UPSTREAM_BPS
    ) {
      throw new Error(`parentMinUpstreamBps must be an integer between 0 and ${MAX_UPSTREAM_BPS}`);
    }
    if (input.minUpstreamBps !== undefined && input.minUpstreamBps < input.parentMinUpstreamBps) {
      throw new Error(
        `Insufficient minUpstreamBps (${input.minUpstreamBps}): parent requires at least ${input.parentMinUpstreamBps}`,
      );
    }
    parentEffectiveMin = input.parentMinUpstreamBps;
  }

  const rootFloor =
    input.rootMinUpstreamBps ?? (parentDepth === 0 ? (input.parentMinUpstreamBps ?? 0) : 0);
  const requiredUpstream = computeRequiredUpstreamBps(depth, parentEffectiveMin, rootFloor);
  if (input.upstreamBps < requiredUpstream) {
    throw new Error(
      `Insufficient upstreamBps (${input.upstreamBps}): requires at least ${requiredUpstream}`,
    );
  }

  const parentSum = parentSource.reduce((acc, s) => acc + s.bps, 0);
  if (parentSum !== TOTAL_BPS) {
    throw new Error(`Parent flattened splits must sum to ${TOTAL_BPS}, got ${parentSum}`);
  }

  const childBps = TOTAL_BPS - input.upstreamBps;
  const childInternal: FlattenedSplitEntry = {
    recipient: payout,
    bps: childBps,
    role: "CREATOR",
    depthFromChild: 0,
    ...(input.projectId ? { projectId: input.projectId } : {}),
  };

  const internalSplits: FlattenedSplitEntry[] = [childInternal];

  if (input.upstreamBps > 0) {
    const rootFloor =
      input.rootMinUpstreamBps ?? (parentDepth === 0 ? (input.parentMinUpstreamBps ?? 0) : 0);
    const rootEntry = findRootEntry(parentSource, parentDepth, input.rootProjectId);
    if (
      !rootEntry &&
      parentDepth > 0 &&
      !input.parentInternalSplits &&
      rootFloor > 0 &&
      input.rootProjectId
    ) {
      throw new Error(
        `Cannot preserve rootMinUpstreamBps (${rootFloor}) from coalesced parentSplits when rootProjectId (${input.rootProjectId}) is not distinct; pass parentInternalSplits or use buildFlattenedSplitsFromChain`,
      );
    }
    const hasRoot = rootEntry !== undefined;
    const rootParentBps = rootEntry ? rootEntry.bps : 0;
    const rawRootScaled = hasRoot ? Math.floor((rootParentBps * input.upstreamBps) / TOTAL_BPS) : 0;
    const pinRoot = hasRoot && rootFloor > 0 && rawRootScaled < rootFloor;

    let allocated = childBps;

    if (pinRoot) {
      const pinnedRoot = Math.min(rootFloor, input.upstreamBps);
      const remainingUpstream = input.upstreamBps - pinnedRoot;
      const directParentEntry = parentSource[0];
      const directParentFloor =
        directParentEntry !== undefined && directParentEntry !== rootEntry
          ? Math.min(remainingUpstream, MIN_DIRECT_PARENT_BPS)
          : 0;
      const distributableNonRoot = remainingUpstream - directParentFloor;
      const nonRootParentSum = TOTAL_BPS - rootParentBps;

      for (const pEntry of parentSource) {
        const parentRecipient = normalizeValidAddress(pEntry.recipient);
        let scaled: number;
        if (pEntry === rootEntry) {
          scaled = pinnedRoot;
        } else if (pEntry === directParentEntry) {
          const extra =
            nonRootParentSum > 0
              ? Math.floor((pEntry.bps * distributableNonRoot) / nonRootParentSum)
              : 0;
          scaled = directParentFloor + extra;
        } else {
          scaled =
            nonRootParentSum > 0
              ? Math.floor((pEntry.bps * distributableNonRoot) / nonRootParentSum)
              : 0;
        }
        if (scaled > 0) {
          allocated += scaled;
          internalSplits.push({
            recipient: parentRecipient,
            bps: scaled,
            role: "UPSTREAM",
            depthFromChild: pEntry.depthFromChild + 1,
            ...(pEntry.projectId ? { projectId: pEntry.projectId } : {}),
          });
        }
      }
    } else {
      for (const pEntry of parentSource) {
        const parentRecipient = normalizeValidAddress(pEntry.recipient);
        const scaled = Math.floor((pEntry.bps * input.upstreamBps) / TOTAL_BPS);
        if (scaled > 0) {
          allocated += scaled;
          internalSplits.push({
            recipient: parentRecipient,
            bps: scaled,
            role: "UPSTREAM",
            depthFromChild: pEntry.depthFromChild + 1,
            ...(pEntry.projectId ? { projectId: pEntry.projectId } : {}),
          });
        }
      }
    }

    const remainder = TOTAL_BPS - allocated;
    if (remainder > 0) {
      childInternal.bps += remainder;
    }
  }

  // Coalesce duplicate payout recipients into the first occurrence (index 0 for creator)
  const coalesced: FlattenedSplitEntry[] = [{ ...internalSplits[0]! }];
  const seenByRecipient = new Map<string, number>([[coalesced[0]!.recipient.toLowerCase(), 0]]);

  for (let i = 1; i < internalSplits.length; i += 1) {
    const entry = internalSplits[i]!;
    const key = entry.recipient.toLowerCase();
    const existingIdx = seenByRecipient.get(key);
    if (existingIdx !== undefined) {
      coalesced[existingIdx]!.bps += entry.bps;
    } else {
      seenByRecipient.set(key, coalesced.length);
      coalesced.push({ ...entry });
    }
  }

  const finalSum = coalesced.reduce((acc, entry) => acc + entry.bps, 0);
  if (finalSum !== TOTAL_BPS) {
    throw new Error(`Internal invariant failure: flattened splits sum to ${finalSum}`);
  }

  return {
    splits: coalesced,
    internalSplits,
    depth,
    totalBps: TOTAL_BPS,
    splitHash: computeRecipientsHash(
      coalesced.map((s) => s.recipient),
      coalesced.map((s) => s.bps),
    ),
  };
}

/**
 * Computes flattened splits for a linear ancestry chain `[root, ..., parent, leaf]`.
 * Reconstructs uncoalesced `internalSplits` at every hop so multi-hop root-floor
 * preservation matches `RevenueSplitDAG.sol` 1:1 even when ancestors share payout wallets.
 */
export function buildFlattenedSplitsFromChain(
  chain: readonly DagChainNodeInput[],
): ComputedFlattenedSplits {
  if (chain.length === 0) {
    throw new Error("Chain must contain at least one root project");
  }

  const rootNode = chain[0]!;
  const rootProjectId = rootNode.projectId ?? "__synthetic_root__";
  const rootMinUpstreamBps = rootNode.minUpstreamBps ?? 0;

  let current = computeFlattenedSplits({
    payout: rootNode.payout,
    projectId: rootProjectId,
    upstreamBps: rootNode.upstreamBps,
    minUpstreamBps: rootNode.minUpstreamBps,
  });

  let effectiveParentMin = rootMinUpstreamBps;

  for (let i = 1; i < chain.length; i += 1) {
    const node = chain[i]!;
    const nodeMin = node.minUpstreamBps ?? effectiveParentMin;
    const nodeProjectId = node.projectId ?? `__synthetic_node_${i}__`;

    current = computeFlattenedSplits({
      payout: node.payout,
      projectId: nodeProjectId,
      upstreamBps: node.upstreamBps,
      minUpstreamBps: nodeMin,
      parentSplits: current.splits,
      parentInternalSplits: current.internalSplits,
      parentDepth: current.depth,
      parentMinUpstreamBps: effectiveParentMin,
      rootProjectId,
      rootMinUpstreamBps,
    });

    effectiveParentMin = Math.max(effectiveParentMin, nodeMin);
  }

  const stripSynthetic = (entries: FlattenedSplitEntry[]): FlattenedSplitEntry[] =>
    entries.map((e) => {
      if (e.projectId?.startsWith("__synthetic_")) {
        const { projectId: _ignored, ...rest } = e;
        return rest;
      }
      return e;
    });

  return {
    ...current,
    splits: stripSynthetic(current.splits),
    internalSplits: stripSynthetic(current.internalSplits),
  };
}

export interface PreviewPaymentBreakdownInput {
  flattenedSplits: readonly FlattenedSplitEntry[];
  amountBaseUnits: bigint;
  curator?: string | null;
  curatorBps?: number;
  protocolFeeBps?: number;
  protocolTreasury?: string | null;
}

/**
 * Exact TypeScript mirror of `PatronageVault` + `RevenueSplitDAG.previewSplit` / `routePayment`.
 * Guarantees zero lost dust: sum of protocol fee + curator + split entries equals `amountBaseUnits`.
 */
export function previewPaymentBreakdown(input: PreviewPaymentBreakdownInput): PaymentBreakdown {
  const { flattenedSplits, amountBaseUnits } = input;
  const curatorBps = input.curatorBps ?? 0;
  const protocolFeeBps = input.protocolFeeBps ?? 0;

  if (amountBaseUnits <= 0n) {
    throw new Error("Payment amount must be greater than zero");
  }
  if (flattenedSplits.length === 0) {
    throw new Error("Flattened splits must not be empty");
  }
  if (!Number.isInteger(curatorBps) || curatorBps < 0 || curatorBps > MAX_CURATOR_BPS) {
    throw new Error(`curatorBps must be an integer between 0 and ${MAX_CURATOR_BPS}`);
  }
  if (
    !Number.isInteger(protocolFeeBps) ||
    protocolFeeBps < 0 ||
    protocolFeeBps > MAX_PROTOCOL_FEE_BPS
  ) {
    throw new Error(`protocolFeeBps must be an integer between 0 and ${MAX_PROTOCOL_FEE_BPS}`);
  }

  const totalBps = flattenedSplits.reduce((acc, s) => acc + s.bps, 0);
  if (totalBps !== TOTAL_BPS) {
    throw new Error(`Flattened splits must sum to ${TOTAL_BPS}, got ${totalBps}`);
  }

  let protocolFeeBaseUnits = 0n;
  let protocolFeeEntry: ProtocolFeeBreakdownEntry | null = null;
  if (protocolFeeBps > 0) {
    if (!input.protocolTreasury || input.protocolTreasury.toLowerCase() === ZERO_ADDRESS) {
      throw new Error("protocolTreasury must be a non-zero address when protocolFeeBps > 0");
    }
    const treasuryAddr = normalizeValidAddress(input.protocolTreasury);
    protocolFeeBaseUnits = (amountBaseUnits * BigInt(protocolFeeBps)) / BigInt(TOTAL_BPS);
    protocolFeeEntry = {
      recipient: treasuryAddr,
      role: "PROTOCOL_FEE",
      bps: protocolFeeBps,
      amountBaseUnits: protocolFeeBaseUnits,
      amountUsdc: formatBaseUnitsToUsdc(protocolFeeBaseUnits),
    };
  }

  const netAfterProtocolFee = amountBaseUnits - protocolFeeBaseUnits;

  let curatorEntry: PaymentBreakdownEntry | null = null;
  let curatorAmount = 0n;

  if (input.curator && input.curator.toLowerCase() !== ZERO_ADDRESS && curatorBps > 0) {
    const curatorAddress = normalizeValidAddress(input.curator);
    curatorAmount = (netAfterProtocolFee * BigInt(curatorBps)) / BigInt(TOTAL_BPS);
    curatorEntry = {
      recipient: curatorAddress,
      role: "CURATOR_POOL",
      bps: curatorBps,
      amountBaseUnits: curatorAmount,
      amountUsdc: formatBaseUnitsToUsdc(curatorAmount),
    };
  }

  const netAmount = netAfterProtocolFee - curatorAmount;
  const splitEntries: PaymentBreakdownEntry[] = new Array(flattenedSplits.length);
  let allocatedFromNet = 0n;

  for (let i = 1; i < flattenedSplits.length; i += 1) {
    const entry = flattenedSplits[i]!;
    const share = (netAmount * BigInt(entry.bps)) / BigInt(TOTAL_BPS);
    allocatedFromNet += share;
    splitEntries[i] = {
      recipient: normalizeValidAddress(entry.recipient),
      role: entry.role,
      bps: entry.bps,
      depthFromChild: entry.depthFromChild,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      amountBaseUnits: share,
      amountUsdc: formatBaseUnitsToUsdc(share),
    };
  }

  const creatorEntry = flattenedSplits[0]!;
  const creatorShare = netAmount - allocatedFromNet;
  splitEntries[0] = {
    recipient: normalizeValidAddress(creatorEntry.recipient),
    role: creatorEntry.role,
    bps: creatorEntry.bps,
    depthFromChild: creatorEntry.depthFromChild,
    ...(creatorEntry.projectId ? { projectId: creatorEntry.projectId } : {}),
    amountBaseUnits: creatorShare,
    amountUsdc: formatBaseUnitsToUsdc(creatorShare),
  };

  const entries: PaymentBreakdownEntry[] = curatorEntry
    ? [...splitEntries, curatorEntry]
    : [...splitEntries];

  const totalAllocatedBaseUnits =
    protocolFeeBaseUnits + entries.reduce((acc, e) => acc + e.amountBaseUnits, 0n);

  return {
    totalAmountBaseUnits: amountBaseUnits,
    totalAmountUsdc: formatBaseUnitsToUsdc(amountBaseUnits),
    protocolFeeBaseUnits,
    protocolFeeUsdc: formatBaseUnitsToUsdc(protocolFeeBaseUnits),
    protocolFeeEntry,
    netAmountBaseUnits: netAmount,
    netAmountUsdc: formatBaseUnitsToUsdc(netAmount),
    curatorEntry,
    splitEntries,
    entries,
    totalAllocatedBaseUnits,
  };
}

export function previewPaymentBreakdownUsdc(params: {
  flattenedSplits: readonly FlattenedSplitEntry[];
  amountUsdc: string | number;
  curator?: string | null;
  curatorBps?: number;
  protocolFeeBps?: number;
  protocolTreasury?: string | null;
}): PaymentBreakdown {
  return previewPaymentBreakdown({
    flattenedSplits: params.flattenedSplits,
    amountBaseUnits: parseUsdcToBaseUnits(params.amountUsdc),
    curator: params.curator,
    curatorBps: params.curatorBps,
    protocolFeeBps: params.protocolFeeBps,
    protocolTreasury: params.protocolTreasury,
  });
}
