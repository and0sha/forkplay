import { createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import type * as PlaywrightTest from "@playwright/test";

const require = createRequire(import.meta.url);
const pw = require("@playwright/test") as typeof PlaywrightTest;
export const { expect, test } = pw;

import {
  ANVIL_CHAIN_ID,
  bountyEscrowAbi,
  computeOnChainBountyId,
  computeOnChainProjectId,
  computeOnChainStakeIdV2,
  formatBaseUnitsToUsdc,
  getContractAddresses,
  listingAndCurationStakeAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  patronageVaultAbi,
  revenueSplitDagAbi,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  type ContractAddresses,
} from "@forkplay/shared";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  keccak256,
  parseEther,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

export const WEB_BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
export const API_BASE_URL = process.env.E2E_API_URL ?? "http://127.0.0.1:3001";
export const RPC_URL =
  process.env.RPC_URL ?? process.env.NEXT_PUBLIC_RPC_URL ?? "http://127.0.0.1:8545";
export const CHAIN_ID = Number(process.env.CHAIN_ID ?? ANVIL_CHAIN_ID);
export const GITHUB_WEBHOOK_SECRET =
  process.env.GITHUB_WEBHOOK_SECRET ?? "forkplay-local-webhook-secret";

export const ANVIL_ACCOUNTS = [
  {
    index: 0,
    address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address,
    privateKey: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex,
  },
  {
    index: 1,
    address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address,
    privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
  },
  {
    index: 2,
    address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address,
    privateKey: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex,
  },
  {
    index: 3,
    address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address,
    privateKey: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex,
  },
  {
    index: 4,
    address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address,
    privateKey: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex,
  },
  {
    index: 5,
    address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc" as Address,
    privateKey: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" as Hex,
  },
] as const;

export const anvilChain = defineChain({
  id: CHAIN_ID,
  name: "ForkPlay Anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: { http: [RPC_URL] },
  },
});

export function getAddresses(): ContractAddresses {
  const defaults = getContractAddresses(CHAIN_ID);
  return {
    chainId: CHAIN_ID,
    mockUsdc: (process.env.MOCK_USDC_ADDRESS as Address | undefined) ?? defaults.mockUsdc,
    revenueSplitDag:
      (process.env.REVENUE_SPLIT_DAG_ADDRESS as Address | undefined) ?? defaults.revenueSplitDag,
    patronageVault:
      (process.env.PATRONAGE_VAULT_ADDRESS as Address | undefined) ?? defaults.patronageVault,
    bountyEscrow:
      (process.env.BOUNTY_ESCROW_ADDRESS as Address | undefined) ?? defaults.bountyEscrow,
    listingAndCurationStake:
      (process.env.LISTING_CURATION_STAKE_ADDRESS as Address | undefined) ??
      defaults.listingAndCurationStake,
  };
}

export const publicClient = createPublicClient({
  chain: anvilChain,
  transport: http(RPC_URL),
});

export function createAnvilWalletClient(privateKey: Hex) {
  const account = privateKeyToAccount(privateKey);
  return createWalletClient({
    account,
    chain: anvilChain,
    transport: http(RPC_URL),
  });
}

export function uniqueSuffix(prefix = "e2e"): string {
  return `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}`;
}

export async function snapshotAnvil(): Promise<Hex> {
  return publicClient.request({
    method: "evm_snapshot" as never,
    params: [] as never,
  }) as Promise<Hex>;
}

export async function revertAnvil(snapshotId: Hex): Promise<boolean> {
  return publicClient.request({
    method: "evm_revert" as never,
    params: [snapshotId] as never,
  }) as Promise<boolean>;
}

export async function advanceAnvilTime(seconds: number): Promise<void> {
  await publicClient.request({
    method: "evm_increaseTime" as never,
    params: [seconds] as never,
  });
  await publicClient.request({
    method: "evm_mine" as never,
    params: [] as never,
  });
}

export async function fundEphemeralWallet(
  usdcAmountStr = "1000",
  ethAmount = "1",
): Promise<{ address: Address; privateKey: Hex }> {
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const deployerWallet = createAnvilWalletClient(ANVIL_ACCOUNTS[0].privateKey);
  const addresses = getAddresses();

  const ethTx = await deployerWallet.sendTransaction({
    to: account.address,
    value: parseEther(ethAmount),
  });
  await publicClient.waitForTransactionReceipt({ hash: ethTx });

  const usdcAmount = parseUsdcToBaseUnits(usdcAmountStr);
  if (usdcAmount > 0n) {
    const mintTx = await deployerWallet.writeContract({
      address: addresses.mockUsdc,
      abi: mockUsdcAbi,
      functionName: "mint",
      args: [account.address, usdcAmount],
    });
    await publicClient.waitForTransactionReceipt({ hash: mintTx });
  }

  return { address: account.address, privateKey };
}

