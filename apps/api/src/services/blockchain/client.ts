import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { and, desc, eq, gt, gte, inArray, isNull, sql as drizzleSql } from "drizzle-orm";
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  getAddress,
  http,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type HttpTransport,
  type Log,
  type PrivateKeyAccount,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ApiErrorCode,
  bountyEscrowAbi,
  computeRecipientsHash,
  formatBaseUnitsToUsdc,
  getContractAddresses,
  listingAndCurationStakeAbi,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
  revenueSplitDagAbi,
  ZERO_BYTES32,
  type ContractAddresses,
} from "@forkplay/shared";
import { env } from "../../config/env.js";
import {
  bounties,
  bountyContributions,
  curationEntries,
  db,
  disputes,
  donations,
  forkEdges,
  indexedEvents,
  onChainCursors,
  pendingSplitAttachments,
  projects,
  projectTiers,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
  sql as pgSql,
  subscriptionPayments,
  subscriptions,
  users,
  type DbExecutor,
} from "../../db/index.js";
import {
  buildSplitsFromProjectChain,
  getProjectPayoutAddress,
  recomputeDescendantSplits,
} from "../../routes/helpers.js";
import { recalculateProjectDiscoveryScore } from "../discovery.js";
import { recordSplitLedgerEntries } from "../payments/adapter.js";
import { AppError } from "../../utils/errors.js";

const MAX_LOG_BLOCK_RANGE = 2000;

function resolveContractAddresses(): ContractAddresses {
  const base = getContractAddresses(env.CHAIN_ID);
  const broadcastPath = env.CONTRACTS_BROADCAST_PATH.trim();
  if (!broadcastPath || !existsSync(broadcastPath)) {
    return base;
  }

  try {
    const raw = JSON.parse(readFileSync(broadcastPath, "utf8")) as {
      mockUsdc?: string;
      revenueSplitDag?: string;
      patronageVault?: string;
      bountyEscrow?: string;
      listingAndCurationStake?: string;
      transactions?: Array<{
        transactionType?: string;
        contractName?: string;
        contractAddress?: string;
      }>;
    };

    const resolved: ContractAddresses = { ...base };
    if (raw.mockUsdc) resolved.mockUsdc = raw.mockUsdc as Address;
    if (raw.revenueSplitDag) resolved.revenueSplitDag = raw.revenueSplitDag as Address;
    if (raw.patronageVault) resolved.patronageVault = raw.patronageVault as Address;
    if (raw.bountyEscrow) resolved.bountyEscrow = raw.bountyEscrow as Address;
    if (raw.listingAndCurationStake) {
      resolved.listingAndCurationStake = raw.listingAndCurationStake as Address;
    }

    if (Array.isArray(raw.transactions)) {
      for (const tx of raw.transactions) {
        if (tx.transactionType !== "CREATE" || !tx.contractAddress) continue;
        if (tx.contractName === "MockUSDC") resolved.mockUsdc = tx.contractAddress as Address;
        if (tx.contractName === "RevenueSplitDAG") {
          resolved.revenueSplitDag = tx.contractAddress as Address;
        }
        if (tx.contractName === "PatronageVault") {
          resolved.patronageVault = tx.contractAddress as Address;
        }
        if (tx.contractName === "BountyEscrow") {
          resolved.bountyEscrow = tx.contractAddress as Address;
        }
        if (tx.contractName === "ListingAndCurationStake") {
          resolved.listingAndCurationStake = tx.contractAddress as Address;
        }
      }
    }

    return resolved;
  } catch {
    return base;
  }
}

function buildViemChain(): Chain {
  return defineChain({
    id: env.CHAIN_ID,
    name: env.chain.name,
    nativeCurrency: env.chain.nativeCurrency,
    rpcUrls: {
      default: { http: [env.RPC_URL] },
    },
  });
}

export const viemChain: Chain = buildViemChain();
export const contractAddresses: ContractAddresses = resolveContractAddresses();

export const publicClient: PublicClient<HttpTransport, Chain> = createPublicClient({
  chain: viemChain,
  transport: http(env.RPC_URL, { timeout: 4000, retryCount: 1 }),
});

export function getOracleAccount(): PrivateKeyAccount {
  return privateKeyToAccount(env.ORACLE_PRIVATE_KEY as Hex);
}

export function getDeployerAccount(): PrivateKeyAccount {
  return privateKeyToAccount(env.DEPLOYER_PRIVATE_KEY as Hex);
}

export function getRegistrarAccount(): PrivateKeyAccount {
  return privateKeyToAccount((env.REGISTRAR_PRIVATE_KEY || env.DEPLOYER_PRIVATE_KEY) as Hex);
}

export function getLockerAccount(): PrivateKeyAccount {
  return privateKeyToAccount((env.LOCKER_PRIVATE_KEY || env.DEPLOYER_PRIVATE_KEY) as Hex);
}

export const oracleWalletClient: WalletClient<HttpTransport, Chain, PrivateKeyAccount> =
  createWalletClient({
    account: getOracleAccount(),
    chain: viemChain,
    transport: http(env.RPC_URL, { timeout: 8000, retryCount: 1 }),
  });

export const deployerWalletClient: WalletClient<HttpTransport, Chain, PrivateKeyAccount> =
  createWalletClient({
    account: getDeployerAccount(),
    chain: viemChain,
    transport: http(env.RPC_URL, { timeout: 8000, retryCount: 1 }),
  });

export const registrarWalletClient: WalletClient<HttpTransport, Chain, PrivateKeyAccount> =
  createWalletClient({
    account: getRegistrarAccount(),
    chain: viemChain,
    transport: http(env.RPC_URL, { timeout: 8000, retryCount: 1 }),
  });

export const lockerWalletClient: WalletClient<HttpTransport, Chain, PrivateKeyAccount> =
  createWalletClient({
    account: getLockerAccount(),
    chain: viemChain,
    transport: http(env.RPC_URL, { timeout: 8000, retryCount: 1 }),
  });

const signerTxTails = new Map<string, Promise<void>>();

/**
 * Serializes transactions sent by a given signer address across both the local
 * Node.js process (Promise queue) and multiple API instances (PostgreSQL
 * session advisory lock keyed by `(chainId, signerAddress)`), preventing EVM
 * account nonce collisions.
 */
export async function withSignerTxLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = signerTxTails.get(key) ?? Promise.resolve();
  signerTxTails.set(
    key,
    prev.then(
      () => next,
      () => next,
    ),
  );
  await prev;
  try {
    const lockChainId = env.CHAIN_ID & 0x7fffffff;
    const lockTag = `forkplay:tx:${key}`;
    let reserved: Awaited<ReturnType<typeof pgSql.reserve>> | null = null;
    try {
      reserved = await pgSql.reserve();
    } catch {
      // Fallback to in-process serialization if DB pool is unavailable
      return await fn();
    }
    let lockAcquired = false;
    try {
      await reserved`SELECT pg_advisory_lock(${lockChainId}, hashtext(${lockTag}))`;
      lockAcquired = true;
      return await fn();
    } finally {
      if (lockAcquired) {
        await reserved`SELECT pg_advisory_unlock(${lockChainId}, hashtext(${lockTag}))`.catch(
          () => undefined,
        );
      }
      reserved.release();
    }
  } finally {
    release();
  }
}

/**
 * Serializes transactions sent by `deployerWalletClient` so concurrent webhooks
 * or dispute resolutions do not collide on EVM account nonces.
 */
export async function withDeployerTxLock<T>(fn: () => Promise<T>): Promise<T> {
  return withSignerTxLock(getDeployerAccount().address, fn);
}

export function generateSecureNonce(): bigint {
  return BigInt(`0x${randomBytes(8).toString("hex")}`);
}

export function resolveConfirmations(): number {
  return env.CHAIN_ID === 31337
    ? env.INDEXER_CONFIRMATIONS
    : Math.max(3, env.INDEXER_CONFIRMATIONS);
}

export async function isRpcAvailable(): Promise<{
  ok: boolean;
  blockNumber?: number;
  error?: string;
}> {
  try {
    const blockNumber = await publicClient.getBlockNumber();
    return { ok: true, blockNumber: Number(blockNumber) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "RPC unreachable",
    };
  }
}

export function serializeJsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map(serializeJsonSafe);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = serializeJsonSafe(v);
    }
    return out;
  }
  return value;
}

export interface RecordIndexedEventInput {
  chainId?: number;
  contractAddress: string;
  eventName: string;
  txHash: string;
  logIndex: number;
  blockNumber: number | bigint;
  payloadJson: Record<string, unknown>;
}

/**
 * Idempotent on-chain event deduplication helper (SPEC.md §4.4).
 * Must execute inside a DB transaction BEFORE mutating balances or state rows.
 */
export async function recordIndexedEventTx(
  executor: DbExecutor,
  input: RecordIndexedEventInput,
): Promise<{ inserted: boolean; id?: string }> {
  const chainId = input.chainId ?? env.CHAIN_ID;
  const normalizedAddr = input.contractAddress.toLowerCase();
  const normalizedTxHash = input.txHash.toLowerCase();
  const safePayload = serializeJsonSafe(input.payloadJson) as Record<string, unknown>;

  const rows = await executor
    .insert(indexedEvents)
    .values({
      chainId,
      contractAddress: normalizedAddr,
      eventName: input.eventName,
      txHash: normalizedTxHash,
      logIndex: input.logIndex,
      blockNumber: Number(input.blockNumber),
      payloadJson: safePayload,
      processedAt: new Date(),
    })
    .onConflictDoNothing({
      target: [indexedEvents.chainId, indexedEvents.txHash, indexedEvents.logIndex],
    })
    .returning({ id: indexedEvents.id });

  const first = rows[0];
  return first ? { inserted: true, id: first.id } : { inserted: false };
}

