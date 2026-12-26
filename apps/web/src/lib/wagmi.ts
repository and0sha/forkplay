import { http, createConfig, type Config } from "wagmi";
import { base, baseSepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors";
import { defineChain, type Chain } from "viem";
import {
  getChainConfig,
  getContractAddresses,
  tryGetContractAddresses,
  type ContractAddresses,
} from "@forkplay/shared";

const runtimeChain = getChainConfig();

export const anvilLocal: Chain = defineChain({
  id: 31337,
  name: "Anvil Local",
  nativeCurrency: {
    name: "Ether",
    symbol: "ETH",
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [
        process.env.NEXT_PUBLIC_RPC_URL?.trim() || runtimeChain.rpcUrl || "http://127.0.0.1:8545",
      ],
    },
  },
  testnet: true,
});

export const SUPPORTED_CHAINS_LIST: readonly Chain[] = [anvilLocal, baseSepolia, base];
export const SUPPORTED_CHAIN_IDS: readonly number[] = SUPPORTED_CHAINS_LIST.map((c) => c.id);

export const activeChainId = runtimeChain.chainId;
export const activeChain: Chain =
  activeChainId === base.id ? base : activeChainId === baseSepolia.id ? baseSepolia : anvilLocal;

export const wagmiConfig: Config = createConfig({
  chains: [anvilLocal, baseSepolia, base],
  connectors: [injected()],
  transports: {
    [anvilLocal.id]: http(anvilLocal.rpcUrls.default.http[0]),
    [baseSepolia.id]: http(),
    [base.id]: http(),
  },
  ssr: true,
});

export function tryGetActiveContractAddresses(chainId?: number): ContractAddresses | null {
  return tryGetContractAddresses(chainId ?? activeChainId);
}

export function getActiveContractAddresses(chainId?: number): ContractAddresses {
  return getContractAddresses(chainId ?? activeChainId);
}

export interface DevAccountPreset {
  key: string;
  label: string;
  role: string;
  handle: string;
  walletAddress: `0x${string}`;
}

// Standard Anvil accounts #0..#6 matching DeployLocal.s.sol & apps/api/src/db/seed.ts
export const DEV_ACCOUNT_PRESETS: DevAccountPreset[] = [
  {
    key: "moderator",
    label: "ForkPlay Moderator (#0)",
    role: "Platform Moderator & Oracle",
    handle: "forkplay-mod",
    walletAddress: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  },
  {
    key: "nora",
    label: "Nora — Coral Drift (#1)",
    role: "Root Creator (@NORA52507874)",
    handle: "nora-reef",
    walletAddress: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  },
  {
    key: "sol",
    label: "Sol — Whale Slam (#2)",
    role: "Fork B Creator (@solyatic)",
    handle: "sol-whale",
    walletAddress: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  },
  {
    key: "kevin",
    label: "Kevin Ngo — Juniwick (#3)",
    role: "Fork C Creator (@kevin_t_ngo)",
    handle: "kevin-juniwick",
    walletAddress: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  },
  {
    key: "daniel",
    label: "Daniel — Squirrel POV (#6)",
    role: "Time-Delayed Creator (@DanielZambrini)",
    handle: "daniel-zambrini",
    walletAddress: "0x976EA74026E726554dB657fA54763abd0C3a0aa9",
  },
  {
    key: "dave",
    label: "Dave — Curator (#4)",
    role: "Verified Curator (2% Staked)",
    handle: "dave-curator",
    walletAddress: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65",
  },
  {
    key: "eve",
    label: "Eve — Shadow Uploader (#5)",
    role: "Flagged Parasitic Uploader",
    handle: "eve-shadow",
    walletAddress: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
  },
];