export async function ensureUsdcBalance(recipient: Address, minAmountUsdc: string): Promise<void> {
  const addresses = getAddresses();
  const required = parseUsdcToBaseUnits(minAmountUsdc);
  const current = await publicClient.readContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "balanceOf",
    args: [recipient],
  });
  if (current < required) {
    const deployerWallet = createAnvilWalletClient(ANVIL_ACCOUNTS[0].privateKey);
    const txHash = await deployerWallet.writeContract({
      address: addresses.mockUsdc,
      abi: mockUsdcAbi,
      functionName: "mint",
      args: [recipient, required - current],
    });
    await publicClient.waitForTransactionReceipt({ hash: txHash });
  }
}

export async function getUsdcBalance(address: Address): Promise<bigint> {
  const addresses = getAddresses();
  return publicClient.readContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "balanceOf",
    args: [address],
  });
}

export async function getSplitDagClaimable(account: Address): Promise<bigint> {
  const addresses = getAddresses();
  return publicClient.readContract({
    address: addresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    functionName: "claimable",
    args: [account, addresses.mockUsdc],
  });
}

export async function getBountyEscrowClaimable(account: Address): Promise<bigint> {
  const addresses = getAddresses();
  return publicClient.readContract({
    address: addresses.bountyEscrow,
    abi: bountyEscrowAbi,
    functionName: "claimable",
    args: [account],
  });
}

export interface ApiJsonResponse<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
  headers: Headers;
}

export class ApiSessionClient {
  private cookies = new Map<string, string>();
  public token: string | null = null;
  public user: {
    id: string;
    walletAddress: string | null;
    githubLogin: string | null;
    displayName: string;
    isVerifiedCreator: boolean;
    isVerifiedCurator: boolean;
    isModerator: boolean;
  } | null = null;

  private captureSetCookies(headers: Headers): void {
    const setCookieValues =
      typeof headers.getSetCookie === "function"
        ? headers.getSetCookie()
        : headers.get("set-cookie")
          ? [headers.get("set-cookie")!]
          : [];

    for (const raw of setCookieValues) {
      const firstPart = raw.split(";")[0]?.trim();
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      this.cookies.set(name, value);
    }
  }

  private buildCookieHeader(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  public async request<T = Record<string, unknown>>(
    path: string,
    init: RequestInit = {},
  ): Promise<ApiJsonResponse<T>> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const cookieHeader = this.buildCookieHeader();
    if (cookieHeader) {
      headers.set("Cookie", cookieHeader);
    }
    if (this.token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }

    const url = path.startsWith("http") ? path : `${API_BASE_URL}${path}`;
    const res = await fetch(url, { ...init, headers });
    this.captureSetCookies(res.headers);

    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    return {
      status: res.status,
      ok: res.ok,
      data: parsed as T,
      headers: res.headers,
    };
  }