export interface DecodedMatchedEvent {
  receipt: TransactionReceipt;
  log: Log;
  logIndex: number;
  blockNumber: number;
  contractAddress: Address;
  eventName: string;
  args: Record<string, unknown>;
}

export type ReceiptEventPredicate = (
  args: Record<string, unknown>,
  eventName: string,
  log: Log,
) => boolean;

export function findMatchingEventInReceipt(params: {
  receipt: TransactionReceipt;
  contractAddress: Address;
  abi: Abi;
  expectedEventNames: readonly string[];
  predicate?: ReceiptEventPredicate;
}): DecodedMatchedEvent | null {
  const targetAddr = params.contractAddress.toLowerCase();
  const logs = Array.isArray(params.receipt?.logs) ? params.receipt.logs : [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== targetAddr) {
      continue;
    }
    try {
      const decoded = decodeEventLog({
        abi: params.abi,
        data: log.data,
        topics: log.topics,
      });
      if (decoded.eventName && params.expectedEventNames.includes(decoded.eventName)) {
        const args = (serializeJsonSafe(decoded.args ?? {}) ?? {}) as Record<string, unknown>;
        if (params.predicate && !params.predicate(args, decoded.eventName, log)) {
          continue;
        }
        return {
          receipt: params.receipt,
          log,
          logIndex: Number(log.logIndex),
          blockNumber: Number(params.receipt.blockNumber),
          contractAddress: params.contractAddress,
          eventName: decoded.eventName,
          args,
        };
      }
    } catch {
      // Ignore unrelated logs
    }
  }
  return null;
}

let cachedProtocolFeeCheck: {
  checkedAt: number;
  chainId: number;
  contractAddress: string;
  onChainBps: number | null;
  mismatch: boolean;
} | null = null;

export async function verifyProtocolFeeCompatibility(options?: { force?: boolean }): Promise<{
  ok: boolean;
  onChainBps: number | null;
  envBps: number;
  mismatch: boolean;
}> {
  const now = Date.now();
  const contractAddr = contractAddresses.patronageVault.toLowerCase();
  if (
    !options?.force &&
    cachedProtocolFeeCheck &&
    cachedProtocolFeeCheck.chainId === env.CHAIN_ID &&
    cachedProtocolFeeCheck.contractAddress === contractAddr &&
    now - cachedProtocolFeeCheck.checkedAt < 60_000
  ) {
    return {
      ok: !cachedProtocolFeeCheck.mismatch,
      onChainBps: cachedProtocolFeeCheck.onChainBps,
      envBps: env.PROTOCOL_FEE_BPS,
      mismatch: cachedProtocolFeeCheck.mismatch,
    };
  }

  try {
    const rawBps = (await publicClient.readContract({
      address: contractAddresses.patronageVault,
      abi: patronageVaultAbi,
      functionName: "protocolFeeBps",
    })) as bigint | number;
    const onChainBps = Number(rawBps);
    const mismatch = Number.isFinite(onChainBps) && onChainBps !== env.PROTOCOL_FEE_BPS;
    if (mismatch) {
      console.warn(
        `[blockchain] PatronageVault.protocolFeeBps()=${onChainBps} differs from env.PROTOCOL_FEE_BPS=${env.PROTOCOL_FEE_BPS}; event protocolFee values will be used for ledger accuracy.`,
      );
    }
    cachedProtocolFeeCheck = {
      checkedAt: now,
      chainId: env.CHAIN_ID,
      contractAddress: contractAddr,
      onChainBps,
      mismatch,
    };
    return {
      ok: !mismatch,
      onChainBps,
      envBps: env.PROTOCOL_FEE_BPS,
      mismatch,
    };
  } catch {
    return {
      ok: true,
      onChainBps: null,
      envBps: env.PROTOCOL_FEE_BPS,
      mismatch: false,
    };
  }
}

async function assertTxConfirmations(receipt: TransactionReceipt, txHash: Hex): Promise<void> {
  const requiredConfirmations = resolveConfirmations();
  if (requiredConfirmations <= 0) {
    return;
  }

  let latestBlock: bigint;
  try {
    latestBlock = await publicClient.getBlockNumber();
  } catch {
    throw new AppError(
      409,
      "CHAIN_TX_PENDING",
      `Unable to verify block confirmations for transaction ${txHash}`,
    );
  }

  const confirmations = Number(latestBlock - receipt.blockNumber);
  if (confirmations < requiredConfirmations) {
    throw new AppError(
      409,
      "CHAIN_TX_PENDING",
      `Transaction ${txHash} has ${Math.max(0, confirmations)}/${requiredConfirmations} required confirmations`,
    );
  }
}

export async function readOnChainListingBond(onChainProjectId: Hex): Promise<{
  depositor: Address;
  amount: bigint;
  postedAt: bigint;
  active: boolean;
  locked: boolean;
  slashed: boolean;
}> {
  const bond = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "listingBonds",
    args: [onChainProjectId],
  })) as readonly [Address, bigint, bigint, boolean, boolean, boolean];

  return {
    depositor: bond[0],
    amount: bond[1],
    postedAt: bond[2],
    active: bond[3],
    locked: bond[4],
    slashed: bond[5],
  };
}

export async function readWithdrawableRefund(account: Address): Promise<bigint> {
  return (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "withdrawableRefunds",
    args: [account],
  })) as bigint;
}

export async function verifyTxEvent(params: {
  txHash: Hex;
  contractAddress: Address;
  abi: Abi;
  expectedEventName: string;
  predicate?: ReceiptEventPredicate;
}): Promise<DecodedMatchedEvent> {
  let receipt: TransactionReceipt;
  try {
    receipt = await publicClient.getTransactionReceipt({ hash: params.txHash });
  } catch {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `Transaction receipt not found for ${params.txHash}`,
    );
  }

  if (receipt.status !== "success") {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `Transaction ${params.txHash} reverted on-chain`,
    );
  }

  await assertTxConfirmations(receipt, params.txHash);

  const matched = findMatchingEventInReceipt({
    receipt,
    contractAddress: params.contractAddress,
    abi: params.abi,
    expectedEventNames: [params.expectedEventName],
    predicate: params.predicate,
  });

  if (matched) {
    return matched;
  }

  throw new AppError(
    400,
    ApiErrorCode.CHAIN_TX_INVALID,
    `Expected event ${params.expectedEventName} not found in tx ${params.txHash}`,
  );
}

export async function verifyTxAnyEvent(params: {
  txHash: Hex;
  contractAddress: Address;
  abi: Abi;
  expectedEventNames: readonly string[];
  predicate?: ReceiptEventPredicate;
}): Promise<DecodedMatchedEvent> {
  let receipt: TransactionReceipt;
  try {
    receipt = await publicClient.getTransactionReceipt({ hash: params.txHash });
  } catch {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `Transaction receipt not found for ${params.txHash}`,
    );
  }

  if (receipt.status !== "success") {
    throw new AppError(
      400,
      ApiErrorCode.CHAIN_TX_INVALID,
      `Transaction ${params.txHash} reverted on-chain`,
    );
  }

  await assertTxConfirmations(receipt, params.txHash);

  const matched = findMatchingEventInReceipt({
    receipt,
    contractAddress: params.contractAddress,
    abi: params.abi,
    expectedEventNames: params.expectedEventNames,
    predicate: params.predicate,
  });

  if (matched) {
    return matched;
  }

  throw new AppError(
    400,
    ApiErrorCode.CHAIN_TX_INVALID,
    `Expected one of [${params.expectedEventNames.join(", ")}] not found in tx ${params.txHash}`,
  );
}

export async function signProjectRegistration(params: {
  projectId: Hex;
  payout: Address;
  parentId?: Hex;
  upstreamBps: number;
  minUpstreamBps: number;
  deadline?: bigint;
  nonce?: bigint;
}): Promise<{
  projectId: Hex;
  payout: Address;
  parentId: Hex;
  upstreamBps: number;
  minUpstreamBps: number;
  deadline: string;
  nonce: string;
  signature: Hex;
}> {
  const account = getOracleAccount();
  const payout = getAddress(params.payout);
  const parentId = params.parentId ?? ZERO_BYTES32;
  const deadline = params.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 3600);
  const nonce = params.nonce ?? generateSecureNonce();

  const signature = await oracleWalletClient.signTypedData({
    account,
    domain: {
      name: "ForkPlayRevenueSplitDAG",
      version: "1",
      chainId: env.CHAIN_ID,
      verifyingContract: contractAddresses.revenueSplitDag,
    },
    types: {
      ProjectRegistration: [
        { name: "projectId", type: "bytes32" },
        { name: "payout", type: "address" },
        { name: "parentId", type: "bytes32" },
        { name: "upstreamBps", type: "uint16" },
        { name: "minUpstreamBps", type: "uint16" },
        { name: "deadline", type: "uint256" },
        { name: "nonce", type: "uint256" },
      ],
    },
    primaryType: "ProjectRegistration",
    message: {
      projectId: params.projectId,
      payout,
      parentId,
      upstreamBps: params.upstreamBps,
      minUpstreamBps: params.minUpstreamBps,
      deadline,
      nonce,
    },
  });

  return {
    projectId: params.projectId,
    payout,
    parentId,
    upstreamBps: params.upstreamBps,
    minUpstreamBps: params.minUpstreamBps,
    deadline: deadline.toString(),
    nonce: nonce.toString(),
    signature,
  };
}

