import { USDC_DECIMALS } from "../splits/math.js";

export const DEFAULT_APP_NAME = "ForkPlay";
export const DEFAULT_APP_TAGLINE = "Patronage, Forkable Revenue Graphs & Crowdfunded Game Bounties";
export const DEFAULT_APP_DOMAIN = "localhost:3000";
export const DEFAULT_CHAIN_ID = 31337;
export const DEFAULT_RPC_URL = "http://127.0.0.1:8545";
export const DEFAULT_API_URL = "http://localhost:3001";

export interface BrandingConfig {
  appName: string;
  tagline: string;
  domain: string;
}

export interface ChainInfo {
  chainId: number;
  name: string;
  rpcUrl: string;
  nativeCurrency: {
    name: string;
    symbol: string;
    decimals: number;
  };
  usdcDecimals: number;
  isLocal: boolean;
}

export const SUPPORTED_CHAINS: Record<number, Omit<ChainInfo, "rpcUrl">> = {
  31337: {
    chainId: 31337,
    name: "Anvil Local",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    usdcDecimals: USDC_DECIMALS,
    isLocal: true,
  },
  84532: {
    chainId: 84532,
    name: "Base Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    usdcDecimals: USDC_DECIMALS,
    isLocal: false,
  },
  8453: {
    chainId: 8453,
    name: "Base Mainnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    usdcDecimals: USDC_DECIMALS,
    isLocal: false,
  },
};

function readRuntimeEnv(): Record<string, string | undefined> {
  if (typeof process !== "undefined" && typeof process.env !== "undefined") {
    return process.env;
  }
  return {};
}

export function getBrandingConfig(
  env: Record<string, string | undefined> = readRuntimeEnv(),
): BrandingConfig {
  const appName = env.NEXT_PUBLIC_APP_NAME?.trim() || env.APP_NAME?.trim() || DEFAULT_APP_NAME;
  const tagline =
    env.NEXT_PUBLIC_APP_TAGLINE?.trim() || env.APP_TAGLINE?.trim() || DEFAULT_APP_TAGLINE;
  const domain = env.NEXT_PUBLIC_APP_DOMAIN?.trim() || env.APP_DOMAIN?.trim() || DEFAULT_APP_DOMAIN;

  return {
    appName,
    tagline,
    domain,
  };
}

export function getChainConfig(
  env: Record<string, string | undefined> = readRuntimeEnv(),
): ChainInfo {
  const rawChainId = env.NEXT_PUBLIC_CHAIN_ID ?? env.CHAIN_ID;
  const parsedChainId = rawChainId ? Number.parseInt(rawChainId, 10) : DEFAULT_CHAIN_ID;
  const chainId =
    Number.isFinite(parsedChainId) && parsedChainId > 0 ? parsedChainId : DEFAULT_CHAIN_ID;

  const rpcUrl = env.RPC_URL?.trim() || env.NEXT_PUBLIC_RPC_URL?.trim() || DEFAULT_RPC_URL;

  const preset = SUPPORTED_CHAINS[chainId];
  if (preset) {
    return {
      ...preset,
      rpcUrl,
    };
  }

  return {
    chainId,
    name: `Chain ${chainId}`,
    rpcUrl,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    usdcDecimals: USDC_DECIMALS,
    isLocal: chainId === 31337,
  };
}
