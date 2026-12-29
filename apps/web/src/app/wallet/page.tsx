"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Unplug,
  Wallet,
} from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  RAIL_COMPATIBLE_ASSETS,
  isValidTonAddress,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  type CreateCryptoTransferResponse,
  type CryptoTransferItem,
  type RecipientSearchItem,
  type TransferAsset,
  type TransferRail,
} from "@forkplay/shared";
import { api, type ProjectListItem } from "@/lib/api";
import { cn, formatRelativeDate, shortenAddress, shortenTonAddress } from "@/lib/utils";
import { playKeyClick } from "@/lib/sfx";
import { HardwarePanel, LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";
import { useTelegramWallet } from "@/components/TelegramWalletProvider";

const RAIL_OPTIONS: Array<{
  rail: TransferRail;
  label: string;
  badge: string;
  description: string;
}> = [
  {
    rail: "TELEGRAM_WALLET_TON",
    label: "TON",
    badge: "@wallet",
    description: "TON Connect transfer",
  },
  {
    rail: "TELEGRAM_WALLET_USDT",
    label: "USDT",
    badge: "TON",
    description: "Jetton transfer",
  },
  {
    rail: "TELEGRAM_WALLET_PAY",
    label: "Wallet Pay",
    badge: "TG",
    description: "Pay by @username",
  },
  {
    rail: "TELEGRAM_TRIBUTE",
    label: "Tribute",
    badge: "@tribute",
    description: "Subscriptions & tips",
  },
  {
    rail: "EVM_USDC_P2P",
    label: "USDC",
    badge: "EVM",
    description: "Direct ERC-20",
  },
];

const DEMO_HANDLES = [
  { handle: "nora_ton", label: "@nora_ton (Nora)" },
  { handle: "sol_ton", label: "@sol_ton (Sol)" },
  { handle: "kevin_ton", label: "@kevin_ton (Kevin)" },
  { handle: "daniel_ton", label: "@daniel_ton (Daniel)" },
];

function getTransferStatusStyle(status: CryptoTransferItem["status"]) {
  switch (status) {
    case "CONFIRMED":
      return {
        label: "CONFIRMED",
        led: "bg-[#0b6b49] shadow-[0_0_6px_#0f8a5f]",
        pill: "border-[#78a68a] bg-[#d4e8da] text-[#114429]",
      };
    case "FAILED":
      return {
        label: "FAILED",
        led: "bg-[#b81d35] shadow-[0_0_6px_#b81d35]",
        pill: "border-[#d67a8a] bg-[#fde2e6] text-[#841426]",
      };
    default:
      return {
        label: "PENDING",
        led: "bg-[#eab800] shadow-[0_0_6px_#ffd400]",
        pill: "border-[#c9a32a] bg-[#fff1b8] text-[#5c3d00]",
      };
  }
}

function WalletPageInner() {
  const searchParams = useSearchParams();
  const initialTo = searchParams.get("to") ?? "";
  const initialProject = searchParams.get("project") ?? "";
  const { locale, dict } = useT();
  const historyTabBaseId = useId();

  const { user, contracts, features, openAuthModal, refreshNotifications, refreshChainBalances } =
    useAuth();
  const { address: evmAddress } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const {
    connected: tgConnected,
    tonAddress,
    telegramUsername,
    isTelegramMiniApp,
    tonConnectActive,
    busy: tgBusy,
    error: tgError,
    clearError: clearTgError,
    connectTonWallet,
    connectTelegramWebApp,
    connectDemoWallet,
    disconnectTonWallet,
    sendTonTransaction,
    openTelegramDeepLink,
  } = useTelegramWallet();

  const [demoHandleInput, setDemoHandleInput] = useState("nora_ton");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Recipients & projects
  const [recipientQuery, setRecipientQuery] = useState(initialTo);
  const [recipientResults, setRecipientResults] = useState<RecipientSearchItem[]>([]);
  const [selectedRecipient, setSelectedRecipient] = useState<RecipientSearchItem | null>(null);
  const [searchingRecipients, setSearchingRecipients] = useState(false);
  const [projects, setProjects] = useState<ProjectListItem[]>([]);

  // Transfer form state
  const [rail, setRail] = useState<TransferRail>("TELEGRAM_WALLET_TON");
  const [asset, setAsset] = useState<TransferAsset>("TON");
  const [amount, setAmount] = useState("5");
  const [projectSlug, setProjectSlug] = useState(initialProject);
  const [memo, setMemo] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  // Active pending transfer response
  const [activePending, setActivePending] = useState<CreateCryptoTransferResponse | null>(null);
  const [manualTxInput, setManualTxInput] = useState("");

  // Ledger state
  const [transfers, setTransfers] = useState<CryptoTransferItem[]>([]);
  const [direction, setDirection] = useState<"all" | "sent" | "received">("all");
  const [loadingTransfers, setLoadingTransfers] = useState(false);

  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const historyTabRefs = useRef<Record<"all" | "sent" | "received", HTMLButtonElement | null>>({
    all: null,
    sent: null,
    received: null,
  });

  useEffect(() => {
    document.title = `${dict.wallet.title} — ForkPlay`;
  }, [dict.wallet.title]);

  function isRailSupportedForRecipient(
    targetRail: TransferRail,
    rec: RecipientSearchItem | null,
  ): boolean {
    if (!rec) return true;
    if (rec.supportedRails && rec.supportedRails.length > 0) {
      if (!rec.supportedRails.includes(targetRail)) return false;
    }
    if (targetRail === "TELEGRAM_WALLET_TON" || targetRail === "TELEGRAM_WALLET_USDT") {
      if (rec.hasTonWallet !== undefined) return rec.hasTonWallet;
      return Boolean(rec.tonWalletAddress || rec.supportedRails.includes(targetRail));
    }
    if (targetRail === "EVM_USDC_P2P") {
      if (rec.hasEvmWallet !== undefined) return rec.hasEvmWallet;
      return Boolean(rec.walletAddress || rec.supportedRails.includes(targetRail));
    }
    if (targetRail === "TELEGRAM_WALLET_PAY") {
      if (rec.hasTelegram !== undefined) return rec.hasTelegram;
      return Boolean(rec.telegramUsername || rec.supportedRails.includes(targetRail));
    }
    return true;
  }

  // Auto-select supported rail when recipient changes
  useEffect(() => {
    if (!selectedRecipient) return;
    if (!isRailSupportedForRecipient(rail, selectedRecipient)) {
      const firstSupported = RAIL_OPTIONS.find((opt) =>
        isRailSupportedForRecipient(opt.rail, selectedRecipient),
      );
      if (firstSupported) {
        setRail(firstSupported.rail);
      }
    }
  }, [selectedRecipient, rail]);

  // Ensure asset matches selected rail
  useEffect(() => {
    const allowed = RAIL_COMPATIBLE_ASSETS[rail];
    if (!allowed.includes(asset)) {
      setAsset(allowed[0]!);
    }
  }, [rail, asset]);

  // Load projects for optional project tip selector
  useEffect(() => {
    let cancelled = false;
    api
      .listProjects({ sort: "discovery" })
      .then((list) => {
        if (!cancelled) setProjects(list);
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Search recipients (authenticated only; avoids 401s for guests)
  useEffect(() => {
    if (!user) {
      setRecipientResults([]);
      setSearchingRecipients(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setSearchingRecipients(true);
      try {
        const list = await api.searchTransferRecipients(recipientQuery, 8);
        if (cancelled) return;
        setRecipientResults(list);

        if (initialTo && !selectedRecipient && recipientQuery === initialTo) {
          const clean = initialTo.replace(/^@+/, "").toLowerCase();
          const exact = list.find(
            (r) =>
              r.telegramUsername?.toLowerCase() === clean ||
              r.githubLogin?.toLowerCase() === clean ||
              r.userId === initialTo,
          );
          if (exact) {
            setSelectedRecipient(exact);
          }
        }
      } catch {
        if (!cancelled) setRecipientResults([]);
      } finally {
        if (!cancelled) setSearchingRecipients(false);
      }
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [user, recipientQuery, initialTo, selectedRecipient]);

  const loadTransfers = useCallback(async () => {
    // Strictly skip /api/transfers when logged out (zero guest 401s!)
    if (!user) {
      setTransfers([]);
      setLoadingTransfers(false);
      return;
    }
    setLoadingTransfers(true);
    try {
      const list = await api.listTransfers({ direction, limit: 30 });
      setTransfers(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load transfer history");
    } finally {
      setLoadingTransfers(false);
    }
  }, [direction, user]);

  useEffect(() => {
    void loadTransfers();
  }, [loadTransfers]);

  async function copyValue(key: string, val: string) {
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setFeedback("Clipboard unavailable; select and copy manually.");
    }
  }

  async function handleDemoConnect(handle: string) {
    setError(null);
    setFeedback(null);
    clearTgError();
    try {
      await connectDemoWallet(handle);
      setFeedback(`Connected Telegram @wallet as @${handle.replace(/^@+/, "")}.`);
      await refreshNotifications();
    } catch {
      // Error surfaced via tgError
    }
  }

  async function handleCreateTransfer(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    if (!user) {
      openAuthModal();
      return;
    }

    const trimmedQuery = recipientQuery.trim();
    const payload: Parameters<typeof api.createTransfer>[0] = {
      rail,
      asset,
      amount: amount.trim(),
      ...(projectSlug.trim() ? { projectSlug: projectSlug.trim() } : {}),
      ...(memo.trim() ? { memo: memo.trim() } : {}),
    };

    if (selectedRecipient) {
      payload.recipientUserId = selectedRecipient.userId;
      if (rail === "EVM_USDC_P2P" && selectedRecipient.walletAddress) {
        payload.recipientAddress = selectedRecipient.walletAddress;
      } else if (selectedRecipient.tonWalletAddress) {
        payload.recipientAddress = selectedRecipient.tonWalletAddress;
      } else if (selectedRecipient.telegramUsername) {
        payload.recipientTelegramUsername = selectedRecipient.telegramUsername;
      }
    } else if (isValidTonAddress(trimmedQuery) || /^0x[a-fA-F0-9]{40}$/.test(trimmedQuery)) {
      payload.recipientAddress = trimmedQuery;
    } else if (trimmedQuery.length >= 3) {
      payload.recipientTelegramUsername = trimmedQuery.replace(/^@+/, "");
    } else {
      setError("Select a recipient or enter a valid @telegram handle, TON, or EVM address.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.createTransfer(payload);
      setActivePending(res);
      setFeedback(
        `Transfer order created (${res.transfer.amount} ${res.transfer.asset} via ${res.transfer.rail}). Complete payment below.`,
      );
      await loadTransfers();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create transfer");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSendWithTonConnect(pending: CreateCryptoTransferResponse) {
    if (!pending.tonConnectTx) return;
    setConfirmingId(pending.transfer.id);
    setError(null);
    setFeedback(null);
    try {
      const { boc } = await sendTonTransaction(pending.tonConnectTx);
      const confirmed = await api.confirmTransfer(pending.transfer.id, { boc });
      setActivePending(null);
      setFeedback(
        `Confirmed ${confirmed.transfer.amount} ${confirmed.transfer.asset} transfer via TON Connect!`,
      );
      await Promise.all([loadTransfers(), refreshNotifications()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "TON Connect transfer failed");
    } finally {
      setConfirmingId(null);
    }
  }

  async function handleSendEvmUsdc(pending: CreateCryptoTransferResponse) {
    setConfirmingId(pending.transfer.id);
    setError(null);
    setFeedback(null);
    try {
      if (!evmAddress || !publicClient) {
        throw new Error("Connect your EVM wallet in Account settings to send USDC.");
      }
      if (!pending.transfer.recipientAddress) {
        throw new Error("Recipient has no linked EVM wallet address.");
      }
      const units = parseUsdcToBaseUnits(pending.transfer.amount);
      const txHash = await writeContractAsync({
        address: contracts.mockUsdc,
        abi: mockUsdcAbi,
        functionName: "transfer",
        args: [pending.transfer.recipientAddress as `0x${string}`, units],
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      const confirmed = await api.confirmTransfer(pending.transfer.id, { txHash });
      refreshChainBalances();
      setActivePending(null);
      setFeedback(
        `Confirmed ${confirmed.transfer.amount} USDC transfer (${shortenAddress(txHash)}).`,
      );
      await Promise.all([loadTransfers(), refreshNotifications()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "EVM USDC transfer failed");
    } finally {
      setConfirmingId(null);
    }
  }

  async function handleConfirmDemo(transferId: string) {
    setConfirmingId(transferId);
    setError(null);
    setFeedback(null);
    try {
      const confirmed = await api.confirmTransfer(transferId, { demoConfirm: true });
      if (activePending?.transfer.id === transferId) {
        setActivePending(null);
      }
      setFeedback(
        `Confirmed ${confirmed.transfer.amount} ${confirmed.transfer.asset} transfer (${shortenAddress(confirmed.transfer.txHash ?? "demo")}).`,
      );
      await Promise.all([loadTransfers(), refreshNotifications()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to confirm demo transfer");
    } finally {
      setConfirmingId(null);
    }
  }

  async function handleConfirmTxHash(transferId: string) {
    const txHash = manualTxInput.trim();
    if (!txHash) return;
    setConfirmingId(transferId);
    setError(null);
    setFeedback(null);
    try {
      const confirmed = await api.confirmTransfer(transferId, { txHash });
      if (activePending?.transfer.id === transferId) {
        setActivePending(null);
      }
      setManualTxInput("");
      setFeedback(
        `Confirmed ${confirmed.transfer.amount} ${confirmed.transfer.asset} (${shortenAddress(confirmed.transfer.txHash ?? txHash)}).`,
      );
      await Promise.all([loadTransfers(), refreshNotifications()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to confirm transfer");
    } finally {
      setConfirmingId(null);
    }
  }

  function handleHistoryTabKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const order: Array<"all" | "sent" | "received"> = ["all", "sent", "received"];
    const idx = order.indexOf(direction);
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % order.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + order.length) % order.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = order.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      const nextDir = order[nextIdx]!;
      playKeyClick();
      setDirection(nextDir);
      historyTabRefs.current[nextDir]?.focus();
    }
  }

  const compatibleAssets = useMemo(() => RAIL_COMPATIBLE_ASSETS[rail], [rail]);

  const confirmedCount = useMemo(
    () => transfers.filter((t) => t.status === "CONFIRMED").length,
    [transfers],
  );

  return (
    <div className="space-y-6">
      {/* Header Module (Strictly 1 H1) */}
      <section className="hw-plate flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
        <div className="min-w-0 space-y-1">
          <div className="font-mono text-[11px] font-bold uppercase tracking-[0.14em] text-[#a33000]">
            TON · TRIBUTE · P2P
          </div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight text-[#181a1d] sm:text-3xl">
            <Send className="h-6 w-6 shrink-0 text-[#a33000]" aria-hidden="true" />
            <span>{dict.wallet.title}</span>
          </h1>
          <p className="max-w-xl text-sm text-[#45494f]">
            TON, USDT, USDC · <code className="font-mono font-bold">@wallet</code> ·{" "}
            <code className="font-mono font-bold">@tribute</code>
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap gap-2">
          <a
            href="https://t.me/wallet?attach=wallet"
            target="_blank"
            rel="noreferrer"
            onClick={playKeyClick}
            className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
          >
            @wallet <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
          <a
            href="https://t.me/tribute/app"
            target="_blank"
            rel="noreferrer"
            onClick={playKeyClick}
            className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
          >
            Tribute <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
          <button
            type="button"
            onClick={() => {
              playKeyClick();
              void loadTransfers();
            }}
            className="hw-btn-dark inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
            {dict.common.refresh}
          </button>
        </div>
      </section>

      {error || tgError ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] px-4 py-3 text-sm font-medium text-[#841426]"
        >
          {error || tgError}
        </div>
      ) : null}

      {feedback ? (
        <div
          role="status"
          aria-live="polite"
          className="hw-lcd px-4 py-3 text-sm font-semibold text-[#112418]"
        >
          {feedback}
        </div>
      ) : null}

      {/* Top Deck: @WALLET (5 cols) + SEND (7 cols) */}
      <div className="grid gap-6 lg:grid-cols-12">
        <div className="min-w-0 lg:col-span-5">
          <HardwarePanel
            rivets
            header="@WALLET"
            rightSlot={
              <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase text-[#181a1d]">
                <span
                  className={cn(
                    "h-2 w-2 rounded-full",
                    tgConnected
                      ? "bg-[#0b6b49] shadow-[0_0_6px_#0f8a5f]"
                      : "bg-[#eab800] shadow-[0_0_6px_#ffd400]",
                  )}
                  aria-hidden="true"
                />
                {tgConnected ? dict.wallet.linked : dict.wallet.standby}
              </span>
            }
            className="flex h-full flex-col justify-between gap-4"
          >
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
                <LcdReadout
                  label="TELEGRAM"
                  value={telegramUsername ? `@${telegramUsername}` : dict.account.notLinked}
                  sublabel={tgConnected ? dict.wallet.ready : dict.wallet.guest}
                  ledColor={tgConnected ? "green" : "yellow"}
                />
                <div className="hw-lcd px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] font-bold uppercase tracking-[0.12em] text-[#1f422c]">
                      TON
                    </span>
                    {tonAddress ? (
                      <button
                        type="button"
                        onClick={() => void copyValue("ton", tonAddress)}
                        className="inline-flex items-center gap-1 font-mono text-[10px] font-bold uppercase text-[#114429] hover:underline"
                      >
                        {copiedKey === "ton" ? (
                          <Check className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3 w-3" aria-hidden="true" />
                        )}
                        {copiedKey === "ton" ? dict.common.copied : dict.common.copy}
                      </button>
                    ) : null}
                  </div>
                  <div className="mt-1 truncate font-mono text-base font-bold text-[#112418]">
                    {tonAddress ? shortenTonAddress(tonAddress, 8) : "EQ—"}
                  </div>
                </div>
              </div>

              {/* Primary TON Connect buttons */}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={tgBusy}
                  onClick={() => {
                    playKeyClick();
                    void connectTonWallet();
                  }}
                  className="hw-btn-orange inline-flex min-h-10 flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                >
                  <Wallet className="h-4 w-4" aria-hidden="true" />
                  {dict.wallet.connect}
                </button>
                {isTelegramMiniApp ? (
                  <button
                    type="button"
                    disabled={tgBusy}
                    onClick={() => {
                      playKeyClick();
                      void connectTelegramWebApp();
                    }}
                    className="hw-btn-dark inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase"
                  >
                    Sync
                  </button>
                ) : null}
                {tgConnected ? (
                  <button
                    type="button"
                    disabled={tgBusy}
                    onClick={() => {
                      playKeyClick();
                      void disconnectTonWallet();
                    }}
                    className="hw-btn-pill inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-2 font-mono text-xs font-bold uppercase text-[#841426]"
                  >
                    <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.wallet.unlink}
                  </button>
                ) : null}
              </div>

              {/* Demo @wallet Switcher (only when telegramWalletDemoEnabled) */}
              {features.telegramWalletDemoEnabled ? (
                <div className="hw-well space-y-3 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#181a1d]">
                      Demo Sandbox
                    </span>
                    <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-[#5c3d00]">
                      TESTNET
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {DEMO_HANDLES.map((item) => {
                      const active = telegramUsername?.toLowerCase() === item.handle.toLowerCase();
                      return (
                        <button
                          key={item.handle}
                          type="button"
                          disabled={tgBusy}
                          onClick={() => {
                            playKeyClick();
                            void handleDemoConnect(item.handle);
                          }}
                          className={cn(
                            "truncate rounded-lg border px-2.5 py-1.5 text-left font-mono text-[11px] font-bold transition",
                            active
                              ? "border-[#c93b00] bg-[#fff3ec] text-[#8c2b00]"
                              : "border-[#bdbdb4] bg-[#f7f7f4] text-[#181a1d] hover:border-[#181a1d]",
                          )}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex gap-2">
                    <label htmlFor="demo-tg-handle" className="visually-hidden">
                      Custom Telegram Demo Handle
                    </label>
                    <input
                      id="demo-tg-handle"
                      type="text"
                      value={demoHandleInput}
                      onChange={(e) => setDemoHandleInput(e.target.value)}
                      placeholder="@handle"
                      className="hw-input min-h-9 min-w-0 flex-1 px-2.5 font-mono text-xs"
                    />
                    <button
                      type="button"
                      disabled={tgBusy || !demoHandleInput.trim()}
                      onClick={() => {
                        playKeyClick();
                        void handleDemoConnect(demoHandleInput);
                      }}
                      className="hw-btn-yellow min-h-9 shrink-0 rounded-lg px-3 font-mono text-[11px] font-bold uppercase"
                    >
                      Demo
                    </button>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="border-t border-[#c9c9c0] pt-3 font-mono text-[11px] text-[#45494f]">
              <div className="flex items-center justify-between gap-2">
                <span>TRIBUTE</span>
                <span className="font-bold text-[#181a1d]">
                  {features.tributeConfigured ? "LIVE" : "SANDBOX"}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span>CONFIRMED</span>
                <span className="font-bold text-[#0b6b49]">{confirmedCount}</span>
              </div>
            </div>
          </HardwarePanel>
        </div>

        {/* Right: SEND */}
        <div className="min-w-0 lg:col-span-7">
          <HardwarePanel
            rivets
            header={dict.wallet.send.toUpperCase()}
            rightSlot={
              <span className="font-mono text-[10px] font-bold uppercase text-[#0b6b49]">P2P</span>
            }
            className="space-y-4"
          >
            <form onSubmit={handleCreateTransfer} className="space-y-4">
              {/* Recipient Search & Quick-Pick */}
              <div>
                <label
                  htmlFor="wallet-recipient-search"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]"
                >
                  {dict.wallet.recipient}
                </label>
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#4e5258]"
                    aria-hidden="true"
                  />
                  <input
                    id="wallet-recipient-search"
                    type="text"
                    value={recipientQuery}
                    onChange={(e) => {
                      setRecipientQuery(e.target.value);
                      if (selectedRecipient) setSelectedRecipient(null);
                    }}
                    placeholder="@handle, EQ..., or 0x..."
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="hw-input min-h-10 w-full pl-9 pr-3 text-sm"
                  />
                </div>

                {selectedRecipient ? (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#78a68a] bg-[#d4e8da] px-3 py-2 text-xs text-[#114429]">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-bold">{selectedRecipient.displayName}</span>
                      {selectedRecipient.telegramUsername ? (
                        <span className="font-mono font-bold">
                          @{selectedRecipient.telegramUsername}
                        </span>
                      ) : null}
                      {selectedRecipient.hasTonWallet ? (
                        <span className="rounded border border-[#78a68a] bg-[#e7f3eb] px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase">
                          TON
                        </span>
                      ) : null}
                      {selectedRecipient.hasEvmWallet ? (
                        <span className="rounded border border-[#7cb0c4] bg-[#d7edf5] px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-[#094359]">
                          EVM
                        </span>
                      ) : null}
                      {selectedRecipient.hasTelegram ? (
                        <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase text-[#5c3d00]">
                          @TG
                        </span>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedRecipient(null);
                        setRecipientQuery("");
                      }}
                      className="font-mono text-[10px] font-bold uppercase underline"
                    >
                      {dict.common.cancel}
                    </button>
                  </div>
                ) : recipientResults.length > 0 ? (
                  <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Matching recipients">
                    {recipientResults.slice(0, 6).map((r) => (
                      <button
                        key={r.userId}
                        type="button"
                        onClick={() => {
                          playKeyClick();
                          setSelectedRecipient(r);
                          setRecipientQuery(
                            r.telegramUsername
                              ? `@${r.telegramUsername}`
                              : r.githubLogin || r.displayName,
                          );
                        }}
                        className="hw-btn-pill inline-flex min-h-7 max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold"
                      >
                        <span className="truncate">{r.displayName}</span>
                        {r.telegramUsername ? (
                          <span className="font-mono text-[10px] font-bold text-[#a33000]">
                            @{r.telegramUsername}
                          </span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                ) : searchingRecipients ? (
                  <p className="mt-1.5 font-mono text-[11px] text-[#4e5258]">
                    {dict.common.loading}
                  </p>
                ) : null}
              </div>

              {/* Rail Selector */}
              <fieldset className="space-y-2">
                <legend className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]">
                  {dict.wallet.rail}
                </legend>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {RAIL_OPTIONS.map((opt) => {
                    const selected = rail === opt.rail;
                    const supported = isRailSupportedForRecipient(opt.rail, selectedRecipient);
                    return (
                      <button
                        key={opt.rail}
                        type="button"
                        disabled={!supported}
                        onClick={() => {
                          playKeyClick();
                          setRail(opt.rail);
                        }}
                        className={cn(
                          "rounded-xl border p-2.5 text-left transition",
                          !supported
                            ? "cursor-not-allowed border-[#c9c9c0] bg-[#ecece6] opacity-55"
                            : selected
                              ? "border-[#c93b00] bg-[#fff3ec] shadow-[inset_0_1px_0_rgba(255,255,255,0.8)]"
                              : "border-[#bdbdb4] bg-[#f7f7f4] hover:border-[#181a1d]",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-bold text-[#181a1d]">{opt.label}</span>
                          <span className="rounded bg-[#25282c] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#ffd400]">
                            {supported ? opt.badge : "N/A"}
                          </span>
                        </div>
                        <p className="mt-1 text-[11px] text-[#45494f]">{opt.description}</p>
                      </button>
                    );
                  })}
                </div>
              </fieldset>

              {/* Asset + Amount + Optional Project Tip */}
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label
                    htmlFor="transfer-asset"
                    className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]"
                  >
                    {dict.wallet.asset}
                  </label>
                  <select
                    id="transfer-asset"
                    value={asset}
                    onChange={(e) => setAsset(e.target.value as TransferAsset)}
                    className="hw-input min-h-10 w-full px-3 font-mono text-sm font-bold"
                  >
                    {compatibleAssets.map((a) => (
                      <option key={a} value={a}>
                        {a}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="transfer-amount"
                    className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]"
                  >
                    {dict.wallet.amount} ({asset})
                  </label>
                  <input
                    id="transfer-amount"
                    type="text"
                    inputMode="decimal"
                    required
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="5.0"
                    className="hw-input min-h-10 w-full px-3 font-mono text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="transfer-project"
                    className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]"
                  >
                    {dict.wallet.colProjectMemo}
                  </label>
                  <select
                    id="transfer-project"
                    value={projectSlug}
                    onChange={(e) => setProjectSlug(e.target.value)}
                    className="hw-input min-h-10 w-full px-3 text-sm"
                  >
                    <option value="">P2P</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.slug}>
                        {p.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label
                  htmlFor="transfer-memo"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]"
                >
                  {dict.wallet.note}
                </label>
                <input
                  id="transfer-memo"
                  type="text"
                  maxLength={240}
                  value={memo}
                  onChange={(e) => setMemo(e.target.value)}
                  placeholder="Optional message…"
                  className="hw-input min-h-10 w-full px-3 text-sm"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                {!user ? (
                  <p className="text-xs text-[#45494f]">
                    <button
                      type="button"
                      onClick={openAuthModal}
                      className="font-bold text-[#a33000] underline"
                    >
                      {dict.nav.signIn}
                    </button>
                  </p>
                ) : (
                  <span className="font-mono text-[11px] text-[#45494f]">
                    From{" "}
                    <strong className="text-[#181a1d]">
                      {telegramUsername ? `@${telegramUsername}` : user.displayName}
                    </strong>
                  </span>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="hw-btn-orange inline-flex min-h-11 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
                >
                  <Send className="h-4 w-4" aria-hidden="true" />
                  {submitting ? dict.common.loading : dict.wallet.send}
                </button>
              </div>
            </form>

            {/* Pending Transfer Execution Card */}
            {activePending ? (
              <div className="hw-well space-y-3 border-[#c93b00] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-mono text-xs font-bold uppercase text-[#181a1d]">
                    Pending · {activePending.transfer.amount} {activePending.transfer.asset}
                  </div>
                  <span className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#5c3d00]">
                    {activePending.transfer.status}
                  </span>
                </div>

                <div className="flex flex-wrap gap-2">
                  {activePending.payLink || activePending.telegramDeepLink ? (
                    <button
                      type="button"
                      onClick={() =>
                        openTelegramDeepLink(
                          activePending.payLink || activePending.telegramDeepLink!,
                        )
                      }
                      className="hw-btn-dark inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      {activePending.transfer.rail === "TELEGRAM_TRIBUTE" ? "Tribute" : "@wallet"}
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  ) : null}

                  {activePending.tonConnectTx && tonConnectActive ? (
                    <button
                      type="button"
                      disabled={confirmingId === activePending.transfer.id}
                      onClick={() => void handleSendWithTonConnect(activePending)}
                      className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      TON Connect
                    </button>
                  ) : activePending.tonConnectTx && !tonConnectActive ? (
                    <button
                      type="button"
                      disabled={tgBusy}
                      onClick={() => {
                        playKeyClick();
                        void connectTonWallet();
                      }}
                      className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
                      {dict.wallet.connect} TON
                    </button>
                  ) : null}

                  {activePending.transfer.rail === "EVM_USDC_P2P" ? (
                    <button
                      type="button"
                      disabled={confirmingId === activePending.transfer.id}
                      onClick={() => void handleSendEvmUsdc(activePending)}
                      className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      Send USDC
                    </button>
                  ) : null}

                  {features.telegramWalletDemoEnabled ? (
                    <button
                      type="button"
                      disabled={confirmingId === activePending.transfer.id}
                      onClick={() => void handleConfirmDemo(activePending.transfer.id)}
                      className="hw-btn-yellow inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      {confirmingId === activePending.transfer.id
                        ? dict.common.loading
                        : dict.wallet.confirm}
                    </button>
                  ) : null}

                  <button
                    type="button"
                    onClick={() => {
                      playKeyClick();
                      void loadTransfers();
                    }}
                    className="hw-btn-pill inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    {dict.common.refresh}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 border-t border-[#c9c9c0] pt-2.5">
                  <input
                    type="text"
                    value={manualTxInput}
                    onChange={(e) => setManualTxInput(e.target.value)}
                    placeholder="Tx hash"
                    aria-label="Tx hash"
                    className="hw-input min-h-9 min-w-0 flex-1 px-3 font-mono text-xs"
                  />
                  <button
                    type="button"
                    disabled={confirmingId === activePending.transfer.id || !manualTxInput.trim()}
                    onClick={() => void handleConfirmTxHash(activePending.transfer.id)}
                    className="hw-btn-dark inline-flex min-h-9 shrink-0 items-center rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                  >
                    {dict.wallet.confirm}
                  </button>
                </div>
              </div>
            ) : null}
          </HardwarePanel>
        </div>
      </div>

      {/* Bottom Hardware Panel: HISTORY */}
      <HardwarePanel
        rivets
        header={dict.wallet.history.toUpperCase()}
        rightSlot={
          <div
            className="flex items-center gap-1"
            role="tablist"
            aria-label={dict.wallet.history}
            onKeyDown={handleHistoryTabKeyDown}
          >
            {(["all", "sent", "received"] as const).map((dir) => (
              <button
                key={dir}
                ref={(el) => {
                  historyTabRefs.current[dir] = el;
                }}
                id={`${historyTabBaseId}-tab-${dir}`}
                type="button"
                role="tab"
                aria-selected={direction === dir}
                aria-controls={`${historyTabBaseId}-panel`}
                tabIndex={direction === dir ? 0 : -1}
                data-active={direction === dir ? "true" : undefined}
                onClick={() => {
                  playKeyClick();
                  setDirection(dir);
                }}
                className="hw-btn-pill min-h-7 rounded-full px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
              >
                {dict.wallet[dir]}
              </button>
            ))}
          </div>
        }
      >
        <div
          id={`${historyTabBaseId}-panel`}
          role="tabpanel"
          aria-labelledby={`${historyTabBaseId}-tab-${direction}`}
        >
          {!user ? (
            <div className="hw-well flex flex-wrap items-center justify-between gap-3 p-5">
              <div className="space-y-1">
                <p className="text-sm font-bold text-[#181a1d]">{dict.wallet.signInHistory}</p>
              </div>
              <button
                type="button"
                onClick={openAuthModal}
                className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
              >
                {dict.nav.signIn}
              </button>
            </div>
          ) : loadingTransfers ? (
            <div className="h-32 animate-pulse rounded-lg bg-[#dcdcd5]" />
          ) : transfers.length === 0 ? (
            <div className="hw-well p-6 text-center text-sm text-[#45494f]">
              {dict.wallet.emptyHistory}
            </div>
          ) : (
            <div
              className="table-wrapper"
              role="region"
              aria-label={dict.wallet.history}
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr className="text-left font-mono text-[11px] font-bold uppercase tracking-wider text-[#2d3138]">
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colStatus}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colRailAsset}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colAmount}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colCounterparty}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colProjectMemo}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colTxAction}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#d4d4cc] text-xs">
                  {transfers.map((tx) => {
                    const statusMeta = getTransferStatusStyle(tx.status);
                    const isOutgoing = tx.senderId === user.id;
                    const counterparty = isOutgoing ? tx.recipient : tx.sender;
                    const counterpartyLabel = counterparty?.telegramUsername
                      ? `@${counterparty.telegramUsername}`
                      : counterparty?.displayName ||
                        (tx.recipientTelegramUsername
                          ? `@${tx.recipientTelegramUsername}`
                          : null) ||
                        (isOutgoing
                          ? shortenTonAddress(tx.recipientAddress)
                          : shortenTonAddress(tx.senderAddress));

                    return (
                      <tr key={tx.id}>
                        <th scope="row" className="px-4 py-3 text-left font-normal">
                          <span
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                              statusMeta.pill,
                            )}
                          >
                            <span
                              className={cn("h-1.5 w-1.5 rounded-full", statusMeta.led)}
                              aria-hidden="true"
                            />
                            {statusMeta.label}
                          </span>
                          <div className="mt-1 font-mono text-[10px] text-[#4e5258]">
                            {formatRelativeDate(tx.createdAt, locale)}
                          </div>
                        </th>
                        <td className="px-4 py-3 font-mono">
                          <div className="font-bold text-[#181a1d]">{tx.asset}</div>
                          <div className="text-[10px] text-[#4e5258]">{tx.rail}</div>
                        </td>
                        <td className="px-4 py-3 font-mono font-bold">
                          <span className={isOutgoing ? "text-[#a33000]" : "text-[#0b6b49]"}>
                            {isOutgoing ? "−" : "+"}
                            {tx.amount} {tx.asset}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-semibold text-[#181a1d]">
                            {isOutgoing ? "To " : "From "}
                            {counterpartyLabel}
                          </div>
                          {tx.recipientAddress ? (
                            <div className="font-mono text-[10px] text-[#4e5258]">
                              {shortenTonAddress(tx.recipientAddress, 5)}
                            </div>
                          ) : null}
                        </td>
                        <td className="px-4 py-3">
                          {tx.projectSlug ? (
                            <Link
                              href={`/projects/${encodeURIComponent(tx.projectSlug)}`}
                              className="inline-flex items-center gap-1 rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 font-mono text-[10px] font-bold text-[#094359] hover:underline"
                            >
                              <ArrowRightLeft className="h-3 w-3" aria-hidden="true" />
                              {tx.projectTitle || tx.projectSlug}
                            </Link>
                          ) : null}
                          {tx.memo ? (
                            <div className="mt-1 max-w-xs truncate text-[#45494f]">{tx.memo}</div>
                          ) : !tx.projectSlug ? (
                            <span className="text-[#4e5258]">—</span>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 font-mono">
                          {tx.txHash ? (
                            <span className="inline-flex items-center gap-1 text-[#114429]">
                              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                              {shortenAddress(tx.txHash, 5)}
                            </span>
                          ) : tx.status === "PENDING" &&
                            isOutgoing &&
                            features.telegramWalletDemoEnabled ? (
                            <button
                              type="button"
                              disabled={confirmingId === tx.id}
                              onClick={() => void handleConfirmDemo(tx.id)}
                              className="hw-btn-yellow rounded-md px-2.5 py-1 text-[10px] font-bold uppercase"
                            >
                              {confirmingId === tx.id ? dict.common.loading : dict.wallet.confirm}
                            </button>
                          ) : (
                            <span className="text-[#4e5258]">{dict.wallet.awaitingTx}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </HardwarePanel>
    </div>
  );
}

export default function WalletPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4">
          <div className="hw-plate h-36 animate-pulse" />
          <div className="hw-plate h-80 animate-pulse" />
        </div>
      }
    >
      <WalletPageInner />
    </Suspense>
  );
}
