"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ArrowDownToLine, Coins, CreditCard, RefreshCw, Send, Trophy, Wallet } from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { bountyEscrowAbi, revenueSplitDagAbi } from "@forkplay/shared";
import {
  api,
  type CustodialObligationItem,
  type PayoutHistoryEntry,
  type PayoutHistorySummary,
  type UserSubscriptionItem,
} from "@/lib/api";
import { cn, formatRelativeDate, formatUsdc, shortenAddress } from "@/lib/utils";
import { CreatorAnalyticsSection } from "@/components/CreatorAnalyticsSection";
import { DialogModal } from "@/components/DialogModal";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function PayoutsDashboardPage() {
  const { locale, dict } = useT();
  const {
    user,
    contracts,
    claimableBaseUnits,
    claimableUsdc,
    bountyClaimableBaseUnits,
    bountyClaimableUsdc,
    usdcBalanceFormatted,
    openAuthModal,
    refreshChainBalances,
  } = useAuth();
  const { address: connectedWallet } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  useEffect(() => {
    document.title = `${dict.payouts.title} — ForkPlay`;
  }, [dict.payouts.title]);

  function formatPaymentRailLabel(rail: string): string {
    switch (rail) {
      case "USDC_ONCHAIN":
        return dict.modals.usdc;
      case "FIAT_ADAPTER":
        return dict.modals.card;
      case "TELEGRAM_TRIBUTE":
        return dict.modals.tribute;
      default:
        return rail;
    }
  }

  const [history, setHistory] = useState<PayoutHistoryEntry[]>([]);
  const [custodialObligations, setCustodialObligations] = useState<CustodialObligationItem[]>([]);
  const [payoutSummary, setPayoutSummary] = useState<PayoutHistorySummary | null>(null);
  const [obligationScope, setObligationScope] = useState<"mine" | "all">("mine");
  const [subscriptions, setSubscriptions] = useState<UserSubscriptionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawingBounty, setWithdrawingBounty] = useState(false);
  const [settlingObligation, setSettlingObligation] = useState<CustodialObligationItem | null>(
    null,
  );
  const [settleTxHash, setSettleTxHash] = useState("");
  const [settleNote, setSettleNote] = useState("");
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleError, setSettleError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadDashboard = useCallback(async () => {
    const targetWallet = connectedWallet || user?.walletAddress || undefined;
    // Skip authenticated fetches when logged out & no wallet connected (prevents 401 console errors)
    if (!user && !targetWallet) {
      setHistory([]);
      setCustodialObligations([]);
      setPayoutSummary(null);
      setSubscriptions([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const [histDetail, subs] = await Promise.all([
        user || targetWallet
          ? api
              .payoutHistoryDetail({
                ...(targetWallet && obligationScope !== "all" ? { wallet: targetWallet } : {}),
                ...(user?.isModerator && obligationScope === "all" ? { scope: "all" } : {}),
              })
              .catch(() => ({
                walletAddress: targetWallet ?? null,
                entries: [] as PayoutHistoryEntry[],
                custodialObligations: [] as CustodialObligationItem[],
                summary: {
                  totalLedgerUsdc: "0.000000",
                  totalOnChainWithdrawnUsdc: "0.000000",
                },
              }))
          : Promise.resolve(null),
        user
          ? api.mySubscriptions().catch(() => [] as UserSubscriptionItem[])
          : Promise.resolve([] as UserSubscriptionItem[]),
      ]);
      setHistory(histDetail?.entries ?? []);
      setCustodialObligations(histDetail?.custodialObligations ?? []);
      setPayoutSummary(histDetail?.summary ?? null);
      setSubscriptions(subs);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load payout dashboard");
    } finally {
      setLoading(false);
    }
  }, [connectedWallet, user, obligationScope]);

  useEffect(() => {
    void loadDashboard();
  }, [loadDashboard]);

  async function handleWithdrawUsdc() {
    setWithdrawing(true);
    setError(null);
    setFeedback(null);
    try {
      if (!connectedWallet || !publicClient) {
        throw new Error(
          "Connect your Web3 wallet in Account settings to withdraw royalties on-chain.",
        );
      }
      if (claimableBaseUnits <= 0n) {
        throw new Error("No claimable royalty balance available.");
      }

      const hash = await writeContractAsync({
        address: contracts.revenueSplitDag,
        abi: revenueSplitDagAbi,
        functionName: "withdraw",
        args: [contracts.mockUsdc],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      setFeedback(`Withdrew ${formatUsdc(claimableUsdc)} USDC (${shortenAddress(hash)}).`);
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Withdraw failed");
    } finally {
      setWithdrawing(false);
    }
  }

  async function handleWithdrawBounty() {
    setWithdrawingBounty(true);
    setError(null);
    setFeedback(null);
    try {
      if (!connectedWallet || !publicClient) {
        throw new Error("Connect your Web3 wallet in Account settings to withdraw bounty payouts.");
      }
      if (bountyClaimableBaseUnits <= 0n) {
        throw new Error("No claimable bounty payout available.");
      }

      const hash = await writeContractAsync({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "withdraw",
        args: [],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      setFeedback(
        `Withdrew ${formatUsdc(bountyClaimableUsdc)} bounty payout (${shortenAddress(hash)}).`,
      );
      await loadDashboard();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Bounty withdraw failed");
    } finally {
      setWithdrawingBounty(false);
    }
  }

  async function handleSettleObligation(e: React.FormEvent) {
    e.preventDefault();
    if (!settlingObligation) return;
    setSettleBusy(true);
    setSettleError(null);
    setFeedback(null);
    try {
      await api.settleCustodialObligation(settlingObligation.id, {
        ...(settleTxHash.trim() ? { txHash: settleTxHash.trim() } : {}),
        ...(settleNote.trim() ? { note: settleNote.trim() } : {}),
      });
      setSettlingObligation(null);
      setSettleTxHash("");
      setSettleNote("");
      setFeedback(
        `${dict.payouts.settled}: ${settlingObligation.amount} ${settlingObligation.asset}.`,
      );
      await loadDashboard();
    } catch (err) {
      setSettleError(err instanceof Error ? err.message : "Settlement failed");
    } finally {
      setSettleBusy(false);
    }
  }

  const activeAddress = connectedWallet || user?.walletAddress;

  return (
    <div className="space-y-6">
      <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-5">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
            <Coins className="h-6 w-6 text-[#a33000]" aria-hidden="true" />
            <span>{dict.payouts.title}</span>
          </h1>
          <p className="mt-1 text-sm text-[#45494f]">{dict.payouts.subtitle}</p>
        </div>

        <div className="flex flex-wrap gap-2">
          <Link
            href="/wallet"
            className="hw-btn-yellow inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            {dict.wallet.title}
          </Link>
          <button
            type="button"
            onClick={() => {
              refreshChainBalances();
              void loadDashboard();
            }}
            className="hw-btn-pill inline-flex min-h-10 items-center gap-2 rounded-lg px-3.5 py-2 font-mono text-xs font-bold uppercase"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {dict.common.refresh}
          </button>
        </div>
      </div>

      {!user && !connectedWallet ? (
        <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-6">
          <div className="space-y-1">
            <h2 className="text-base font-bold text-[#181a1d]">{dict.payouts.signInPrompt}</h2>
            <p className="text-sm text-[#45494f]">{dict.payouts.signInHint}</p>
          </div>
          <button
            type="button"
            onClick={openAuthModal}
            className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-5 py-2 font-mono text-xs font-bold uppercase"
          >
            <Wallet className="h-4 w-4" aria-hidden="true" />
            {dict.nav.signIn}
          </button>
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] px-4 py-3 text-sm font-medium text-[#841426]"
        >
          {error}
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

      {/* On-chain Pull-Withdraw Hardware Modules */}
      <section className="grid gap-4 md:grid-cols-3">
        <div className="hw-plate p-5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="hw-lcd min-w-0 flex-1 px-4 py-3">
              <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#1f422c]">
                {dict.payouts.claimable}
              </div>
              <div className="mt-1 font-mono text-3xl font-bold text-[#112418]">
                {formatUsdc(claimableUsdc, 2, locale)}
              </div>
              <div className="mt-1 font-mono text-xs text-[#1f422c]">
                {dict.wallet.title}:{" "}
                {activeAddress ? shortenAddress(activeAddress, 6) : dict.payouts.signInPrompt}
              </div>
            </div>

            {!connectedWallet ? (
              <button
                type="button"
                onClick={openAuthModal}
                className="hw-btn-orange inline-flex min-h-12 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
              >
                <Wallet className="h-4 w-4" aria-hidden="true" />
                {dict.common.connect}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleWithdrawUsdc()}
                disabled={withdrawing || claimableBaseUnits <= 0n}
                className="hw-btn-orange inline-flex min-h-12 items-center gap-2 rounded-lg px-5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider"
              >
                <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
                {withdrawing ? dict.common.loading : dict.payouts.withdraw}
              </button>
            )}
          </div>
        </div>

        <div className="hw-plate flex flex-col justify-between p-5">
          <div>
            <div className="flex items-center gap-2 font-mono text-[11px] font-bold uppercase tracking-wider text-[#45494f]">
              <Wallet className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
              {dict.payouts.balance}
            </div>
            <div className="mt-2 font-mono text-2xl font-bold text-[#181a1d]">
              {formatUsdc(usdcBalanceFormatted, 2, locale)}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#4e5258]">
              DAG: {shortenAddress(contracts.revenueSplitDag)}
            </div>
          </div>

          {bountyClaimableBaseUnits > 0n ? (
            <div className="mt-4 border-t border-[#c9c9c0] pt-3">
              <div className="flex items-center justify-between font-mono text-xs">
                <span className="flex items-center gap-1 font-bold text-[#0b6b49]">
                  <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
                  {dict.payouts.bountyPayout}
                </span>
                <span className="font-bold text-[#181a1d]">
                  {formatUsdc(bountyClaimableUsdc, 2, locale)}
                </span>
              </div>
              <button
                type="button"
                disabled={withdrawingBounty}
                onClick={() => void handleWithdrawBounty()}
                className="hw-btn-orange mt-2 inline-flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-[11px] font-bold uppercase"
              >
                <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
                {withdrawingBounty ? dict.payouts.withdrawing : dict.payouts.withdrawBounty}
              </button>
            </div>
          ) : null}
        </div>
      </section>

      {/* Creator Analytics (Sankey Revenue + D1/D7/D30 Cohorts) */}
      {user || connectedWallet ? (
        <CreatorAnalyticsSection
          creatorHandleOrId={user?.id || connectedWallet || undefined}
          layout="full"
        />
      ) : null}

      {/* Active Subscriptions */}
      <section className="space-y-3">
        <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
          <CreditCard className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          {dict.payouts.subscriptions} ({subscriptions.length})
        </h2>
        {subscriptions.length === 0 ? (
          <div className="hw-plate p-6 text-sm text-[#45494f]">
            {user ? dict.payouts.noSubscriptionsSignedIn : dict.payouts.noSubscriptionsGuest}
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {subscriptions.map((sub) => (
              <div key={sub.id} className="hw-plate p-4 text-xs">
                <div className="flex items-center justify-between">
                  <Link
                    href={`/projects/${encodeURIComponent(sub.project?.slug || sub.projectId)}`}
                    className="font-bold text-[#181a1d] hover:text-[#b83600]"
                  >
                    {sub.project?.title || sub.projectId}
                  </Link>
                  <span className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 font-mono font-bold text-[#114429]">
                    {sub.status}
                  </span>
                </div>
                <div className="mt-1 text-[#45494f]">
                  {dict.payouts.tierLabel} {sub.tier?.name || sub.tierId} ·{" "}
                  <strong className="text-[#181a1d]">
                    {formatUsdc(sub.amountUsdc, 2, locale)}
                  </strong>
                </div>
                <div className="mt-2 font-mono text-[11px] text-[#45494f]">
                  {formatPaymentRailLabel(sub.paymentRail)} ·{" "}
                  {formatRelativeDate(sub.expiresAt, locale)}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Custodial Obligations (Telegram Tribute / Wallet Pay) */}
      {user ? (
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                {dict.payouts.custodialObligations} ({custodialObligations.length})
              </h2>
              <p className="text-xs text-[#45494f]">{dict.payouts.custodialSubtitle}</p>
            </div>
            {user.isModerator ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-active={obligationScope === "mine" ? "true" : undefined}
                  onClick={() => setObligationScope("mine")}
                  className={cn(
                    "hw-btn-pill min-h-8 rounded-full px-3 py-1 font-mono text-[10px] font-bold uppercase",
                    obligationScope === "mine" && "border-[#a33000] text-[#a33000]",
                  )}
                >
                  {dict.payouts.scopeMine}
                </button>
                <button
                  type="button"
                  data-active={obligationScope === "all" ? "true" : undefined}
                  onClick={() => setObligationScope("all")}
                  className={cn(
                    "hw-btn-pill min-h-8 rounded-full px-3 py-1 font-mono text-[10px] font-bold uppercase",
                    obligationScope === "all" && "border-[#a33000] text-[#a33000]",
                  )}
                >
                  {dict.payouts.scopeAll}
                </button>
              </div>
            ) : null}
          </div>

          {payoutSummary?.accruedCustodialByAsset || payoutSummary?.settledCustodialByAsset ? (
            <div className="flex flex-wrap gap-2">
              {Object.entries(payoutSummary.accruedCustodialByAsset ?? {}).map(([asset, amt]) => (
                <span
                  key={`accrued-${asset}`}
                  className="rounded border border-[#c9a32a] bg-[#fff1b8] px-2.5 py-1 font-mono text-[11px] font-bold text-[#5c3d00]"
                >
                  {dict.payouts.accrued}: {amt} {asset}
                </span>
              ))}
              {Object.entries(payoutSummary.settledCustodialByAsset ?? {}).map(([asset, amt]) => (
                <span
                  key={`settled-${asset}`}
                  className="rounded border border-[#78a68a] bg-[#d4e8da] px-2.5 py-1 font-mono text-[11px] font-bold text-[#114429]"
                >
                  {dict.payouts.settled}: {amt} {asset}
                </span>
              ))}
            </div>
          ) : null}

          {loading ? (
            <div className="hw-plate h-32 animate-pulse" />
          ) : custodialObligations.length === 0 ? (
            <div className="hw-plate p-6 text-sm text-[#45494f]">
              {dict.payouts.noCustodialObligations}
            </div>
          ) : (
            <div
              className="table-wrapper"
              role="region"
              aria-label={dict.payouts.custodialObligations}
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr className="text-left font-mono text-[11px] font-bold uppercase tracking-wider text-[#2d3138]">
                    <th scope="col" className="px-4 py-3">
                      {dict.payouts.colDate}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.payouts.colProjectType}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.payouts.colRail}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.payouts.colAmount}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.wallet.colStatus}
                    </th>
                    <th scope="col" className="px-4 py-3">
                      {dict.payouts.colSettledAt}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#d4d4cc] text-xs">
                  {custodialObligations.map((ob) => {
                    const isSettled = ob.status === "SETTLED";
                    return (
                      <tr key={ob.id}>
                        <th scope="row" className="px-4 py-3 text-left font-normal text-[#2d3138]">
                          {formatRelativeDate(ob.createdAt, locale)}
                        </th>
                        <td className="px-4 py-3">
                          {ob.projectSlug ? (
                            <Link
                              href={`/projects/${encodeURIComponent(ob.projectSlug)}`}
                              className="font-bold text-[#a33000] hover:underline"
                            >
                              {ob.projectTitle || ob.projectSlug}
                            </Link>
                          ) : (
                            <span className="font-mono text-[#45494f]">P2P</span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[#45494f]">
                          {formatPaymentRailLabel(ob.rail)}
                        </td>
                        <td className="px-4 py-3 font-mono font-bold text-[#181a1d]">
                          {ob.amount} {ob.asset}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={cn(
                              "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                              isSettled
                                ? "border-[#78a68a] bg-[#d4e8da] text-[#114429]"
                                : "border-[#c9a32a] bg-[#fff1b8] text-[#5c3d00]",
                            )}
                          >
                            {isSettled ? dict.payouts.settled : dict.payouts.accrued}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono">
                          {isSettled && ob.settledAt ? (
                            <span className="text-[#114429]">
                              {formatRelativeDate(ob.settledAt, locale)}
                            </span>
                          ) : user.isModerator ? (
                            <button
                              type="button"
                              onClick={() => {
                                setSettleError(null);
                                setSettleTxHash("");
                                setSettleNote("");
                                setSettlingObligation(ob);
                              }}
                              className="hw-btn-orange inline-flex min-h-7 items-center rounded px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
                            >
                              {dict.payouts.settle}
                            </button>
                          ) : (
                            <span className="text-[#4e5258]">{dict.payouts.notSettledYet}</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {/* Payout & Split Ledger History */}
      <section className="space-y-3">
        <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
          {dict.payouts.history}
        </h2>
        {loading ? (
          <div className="hw-plate h-40 animate-pulse" />
        ) : history.length === 0 ? (
          <div className="hw-plate p-6 text-sm text-[#45494f]">{dict.payouts.noHistory}</div>
        ) : (
          <div
            className="table-wrapper"
            role="region"
            aria-labelledby="payout-history-caption"
            tabIndex={0}
          >
            <table>
              <caption id="payout-history-caption" className="visually-hidden">
                {dict.payouts.history}
              </caption>
              <thead>
                <tr className="text-left font-mono text-[11px] font-bold uppercase tracking-wider text-[#2d3138]">
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colDate}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colProjectType}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colRole}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colRail}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colAmount}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {dict.payouts.colTxHash}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#d4d4cc] text-xs">
                {history.map((entry) => (
                  <tr key={entry.id}>
                    <th scope="row" className="px-4 py-3 text-left font-normal text-[#2d3138]">
                      {formatRelativeDate(entry.createdAt, locale)}
                    </th>
                    <td className="px-4 py-3">
                      {entry.projectSlug ? (
                        <Link
                          href={`/projects/${encodeURIComponent(entry.projectSlug)}`}
                          className="font-bold text-[#a33000] hover:underline"
                        >
                          {entry.projectTitle || entry.projectSlug}
                        </Link>
                      ) : (
                        <span className="font-mono text-[#181a1d]">{entry.paymentType}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 font-mono text-[#2d3138]">
                      {entry.role || entry.source}
                    </td>
                    <td className="px-4 py-3 font-mono text-[#45494f]">
                      {formatPaymentRailLabel(entry.paymentRail)}
                    </td>
                    <td className="px-4 py-3 font-mono font-bold text-[#0b6b49]">
                      {formatUsdc(entry.amountUsdc, 2, locale)}
                    </td>
                    <td className="px-4 py-3 font-mono text-[#45494f]">
                      {entry.txHash ? shortenAddress(entry.txHash, 6) : dict.payouts.offchainLedger}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <DialogModal
        open={Boolean(settlingObligation)}
        onClose={() => {
          setSettlingObligation(null);
          setSettleError(null);
        }}
        title={dict.payouts.settleModalTitle}
        subtitle={dict.payouts.settleModalSubtitle}
        error={settleError}
      >
        <form onSubmit={handleSettleObligation} className="space-y-3">
          <div>
            <label
              htmlFor="settle-tx-hash"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.payouts.txHashOptional}
            </label>
            <input
              id="settle-tx-hash"
              value={settleTxHash}
              onChange={(e) => setSettleTxHash(e.target.value)}
              placeholder="0x..."
              className="hw-input min-h-10 w-full px-3 font-mono text-xs"
            />
          </div>
          <div>
            <label
              htmlFor="settle-note"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.payouts.noteOptional}
            </label>
            <input
              id="settle-note"
              value={settleNote}
              onChange={(e) => setSettleNote(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={settleBusy}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            {settleBusy ? dict.payouts.settling : dict.payouts.settle}
          </button>
        </form>
      </DialogModal>
    </div>
  );
}
