"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Bot,
  CalendarClock,
  CheckCircle2,
  Clock,
  Coins,
  ExternalLink,
  GitMerge,
  GitPullRequest,
  RotateCcw,
  ShieldCheck,
  Trophy,
  XCircle,
} from "lucide-react";
import {
  useAccount,
  usePublicClient,
  useReadContract,
  useSignMessage,
  useWriteContract,
} from "wagmi";
import {
  ZERO_ADDRESS,
  bountyEscrowAbi,
  buildBountyPrSigningMessage,
  computeOnChainBountyId,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
} from "@forkplay/shared";
import { api, type BountyDetailResponse } from "@/lib/api";
import {
  cn,
  formatBps,
  formatCountdown,
  formatRelativeDate,
  formatUsdc,
  getBountyStatusMeta,
  getCiStatusMeta,
  shortenAddress,
  toSafeHref,
} from "@/lib/utils";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function BountyDetailPage() {
  const params = useParams<{ id: string }>();
  const bountyId = decodeURIComponent(params.id);
  const { locale, dict } = useT();

  const {
    user,
    contracts,
    features,
    bountyClaimableBaseUnits,
    bountyClaimableUsdc,
    openAuthModal,
    refreshChainBalances,
  } = useAuth();
  const { address: walletAddress } = useAccount();
  const publicClient = usePublicClient();
  const { signMessageAsync } = useSignMessage();
  const { writeContractAsync } = useWriteContract();

  const [detail, setDetail] = useState<BountyDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Contribute USDC state
  const [fundAmount, setFundAmount] = useState("25");
  const [fundBusy, setFundBusy] = useState(false);

  // Submit PR state
  const [prNumber, setPrNumber] = useState("");
  const [prUrl, setPrUrl] = useState("");
  const [prAuthorWallet, setPrAuthorWallet] = useState("");
  const [prSignature, setPrSignature] = useState("");
  const [aiAssisted, setAiAssisted] = useState(true);
  const [agentName, setAgentName] = useState("");
  const [coAuthorWallet, setCoAuthorWallet] = useState("");
  const [coAuthorBps, setCoAuthorBps] = useState("");
  const [submitBusy, setSubmitBusy] = useState(false);
  const [simBusy, setSimBusy] = useState<number | null>(null);
  const [settlementBusy, setSettlementBusy] = useState(false);
  const [challengeStep, setChallengeStep] = useState<string | null>(null);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const walletInitRef = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    document.title = detail
      ? `${detail.bounty.title} — ${dict.bounties.title} — ForkPlay`
      : `${dict.bounties.title} — ForkPlay`;
  }, [detail, dict.bounties.title]);

  const loadBounty = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getBounty(bountyId);
      setDetail(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load bounty");
    } finally {
      setLoading(false);
    }
  }, [bountyId]);

  useEffect(() => {
    void loadBounty();
  }, [loadBounty]);

  useEffect(() => {
    const defaultWallet = walletAddress || user?.walletAddress || "";
    if (defaultWallet && !walletInitRef.current) {
      walletInitRef.current = true;
      setPrAuthorWallet((prev) => prev || defaultWallet);
    }
  }, [walletAddress, user?.walletAddress]);

  const onChainBountyId = useMemo(() => {
    if (!detail) return undefined;
    return (
      (detail.bounty.onChainBountyId as `0x${string}` | null) ||
      computeOnChainBountyId(
        detail.bounty.githubIssueOwner,
        detail.bounty.githubIssueRepo,
        detail.bounty.githubIssueNumber,
      )
    );
  }, [detail]);

  const { data: challengeBondRaw } = useReadContract({
    address: contracts.bountyEscrow,
    abi: bountyEscrowAbi,
    functionName: "challengeBondUsdc",
    query: {
      enabled: detail?.bounty.status === "PENDING_SETTLEMENT",
    },
  });
  const challengeBondUnits = (challengeBondRaw as bigint | undefined) ?? undefined;

  const { data: pendingClaimRaw, refetch: refetchPendingClaim } = useReadContract({
    address: contracts.bountyEscrow,
    abi: bountyEscrowAbi,
    functionName: "getPendingClaim",
    args: onChainBountyId ? [onChainBountyId] : undefined,
    query: {
      enabled: Boolean(onChainBountyId) && detail?.bounty.status === "PENDING_SETTLEMENT",
      refetchInterval: 10_000,
    },
  });

  const pendingClaim = useMemo(() => {
    const tuple = pendingClaimRaw as
      readonly [readonly `0x${string}`[], readonly number[], bigint, bigint, boolean] | undefined;
    if (!tuple) return null;
    const executableAtSec = Number(tuple[3]);
    return {
      recipients: tuple[0],
      bps: tuple[1],
      prNumber: Number(tuple[2]),
      executableAtIso: executableAtSec > 0 ? new Date(executableAtSec * 1000).toISOString() : null,
      executableAtMs: executableAtSec * 1000,
      challenged: tuple[4],
    };
  }, [pendingClaimRaw]);

  const effectiveExecutableAtIso =
    pendingClaim?.executableAtIso || detail?.bounty.executableAt || null;
  const effectiveExecutableAtMs = effectiveExecutableAtIso
    ? new Date(effectiveExecutableAtIso).getTime()
    : 0;

  async function handleContribute(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !onChainBountyId) return;
    setFundBusy(true);
    setError(null);
    setFeedback(null);

    try {
      if (!walletAddress || !publicClient) {
        throw new Error(
          "Connect your Web3 wallet in Account settings to fund BountyEscrow on-chain.",
        );
      }
      const amountUnits = parseUsdcToBaseUnits(fundAmount);

      const allowance = (await publicClient.readContract({
        address: contracts.mockUsdc,
        abi: mockUsdcAbi,
        functionName: "allowance",
        args: [walletAddress, contracts.bountyEscrow],
      })) as bigint;

      if (allowance < amountUnits) {
        const approveHash = await writeContractAsync({
          address: contracts.mockUsdc,
          abi: mockUsdcAbi,
          functionName: "approve",
          args: [contracts.bountyEscrow, amountUnits],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
      }

      // Check whether this bounty already exists on-chain
      const onChainData = (await publicClient.readContract({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "bounties",
        args: [onChainBountyId],
      })) as readonly [bigint, bigint, `0x${string}`, number, boolean, bigint];

      const existsOnChain = onChainData[2].toLowerCase() !== ZERO_ADDRESS;
      let txHash: `0x${string}`;

      if (!existsOnChain) {
        const { bountyCreationSig: sig } = await api.createBountyCreationSig(bountyId);
        txHash = await writeContractAsync({
          address: contracts.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "createBountyWithSig",
          args: [
            sig.bountyId,
            sig.creator,
            BigInt(sig.deadline),
            amountUnits,
            BigInt(sig.nonce),
            BigInt(sig.sigExpiry),
            sig.signature,
          ],
        });
      } else {
        txHash = await writeContractAsync({
          address: contracts.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "fundBounty",
          args: [onChainBountyId, amountUnits],
        });
      }

      await publicClient.waitForTransactionReceipt({ hash: txHash });

      await api.contributeBounty(bountyId, {
        amountUsdc: fundAmount.trim(),
        txHash,
      });

      refreshChainBalances();
      setFeedback(
        `Escrowed ${formatUsdc(fundAmount)} into BountyEscrow (${shortenAddress(txHash)}).`,
      );
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to fund bounty");
    } finally {
      setFundBusy(false);
    }
  }

  async function handleSignAndSubmitPr(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    setSubmitBusy(true);
    setError(null);
    setFeedback(null);

    try {
      const parsedPr = Number.parseInt(prNumber, 10);
      if (!Number.isFinite(parsedPr) || parsedPr <= 0) {
        throw new Error("PR number must be a positive integer.");
      }
      const authorWallet = (prAuthorWallet || walletAddress || "").trim();
      if (!authorWallet) {
        throw new Error("Provide a PR author wallet address.");
      }

      let signature = prSignature.trim();
      if (!signature) {
        if (!walletAddress) {
          throw new Error("Connect a wallet to sign wallet ownership proof, or paste a signature.");
        }
        const message = buildBountyPrSigningMessage(detail.bounty.id, parsedPr, authorWallet);
        signature = await signMessageAsync({ message });
      }

      const coAuthors = coAuthorWallet.trim()
        ? [
            {
              walletAddress: coAuthorWallet.trim(),
              bps: Number.parseInt(coAuthorBps || "2000", 10) || 1000,
              role: "co-author",
            },
          ]
        : [];

      await api.submitBountyPr(bountyId, {
        prNumber: parsedPr,
        prUrl: prUrl.trim(),
        prAuthorWallet: authorWallet,
        signature,
        aiAgentAssisted: aiAssisted,
        ...(aiAssisted
          ? {
              agentMetadataJson: {
                agentName: agentName.trim() || "AI Coding Agent",
                submittedVia: "ForkPlay Web UI",
              },
            }
          : {}),
        coAuthorsJson: coAuthors,
      });

      setPrSignature("");
      setFeedback(`Submitted PR #${parsedPr} with verified wallet signature!`);
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "PR submission failed");
    } finally {
      setSubmitBusy(false);
    }
  }

  async function handleSimulateMerge(submissionPrNumber: number) {
    if (!detail) return;
    setSimBusy(submissionPrNumber);
    setError(null);
    setFeedback(null);
    try {
      await api.simulateGithubWebhook({
        eventType: "pr_merged",
        owner: detail.bounty.githubIssueOwner,
        repo: detail.bounty.githubIssueRepo,
        prNumber: submissionPrNumber,
        issueNumber: detail.bounty.githubIssueNumber,
        senderLogin: detail.bounty.githubIssueOwner,
      });
      refreshChainBalances();
      setFeedback(
        `Simulated GitHub PR #${submissionPrNumber} merge! Bounty claim submitted on-chain.`,
      );
      await loadBounty();
      void refetchPendingClaim();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to simulate PR merge webhook");
    } finally {
      setSimBusy(null);
    }
  }

  async function handleChallengeClaim() {
    if (!onChainBountyId || !walletAddress || !publicClient) {
      setError("Connect your contributor wallet to challenge a pending settlement.");
      return;
    }
    setSettlementBusy(true);
    setChallengeStep(null);
    setError(null);
    try {
      const bond = (await publicClient.readContract({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "challengeBondUsdc",
      })) as bigint;

      if (bond > 0n) {
        const allowance = (await publicClient.readContract({
          address: contracts.mockUsdc,
          abi: mockUsdcAbi,
          functionName: "allowance",
          args: [walletAddress, contracts.bountyEscrow],
        })) as bigint;

        if (allowance < bond) {
          setChallengeStep(dict.modals.stepApprove);
          const approveHash = await writeContractAsync({
            address: contracts.mockUsdc,
            abi: mockUsdcAbi,
            functionName: "approve",
            args: [contracts.bountyEscrow, bond],
          });
          await publicClient.waitForTransactionReceipt({ hash: approveHash });
        }
      }

      setChallengeStep(dict.modals.stepConfirm);
      const hash = await writeContractAsync({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "challengeBountyClaim",
        args: [onChainBountyId],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      setFeedback(`Claim challenged (${shortenAddress(hash)}). Awaiting moderator resolution.`);
      void refetchPendingClaim();
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Challenge failed");
    } finally {
      setSettlementBusy(false);
      setChallengeStep(null);
    }
  }

  async function handleFinalizeClaim() {
    if (!onChainBountyId || !walletAddress || !publicClient) {
      setError("Connect your Web3 wallet to finalize the settlement on-chain.");
      return;
    }
    setSettlementBusy(true);
    setError(null);
    try {
      const hash = await writeContractAsync({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "finalizeBountyClaim",
        args: [onChainBountyId],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      setFeedback(`Settlement finalized (${shortenAddress(hash)}). Winners can now withdraw.`);
      void refetchPendingClaim();
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Finalize claim failed");
    } finally {
      setSettlementBusy(false);
    }
  }

  async function handleWithdrawBountyPayout() {
    if (!walletAddress || !publicClient) {
      setError("Connect your payout wallet to withdraw from BountyEscrow.");
      return;
    }
    setWithdrawBusy(true);
    setError(null);
    try {
      const hash = await writeContractAsync({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "withdraw",
        args: [],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      setFeedback(`Withdrew bounty payout (${shortenAddress(hash)})!`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Withdraw failed");
    } finally {
      setWithdrawBusy(false);
    }
  }

  async function handleCancelBounty() {
    if (!detail || !onChainBountyId) return;
    setError(null);
    try {
      let txHash: `0x${string}` | undefined;
      if (walletAddress && publicClient) {
        const onChainData = (await publicClient.readContract({
          address: contracts.bountyEscrow,
          abi: bountyEscrowAbi,
          functionName: "bounties",
          args: [onChainBountyId],
        })) as readonly [bigint, bigint, `0x${string}`, number, boolean, bigint];
        const existsOnChain = Boolean(onChainData && onChainData[2].toLowerCase() !== ZERO_ADDRESS);
        if (existsOnChain) {
          txHash = await writeContractAsync({
            address: contracts.bountyEscrow,
            abi: bountyEscrowAbi,
            functionName: "cancelBounty",
            args: [onChainBountyId],
          });
          await publicClient.waitForTransactionReceipt({ hash: txHash });
        }
      }
      await api.cancelBounty(bountyId, txHash);
      setFeedback("Bounty cancelled.");
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    }
  }

  async function handleRefund() {
    if (!detail || !onChainBountyId) return;
    setError(null);
    try {
      if (!walletAddress || !publicClient) {
        throw new Error("Connect your contributor wallet to claim on-chain refund.");
      }
      const hash = await writeContractAsync({
        address: contracts.bountyEscrow,
        abi: bountyEscrowAbi,
        functionName: "refund",
        args: [onChainBountyId],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      await api.refundBounty(bountyId, hash);
      refreshChainBalances();
      setFeedback(`Refunded escrowed USDC (${shortenAddress(hash)}).`);
      await loadBounty();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Refund failed");
    }
  }

  if (loading) {
    return <div className="hw-plate h-96 animate-pulse" />;
  }

  if (!detail) {
    return (
      <div className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-6 text-[#841426]">
        {error || "Bounty not found"}
      </div>
    );
  }

  const { bounty, contributions, submissions } = detail;
  const st = getBountyStatusMeta(bounty.status, locale);
  const CLAIM_GRACE_PERIOD_SEC = 7 * 86400;
  const deadlineSec = Math.floor(new Date(bounty.deadline).getTime() / 1000);
  const nowSec = Math.floor(nowMs / 1000);
  const isPastDeadline = nowSec > deadlineSec;
  const isInGracePeriod =
    bounty.status === "OPEN" && isPastDeadline && nowSec <= deadlineSec + CLAIM_GRACE_PERIOD_SEC;
  const graceEndsIso = new Date((deadlineSec + CLAIM_GRACE_PERIOD_SEC) * 1000).toISOString();
  const canRefund =
    bounty.status === "CANCELLED" ||
    (bounty.status === "OPEN" && nowSec > deadlineSec + CLAIM_GRACE_PERIOD_SEC);
  const activeWalletLower = (walletAddress || user?.walletAddress || "").toLowerCase();
  const hasExternalContributors = contributions.some(
    (c) =>
      !c.refunded &&
      (!activeWalletLower || c.contributorWallet.toLowerCase() !== activeWalletLower),
  );
  const prSubmittedLock = submissions.length > 0;
  const cancelDisabledReason = hasExternalContributors
    ? "External contributions locked"
    : prSubmittedLock
      ? "PR submission locked"
      : null;
  const isContributor = Boolean(
    walletAddress &&
    contributions.some(
      (c) => c.contributorWallet.toLowerCase() === walletAddress.toLowerCase() && !c.refunded,
    ),
  );
  const canFinalizeSettlement =
    bounty.status === "PENDING_SETTLEMENT" &&
    !pendingClaim?.challenged &&
    effectiveExecutableAtMs > 0 &&
    nowMs >= effectiveExecutableAtMs;

  return (
    <div className="space-y-6">
      <Link
        href="/bounties"
        className="inline-flex min-h-6 items-center font-mono text-xs font-bold uppercase text-[#a33000] hover:underline"
      >
        ← {dict.bounties.allBounties}
      </Link>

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

      {/* Claimable Bounty Escrow Withdrawal Banner */}
      {bountyClaimableBaseUnits > 0n ? (
        <div className="hw-plate flex flex-wrap items-center justify-between gap-4 border-[#0b6b49] p-4">
          <div className="flex items-center gap-3">
            <Trophy className="h-5 w-5 text-[#0b6b49]" aria-hidden="true" />
            <div>
              <div className="font-mono text-xs font-bold uppercase text-[#0b6b49]">
                {dict.bounties.payoutReadyTitle}
              </div>
              <div className="text-sm font-bold text-[#181a1d]">
                {formatUsdc(bountyClaimableUsdc, 2, locale)} {dict.bounties.payoutReadySubtitle}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={withdrawBusy}
            onClick={() => void handleWithdrawBountyPayout()}
            className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            <ArrowDownToLine className="h-4 w-4" aria-hidden="true" />
            {withdrawBusy ? dict.common.loading : dict.bounties.withdraw}
          </button>
        </div>
      ) : null}

      {/* Pending Settlement Challenge Window Banner */}
      {bounty.status === "PENDING_SETTLEMENT" ? (
        <section className="hw-plate space-y-3 border-[#c9a32a] bg-[#fff9e0] p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Clock className="h-5 w-5 text-[#5c3d00]" aria-hidden="true" />
              <div>
                <h2 className="text-base font-bold text-[#181a1d]">
                  {dict.bounties.pendingSettlementTitle}
                </h2>
                <p className="text-xs text-[#45494f]">
                  {pendingClaim?.challenged
                    ? dict.bounties.challengedNotice
                    : effectiveExecutableAtIso
                      ? `${formatCountdown(effectiveExecutableAtIso, nowMs, locale)} (${formatRelativeDate(effectiveExecutableAtIso, locale)}).`
                      : dict.bounties.waitingFinalization}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isContributor && !pendingClaim?.challenged && !canFinalizeSettlement ? (
                <div className="flex flex-col items-end gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {challengeBondUnits !== undefined && challengeBondUnits > 0n ? (
                      <span className="hw-lcd px-2.5 py-1 font-mono text-xs font-bold text-[#112418]">
                        {dict.bounties.challengeBond}: {formatUsdc(challengeBondUnits, 2, locale)}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      disabled={settlementBusy}
                      onClick={() => void handleChallengeClaim()}
                      className="hw-btn-danger inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                      {challengeStep ??
                        (settlementBusy ? dict.common.loading : dict.bounties.challengeClaim)}
                    </button>
                  </div>
                  <span className="font-mono text-[10px] font-medium text-[#5c3d00]">
                    {dict.bounties.forfeitNotice}
                  </span>
                </div>
              ) : null}
              {canFinalizeSettlement ? (
                <button
                  type="button"
                  disabled={settlementBusy}
                  onClick={() => void handleFinalizeClaim()}
                  className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-xs font-bold uppercase"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {settlementBusy ? dict.common.loading : dict.bounties.finalizeClaim}
                </button>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      <section className="hw-plate p-6">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded border px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase",
                  st.className,
                )}
              >
                {st.label}
              </span>
              <span className="font-mono text-xs font-bold text-[#181a1d]">
                {bounty.githubIssueOwner}/{bounty.githubIssueRepo}#{bounty.githubIssueNumber}
              </span>
              {detail.project?.slug || bounty.project?.slug ? (
                <Link
                  href={`/projects/${encodeURIComponent((detail.project?.slug || bounty.project?.slug)!)}`}
                  className="font-mono text-xs font-bold text-[#a33000] hover:underline"
                >
                  {detail.project?.title || bounty.project?.title}
                </Link>
              ) : null}
            </div>
            <h1 className="text-2xl font-bold text-[#181a1d] sm:text-3xl">{bounty.title}</h1>
            <p className="max-w-3xl text-sm text-[#45494f]">{bounty.description}</p>
            <div className="flex flex-wrap items-center gap-4 pt-1 font-mono text-xs text-[#45494f]">
              <span className="flex items-center gap-1">
                <CalendarClock className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                {dict.bounties.deadline}: {formatRelativeDate(bounty.deadline, locale)}
              </span>
              {bounty.payoutTxHash ? (
                <span className="font-bold text-[#0b6b49]">
                  Tx: {shortenAddress(bounty.payoutTxHash, 8)}
                </span>
              ) : null}
            </div>
          </div>

          <div className="hw-lcd shrink-0 px-5 py-4 text-right">
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#1f422c]">
              {dict.bounties.pool}
            </div>
            <div className="mt-1 font-mono text-3xl font-bold text-[#112418]">
              {formatUsdc(bounty.totalEscrowedUsdc, 2, locale)}
            </div>
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              {bounty.status === "OPEN" && user?.id === bounty.creatorId ? (
                <button
                  type="button"
                  disabled={Boolean(cancelDisabledReason)}
                  title={cancelDisabledReason ?? undefined}
                  onClick={() => void handleCancelBounty()}
                  className="hw-btn-danger inline-flex min-h-8 items-center gap-1 rounded-md px-2.5 py-1 font-mono text-xs font-bold uppercase"
                >
                  <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                  {dict.bounties.cancelBounty}
                </button>
              ) : null}
              {canRefund ? (
                <button
                  type="button"
                  onClick={() => void handleRefund()}
                  className="hw-btn-yellow inline-flex min-h-8 items-center gap-1 rounded-md px-2.5 py-1 font-mono text-xs font-bold uppercase"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  {dict.bounties.claimRefund}
                </button>
              ) : isInGracePeriod ? (
                <span className="inline-flex items-center gap-1 rounded border border-[#c9a32a] bg-[#fff1b8] px-2 py-1 font-mono text-[10px] font-bold text-[#5c3d00]">
                  <Clock className="h-3 w-3" aria-hidden="true" />
                  {dict.bounties.graceNotice}: {formatCountdown(graceEndsIso, nowMs, locale)}
                </span>
              ) : null}
            </div>
            {cancelDisabledReason && bounty.status === "OPEN" && user?.id === bounty.creatorId ? (
              <div className="mt-1 font-mono text-[10px] text-[#5c3d00]">
                {cancelDisabledReason}
              </div>
            ) : null}
          </div>
        </div>
      </section>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Competing PRs Table + Submit PR */}
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <section className="hw-plate p-5">
            <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
              <GitPullRequest className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
              {dict.bounties.submitPr} ({submissions.length})
            </h2>

            {submissions.length === 0 ? (
              <p className="mt-3 text-sm text-[#45494f]">
                {dict.bounties.noPrsYet.replace("{issue}", String(bounty.githubIssueNumber))}
              </p>
            ) : (
              <div
                className="table-wrapper mt-4"
                role="region"
                aria-labelledby="bounty-prs-caption"
                tabIndex={0}
              >
                <table>
                  <caption id="bounty-prs-caption" className="visually-hidden">
                    {bounty.title}
                  </caption>
                  <thead>
                    <tr className="text-left font-mono text-[11px] font-bold uppercase tracking-wider text-[#2d3138]">
                      <th scope="col" className="px-4 py-3">
                        {dict.bounties.colPr}
                      </th>
                      <th scope="col" className="px-4 py-3">
                        {dict.bounties.colAuthorSplits}
                      </th>
                      <th scope="col" className="px-4 py-3">
                        {dict.bounties.colCiAi}
                      </th>
                      <th scope="col" className="px-4 py-3">
                        {dict.bounties.colStatus}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#d4d4cc] text-xs">
                    {submissions.map((sub) => {
                      const ci = getCiStatusMeta(sub.ciStatus, locale);
                      return (
                        <tr key={sub.id}>
                          <th
                            scope="row"
                            className="px-4 py-3 text-left font-mono font-bold text-[#181a1d]"
                          >
                            <a
                              href={toSafeHref(sub.prUrl) ?? "#"}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[#a33000] hover:underline"
                            >
                              PR #{sub.prNumber}
                              <ExternalLink className="h-3 w-3" aria-hidden="true" />
                            </a>
                          </th>
                          <td className="px-4 py-3 font-mono text-[#2d3138]">
                            <div>{shortenAddress(sub.prAuthorWallet)}</div>
                            {sub.coAuthorsJson && sub.coAuthorsJson.length > 0 ? (
                              <div className="mt-1 text-[11px] font-bold text-[#8c2b00]">
                                +{sub.coAuthorsJson.length} (
                                {sub.coAuthorsJson.map((c) => formatBps(c.bps)).join(", ")})
                              </div>
                            ) : null}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap gap-1.5">
                              <span
                                className={cn(
                                  "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                                  ci.className,
                                )}
                              >
                                {ci.label}
                              </span>
                              {sub.aiAgentAssisted ? (
                                <span className="inline-flex items-center gap-1 rounded border border-[#7cb0c4] bg-[#d7edf5] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#094359]">
                                  <Bot className="h-3 w-3" aria-hidden="true" />
                                  {dict.bounties.aiAgentAssisted}
                                </span>
                              ) : null}
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            {sub.status === "MERGED_PAID" ? (
                              <span className="inline-flex items-center gap-1 rounded border border-[#78a68a] bg-[#d4e8da] px-2.5 py-1 font-mono font-bold text-[#114429]">
                                <Trophy className="h-3.5 w-3.5" aria-hidden="true" />
                                {dict.bounties.mergedPaid}
                              </span>
                            ) : bounty.status === "OPEN" &&
                              features.webhookSimulatorEnabled &&
                              user?.isModerator ? (
                              <button
                                type="button"
                                onClick={() => void handleSimulateMerge(sub.prNumber)}
                                disabled={simBusy !== null}
                                className="hw-btn-orange inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-mono text-[11px] font-bold uppercase"
                              >
                                <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                                {simBusy === sub.prNumber
                                  ? dict.bounties.payingOut
                                  : dict.bounties.simulateMergePayout}
                              </button>
                            ) : (
                              <span className="font-mono text-[#45494f]">
                                {sub.status === "PENDING"
                                  ? dict.bounties.pendingGithubMerge
                                  : sub.status}
                              </span>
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

          {bounty.status === "OPEN" ? (
            <section className="hw-plate p-5">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <ShieldCheck className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                {dict.bounties.submitPr}
              </h2>
              <p className="mt-1 text-xs text-[#45494f]">{dict.bounties.submitPrHint}</p>

              {!user ? (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-4 text-xs font-medium text-[#5c3d00]">
                  <span>{dict.bounties.signInToSubmitPr}</span>
                  <button
                    type="button"
                    onClick={openAuthModal}
                    className="hw-btn-orange inline-flex min-h-8 items-center rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
                  >
                    {dict.nav.signIn}
                  </button>
                </div>
              ) : (
                <form onSubmit={handleSignAndSubmitPr} className="mt-4 grid gap-3 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="sub-pr-num"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.prNumberLabel}
                    </label>
                    <input
                      id="sub-pr-num"
                      type="number"
                      min={1}
                      required
                      value={prNumber}
                      onChange={(e) => {
                        setPrNumber(e.target.value);
                        if (e.target.value) {
                          setPrUrl(
                            `https://github.com/${bounty.githubIssueOwner}/${bounty.githubIssueRepo}/pull/${e.target.value}`,
                          );
                        }
                      }}
                      placeholder="42"
                      className="hw-input min-h-10 w-full px-3 font-mono text-sm"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sub-pr-url"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.prUrlLabel}
                    </label>
                    <input
                      id="sub-pr-url"
                      type="url"
                      required
                      value={prUrl}
                      onChange={(e) => setPrUrl(e.target.value)}
                      placeholder={`https://github.com/${bounty.githubIssueOwner}/${bounty.githubIssueRepo}/pull/42`}
                      className="hw-input min-h-10 w-full px-3 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sub-wallet"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.prAuthorWalletLabel}
                    </label>
                    <input
                      id="sub-wallet"
                      required
                      value={prAuthorWallet}
                      onChange={(e) => setPrAuthorWallet(e.target.value)}
                      placeholder="0x..."
                      className="hw-input min-h-10 w-full px-3 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sub-sig"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.prSigLabel}
                    </label>
                    <input
                      id="sub-sig"
                      value={prSignature}
                      onChange={(e) => setPrSignature(e.target.value)}
                      placeholder={dict.bounties.prSigPlaceholder}
                      className="hw-input min-h-10 w-full px-3 font-mono text-xs"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="sub-coauthor"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.coAuthorWalletLabel}
                    </label>
                    <input
                      id="sub-coauthor"
                      value={coAuthorWallet}
                      onChange={(e) => setCoAuthorWallet(e.target.value)}
                      placeholder="0x..."
                      className="hw-input min-h-10 w-full px-3 font-mono text-xs"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="sub-coauthor-bps"
                      className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                    >
                      {dict.bounties.coAuthorSplitLabel}
                    </label>
                    <input
                      id="sub-coauthor-bps"
                      type="number"
                      min={1}
                      max={99}
                      value={coAuthorBps ? String(Number(coAuthorBps) / 100) : ""}
                      onChange={(e) => {
                        const pct = Number.parseFloat(e.target.value);
                        setCoAuthorBps(Number.isFinite(pct) ? String(Math.round(pct * 100)) : "");
                      }}
                      placeholder="20"
                      className="hw-input min-h-10 w-full px-3 font-mono text-sm"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-4 sm:col-span-2">
                    <label className="flex items-center gap-2 text-xs font-medium text-[#181a1d]">
                      <input
                        type="checkbox"
                        checked={aiAssisted}
                        onChange={(e) => setAiAssisted(e.target.checked)}
                      />
                      <span>{dict.bounties.aiAssistedPrLabel}</span>
                    </label>
                    {aiAssisted ? (
                      <input
                        type="text"
                        aria-label="AI Agent Name"
                        value={agentName}
                        onChange={(e) => setAgentName(e.target.value)}
                        placeholder="Claude Code / Gemini Agent"
                        className="hw-input min-h-9 flex-1 px-3 text-xs"
                      />
                    ) : null}
                  </div>

                  <div className="sm:col-span-2">
                    <button
                      type="submit"
                      disabled={submitBusy}
                      className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                    >
                      <GitPullRequest className="h-4 w-4" aria-hidden="true" />
                      {submitBusy ? dict.common.loading : dict.bounties.submitPr}
                    </button>
                  </div>
                </form>
              )}
            </section>
          ) : null}
        </div>

        {/* Right column: Contribute USDC + Escrowed Contributors */}
        <aside className="min-w-0 space-y-6">
          {bounty.status === "OPEN" ? (
            <section className="hw-plate p-5">
              <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
                <Coins className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
                {dict.bounties.fund}
              </h2>
              <p className="mt-1 text-xs text-[#45494f]">{dict.bounties.fundHint}</p>
              <form onSubmit={handleContribute} className="mt-3 space-y-3">
                <div>
                  <label
                    htmlFor="fund-usdc"
                    className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                  >
                    {dict.wallet.amount} (USDC)
                  </label>
                  <input
                    id="fund-usdc"
                    required
                    value={fundAmount}
                    onChange={(e) => setFundAmount(e.target.value)}
                    className="hw-input min-h-10 w-full px-3 font-mono text-sm"
                  />
                </div>
                <button
                  type="submit"
                  disabled={fundBusy}
                  className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                >
                  {fundBusy
                    ? dict.common.loading
                    : `${dict.bounties.fund} ${formatUsdc(fundAmount, 2, locale)}`}
                </button>
              </form>
            </section>
          ) : null}

          <section className="hw-plate p-5">
            <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
              {dict.bounties.escrowContributors} ({contributions.length})
            </h2>
            {contributions.length === 0 ? (
              <p className="mt-2 text-xs text-[#45494f]">{dict.bounties.noContributorsYet}</p>
            ) : (
              <ul className="mt-3 space-y-2 text-xs">
                {contributions.map((c) => (
                  <li
                    key={c.id}
                    className="flex items-center justify-between rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 font-mono"
                  >
                    <span className="text-[#2d3138]">{shortenAddress(c.contributorWallet)}</span>
                    <span
                      className={
                        c.refunded ? "text-[#8c2b00] line-through" : "font-bold text-[#0b6b49]"
                      }
                    >
                      {formatUsdc(c.amountUsdc, 2, locale)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
