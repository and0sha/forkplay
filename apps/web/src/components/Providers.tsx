"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WagmiProvider, useAccount, useReadContract, useSwitchChain } from "wagmi";
import { AlertTriangle } from "lucide-react";
import {
  bountyEscrowAbi,
  formatBaseUnitsToUsdc,
  mergeContractAddresses,
  mockUsdcAbi,
  revenueSplitDagAbi,
  type ContractAddresses,
  type UserSummary,
} from "@forkplay/shared";
import { api, type RuntimeFeatures } from "@/lib/api";
import { syncDesktopAuth } from "@/lib/desktop-bridge";
import { I18nProvider } from "@/components/I18nProvider";
import { TelegramWalletProvider } from "@/components/TelegramWalletProvider";
import {
  SUPPORTED_CHAIN_IDS,
  SUPPORTED_CHAINS_LIST,
  activeChainId,
  getActiveContractAddresses,
  tryGetActiveContractAddresses,
  wagmiConfig,
} from "@/lib/wagmi";

const DEFAULT_FEATURES: RuntimeFeatures = {
  devAuthEnabled: false,
  webhookSimulatorEnabled: false,
  fiatCheckoutEnabled: false,
  githubOAuthConfigured: false,
  githubTokenConfigured: false,
  telegramWalletDemoEnabled: false,
  telegramWalletPayConfigured: false,
  tributeConfigured: false,
  embeddingProvider: "hybrid-local",
};

interface AuthContextValue {
  user: UserSummary | null;
  loadingUser: boolean;
  unreadCount: number;
  contracts: ContractAddresses;
  features: RuntimeFeatures;
  targetChainId: number;
  isUnsupportedChain: boolean;
  claimableBaseUnits: bigint;
  claimableUsdc: string;
  bountyClaimableBaseUnits: bigint;
  bountyClaimableUsdc: string;
  usdcBalanceBaseUnits: bigint;
  usdcBalanceFormatted: string;
  authModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  refreshUser: () => Promise<void>;
  refreshNotifications: () => Promise<void>;
  refreshChainBalances: () => void;
  setUserDirect: (u: UserSummary | null) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside <Providers>");
  }
  return ctx;
}

function AuthAndChainProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserSummary | null>(null);
  const [loadingUser, setLoadingUser] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  const [features, setFeatures] = useState<RuntimeFeatures>(DEFAULT_FEATURES);
  const [healthChainId, setHealthChainId] = useState<number>(activeChainId);
  const [supportedChainIds, setSupportedChainIds] =
    useState<readonly number[]>(SUPPORTED_CHAIN_IDS);
  const [healthContractOverrides, setHealthContractOverrides] = useState<Partial<
    Omit<ContractAddresses, "chainId">
  > | null>(null);

  const { address: connectedAddress, isConnected, chainId } = useAccount();
  const { switchChainAsync, isPending: switchingChain } = useSwitchChain();

  useEffect(() => {
    let cancelled = false;
    async function hydrateRuntime() {
      try {
        const health = await api.health();
        if (cancelled) return;
        if (health.chain) {
          setHealthChainId(health.chain.chainId || activeChainId);
          if (health.chain.supportedChainIds && health.chain.supportedChainIds.length > 0) {
            setSupportedChainIds(health.chain.supportedChainIds);
          }
          if (health.chain.contracts) {
            const c = health.chain.contracts;
            setHealthContractOverrides({
              mockUsdc: c.mockUsdc as `0x${string}` | undefined,
              revenueSplitDag: c.revenueSplitDag as `0x${string}` | undefined,
              patronageVault: c.patronageVault as `0x${string}` | undefined,
              bountyEscrow: c.bountyEscrow as `0x${string}` | undefined,
              listingAndCurationStake: c.listingAndCurationStake as `0x${string}` | undefined,
            });
          }
        }
        if (health.features) {
          setFeatures({
            devAuthEnabled: Boolean(health.features.devAuthEnabled),
            webhookSimulatorEnabled: Boolean(health.features.webhookSimulatorEnabled),
            fiatCheckoutEnabled: Boolean(
              health.features.fiatCheckoutEnabled ?? health.features.devAuthEnabled,
            ),
            githubOAuthConfigured: Boolean(health.features.githubOAuthConfigured),
            githubTokenConfigured: Boolean(health.features.githubTokenConfigured),
            telegramWalletDemoEnabled: Boolean(
              health.features.telegramWalletDemoEnabled ?? health.features.devAuthEnabled,
            ),
            telegramWalletPayConfigured: Boolean(health.features.telegramWalletPayConfigured),
            tributeConfigured: Boolean(health.features.tributeConfigured),
            embeddingProvider: health.features.embeddingProvider ?? "hybrid-local",
          });
        }
      } catch {
        // Fallback to static build-time chain defaults if /api/health is unreachable
      }
    }
    void hydrateRuntime();
    return () => {
      cancelled = true;
    };
  }, []);

  const targetChainId = healthChainId || activeChainId;
  const effectiveChainId = chainId ?? targetChainId;
  const maybeContracts = useMemo(() => {
    if (effectiveChainId === targetChainId && healthContractOverrides) {
      return mergeContractAddresses(effectiveChainId, healthContractOverrides);
    }
    return tryGetActiveContractAddresses(effectiveChainId);
  }, [effectiveChainId, targetChainId, healthContractOverrides]);

  const isUnsupportedChain = Boolean(
    isConnected &&
    chainId !== undefined &&
    (!maybeContracts || !supportedChainIds.includes(chainId)),
  );

  const contracts = useMemo<ContractAddresses>(() => {
    if (maybeContracts) return maybeContracts;
    return (
      mergeContractAddresses(targetChainId, healthContractOverrides) ??
      getActiveContractAddresses(activeChainId)
    );
  }, [maybeContracts, targetChainId, healthContractOverrides]);

  const activeWallet = (connectedAddress || user?.walletAddress || undefined) as
    `0x${string}` | undefined;

  const { data: claimableRaw, refetch: refetchClaimable } = useReadContract({
    address: contracts.revenueSplitDag,
    abi: revenueSplitDagAbi,
    functionName: "claimable",
    args: activeWallet ? [activeWallet, contracts.mockUsdc] : undefined,
    query: {
      enabled: Boolean(activeWallet) && !isUnsupportedChain,
      refetchInterval: 12_000,
    },
  });

  const { data: bountyClaimableRaw, refetch: refetchBountyClaimable } = useReadContract({
    address: contracts.bountyEscrow,
    abi: bountyEscrowAbi,
    functionName: "claimable",
    args: activeWallet ? [activeWallet] : undefined,
    query: {
      enabled: Boolean(activeWallet) && !isUnsupportedChain,
      refetchInterval: 12_000,
    },
  });

  const { data: usdcBalanceRaw, refetch: refetchBalance } = useReadContract({
    address: contracts.mockUsdc,
    abi: mockUsdcAbi,
    functionName: "balanceOf",
    args: activeWallet ? [activeWallet] : undefined,
    query: {
      enabled: Boolean(activeWallet) && !isUnsupportedChain,
      refetchInterval: 12_000,
    },
  });

  const refreshNotifications = useCallback(async () => {
    try {
      const res = await api.listNotifications();
      setUnreadCount(res.unreadCount);
    } catch {
      setUnreadCount(0);
    }
  }, []);

  const refreshUser = useCallback(async () => {
    setLoadingUser(true);
    try {
      const me = await api.me();
      setUser(me);
      if (me) {
        await refreshNotifications();
      } else {
        setUnreadCount(0);
      }
    } catch {
      setUser(null);
      setUnreadCount(0);
    } finally {
      setLoadingUser(false);
    }
  }, [refreshNotifications]);

  const refreshChainBalances = useCallback(() => {
    void refetchClaimable();
    void refetchBountyClaimable();
    void refetchBalance();
  }, [refetchClaimable, refetchBountyClaimable, refetchBalance]);

  useEffect(() => {
    void refreshUser();
  }, [refreshUser]);

  const userId = user?.id ?? null;
  useEffect(() => {
    if (loadingUser) return;
    void syncDesktopAuth(Boolean(userId));
  }, [loadingUser, userId]);

  const claimableBaseUnits = (claimableRaw as bigint | undefined) ?? 0n;
  const bountyClaimableBaseUnits = (bountyClaimableRaw as bigint | undefined) ?? 0n;
  const usdcBalanceBaseUnits = (usdcBalanceRaw as bigint | undefined) ?? 0n;

  const targetChainName =
    SUPPORTED_CHAINS_LIST.find((c) => c.id === targetChainId)?.name ?? `Chain ${targetChainId}`;

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      loadingUser,
      unreadCount,
      contracts,
      features,
      targetChainId,
      isUnsupportedChain,
      claimableBaseUnits,
      claimableUsdc: formatBaseUnitsToUsdc(claimableBaseUnits, true),
      bountyClaimableBaseUnits,
      bountyClaimableUsdc: formatBaseUnitsToUsdc(bountyClaimableBaseUnits, true),
      usdcBalanceBaseUnits,
      usdcBalanceFormatted: formatBaseUnitsToUsdc(usdcBalanceBaseUnits, true),
      authModalOpen,
      openAuthModal: () => setAuthModalOpen(true),
      closeAuthModal: () => setAuthModalOpen(false),
      refreshUser,
      refreshNotifications,
      refreshChainBalances,
      setUserDirect: setUser,
    }),
    [
      user,
      loadingUser,
      unreadCount,
      contracts,
      features,
      targetChainId,
      isUnsupportedChain,
      claimableBaseUnits,
      bountyClaimableBaseUnits,
      usdcBalanceBaseUnits,
      authModalOpen,
      refreshUser,
      refreshNotifications,
      refreshChainBalances,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {isUnsupportedChain ? (
        <div
          role="alert"
          className="border-b border-[#b81d35] bg-[#fde2e6] px-4 py-2.5 text-xs font-medium text-[#841426]"
        >
          <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[#b81d35]" aria-hidden="true" />
              <span>
                <strong>Wrong Network:</strong> Connected wallet is on chain ID {chainId}. Please
                switch to <strong>{targetChainName}</strong> ({targetChainId}) to interact with
                contracts.
              </span>
            </div>
            <button
              type="button"
              disabled={switchingChain}
              onClick={() => void switchChainAsync({ chainId: targetChainId })}
              className="hw-btn-orange inline-flex min-h-8 items-center rounded-md px-3 py-1 font-mono text-[11px] font-bold uppercase"
            >
              {switchingChain ? "Switching…" : `Switch to ${targetChainName}`}
            </button>
          </div>
        </div>
      ) : null}
      {children}
    </AuthContext.Provider>
  );
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 10_000,
            retry: 1,
          },
        },
      }),
  );

  return (
    <I18nProvider>
      <WagmiProvider config={wagmiConfig}>
        <QueryClientProvider client={queryClient}>
          <AuthAndChainProvider>
            <TelegramWalletProvider>{children}</TelegramWalletProvider>
          </AuthAndChainProvider>
        </QueryClientProvider>
      </WagmiProvider>
    </I18nProvider>
  );
}
