"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Address } from "@ton/core";
import type { TonConnectTransactionPayload } from "@forkplay/shared";
import type { TonConnectUI, Wallet } from "@tonconnect/ui-react";
import { api } from "@/lib/api";
import { toSafeHref } from "@/lib/utils";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

interface TelegramWebAppLike {
  initData?: string;
  initDataUnsafe?: {
    user?: {
      id?: number;
      username?: string;
      first_name?: string;
    };
  };
  ready?: () => void;
  openTelegramLink?: (url: string) => void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebAppLike;
    };
  }
}

interface TelegramWalletContextValue {
  connected: boolean;
  tonAddress: string | null;
  telegramUsername: string | null;
  isTelegramMiniApp: boolean;
  tonConnectActive: boolean;
  busy: boolean;
  error: string | null;
  clearError: () => void;
  connectTonWallet: () => Promise<void>;
  connectTelegramWebApp: () => Promise<void>;
  connectDemoWallet: (telegramUsername: string, tonAddress?: string) => Promise<void>;
  disconnectTonWallet: () => Promise<void>;
  sendTonTransaction: (tx: TonConnectTransactionPayload) => Promise<{ boc: string }>;
  openTelegramDeepLink: (url: string) => void;
}

const TelegramWalletContext = createContext<TelegramWalletContextValue | null>(null);

export function useTelegramWallet() {
  const ctx = useContext(TelegramWalletContext);
  if (!ctx) {
    throw new Error("useTelegramWallet must be used inside <Providers>");
  }
  return ctx;
}

function formatFriendlyTon(rawOrFriendly: string): string {
  try {
    return Address.parse(rawOrFriendly).toString({ urlSafe: true, bounceable: true });
  } catch {
    return rawOrFriendly;
  }
}