  public async siweLogin(privateKey: Hex): Promise<void> {
    const account = privateKeyToAccount(privateKey);
    const nonceRes = await this.request<{ nonce: string; issuedAt: string }>(
      "/api/auth/siwe/nonce",
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    expect(nonceRes.ok, `SIWE nonce failed: ${JSON.stringify(nonceRes.data)}`).toBe(true);

    const { nonce, issuedAt } = nonceRes.data;
    const host = new URL(WEB_BASE_URL).host;
    const message = [
      `${host} wants you to sign in with your Ethereum account:`,
      account.address,
      "",
      "Sign in to ForkPlay E2E session.",
      "",
      `URI: ${WEB_BASE_URL}`,
      "Version: 1",
      `Chain ID: ${CHAIN_ID}`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
    ].join("\n");

    const signature = await account.signMessage({ message });
    const verifyRes = await this.request<{
      user: NonNullable<ApiSessionClient["user"]>;
      token: string;
    }>("/api/auth/siwe/verify", {
      method: "POST",
      body: JSON.stringify({ message, signature }),
    });
    expect(verifyRes.ok, `SIWE verify failed: ${JSON.stringify(verifyRes.data)}`).toBe(true);
    this.token = verifyRes.data.token;
    this.user = verifyRes.data.user;
  }

  public async devLogin(params: { walletAddress?: string; handle?: string }): Promise<void> {
    const res = await this.request<{
      user: NonNullable<ApiSessionClient["user"]>;
      token: string;
    }>("/api/auth/dev-login", {
      method: "POST",
      body: JSON.stringify(params),
    });
    expect(res.ok, `Dev login failed: ${JSON.stringify(res.data)}`).toBe(true);
    this.token = res.data.token;
    this.user = res.data.user;
  }
}

export async function subscribeOnChain(params: {
  subscriberPrivateKey: Hex;
  projectSlug: string;
  tierId?: string;
  tierIndexOrId?: bigint;
  amountUsdc: string;
  durationSeconds?: bigint;
  curatorAddress?: Address;
  curatorSplitBps?: number;
  apiClient?: ApiSessionClient;
}): Promise<Hex> {
  const wallet = createAnvilWalletClient(params.subscriberPrivateKey);
  const addresses = getAddresses();
  const amountBase = parseUsdcToBaseUnits(params.amountUsdc);
  const fallbackProjectId = computeOnChainProjectId(params.projectSlug);

  let projectId: Hex = fallbackProjectId;
  let tierIdVal = params.tierIndexOrId ?? 1n;
  let minAmount = amountBase;
  let durationSeconds = params.durationSeconds ?? 30n * 24n * 60n * 60n;
  let sigExpiry: bigint;
  let nonce: bigint;
  let quoteSignature: Hex;

  if (params.apiClient && params.tierId) {
    const quoteRes = await params.apiClient.request<{
      quote: {
        projectId: Hex;
        tierId: string;
        minAmount: string;
        durationSeconds: string;
        sigExpiry: string;
        nonce: string;
        signature: Hex;
      };
    }>(`/api/projects/${params.projectSlug}/subscription-quote`, {
      method: "POST",
      body: JSON.stringify({ tierId: params.tierId }),
    });
    expect(
      quoteRes.ok,
      `POST /api/projects/${params.projectSlug}/subscription-quote failed: ${JSON.stringify(quoteRes.data)}`,
    ).toBe(true);
    projectId = quoteRes.data.quote.projectId;
    tierIdVal = BigInt(quoteRes.data.quote.tierId);
    minAmount = BigInt(quoteRes.data.quote.minAmount);
    durationSeconds = BigInt(quoteRes.data.quote.durationSeconds);
    sigExpiry = BigInt(quoteRes.data.quote.sigExpiry);
    nonce = BigInt(quoteRes.data.quote.nonce);
    quoteSignature = quoteRes.data.quote.signature;
  } else {
    const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
    sigExpiry = latestBlock.timestamp + 900n;
    nonce = BigInt(`0x${randomBytes(8).toString("hex")}`);
    const oracleClient = createAnvilWalletClient(ANVIL_ACCOUNTS[0].privateKey);
    quoteSignature = await oracleClient.signTypedData({
      domain: {
        name: "ForkPlayPatronageVault",
        version: "1",
        chainId: CHAIN_ID,
        verifyingContract: addresses.patronageVault,
      },
      types: {
        TierQuote: [
          { name: "projectId", type: "bytes32" },
          { name: "tierId", type: "uint256" },
          { name: "minAmount", type: "uint256" },
          { name: "durationSeconds", type: "uint64" },
          { name: "sigExpiry", type: "uint256" },
          { name: "nonce", type: "uint256" },
        ],
      },
      primaryType: "TierQuote",
      message: {
        projectId,
        tierId: tierIdVal,
        minAmount,
        durationSeconds,
        sigExpiry,
        nonce,
      },
    });
  }

  const payAmount = amountBase > minAmount ? amountBase : minAmount;
  await ensureUsdcBalance(wallet.account.address, formatBaseUnitsToUsdc(payAmount));

  const approveTx = await wallet.writeContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "approve",
    args: [addresses.patronageVault, payAmount],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });

  const subTx = await wallet.writeContract({
    address: addresses.patronageVault,
    abi: patronageVaultAbi,
    functionName: "subscribeWithSig",
    args: [
      projectId,
      tierIdVal,
      payAmount,
      minAmount,
      durationSeconds,
      params.curatorAddress ?? ZERO_ADDRESS,
      params.curatorSplitBps ?? 0,
      sigExpiry,
      nonce,
      quoteSignature,
    ],
  });
  await publicClient.waitForTransactionReceipt({ hash: subTx });
  return subTx;
}

/**
 * Registers a project or fork on RevenueSplitDAG v2 via EIP-712 `registerProjectWithSig`.
 * Uses `apiClient` (`POST /api/projects/registration-sig`) when provided, or signs with
 * Anvil Account #0 (`registrarSigner`) when invoked standalone.
 */