export async function signBountyCreationApproval(params: {
  bountyId: Hex;
  creator: Address;
  deadline: bigint;
  nonce?: bigint;
  sigExpiry?: bigint;
}): Promise<{
  bountyId: Hex;
  creator: Address;
  deadline: string;
  nonce: string;
  sigExpiry: string;
  signature: Hex;
}> {
  const account = getOracleAccount();
  const creator = getAddress(params.creator);
  const nonce = params.nonce ?? generateSecureNonce();
  const sigExpiry = params.sigExpiry ?? BigInt(Math.floor(Date.now() / 1000) + 3600);

  const signature = await oracleWalletClient.signTypedData({
    account,
    domain: {
      name: "ForkPlayBountyEscrow",
      version: "1",
      chainId: env.CHAIN_ID,
      verifyingContract: contractAddresses.bountyEscrow,
    },
    types: {
      BountyCreationApproval: [
        { name: "bountyId", type: "bytes32" },
        { name: "creator", type: "address" },
        { name: "deadline", type: "uint64" },
        { name: "nonce", type: "uint256" },
        { name: "sigExpiry", type: "uint256" },
      ],
    },
    primaryType: "BountyCreationApproval",
    message: {
      bountyId: params.bountyId,
      creator,
      deadline: params.deadline,
      nonce,
      sigExpiry,
    },
  });

  return {
    bountyId: params.bountyId,
    creator,
    deadline: params.deadline.toString(),
    nonce: nonce.toString(),
    sigExpiry: sigExpiry.toString(),
    signature,
  };
}

export async function signBountyClaimApproval(params: {
  bountyId: Hex;
  recipients: readonly Address[];
  bps: readonly number[];
  prNumber: number | bigint;
  nonce: bigint;
  sigExpiry: bigint;
}): Promise<Hex> {
  const recipientsHash = computeRecipientsHash(params.recipients, params.bps);
  const account = getOracleAccount();

  return oracleWalletClient.signTypedData({
    account,
    domain: {
      name: "ForkPlayBountyEscrow",
      version: "1",
      chainId: env.CHAIN_ID,
      verifyingContract: contractAddresses.bountyEscrow,
    },
    types: {
      ClaimApproval: [
        { name: "bountyId", type: "bytes32" },
        { name: "recipientsHash", type: "bytes32" },
        { name: "prNumber", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "sigExpiry", type: "uint256" },
      ],
    },
    primaryType: "ClaimApproval",
    message: {
      bountyId: params.bountyId,
      recipientsHash,
      prNumber: BigInt(params.prNumber),
      nonce: params.nonce,
      sigExpiry: params.sigExpiry,
    },
  });
}

export interface BountyClaimSignaturePayload {
  bountyId: Hex;
  recipients: Address[];
  bps: number[];
  prNumber: number;
  nonce: string;
  sigExpiry: string;
  signature: Hex;
}

export async function prepareBountyClaimSignature(params: {
  bountyId: Hex;
  recipients: readonly Address[];
  bps: readonly number[];
  prNumber: number;
}): Promise<BountyClaimSignaturePayload> {
  const nonce = generateSecureNonce();
  const sigExpiry = BigInt(Math.floor(Date.now() / 1000) + 6 * 24 * 3600);
  const signature = await signBountyClaimApproval({
    bountyId: params.bountyId,
    recipients: params.recipients,
    bps: params.bps,
    prNumber: params.prNumber,
    nonce,
    sigExpiry,
  });

  return {
    bountyId: params.bountyId,
    recipients: [...params.recipients],
    bps: [...params.bps],
    prNumber: params.prNumber,
    nonce: nonce.toString(),
    sigExpiry: sigExpiry.toString(),
    signature,
  };
}

export async function executeSubmitBountyClaimWithSig(
  payload: BountyClaimSignaturePayload,
): Promise<{
  txHash: Hex;
  blockNumber: number;
  logIndex: number;
  eventName: "BountyClaimed" | "BountyClaimSubmitted";
  executableAt: Date | null;
}> {
  const { txHash, receipt } = await withSignerTxLock(getRegistrarAccount().address, async () => {
    const hash = await registrarWalletClient.writeContract({
      address: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "submitBountyClaimWithSig",
      args: [
        payload.bountyId,
        payload.recipients,
        payload.bps,
        BigInt(payload.prNumber),
        BigInt(payload.nonce),
        BigInt(payload.sigExpiry),
        payload.signature,
      ],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash });
    return { txHash: hash, receipt: rec };
  });

  if (receipt.status !== "success") {
    throw new Error(`submitBountyClaimWithSig transaction ${txHash} reverted on-chain`);
  }

  const bountyIdLower = payload.bountyId.toLowerCase();
  const claimedEvt = findMatchingEventInReceipt({
    receipt,
    contractAddress: contractAddresses.bountyEscrow,
    abi: bountyEscrowAbi,
    expectedEventNames: ["BountyClaimed"],
    predicate: (args) =>
      typeof args.bountyId === "string" && args.bountyId.toLowerCase() === bountyIdLower,
  });

  if (claimedEvt) {
    return {
      txHash,
      blockNumber: claimedEvt.blockNumber,
      logIndex: claimedEvt.logIndex,
      eventName: "BountyClaimed",
      executableAt: null,
    };
  }

  const submittedEvt = findMatchingEventInReceipt({
    receipt,
    contractAddress: contractAddresses.bountyEscrow,
    abi: bountyEscrowAbi,
    expectedEventNames: ["BountyClaimSubmitted"],
    predicate: (args) =>
      typeof args.bountyId === "string" && args.bountyId.toLowerCase() === bountyIdLower,
  });

  if (submittedEvt) {
    const rawExec = submittedEvt.args.executableAt;
    const execSec = typeof rawExec === "string" ? Number(rawExec) : Number(rawExec ?? 0);
    return {
      txHash,
      blockNumber: submittedEvt.blockNumber,
      logIndex: submittedEvt.logIndex,
      eventName: "BountyClaimSubmitted",
      executableAt: execSec > 0 ? new Date(execSec * 1000) : null,
    };
  }

  return {
    txHash,
    blockNumber: Number(receipt.blockNumber),
    logIndex: 0,
    eventName: "BountyClaimed",
    executableAt: null,
  };
}

export async function executeSetPrSubmittedLock(
  bountyId: Hex,
  locked: boolean,
): Promise<Hex | null> {
  try {
    const txHash = await withSignerTxLock(getOracleAccount().address, async () => {
      const hash = await oracleWalletClient.writeContract({
        address: contractAddresses.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "setPrSubmittedLock",
        args: [bountyId, locked],
      });
      const rec = await publicClient.waitForTransactionReceipt({ hash });
      if (rec.status !== "success") {
        throw new Error(`setPrSubmittedLock reverted: ${hash}`);
      }
      return hash;
    });
    return txHash;
  } catch {
    return null;
  }
}

export async function executeSetListingBondLock(
  onChainProjectId: Hex,
  locked: boolean,
): Promise<Hex | null> {
  if (env.NODE_ENV === "test") {
    const [proj] = await db
      .select({ listingBondStatus: projects.listingBondStatus })
      .from(projects)
      .where(eq(projects.onChainProjectId, onChainProjectId.toLowerCase()))
      .limit(1);
    if (proj && proj.listingBondStatus !== "BONDED") {
      const rpc = await isRpcAvailable();
      if (!rpc.ok) {
        return null;
      }
    }
  }

  const bond = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "listingBonds",
    args: [onChainProjectId],
  })) as readonly [Address, bigint, bigint, boolean, boolean, boolean];

  const isActive = bond[3];
  const alreadyLocked = bond[4];
  if (!isActive || alreadyLocked === locked) return null;

  return withSignerTxLock(getLockerAccount().address, async () => {
    const hash = await lockerWalletClient.writeContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "setListingBondLock",
      args: [onChainProjectId, locked],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash });
    if (rec.status !== "success") {
      throw new Error(`setListingBondLock reverted: ${hash}`);
    }
    return hash;
  });
}

export async function executeSetCurationLock(
  onChainStakeId: Hex,
  locked: boolean,
): Promise<Hex | null> {
  const stake = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "curationStakes",
    args: [onChainStakeId],
  })) as readonly [Address, Hex, bigint, bigint, boolean, boolean, boolean];

  const isActive = stake[4];
  const alreadyLocked = stake[5];
  if (!isActive || alreadyLocked === locked) return null;

  return withSignerTxLock(getLockerAccount().address, async () => {
    const hash = await lockerWalletClient.writeContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "setCurationLock",
      args: [onChainStakeId, locked],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash });
    if (rec.status !== "success") {
      throw new Error(`setCurationLock reverted: ${hash}`);
    }
    return hash;
  });
}

export async function executeReleaseListingBond(onChainProjectId: Hex): Promise<Hex | null> {
  const bond = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "listingBonds",
    args: [onChainProjectId],
  })) as readonly [Address, bigint, bigint, boolean, boolean, boolean];

  const isActive = bond[3];
  if (!isActive) return null;

  return withDeployerTxLock(async () => {
    const hash = await deployerWalletClient.writeContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "releaseListingBond",
      args: [onChainProjectId],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash });
    if (rec.status !== "success") {
      throw new Error(`releaseListingBond reverted: ${hash}`);
    }
    return hash;
  });
}

export async function executeSlashListingBond(params: {
  onChainProjectId: Hex;
  recipient: Address;
}): Promise<Hex | null> {
  const bond = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "listingBonds",
    args: [params.onChainProjectId],
  })) as readonly [Address, bigint, bigint, boolean, boolean, boolean];

  const isActive = bond[3];
  if (!isActive) return null;

  return withDeployerTxLock(async () => {
    const hash = await deployerWalletClient.writeContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "slashListingBond",
      args: [params.onChainProjectId, params.recipient],
    });
    const rec = await publicClient.waitForTransactionReceipt({ hash });
    if (rec.status !== "success") {
      throw new Error(`slashListingBond reverted: ${hash}`);
    }
    return hash;
  });
}

export interface SlashCurationReceiptResult {
  txHash: Hex;
  curator: Address | null;
  slashAmount: bigint | null;
  refundAmount: bigint | null;
  withdrawableRefundTotal: bigint | null;
}