export function TelegramWalletProvider({ children }: { children: ReactNode }) {
  const { user, refreshNotifications, setUserDirect } = useAuth();
  const { dict } = useT();
  const tonConnectRef = useRef<TonConnectUI | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);

  const [isTelegramMiniApp, setIsTelegramMiniApp] = useState(false);
  const [tonConnectWallet, setTonConnectWallet] = useState<Wallet | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const tg = window.Telegram?.WebApp;
    if (tg && (tg.initData || tg.initDataUnsafe?.user)) {
      setIsTelegramMiniApp(true);
      try {
        tg.ready?.();
      } catch {
        // Ignore Mini App SDK readiness errors outside Telegram container
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      unsubscribeRef.current?.();
      unsubscribeRef.current = null;
    };
  }, []);

  const ensureTonConnectUi = useCallback(async (): Promise<TonConnectUI> => {
    if (tonConnectRef.current) return tonConnectRef.current;

    const { TonConnectUI: TonConnectUIClass } = await import("@tonconnect/ui-react");
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
    const apiBase = (process.env.NEXT_PUBLIC_API_URL?.trim() || origin).replace(/\/+$/, "");
    const manifestUrl = `${apiBase}/api/telegram/tonconnect-manifest`;

    const instance = new TonConnectUIClass({
      manifestUrl,
      restoreConnection: false,
      actionsConfiguration: {
        twaReturnUrl: origin as `${string}://${string}`,
      },
    });

    unsubscribeRef.current = instance.onStatusChange(async (wallet) => {
      setTonConnectWallet(wallet);
      if (!wallet) return;

      const tonProofItem = wallet.connectItems?.tonProof;
      if (tonProofItem && "proof" in tonProofItem) {
        try {
          setBusy(true);
          setError(null);
          const friendly = formatFriendlyTon(wallet.account.address);
          const res = await api.connectTelegramWallet({
            mode: "ton_connect",
            tonAddress: friendly,
            walletStateInit: wallet.account.walletStateInit ?? "",
            ...(wallet.account.publicKey ? { publicKey: wallet.account.publicKey } : {}),
            tonProof: {
              timestamp: tonProofItem.proof.timestamp,
              domain: tonProofItem.proof.domain,
              signature: tonProofItem.proof.signature,
              payload: tonProofItem.proof.payload,
            },
          });
          setUserDirect(res.user);
          await refreshNotifications();
        } catch (err) {
          setError(
            err instanceof Error ? err.message : "Failed to verify TON Connect wallet proof",
          );
        } finally {
          setBusy(false);
        }
      }
    });

    tonConnectRef.current = instance;
    return instance;
  }, [refreshNotifications, setUserDirect]);

  const connectTonWallet = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const ui = await ensureTonConnectUi();
      ui.setConnectRequestParameters({ state: "loading" });
      const challenge = await api.tonChallenge();
      ui.setConnectRequestParameters({
        state: "ready",
        value: { tonProof: challenge.nonce },
      });
      await ui.openModal();
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to open TON Connect modal. Use Demo @wallet or t.me/wallet.",
      );
    } finally {
      setBusy(false);
    }
  }, [ensureTonConnectUi]);

  const connectTelegramWebApp = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const initData =
        typeof window !== "undefined" ? window.Telegram?.WebApp?.initData : undefined;
      if (!initData) {
        throw new Error(dict.account.tonInitUnavailable);
      }
      const res = await api.connectTelegramWallet({
        mode: "telegram_webapp",
        initData,
      });
      setUserDirect(res.user);
      await refreshNotifications();
    } catch (err) {
      setError(err instanceof Error ? err.message : dict.account.tonAuthFailed);
    } finally {
      setBusy(false);
    }
  }, [
    dict.account.tonAuthFailed,
    dict.account.tonInitUnavailable,
    refreshNotifications,
    setUserDirect,
  ]);

  const connectDemoWallet = useCallback(
    async (telegramUsername: string, tonAddress?: string) => {
      setBusy(true);
      setError(null);
      try {
        const cleaned = telegramUsername.trim().replace(/^@+/, "");
        if (!cleaned) {
          throw new Error("Enter a Telegram @username (e.g. alice_ton)");
        }
        const res = await api.connectTelegramWallet({
          mode: "demo",
          telegramUsername: cleaned,
          ...(tonAddress?.trim() ? { tonAddress: tonAddress.trim() } : {}),
        });
        setUserDirect(res.user);
        await refreshNotifications();
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to connect Demo @wallet");
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [refreshNotifications, setUserDirect],
  );

  const disconnectTonWallet = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      if (tonConnectRef.current?.connected) {
        await tonConnectRef.current.disconnect().catch(() => undefined);
      }
      setTonConnectWallet(null);
      if (user) {
        const res = await api.disconnectTelegramWallet();
        setUserDirect(res.user);
        await refreshNotifications();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to disconnect Telegram wallet");
    } finally {
      setBusy(false);
    }
  }, [refreshNotifications, setUserDirect, user]);

  const sendTonTransaction = useCallback(
    async (tx: TonConnectTransactionPayload): Promise<{ boc: string }> => {
      const ui = await ensureTonConnectUi();
      if (!ui.connected) {
        throw new Error(
          "Connect a TON Connect wallet first, or open @wallet via the deep link below.",
        );
      }
      const res = await ui.sendTransaction({
        validUntil: tx.validUntil,
        messages: tx.messages.map((m) => ({
          address: m.address,
          amount: m.amount,
          ...(m.payload ? { payload: m.payload } : {}),
        })),
      });
      return { boc: res.boc };
    },
    [ensureTonConnectUi],
  );

  const openTelegramDeepLink = useCallback((url: string) => {
    if (typeof window === "undefined") return;
    const safeUrl = toSafeHref(url);
    if (!safeUrl) return;
    const tg = window.Telegram?.WebApp;
    if (tg?.openTelegramLink && safeUrl.startsWith("https://t.me/")) {
      tg.openTelegramLink(safeUrl);
      return;
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  }, []);

  const tonAddress = useMemo(() => {
    if (user?.tonWalletAddress) return user.tonWalletAddress;
    if (tonConnectWallet?.account.address) {
      return formatFriendlyTon(tonConnectWallet.account.address);
    }
    return null;
  }, [tonConnectWallet?.account.address, user?.tonWalletAddress]);

  const telegramUsername = user?.telegramUsername ?? null;
  const connected = Boolean(tonAddress || telegramUsername);

  const value = useMemo<TelegramWalletContextValue>(
    () => ({
      connected,
      tonAddress,
      telegramUsername,
      isTelegramMiniApp,
      tonConnectActive: Boolean(tonConnectWallet?.account.address),
      busy,
      error,
      clearError: () => setError(null),
      connectTonWallet,
      connectTelegramWebApp,
      connectDemoWallet,
      disconnectTonWallet,
      sendTonTransaction,
      openTelegramDeepLink,
    }),
    [
      busy,
      connectDemoWallet,
      connectTelegramWebApp,
      connectTonWallet,
      connected,
      disconnectTonWallet,
      error,
      isTelegramMiniApp,
      openTelegramDeepLink,
      sendTonTransaction,
      telegramUsername,
      tonAddress,
      tonConnectWallet?.account.address,
    ],
  );

  return <TelegramWalletContext.Provider value={value}>{children}</TelegramWalletContext.Provider>;
}