export async function registerProjectOnChain(params: {
  creatorPrivateKey: Hex;
  slug: string;
  parentSlug?: string;
  upstreamBps: number;
  minUpstreamBps: number;
  apiClient?: ApiSessionClient;
}): Promise<Hex> {
  const wallet = createAnvilWalletClient(params.creatorPrivateKey);
  const addresses = getAddresses();

  let projectId: Hex;
  let payout: Address;
  let parentId: Hex;
  let upstreamBps: number;
  let minUpstreamBps: number;
  let deadline: bigint;
  let nonce: bigint;
  let signature: Hex;

  if (params.apiClient) {
    const sigRes = await params.apiClient.request<{
      projectId: Hex;
      payout: Address;
      parentId: Hex;
      upstreamBps: number;
      minUpstreamBps: number;
      deadline: string;
      nonce: string;
      signature: Hex;
    }>("/api/projects/registration-sig", {
      method: "POST",
      body: JSON.stringify({
        slug: params.slug,
        payoutAddress: wallet.account.address,
        ...(params.parentSlug ? { parentSlug: params.parentSlug } : {}),
        upstreamBps: params.upstreamBps,
        minUpstreamBps: params.minUpstreamBps,
      }),
    });
    expect(
      sigRes.ok,
      `POST /api/projects/registration-sig failed: ${JSON.stringify(sigRes.data)}`,
    ).toBe(true);
    projectId = sigRes.data.projectId;
    payout = sigRes.data.payout;
    parentId = sigRes.data.parentId;
    upstreamBps = sigRes.data.upstreamBps;
    minUpstreamBps = sigRes.data.minUpstreamBps;
    deadline = BigInt(sigRes.data.deadline);
    nonce = BigInt(sigRes.data.nonce);
    signature = sigRes.data.signature;
  } else {
    projectId = computeOnChainProjectId(params.slug);
    payout = wallet.account.address;
    parentId = params.parentSlug ? computeOnChainProjectId(params.parentSlug) : ZERO_BYTES32;
    upstreamBps = params.upstreamBps;
    minUpstreamBps = params.minUpstreamBps;
    deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
    nonce = BigInt(`0x${randomBytes(8).toString("hex")}`);

    const registrarClient = createAnvilWalletClient(ANVIL_ACCOUNTS[0].privateKey);
    signature = await registrarClient.signTypedData({
      domain: {
        name: "ForkPlayRevenueSplitDAG",
        version: "1",
        chainId: CHAIN_ID,
        verifyingContract: addresses.revenueSplitDag,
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
        projectId,
        payout,
        parentId,
        upstreamBps,
        minUpstreamBps,
        deadline,
        nonce,
      },
    });
  }

  const txHash = await wallet.writeContract({
    address: addresses.revenueSplitDag,
    abi: revenueSplitDagAbi,
    functionName: "registerProjectWithSig",
    args: [projectId, payout, parentId, upstreamBps, minUpstreamBps, deadline, nonce, signature],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });
  return txHash;
}

export async function postListingBondOnChain(params: {
  creatorPrivateKey: Hex;
  slug: string;
  amountUsdc?: string;
}): Promise<Hex> {
  const wallet = createAnvilWalletClient(params.creatorPrivateKey);
  const addresses = getAddresses();
  const projectId = computeOnChainProjectId(params.slug);
  const amountBase = parseUsdcToBaseUnits(params.amountUsdc ?? "10");

  await ensureUsdcBalance(wallet.account.address, params.amountUsdc ?? "10");

  const approveTx = await wallet.writeContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "approve",
    args: [addresses.listingAndCurationStake, amountBase],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });

  const bondTx = await wallet.writeContract({
    address: addresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "postListingBond",
    args: [projectId, amountBase],
  });
  await publicClient.waitForTransactionReceipt({ hash: bondTx });
  return bondTx;
}

export async function stakeCurationOnChain(params: {
  curatorPrivateKey: Hex;
  projectSlug: string;
  listSlug: string;
  amountUsdc: string;
}): Promise<{ txHash: Hex; stakeId: Hex }> {
  const wallet = createAnvilWalletClient(params.curatorPrivateKey);
  const addresses = getAddresses();
  const projectId = computeOnChainProjectId(params.projectSlug);
  const salt = keccak256(toBytes(params.listSlug));
  const stakeId = computeOnChainStakeIdV2(wallet.account.address, projectId, params.listSlug);
  const amountBase = parseUsdcToBaseUnits(params.amountUsdc);

  await ensureUsdcBalance(wallet.account.address, params.amountUsdc);

  const approveTx = await wallet.writeContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "approve",
    args: [addresses.listingAndCurationStake, amountBase],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });

  const txHash = await wallet.writeContract({
    address: addresses.listingAndCurationStake,
    abi: listingAndCurationStakeAbi,
    functionName: "stakeCuration",
    args: [projectId, salt, amountBase],
  });
  await publicClient.waitForTransactionReceipt({ hash: txHash });
  return { txHash, stakeId };
}