export async function executeSlashCurationWithReceipt(params: {
  onChainStakeId: Hex;
  slashBps: number;
  recipient: Address;
}): Promise<SlashCurationReceiptResult | null> {
  const stake = (await publicClient.readContract({
    address: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "curationStakes",
    args: [params.onChainStakeId],
  })) as readonly [Address, Hex, bigint, bigint, boolean, boolean, boolean];

  const isActive = stake[4];
  if (!isActive) return null;

  const { hash, rec } = await withDeployerTxLock(async () => {
    const txHash = await deployerWalletClient.writeContract({
      address: contractAddresses.listingAndCurationStake,
      abi: listingAndCurationStakeAbi,
      functionName: "slashCuration",
      args: [params.onChainStakeId, params.slashBps, params.recipient],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`slashCuration reverted: ${txHash}`);
    }
    return { hash: txHash, rec: receipt };
  });

  const stakeIdLower = params.onChainStakeId.toLowerCase();
  const evt = findMatchingEventInReceipt({
    receipt: rec,
    contractAddress: contractAddresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    expectedEventNames: ["CurationSlashed"],
    predicate: (args) =>
      typeof args.stakeId === "string" && args.stakeId.toLowerCase() === stakeIdLower,
  });

  const curatorAddr =
    evt && typeof evt.args.curator === "string" ? (evt.args.curator as Address) : stake[0];
  const slashAmount =
    evt && typeof evt.args.slashAmount === "string" ? BigInt(evt.args.slashAmount) : null;
  const refundAmount =
    evt && typeof evt.args.refundAmount === "string" ? BigInt(evt.args.refundAmount) : null;

  let withdrawableRefundTotal: bigint | null = null;
  if (curatorAddr && refundAmount !== null && refundAmount > 0n) {
    try {
      withdrawableRefundTotal = await readWithdrawableRefund(curatorAddr);
    } catch {
      withdrawableRefundTotal = refundAmount;
    }
  }

  return {
    txHash: hash,
    curator: curatorAddr,
    slashAmount,
    refundAmount,
    withdrawableRefundTotal,
  };
}

export async function executeSlashCuration(params: {
  onChainStakeId: Hex;
  slashBps: number;
  recipient: Address;
}): Promise<Hex | null> {
  const res = await executeSlashCurationWithReceipt(params);
  return res?.txHash ?? null;
}

export interface AttachUpstreamSplitResult {
  txHash: Hex;
  scheduled: boolean;
  executeAfter: Date | null;
  blockNumber: number;
  logIndex: number;
}

export async function executeAttachUpstreamSplitWithReceipt(params: {
  childId: Hex;
  parentId: Hex;
  upstreamBps: number;
}): Promise<AttachUpstreamSplitResult | null> {
  const [childNode, parentNode, timelock] = await Promise.all([
    publicClient.readContract({
      address: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: "nodes",
      args: [params.childId],
    }) as Promise<readonly [Address, Hex, Hex, number, number, number, boolean]>,
    publicClient.readContract({
      address: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: "nodes",
      args: [params.parentId],
    }) as Promise<readonly [Address, Hex, Hex, number, number, number, boolean]>,
    publicClient.readContract({
      address: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: "arbitrationTimelockSeconds",
    }) as Promise<bigint>,
  ]);

  if (!childNode[6] || !parentNode[6]) return null;

  const isScheduled = timelock > 0n;
  const { hash, rec } = await withDeployerTxLock(async () => {
    const fnName = isScheduled ? "scheduleAttachUpstreamSplit" : "attachUpstreamSplit";
    const txHash = await deployerWalletClient.writeContract({
      address: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: fnName,
      args: [params.childId, params.parentId, params.upstreamBps],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`${fnName} reverted: ${txHash}`);
    }
    return { hash: txHash, rec: receipt };
  });

  const childIdLower = params.childId.toLowerCase();
  if (isScheduled) {
    const scheduledEvt = findMatchingEventInReceipt({
      receipt: rec,
      contractAddress: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      expectedEventNames: ["UpstreamSplitScheduled"],
      predicate: (args) =>
        typeof args.childId === "string" && args.childId.toLowerCase() === childIdLower,
    });
    const rawExec = scheduledEvt?.args.executeAfter;
    const execSec =
      typeof rawExec === "string" || typeof rawExec === "number" ? Number(rawExec) : 0;
    const executeAfter =
      execSec > 0 ? new Date(execSec * 1000) : new Date(Date.now() + Number(timelock) * 1000);
    return {
      txHash: hash,
      scheduled: true,
      executeAfter,
      blockNumber: Number(rec.blockNumber),
      logIndex: scheduledEvt?.logIndex ?? 0,
    };
  }

  const attachedEvt = findMatchingEventInReceipt({
    receipt: rec,
    contractAddress: contractAddresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    expectedEventNames: ["UpstreamSplitAttached"],
    predicate: (args) =>
      typeof args.childId === "string" && args.childId.toLowerCase() === childIdLower,
  });
  return {
    txHash: hash,
    scheduled: false,
    executeAfter: null,
    blockNumber: Number(rec.blockNumber),
    logIndex: attachedEvt?.logIndex ?? 0,
  };
}

export async function executeAttachUpstreamSplit(params: {
  childId: Hex;
  parentId: Hex;
  upstreamBps: number;
}): Promise<Hex | null> {
  const res = await executeAttachUpstreamSplitWithReceipt(params);
  return res?.txHash ?? null;
}

export async function executePendingUpstreamSplitOnChain(childId: Hex): Promise<{
  txHash: Hex;
  blockNumber: number;
  logIndex: number;
  parentId: Hex | null;
  upstreamBps: number | null;
}> {
  const { hash, rec } = await withDeployerTxLock(async () => {
    const txHash = await deployerWalletClient.writeContract({
      address: contractAddresses.revenueSplitDag,
      abi: revenueSplitDagAbi,
      functionName: "executeAttachUpstreamSplit",
      args: [childId],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`executeAttachUpstreamSplit reverted: ${txHash}`);
    }
    return { hash: txHash, rec: receipt };
  });

  const childIdLower = childId.toLowerCase();
  const evt = findMatchingEventInReceipt({
    receipt: rec,
    contractAddress: contractAddresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    expectedEventNames: ["UpstreamSplitAttached"],
    predicate: (args) =>
      typeof args.childId === "string" && args.childId.toLowerCase() === childIdLower,
  });

  return {
    txHash: hash,
    blockNumber: Number(rec.blockNumber),
    logIndex: evt?.logIndex ?? 0,
    parentId: typeof evt?.args.parentId === "string" ? (evt.args.parentId as Hex) : null,
    upstreamBps: evt?.args.upstreamBps !== undefined ? Number(evt.args.upstreamBps) : null,
  };
}