/**
 * Funds a bounty on BountyEscrow v2: automatically calls `createBountyWithSig` if the
 * bounty does not yet exist on-chain, or `fundBounty` if already initialized.
 */
export async function fundBountyOnChain(params: {
  contributorPrivateKey: Hex;
  owner: string;
  repo: string;
  issueNumber: number;
  amountUsdc: string;
  deadlineSecondsFromNow?: number;
  creatorAddress?: Address;
  bountyUuid?: string;
  apiClient?: ApiSessionClient;
}): Promise<Hex> {
  const wallet = createAnvilWalletClient(params.contributorPrivateKey);
  const addresses = getAddresses();
  const bountyId = computeOnChainBountyId(params.owner, params.repo, params.issueNumber);
  const amountBase = parseUsdcToBaseUnits(params.amountUsdc);

  await ensureUsdcBalance(wallet.account.address, params.amountUsdc);

  const approveTx = await wallet.writeContract({
    address: addresses.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "approve",
    args: [addresses.bountyEscrow, amountBase],
  });
  await publicClient.waitForTransactionReceipt({ hash: approveTx });

  const onChainBounty = (await publicClient.readContract({
    address: addresses.bountyEscrow,
    abi: bountyEscrowAbi,
    functionName: "bounties",
    args: [bountyId],
  })) as readonly [bigint, bigint, Address, number, boolean, bigint];

  const existsOnChain = onChainBounty[2].toLowerCase() !== ZERO_ADDRESS;
  let fundTx: Hex;

  if (!existsOnChain) {
    let creator = params.creatorAddress ?? wallet.account.address;
    let deadline: bigint;
    let nonce: bigint;
    let sigExpiry: bigint;
    let signature: Hex;

    if (params.bountyUuid && params.apiClient) {
      const sigRes = await params.apiClient.request<{
        bountyCreationSig: {
          bountyId: Hex;
          creator: Address;
          deadline: string;
          nonce: string;
          sigExpiry: string;
          signature: Hex;
        };
      }>(`/api/bounties/${params.bountyUuid}/creation-sig`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      expect(sigRes.ok).toBe(true);
      creator = sigRes.data.bountyCreationSig.creator;
      deadline = BigInt(sigRes.data.bountyCreationSig.deadline);
      nonce = BigInt(sigRes.data.bountyCreationSig.nonce);
      sigExpiry = BigInt(sigRes.data.bountyCreationSig.sigExpiry);
      signature = sigRes.data.bountyCreationSig.signature;
    } else {
      const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
      deadline = latestBlock.timestamp + BigInt(params.deadlineSecondsFromNow ?? 7 * 24 * 3600);
      nonce = BigInt(`0x${randomBytes(8).toString("hex")}`);
      sigExpiry = latestBlock.timestamp + 3600n;
      const oracleClient = createAnvilWalletClient(ANVIL_ACCOUNTS[0].privateKey);
      signature = await oracleClient.signTypedData({
        domain: {
          name: "ForkPlayBountyEscrow",
          version: "1",
          chainId: CHAIN_ID,
          verifyingContract: addresses.bountyEscrow,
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
          bountyId,
          creator,
          deadline,
          nonce,
          sigExpiry,
        },
      });
    }

    fundTx = await wallet.writeContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "createBountyWithSig",
      args: [bountyId, creator, deadline, amountBase, nonce, sigExpiry, signature],
    });
  } else {
    fundTx = await wallet.writeContract({
      address: addresses.bountyEscrow,
      abi: bountyEscrowAbi,
      functionName: "fundBounty",
      args: [bountyId, amountBase],
    });
  }

  await publicClient.waitForTransactionReceipt({ hash: fundTx });
  return fundTx;
}

export function signGithubWebhookPayload(rawBody: string, secret = GITHUB_WEBHOOK_SECRET): string {
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${digest}`;
}

export function formatUsdc(baseUnits: bigint): string {
  return formatBaseUnitsToUsdc(baseUnits, true);
}