export async function executeFinalizeBountyClaim(bountyId: Hex): Promise<{
  alreadyClaimed: boolean;
  txHash: Hex | null;
  blockNumber: number;
  logIndex: number;
} | null> {
  const [onChainBounty, pendingClaim] = await Promise.all([
    publicClient.readContract({
      address: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "bounties",
      args: [bountyId],
    }) as Promise<readonly [bigint, bigint, Address, number, boolean, bigint]>,
    publicClient.readContract({
      address: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "getPendingClaim",
      args: [bountyId],
    }) as Promise<readonly [readonly Address[], readonly number[], bigint, bigint, boolean]>,
  ]);

  const statusEnum = Number(onChainBounty[3]);
  if (statusEnum === 2) {
    return { alreadyClaimed: true, txHash: null, blockNumber: 0, logIndex: 0 };
  }
  if (statusEnum !== 1) {
    return null;
  }

  const executableAtSec = Number(pendingClaim[3]);
  const challenged = Boolean(pendingClaim[4]);
  if (challenged || executableAtSec <= 0 || Math.floor(Date.now() / 1000) < executableAtSec) {
    return null;
  }

  const { hash, rec } = await withSignerTxLock(getRegistrarAccount().address, async () => {
    const txHash = await registrarWalletClient.writeContract({
      address: contractAddresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "finalizeBountyClaim",
      args: [bountyId],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") {
      throw new Error(`finalizeBountyClaim reverted: ${txHash}`);
    }
    return { hash: txHash, rec: receipt };
  });

  const bountyIdLower = bountyId.toLowerCase();
  const evt = findMatchingEventInReceipt({
    receipt: rec,
    contractAddress: contractAddresses.bountyEscrow,
    abi: bountyEscrowAbi,
    expectedEventNames: ["BountyClaimed"],
    predicate: (args) =>
      typeof args.bountyId === "string" && args.bountyId.toLowerCase() === bountyIdLower,
  });

  return {
    alreadyClaimed: false,
    txHash: hash,
    blockNumber: Number(rec.blockNumber),
    logIndex: evt?.logIndex ?? 0,
  };
}

export async function applyUpstreamSplitAttachedTx(
  tx: DbExecutor,
  params: {
    childProj: typeof projects.$inferSelect;
    parentProj: typeof projects.$inferSelect;
    upstreamBps: number;
    txHash: string;
    forkType?: "MOD" | "PLUGIN" | "TOTAL_CONVERSION" | "FORK";
  },
): Promise<void> {
  const { childProj, parentProj, upstreamBps, txHash } = params;
  const now = new Date();
  const effMin = Math.max(childProj.defaultMinUpstreamBps, parentProj.defaultMinUpstreamBps);

  const preserveStatus =
    childProj.discoveryStatus === "FROZEN" || childProj.discoveryStatus === "BANNED";
  const nextDiscoveryStatus = preserveStatus
    ? childProj.discoveryStatus
    : childProj.listingBondStatus === "BONDED" || childProj.listingBondStatus === "VOUCHED"
      ? "PUBLIC"
      : "PENDING_BOND";

  await tx
    .update(projects)
    .set({
      discoveryStatus: nextDiscoveryStatus,
      defaultMinUpstreamBps: effMin,
      updatedAt: now,
    })
    .where(eq(projects.id, childProj.id));

  await tx
    .insert(forkEdges)
    .values({
      parentProjectId: parentProj.id,
      childProjectId: childProj.id,
      forkType: params.forkType ?? "FORK",
      verifiedLineage: true,
      badge: "SPLIT_COMPLIANT",
      upstreamBps,
      githubForkVerified: false,
    })
    .onConflictDoUpdate({
      target: forkEdges.childProjectId,
      set: {
        parentProjectId: parentProj.id,
        ...(params.forkType ? { forkType: params.forkType } : {}),
        verifiedLineage: true,
        badge: "SPLIT_COMPLIANT",
        upstreamBps,
      },
    });

  const childPayout = await getProjectPayoutAddress(childProj.id, childProj.creatorId, tx);
  const flattened = await buildSplitsFromProjectChain(tx, {
    parentProjectId: parentProj.id,
    childProjectId: childProj.id,
    childPayout,
    upstreamBps,
    minUpstreamBps: effMin,
  });

  const [existingCfg] = await tx
    .select()
    .from(splitConfigs)
    .where(eq(splitConfigs.projectId, childProj.id))
    .limit(1);
  let cfgId = existingCfg?.id;
  if (existingCfg) {
    await tx
      .update(splitConfigs)
      .set({
        splitHash: flattened.splitHash,
        depth: flattened.depth,
        totalBps: flattened.totalBps,
        txHash: txHash.toLowerCase(),
        syncedAt: now,
        updatedAt: now,
      })
      .where(eq(splitConfigs.id, existingCfg.id));
    await tx.delete(splitRecipients).where(eq(splitRecipients.splitConfigId, existingCfg.id));
  } else {
    const [insertedCfg] = await tx
      .insert(splitConfigs)
      .values({
        projectId: childProj.id,
        onChainSplitId: childProj.onChainProjectId,
        splitHash: flattened.splitHash,
        depth: flattened.depth,
        totalBps: flattened.totalBps,
        txHash: txHash.toLowerCase(),
        syncedAt: now,
      })
      .returning();
    cfgId = insertedCfg?.id;
  }

  if (cfgId) {
    await tx.insert(splitRecipients).values(
      flattened.splits.map((s) => ({
        splitConfigId: cfgId!,
        recipientProjectId: s.role === "CREATOR" ? childProj.id : (s.projectId ?? parentProj.id),
        recipientAddress: s.recipient.toLowerCase(),
        role: s.role,
        bps: s.bps,
        depthFromChild: s.depthFromChild,
      })),
    );
  }

  await recomputeDescendantSplits(tx, childProj.id);

  const executedPending = await tx
    .update(pendingSplitAttachments)
    .set({
      status: "EXECUTED",
      executeTxHash: txHash.toLowerCase(),
      executedAt: now,
      lastError: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(pendingSplitAttachments.childProjectId, childProj.id),
        eq(pendingSplitAttachments.status, "SCHEDULED"),
      ),
    )
    .returning({ disputeId: pendingSplitAttachments.disputeId });

  const disputeIds = executedPending
    .map((r) => r.disputeId)
    .filter((id): id is string => Boolean(id));
  if (disputeIds.length > 0) {
    await tx
      .update(disputes)
      .set({
        status: "RESOLVED_ATTACH_SPLIT",
        resolvedAt: now,
      })
      .where(
        and(inArray(disputes.id, disputeIds), inArray(disputes.status, ["OPEN", "UNDER_REVIEW"])),
      );
  }
}

const CURSOR_ID = `forkplay-indexer-${env.CHAIN_ID}`;

interface ContractWatcherTarget {
  address: Address;
  abi: Abi;
}

const WATCH_TARGETS: ContractWatcherTarget[] = [
  { address: contractAddresses.revenueSplitDag, abi: revenueSplitDagAbi as Abi },
  { address: contractAddresses.patronageVault, abi: patronageVaultAbi as Abi },
  { address: contractAddresses.bountyEscrow, abi: bountyEscrowAbi as Abi },
  { address: contractAddresses.listingAndCurationStake, abi: listingAndCurationStakeAbi as Abi },
];

const INDEXER_HANDLED_EVENTS = new Set([
  "Subscribed",
  "Donated",
  "ProjectRegistered",
  "PayoutAddressUpdated",
  "UpstreamSplitScheduled",
  "UpstreamSplitAttached",
  "BountyCreated",
  "BountyFunded",
  "BountyRefunded",
  "BountyClaimSubmitted",
  "BountyClaimChallenged",
  "BountyChallengeResolved",
  "BountyClaimed",
  "BountyWithdrawn",
  "BountyCancelled",
  "ListingBondPosted",
  "ListingBondReleased",
  "ListingBondSlashed",
  "CurationStaked",
  "CurationUnstakeRequested",
  "CurationUnstaked",
  "CurationSlashed",
  "RefundWithdrawn",
  "PaymentRouted",
  "Withdrawn",
]);

/**
 * Polls EVM logs incrementally in 2000-block chunks with confirmation lag,
 * blockHash reorg detection, PostgreSQL advisory locking, and idempotent event deduplication.
 */
export async function pollChainEvents(): Promise<{
  processedLogs: number;
  latestBlock: number | null;
}> {
  const rpc = await isRpcAvailable();
  if (!rpc.ok || rpc.blockNumber === undefined) {
    return { processedLogs: 0, latestBlock: null };
  }

  await verifyProtocolFeeCompatibility();

  const confirmations = resolveConfirmations();
  const safeLatestBlock = rpc.blockNumber - confirmations;
  if (safeLatestBlock < env.INDEXER_START_BLOCK) {
    return { processedLogs: 0, latestBlock: rpc.blockNumber };
  }

  const advisoryKey = 420_000_000 + (env.CHAIN_ID % 100_000);
  const reserved = await pgSql.reserve();
  let lockAcquired = false;

  try {
    const lockRes = await reserved`SELECT pg_try_advisory_lock(${advisoryKey}) AS acquired`;
    lockAcquired = Boolean(lockRes[0]?.acquired);
    if (!lockAcquired) {
      return { processedLogs: 0, latestBlock: rpc.blockNumber };
    }

    const [cursorRow] = await db
      .select()
      .from(onChainCursors)
      .where(eq(onChainCursors.id, CURSOR_ID))
      .limit(1);

    let cursor = cursorRow;
    if (env.CHAIN_ID === 31337 && cursor && cursor.lastProcessedBlock > rpc.blockNumber) {
      await db.delete(onChainCursors).where(eq(onChainCursors.id, CURSOR_ID));
      cursor = undefined;
    }

    let fromBlock = cursor ? cursor.lastProcessedBlock + 1 : env.INDEXER_START_BLOCK;

    // Reorg detection against stored blockHash
    if (cursor && cursor.blockHash && cursor.lastProcessedBlock >= env.INDEXER_START_BLOCK) {
      let blockAtCursorHash: string | null = null;
      try {
        const blockAtCursor = await publicClient.getBlock({
          blockNumber: BigInt(cursor.lastProcessedBlock),
        });
        blockAtCursorHash = blockAtCursor.hash.toLowerCase();
      } catch {
        // Ignore transient block fetch failure
      }

      if (blockAtCursorHash && blockAtCursorHash !== cursor.blockHash.toLowerCase()) {
        const rollbackFrom = Math.max(
          env.INDEXER_START_BLOCK,
          cursor.lastProcessedBlock - Math.max(10, confirmations * 2),
        );

        await db.transaction(async (tx) => {
          const orphanedEvents = await tx
            .select()
            .from(indexedEvents)
            .where(
              and(
                eq(indexedEvents.chainId, env.CHAIN_ID),
                gte(indexedEvents.blockNumber, rollbackFrom),
              ),
            );

          const orphanedTxHashes = Array.from(
            new Set(orphanedEvents.map((e) => e.txHash.toLowerCase())),
          );

          if (orphanedTxHashes.length > 0) {
            const touchedProjectIds = new Set<string>();
            const projectSubtractMicro = new Map<string, bigint>();
            const addProjectSubtract = (projectId: string, amountUsdc: string) => {
              touchedProjectIds.add(projectId);
              projectSubtractMicro.set(
                projectId,
                (projectSubtractMicro.get(projectId) ?? 0n) + parseUsdcToBaseUnits(amountUsdc),
              );
            };

            const orphanedSubPayments = await tx
              .select()
              .from(subscriptionPayments)
              .where(inArray(subscriptionPayments.txHash, orphanedTxHashes));

            if (orphanedSubPayments.length > 0) {
              const orphanedPaymentIds = orphanedSubPayments.map((p) => p.id);
              await tx
                .delete(subscriptionPayments)
                .where(inArray(subscriptionPayments.id, orphanedPaymentIds));

              const bySubId = new Map<string, Array<typeof subscriptionPayments.$inferSelect>>();
              for (const p of orphanedSubPayments) {
                addProjectSubtract(p.projectId, p.amountUsdc);
                const list = bySubId.get(p.subscriptionId) ?? [];
                list.push(p);
                bySubId.set(p.subscriptionId, list);
              }

              for (const [subId, removedList] of bySubId.entries()) {
                const remaining = await tx
                  .select()
                  .from(subscriptionPayments)
                  .where(eq(subscriptionPayments.subscriptionId, subId))
                  .orderBy(desc(subscriptionPayments.createdAt));

                if (remaining.length === 0) {
                  await tx.delete(subscriptions).where(eq(subscriptions.id, subId));
                } else {
                  const latest = remaining[0]!;
                  const [subRow] = await tx
                    .select()
                    .from(subscriptions)
                    .where(eq(subscriptions.id, subId))
                    .limit(1);

                  if (subRow) {
                    const removedTierIds = Array.from(new Set(removedList.map((r) => r.tierId)));
                    const tierRows = await tx
                      .select({
                        id: projectTiers.id,
                        billingPeriodDays: projectTiers.billingPeriodDays,
                      })
                      .from(projectTiers)
                      .where(inArray(projectTiers.id, removedTierIds));
                    const daysByTier = new Map(tierRows.map((t) => [t.id, t.billingPeriodDays]));
                    let removedMs = 0;
                    for (const rem of removedList) {
                      const days = daysByTier.get(rem.tierId) ?? 30;
                      removedMs += days * 86400_000;
                    }
                    const revertedExpiry = new Date(
                      Math.max(subRow.startedAt.getTime(), subRow.expiresAt.getTime() - removedMs),
                    );
                    await tx
                      .update(subscriptions)
                      .set({
                        tierId: latest.tierId,
                        amountUsdc: latest.amountUsdc,
                        curatorRefId: latest.curatorRefId,
                        txHash: latest.txHash,
                        expiresAt: revertedExpiry,
                        updatedAt: new Date(),
                      })
                      .where(eq(subscriptions.id, subId));
                  }
                }
              }
            }

            // Fallback cleanup for any subscription rows directly referencing an orphaned txHash
            const orphanedDirectSubs = await tx
              .select()
              .from(subscriptions)
              .where(inArray(subscriptions.txHash, orphanedTxHashes));
            if (orphanedDirectSubs.length > 0) {
              for (const s of orphanedDirectSubs) {
                const remaining = await tx
                  .select({ id: subscriptionPayments.id })
                  .from(subscriptionPayments)
                  .where(eq(subscriptionPayments.subscriptionId, s.id))
                  .limit(1);
                if (remaining.length === 0) {
                  addProjectSubtract(s.projectId, s.amountUsdc);
                  await tx.delete(subscriptions).where(eq(subscriptions.id, s.id));
                }
              }
            }

            const orphanedDonations = await tx
              .select()
              .from(donations)
              .where(inArray(donations.txHash, orphanedTxHashes));
            if (orphanedDonations.length > 0) {
              await tx.delete(donations).where(
                inArray(
                  donations.id,
                  orphanedDonations.map((d) => d.id),
                ),
              );
              for (const d of orphanedDonations) {
                addProjectSubtract(d.projectId, d.amountUsdc);
              }
            }

            await tx
              .delete(splitLedgerEntries)
              .where(inArray(splitLedgerEntries.txHash, orphanedTxHashes));

            const orphanedContribs = await tx
              .select()
              .from(bountyContributions)
              .where(inArray(bountyContributions.txHash, orphanedTxHashes));
            if (orphanedContribs.length > 0) {
              await tx.delete(bountyContributions).where(
                inArray(
                  bountyContributions.id,
                  orphanedContribs.map((c) => c.id),
                ),
              );
              const subtractByBounty = new Map<string, bigint>();
              for (const c of orphanedContribs) {
                subtractByBounty.set(
                  c.bountyId,
                  (subtractByBounty.get(c.bountyId) ?? 0n) + parseUsdcToBaseUnits(c.amountUsdc),
                );
              }
              for (const [bountyId, subMicro] of subtractByBounty.entries()) {
                const subUsdc = formatBaseUnitsToUsdc(subMicro);
                await tx
                  .update(bounties)
                  .set({
                    totalEscrowedUsdc: drizzleSql`GREATEST(0, ${bounties.totalEscrowedUsdc} - ${subUsdc}::numeric)`,
                    updatedAt: new Date(),
                  })
                  .where(eq(bounties.id, bountyId));
              }
            }

            await tx
              .delete(pendingSplitAttachments)
              .where(
                and(
                  inArray(pendingSplitAttachments.scheduleTxHash, orphanedTxHashes),
                  eq(pendingSplitAttachments.status, "SCHEDULED"),
                ),
              );

            const now = new Date();
            for (const projId of touchedProjectIds) {
              const subMicro = projectSubtractMicro.get(projId) ?? 0n;
              const subUsdc = formatBaseUnitsToUsdc(subMicro);
              const activePatrons = await tx
                .select({ subscriberId: subscriptions.subscriberId })
                .from(subscriptions)
                .where(
                  and(
                    eq(subscriptions.projectId, projId),
                    eq(subscriptions.status, "ACTIVE"),
                    gt(subscriptions.expiresAt, now),
                  ),
                );
              const uniquePatrons = new Set(activePatrons.map((p) => p.subscriberId)).size;
              await tx
                .update(projects)
                .set({
                  activePatronsCount: uniquePatrons,
                  totalRaisedUsdc: drizzleSql`GREATEST(0, ${projects.totalRaisedUsdc} - ${subUsdc}::numeric)`,
                  updatedAt: now,
                })
                .where(eq(projects.id, projId));
              await recalculateProjectDiscoveryScore(tx, projId);
            }
          }

          await tx
            .delete(indexedEvents)
            .where(
              and(
                eq(indexedEvents.chainId, env.CHAIN_ID),
                gte(indexedEvents.blockNumber, rollbackFrom),
              ),
            );
        });

        fromBlock = rollbackFrom;
      }
    }

    if (fromBlock > safeLatestBlock) {
      return { processedLogs: 0, latestBlock: safeLatestBlock };
    }

    const abiByAddress = new Map<string, Abi>();
    for (const t of WATCH_TARGETS) {
      abiByAddress.set(t.address.toLowerCase(), t.abi);
    }

    let processedLogs = 0;

    for (
      let chunkStart = fromBlock;
      chunkStart <= safeLatestBlock;
      chunkStart += MAX_LOG_BLOCK_RANGE
    ) {
      const chunkEnd = Math.min(safeLatestBlock, chunkStart + MAX_LOG_BLOCK_RANGE - 1);

      const logs = await publicClient.getLogs({
        address: WATCH_TARGETS.map((t) => t.address),
        fromBlock: BigInt(chunkStart),
        toBlock: BigInt(chunkEnd),
      });

      for (const log of logs) {
        if (!log.transactionHash || log.logIndex === null || log.blockNumber === null) continue;
        const abi = abiByAddress.get(log.address.toLowerCase());
        if (!abi) continue;

        let decoded: { eventName: string; args?: unknown };
        try {
          decoded = decodeEventLog({
            abi,
            data: log.data,
            topics: log.topics,
          }) as { eventName: string; args?: unknown };
        } catch {
          continue;
        }

        if (!INDEXER_HANDLED_EVENTS.has(decoded.eventName)) {
          continue;
        }

        const args = (serializeJsonSafe(decoded.args ?? {}) ?? {}) as Record<string, unknown>;

        await db.transaction(async (tx) => {
          const dedup = await recordIndexedEventTx(tx, {
            chainId: env.CHAIN_ID,
            contractAddress: log.address,
            eventName: decoded.eventName,
            txHash: log.transactionHash!,
            logIndex: Number(log.logIndex),
            blockNumber: Number(log.blockNumber),
            payloadJson: args,
          });

          if (!dedup.inserted) {
            return;
          }

          processedLogs += 1;

          if (decoded.eventName === "ListingBondPosted" && typeof args.projectId === "string") {
            await tx
              .update(projects)
              .set({ listingBondStatus: "BONDED", updatedAt: new Date() })
              .where(eq(projects.onChainProjectId, args.projectId.toLowerCase()));
          } else if (
            decoded.eventName === "ListingBondSlashed" &&
            typeof args.projectId === "string"
          ) {
            await tx
              .update(projects)
              .set({ listingBondStatus: "SLASHED", updatedAt: new Date() })
              .where(eq(projects.onChainProjectId, args.projectId.toLowerCase()));
          } else if (
            decoded.eventName === "ListingBondReleased" &&
            typeof args.projectId === "string"
          ) {
            await tx
              .update(projects)
              .set({ listingBondStatus: "RELEASED", updatedAt: new Date() })
              .where(eq(projects.onChainProjectId, args.projectId.toLowerCase()));
          } else if (
            decoded.eventName === "ProjectRegistered" &&
            typeof args.projectId === "string"
          ) {
            const onChainId = args.projectId.toLowerCase();
            const [proj] = await tx
              .select({ id: projects.id })
              .from(projects)
              .where(eq(projects.onChainProjectId, onChainId))
              .limit(1);
            if (proj) {
              await tx
                .update(splitConfigs)
                .set({
                  txHash: log.transactionHash!.toLowerCase(),
                  syncedAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(and(eq(splitConfigs.projectId, proj.id), isNull(splitConfigs.txHash)));
            }
          } else if (
            decoded.eventName === "PayoutAddressUpdated" &&
            typeof args.projectId === "string" &&
            typeof args.newPayout === "string"
          ) {
            const onChainId = args.projectId.toLowerCase();
            const nextPayout = args.newPayout.toLowerCase();
            const [proj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, onChainId))
              .limit(1);
            if (proj) {
              const [cfg] = await tx
                .select()
                .from(splitConfigs)
                .where(eq(splitConfigs.projectId, proj.id))
                .limit(1);
              if (cfg) {
                await tx
                  .update(splitRecipients)
                  .set({ recipientAddress: nextPayout })
                  .where(
                    and(
                      eq(splitRecipients.splitConfigId, cfg.id),
                      eq(splitRecipients.role, "CREATOR"),
                    ),
                  );
              }
              await recomputeDescendantSplits(tx, proj.id);
            }
          } else if (
            decoded.eventName === "UpstreamSplitScheduled" &&
            typeof args.childId === "string" &&
            typeof args.parentId === "string"
          ) {
            const [childProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.childId.toLowerCase()))
              .limit(1);
            const [parentProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.parentId.toLowerCase()))
              .limit(1);
            if (childProj && parentProj) {
              const scheduleTxHash = log.transactionHash!.toLowerCase();
              const [existingSched] = await tx
                .select({ id: pendingSplitAttachments.id })
                .from(pendingSplitAttachments)
                .where(
                  and(
                    eq(pendingSplitAttachments.childProjectId, childProj.id),
                    eq(pendingSplitAttachments.status, "SCHEDULED"),
                  ),
                )
                .limit(1);
              if (!existingSched) {
                const execSec =
                  typeof args.executeAfter === "string" || typeof args.executeAfter === "number"
                    ? Number(args.executeAfter)
                    : 0;
                const executeAfter =
                  execSec > 0 ? new Date(execSec * 1000) : new Date(Date.now() + 48 * 3600_000);
                await tx.insert(pendingSplitAttachments).values({
                  childProjectId: childProj.id,
                  parentProjectId: parentProj.id,
                  onChainChildId: args.childId.toLowerCase(),
                  onChainParentId: args.parentId.toLowerCase(),
                  upstreamBps: Number(args.upstreamBps ?? parentProj.defaultMinUpstreamBps),
                  executeAfter,
                  scheduleTxHash,
                  status: "SCHEDULED",
                });
              }
            }
          } else if (
            decoded.eventName === "UpstreamSplitAttached" &&
            typeof args.childId === "string" &&
            typeof args.parentId === "string"
          ) {
            const [childProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.childId.toLowerCase()))
              .limit(1);
            const [parentProj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.parentId.toLowerCase()))
              .limit(1);
            if (childProj && parentProj) {
              const upBps = Number(args.upstreamBps ?? parentProj.defaultMinUpstreamBps);
              await applyUpstreamSplitAttachedTx(tx, {
                childProj,
                parentProj,
                upstreamBps: upBps,
                txHash: log.transactionHash!.toLowerCase(),
              });
            }
          } else if (
            decoded.eventName === "Subscribed" &&
            typeof args.projectId === "string" &&
            typeof args.subscriber === "string" &&
            typeof args.amount === "string"
          ) {
            const txHashLower = log.transactionHash!.toLowerCase();
            const [proj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.projectId.toLowerCase()))
              .limit(1);
            if (proj) {
              const [existingTxSub] = await tx
                .select({ id: subscriptions.id })
                .from(subscriptions)
                .where(eq(subscriptions.txHash, txHashLower))
                .limit(1);
              const [existingPayment] = await tx
                .select({ id: subscriptionPayments.id })
                .from(subscriptionPayments)
                .where(eq(subscriptionPayments.txHash, txHashLower))
                .limit(1);
              if (!existingTxSub && !existingPayment) {
                const tiers = await tx
                  .select()
                  .from(projectTiers)
                  .where(eq(projectTiers.projectId, proj.id));
                const onChainTierNum = Number(args.tierId ?? 1);
                const matchedTier = tiers.find((t) => t.sortOrder === onChainTierNum - 1);

                const rawAmount = BigInt(args.amount);
                const requiredAmount = matchedTier
                  ? parseUsdcToBaseUnits(matchedTier.priceUsdc)
                  : 0n;

                if (!matchedTier || !matchedTier.isActive || rawAmount < requiredAmount) {
                  const ignoredReason = !matchedTier
                    ? "TIER_NOT_FOUND"
                    : !matchedTier.isActive
                      ? "TIER_INACTIVE"
                      : "UNDERPAID";
                  if (dedup.id) {
                    await tx
                      .update(indexedEvents)
                      .set({
                        eventName: `${decoded.eventName}:IGNORED`,
                        payloadJson: {
                          ...args,
                          _ignored: true,
                          _ignoredReason: ignoredReason,
                          ...(matchedTier ? { _expectedPriceUsdc: matchedTier.priceUsdc } : {}),
                        },
                      })
                      .where(eq(indexedEvents.id, dedup.id));
                  }
                } else {
                  const subWallet = args.subscriber.toLowerCase();
                  let [subUser] = await tx
                    .select()
                    .from(users)
                    .where(eq(users.walletAddress, subWallet))
                    .limit(1);
                  if (!subUser) {
                    const [createdUser] = await tx
                      .insert(users)
                      .values({
                        walletAddress: subWallet,
                        displayName: `${subWallet.slice(0, 6)}...${subWallet.slice(-4)}`,
                      })
                      .returning();
                    subUser = createdUser!;
                  }

                  const amountUsdc = formatBaseUnitsToUsdc(rawAmount);
                  const now = new Date();

                  let curatorUser: typeof users.$inferSelect | undefined;
                  const curAddr =
                    typeof args.curator === "string" ? args.curator.toLowerCase() : "";
                  const curBps = Number(args.curatorBps ?? 0);
                  if (
                    curAddr &&
                    curAddr !== "0x0000000000000000000000000000000000000000" &&
                    curBps > 0
                  ) {
                    [curatorUser] = await tx
                      .select()
                      .from(users)
                      .where(eq(users.walletAddress, curAddr))
                      .limit(1);
                  }

                  const [existingActive] = await tx
                    .select()
                    .from(subscriptions)
                    .where(
                      and(
                        eq(subscriptions.projectId, proj.id),
                        eq(subscriptions.subscriberId, subUser.id),
                        eq(subscriptions.status, "ACTIVE"),
                      ),
                    )
                    .limit(1);

                  const baseMs =
                    existingActive && existingActive.expiresAt.getTime() > now.getTime()
                      ? existingActive.expiresAt.getTime()
                      : now.getTime();
                  const expiresAt = new Date(baseMs + matchedTier.billingPeriodDays * 86400_000);

                  let subRow: typeof subscriptions.$inferSelect | undefined;
                  if (existingActive) {
                    const [updated] = await tx
                      .update(subscriptions)
                      .set({
                        tierId: matchedTier.id,
                        amountUsdc,
                        paymentRail: "USDC_ONCHAIN",
                        curatorRefId: curatorUser?.id ?? existingActive.curatorRefId,
                        txHash: txHashLower,
                        expiresAt,
                        updatedAt: now,
                      })
                      .where(eq(subscriptions.id, existingActive.id))
                      .returning();
                    subRow = updated;
                  } else {
                    const [inserted] = await tx
                      .insert(subscriptions)
                      .values({
                        projectId: proj.id,
                        tierId: matchedTier.id,
                        subscriberId: subUser.id,
                        subscriberWallet: subWallet,
                        paymentRail: "USDC_ONCHAIN",
                        amountUsdc,
                        curatorRefId: curatorUser?.id ?? null,
                        txHash: txHashLower,
                        status: "ACTIVE",
                        startedAt: now,
                        expiresAt,
                      })
                      .returning();
                    subRow = inserted;
                  }

                  if (subRow) {
                    await tx
                      .insert(subscriptionPayments)
                      .values({
                        subscriptionId: subRow.id,
                        projectId: proj.id,
                        tierId: matchedTier.id,
                        subscriberId: subUser.id,
                        paymentRail: "USDC_ONCHAIN",
                        amountUsdc,
                        curatorRefId: curatorUser?.id ?? null,
                        txHash: txHashLower,
                        externalPaymentId: null,
                      })
                      .onConflictDoNothing({ target: subscriptionPayments.txHash });

                    const activePatrons = await tx
                      .select({ subscriberId: subscriptions.subscriberId })
                      .from(subscriptions)
                      .where(
                        and(
                          eq(subscriptions.projectId, proj.id),
                          eq(subscriptions.status, "ACTIVE"),
                          gt(subscriptions.expiresAt, now),
                        ),
                      );
                    const uniquePatrons = new Set(activePatrons.map((p) => p.subscriberId)).size;
                    await tx
                      .update(projects)
                      .set({
                        activePatronsCount: uniquePatrons,
                        totalRaisedUsdc: drizzleSql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                        updatedAt: now,
                      })
                      .where(eq(projects.id, proj.id));

                    const [cfg] = await tx
                      .select({ id: splitConfigs.id })
                      .from(splitConfigs)
                      .where(eq(splitConfigs.projectId, proj.id))
                      .limit(1);
                    const payoutAddr = await getProjectPayoutAddress(proj.id, proj.creatorId, tx);
                    const eventProtocolFee =
                      typeof args.protocolFee === "string" ||
                      typeof args.protocolFee === "number" ||
                      typeof args.protocolFee === "bigint"
                        ? BigInt(args.protocolFee)
                        : null;
                    await recordSplitLedgerEntries(tx, {
                      paymentType: "SUBSCRIPTION",
                      paymentId: subRow.id,
                      projectId: proj.id,
                      splitConfigId: cfg?.id ?? null,
                      fallbackRecipientAddress: payoutAddr,
                      amountUsdc,
                      paymentRail: "USDC_ONCHAIN",
                      curatorAddress: curBps > 0 ? curAddr : null,
                      curatorUserId: curatorUser?.id ?? null,
                      curatorBps: curBps,
                      protocolFeeBaseUnits: eventProtocolFee,
                      txHash: txHashLower,
                    });
                    await recalculateProjectDiscoveryScore(tx, proj.id);
                  }
                }
              }
            }
          } else if (
            decoded.eventName === "Donated" &&
            typeof args.projectId === "string" &&
            typeof args.amount === "string"
          ) {
            const txHashLower = log.transactionHash!.toLowerCase();
            const [proj] = await tx
              .select()
              .from(projects)
              .where(eq(projects.onChainProjectId, args.projectId.toLowerCase()))
              .limit(1);
            if (proj) {
              const [existingDon] = await tx
                .select({ id: donations.id })
                .from(donations)
                .where(eq(donations.txHash, txHashLower))
                .limit(1);
              if (!existingDon) {
                const donorWallet =
                  typeof args.donor === "string" ? args.donor.toLowerCase() : null;
                const [donorUser] = donorWallet
                  ? await tx
                      .select()
                      .from(users)
                      .where(eq(users.walletAddress, donorWallet))
                      .limit(1)
                  : [undefined];

                let curatorUser: typeof users.$inferSelect | undefined;
                const curAddr = typeof args.curator === "string" ? args.curator.toLowerCase() : "";
                const curBps = Number(args.curatorBps ?? 0);
                if (
                  curAddr &&
                  curAddr !== "0x0000000000000000000000000000000000000000" &&
                  curBps > 0
                ) {
                  [curatorUser] = await tx
                    .select()
                    .from(users)
                    .where(eq(users.walletAddress, curAddr))
                    .limit(1);
                }

                const amountUsdc = formatBaseUnitsToUsdc(BigInt(args.amount));
                const [donRow] = await tx
                  .insert(donations)
                  .values({
                    projectId: proj.id,
                    donorId: donorUser?.id ?? null,
                    donorWallet,
                    paymentRail: "USDC_ONCHAIN",
                    amountUsdc,
                    txHash: txHashLower,
                    curatorRefId: curatorUser?.id ?? null,
                    status: "CONFIRMED",
                  })
                  .returning();

                if (donRow) {
                  await tx
                    .update(projects)
                    .set({
                      totalRaisedUsdc: drizzleSql`${projects.totalRaisedUsdc} + ${amountUsdc}::numeric`,
                      updatedAt: new Date(),
                    })
                    .where(eq(projects.id, proj.id));

                  const [cfg] = await tx
                    .select({ id: splitConfigs.id })
                    .from(splitConfigs)
                    .where(eq(splitConfigs.projectId, proj.id))
                    .limit(1);
                  const payoutAddr = await getProjectPayoutAddress(proj.id, proj.creatorId, tx);
                  const eventProtocolFee =
                    typeof args.protocolFee === "string" ||
                    typeof args.protocolFee === "number" ||
                    typeof args.protocolFee === "bigint"
                      ? BigInt(args.protocolFee)
                      : null;
                  await recordSplitLedgerEntries(tx, {
                    paymentType: "DONATION",
                    paymentId: donRow.id,
                    projectId: proj.id,
                    splitConfigId: cfg?.id ?? null,
                    fallbackRecipientAddress: payoutAddr,
                    amountUsdc,
                    paymentRail: "USDC_ONCHAIN",
                    curatorAddress: curBps > 0 ? curAddr : null,
                    curatorUserId: curatorUser?.id ?? null,
                    curatorBps: curBps,
                    protocolFeeBaseUnits: eventProtocolFee,
                    txHash: txHashLower,
                  });
                }
              }
            }
          } else if (decoded.eventName === "BountyCancelled" && typeof args.bountyId === "string") {
            await tx
              .update(bounties)
              .set({ status: "CANCELLED", updatedAt: new Date() })
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()));
          } else if (
            decoded.eventName === "BountyClaimSubmitted" &&
            typeof args.bountyId === "string"
          ) {
            const execSec = typeof args.executableAt === "string" ? Number(args.executableAt) : 0;
            await tx
              .update(bounties)
              .set({
                status: "PENDING_SETTLEMENT",
                executableAt: execSec > 0 ? new Date(execSec * 1000) : null,
                payoutTxHash: log.transactionHash!.toLowerCase(),
                updatedAt: new Date(),
              })
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()));
          } else if (
            decoded.eventName === "BountyClaimChallenged" &&
            typeof args.bountyId === "string"
          ) {
            await tx
              .update(bounties)
              .set({
                executableAt: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(bounties.onChainBountyId, args.bountyId.toLowerCase()),
                  eq(bounties.status, "PENDING_SETTLEMENT"),
                ),
              );
          } else if (
            decoded.eventName === "BountyChallengeResolved" &&
            typeof args.bountyId === "string"
          ) {
            const claimRejected = Boolean(args.claimRejected);
            await tx
              .update(bounties)
              .set({
                status: claimRejected ? "OPEN" : "CLAIMED",
                executableAt: null,
                payoutTxHash: claimRejected ? null : log.transactionHash!.toLowerCase(),
                ...(claimRejected ? { winningSubmissionId: null, claimSignatureJson: null } : {}),
                updatedAt: new Date(),
              })
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()));
          } else if (decoded.eventName === "BountyClaimed" && typeof args.bountyId === "string") {
            await tx
              .update(bounties)
              .set({
                status: "CLAIMED",
                payoutTxHash: log.transactionHash!.toLowerCase(),
                updatedAt: new Date(),
              })
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()));
          } else if (
            decoded.eventName === "BountyRefunded" &&
            typeof args.bountyId === "string" &&
            typeof args.contributor === "string"
          ) {
            const txHashLower = log.transactionHash!.toLowerCase();
            const [bountyRow] = await tx
              .select()
              .from(bounties)
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()))
              .limit(1);
            if (bountyRow) {
              const contribWallet = args.contributor.toLowerCase();
              const updatedRows = await tx
                .update(bountyContributions)
                .set({ refunded: true, refundTxHash: txHashLower })
                .where(
                  and(
                    eq(bountyContributions.bountyId, bountyRow.id),
                    eq(bountyContributions.contributorWallet, contribWallet),
                    eq(bountyContributions.refunded, false),
                  ),
                )
                .returning();
              if (updatedRows.length > 0) {
                const amtUsdc =
                  typeof args.amount === "string"
                    ? formatBaseUnitsToUsdc(BigInt(args.amount))
                    : updatedRows.reduce((s, r) => s + Number(r.amountUsdc), 0).toFixed(6);
                await tx
                  .update(bounties)
                  .set({
                    totalEscrowedUsdc: drizzleSql`GREATEST(0, ${bounties.totalEscrowedUsdc} - ${amtUsdc}::numeric)`,
                    updatedAt: new Date(),
                  })
                  .where(eq(bounties.id, bountyRow.id));
              }
            }
          } else if (
            decoded.eventName === "BountyFunded" &&
            typeof args.bountyId === "string" &&
            typeof args.amount === "string"
          ) {
            const [bountyRow] = await tx
              .select()
              .from(bounties)
              .where(eq(bounties.onChainBountyId, args.bountyId.toLowerCase()))
              .limit(1);
            if (bountyRow) {
              const txHashLower = log.transactionHash!.toLowerCase();
              const [existingContrib] = await tx
                .select({ id: bountyContributions.id })
                .from(bountyContributions)
                .where(
                  and(
                    eq(bountyContributions.bountyId, bountyRow.id),
                    eq(bountyContributions.txHash, txHashLower),
                  ),
                )
                .limit(1);
              if (!existingContrib) {
                const amountUsdc = formatBaseUnitsToUsdc(BigInt(args.amount));
                await tx.insert(bountyContributions).values({
                  bountyId: bountyRow.id,
                  contributorWallet:
                    typeof args.contributor === "string"
                      ? args.contributor.toLowerCase()
                      : "0x0000000000000000000000000000000000000000",
                  amountUsdc,
                  txHash: txHashLower,
                });
                await tx
                  .update(bounties)
                  .set({
                    totalEscrowedUsdc: drizzleSql`${bounties.totalEscrowedUsdc} + ${amountUsdc}::numeric`,
                    updatedAt: new Date(),
                  })
                  .where(eq(bounties.id, bountyRow.id));
              }
            }
          } else if (
            decoded.eventName === "CurationStaked" &&
            typeof args.stakeId === "string" &&
            typeof args.amount === "string"
          ) {
            await tx
              .update(curationEntries)
              .set({
                status: "ACTIVE",
                stakeAmountUsdc: formatBaseUnitsToUsdc(BigInt(args.amount)),
                updatedAt: new Date(),
              })
              .where(eq(curationEntries.onChainStakeId, args.stakeId.toLowerCase()));
          } else if (
            decoded.eventName === "CurationUnstakeRequested" &&
            typeof args.stakeId === "string"
          ) {
            const endsSec =
              typeof args.unbondingEndsAt === "string" ? Number(args.unbondingEndsAt) : 0;
            await tx
              .update(curationEntries)
              .set({
                status: "UNBONDING",
                unbondingEndsAt: endsSec > 0 ? new Date(endsSec * 1000) : null,
                updatedAt: new Date(),
              })
              .where(eq(curationEntries.onChainStakeId, args.stakeId.toLowerCase()));
          } else if (decoded.eventName === "CurationUnstaked" && typeof args.stakeId === "string") {
            await tx
              .update(curationEntries)
              .set({ status: "UNSTAKED", updatedAt: new Date() })
              .where(eq(curationEntries.onChainStakeId, args.stakeId.toLowerCase()));
          } else if (decoded.eventName === "CurationSlashed" && typeof args.stakeId === "string") {
            await tx
              .update(curationEntries)
              .set({ status: "SLASHED", updatedAt: new Date() })
              .where(eq(curationEntries.onChainStakeId, args.stakeId.toLowerCase()));
          }
        });
      }

      let chunkBlockHash: string | null = null;
      try {
        const endBlock = await publicClient.getBlock({ blockNumber: BigInt(chunkEnd) });
        chunkBlockHash = endBlock.hash;
      } catch {
        chunkBlockHash = null;
      }

      await db
        .insert(onChainCursors)
        .values({
          id: CURSOR_ID,
          chainId: env.CHAIN_ID,
          lastProcessedBlock: chunkEnd,
          blockHash: chunkBlockHash,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: onChainCursors.id,
          set: {
            lastProcessedBlock: chunkEnd,
            blockHash: chunkBlockHash,
            updatedAt: new Date(),
          },
        });
    }

    return { processedLogs, latestBlock: safeLatestBlock };
  } finally {
    if (lockAcquired) {
      await reserved`SELECT pg_advisory_unlock(${advisoryKey})`.catch(() => undefined);
    }
    reserved.release();
  }
}
