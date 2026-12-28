"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Award, Clock, PlusCircle, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { keccak256, toBytes } from "viem";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  computeOnChainProjectId,
  computeOnChainStakeId,
  listingAndCurationStakeAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
} from "@forkplay/shared";
import { api, type CurationListItem, type ProjectListItem } from "@/lib/api";
import {
  cn,
  formatBps,
  formatCountdown,
  formatUsdc,
  getCurationStatusMeta,
  shortenAddress,
} from "@/lib/utils";
import { DialogModal } from "@/components/DialogModal";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function CurationsPage() {
  const { user, contracts, openAuthModal, refreshChainBalances } = useAuth();
  const { locale, dict } = useT();
  const { address: walletAddress } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  useEffect(() => {
    document.title = "Curations — ForkPlay";
  }, []);

  const [lists, setLists] = useState<CurationListItem[]>([]);
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Create List Dialog
  const [listDialogOpen, setListDialogOpen] = useState(false);
  const [listSlug, setListSlug] = useState("");
  const [listTitle, setListTitle] = useState("");
  const [listDesc, setListDesc] = useState("");

  // Stake Entry Dialog
  const [stakeList, setStakeList] = useState<CurationListItem | null>(null);
  const [entryProjectSlug, setEntryProjectSlug] = useState("");
  const [entryNote, setEntryNote] = useState("");
  const [entryStakeUsdc, setEntryStakeUsdc] = useState("25");
  const [entrySplitPct, setEntrySplitPct] = useState("2");
  const [stakeBusy, setStakeBusy] = useState(false);
  const [unstakeBusyId, setUnstakeBusyId] = useState<string | null>(null);

  // Vouch project form
  const [vouchSlug, setVouchSlug] = useState("");
  const [vouchComment, setVouchComment] = useState("");
  const [vouchBusy, setVouchBusy] = useState(false);
  const projectInitRef = useRef(false);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [curations, projs] = await Promise.all([
        api.listCurations(),
        api.listProjects().catch(() => [] as ProjectListItem[]),
      ]);
      setLists(curations);
      setProjects(projs);
      if (projs.length > 0 && !projectInitRef.current) {
        projectInitRef.current = true;
        setEntryProjectSlug(projs[0]!.slug);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load curations");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleCreateList(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api.createCurationList({
        slug: listSlug.trim(),
        title: listTitle.trim(),
        description: listDesc.trim(),
        isPublic: true,
      });
      setListDialogOpen(false);
      setListSlug("");
      setListTitle("");
      setListDesc("");
      setFeedback("Curated list created.");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create curation list");
    }
  }

  async function handleStakeEntry(e: React.FormEvent) {
    e.preventDefault();
    if (!stakeList) return;
    setStakeBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const amountNum = Number.parseFloat(entryStakeUsdc || "0");
      if (!Number.isFinite(amountNum) || amountNum < 5) {
        throw new Error("Minimum curation stake is 5 USDC.");
      }

      if (!walletAddress || !publicClient) {
        throw new Error("Connect your Web3 wallet in Account settings to stake USDC on-chain.");
      }

      const amountUnits = parseUsdcToBaseUnits(entryStakeUsdc);
      const onChainProjectId = computeOnChainProjectId(entryProjectSlug);
      const salt = keccak256(toBytes(stakeList.slug));

      const allowance = (await publicClient.readContract({
        address: contracts.mockUsdc,
        abi: mockUsdcAbi,
        functionName: "allowance",
        args: [walletAddress, contracts.listingAndCurationStake],
      })) as bigint;

      if (allowance < amountUnits) {
        const approveHash = await writeContractAsync({
          address: contracts.mockUsdc,
          abi: mockUsdcAbi,
          functionName: "approve",
          args: [contracts.listingAndCurationStake, amountUnits],
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
      }

      // v2 stakeCuration(projectId, salt, amount)
      const txHash = await writeContractAsync({
        address: contracts.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        functionName: "stakeCuration",
        args: [onChainProjectId, salt, amountUnits],
      });
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      refreshChainBalances();

      const splitPct = Number.parseFloat(entrySplitPct);
      const curatorSplitBps = Math.max(
        100,
        Math.min(200, Math.round((Number.isFinite(splitPct) ? splitPct : 2) * 100)),
      );

      await api.createCurationEntry(stakeList.id, {
        projectSlug: entryProjectSlug,
        ...(entryNote.trim() ? { note: entryNote.trim() } : {}),
        stakeAmountUsdc: entryStakeUsdc.trim(),
        curatorSplitBps,
        txHash,
      });

      setStakeList(null);
      setEntryNote("");
      setFeedback(`Staked ${formatUsdc(entryStakeUsdc)} on ${entryProjectSlug}!`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to stake curation entry");
    } finally {
      setStakeBusy(false);
    }
  }

  async function handleRequestUnstake(
    entryId: string,
    stakeAmountUsdc: string,
    projectSlug?: string,
    listSlug?: string,
    onChainStakeId?: string | null,
  ) {
    setUnstakeBusyId(entryId);
    setError(null);
    setFeedback(null);
    try {
      const stakeNum = Number.parseFloat(stakeAmountUsdc || "0");
      if (stakeNum > 0 && (onChainStakeId || (projectSlug && listSlug))) {
        if (!walletAddress || !publicClient) {
          throw new Error("Connect your curator wallet to request on-chain unstaking.");
        }
        const stakeId = (onChainStakeId ||
          computeOnChainStakeId(walletAddress, projectSlug!, listSlug!)) as `0x${string}`;
        const hash = await writeContractAsync({
          address: contracts.listingAndCurationStake,
          abi: listingAndCurationStakeAbi,
          functionName: "requestUnstakeCuration",
          args: [stakeId],
        });
        await publicClient.waitForTransactionReceipt({ hash });
        await api.unstakeCurationEntry(entryId, { txHash: hash, stage: "REQUEST" });
        setFeedback("Unstake requested — 7-day unbonding period started.");
      } else {
        await api.deleteCurationEntry(entryId);
        setFeedback("Curation entry unstaked.");
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request unstake failed");
    } finally {
      setUnstakeBusyId(null);
    }
  }

  async function handleCompleteUnstake(
    entryId: string,
    projectSlug?: string,
    listSlug?: string,
    onChainStakeId?: string | null,
  ) {
    setUnstakeBusyId(entryId);
    setError(null);
    setFeedback(null);
    try {
      if (!walletAddress || !publicClient) {
        throw new Error("Connect your curator wallet to complete on-chain withdrawal.");
      }
      const stakeId = (onChainStakeId ||
        computeOnChainStakeId(walletAddress, projectSlug!, listSlug!)) as `0x${string}`;
      const hash = await writeContractAsync({
        address: contracts.listingAndCurationStake,
        abi: listingAndCurationStakeAbi,
        functionName: "completeUnstakeCuration",
        args: [stakeId],
      });
      await publicClient.waitForTransactionReceipt({ hash });
      refreshChainBalances();
      await api.unstakeCurationEntry(entryId, { txHash: hash, stage: "COMPLETE" });
      setFeedback("Unstake completed and USDC returned to your wallet!");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Complete unstake failed");
    } finally {
      setUnstakeBusyId(null);
    }
  }

  async function handleVouch(e: React.FormEvent) {
    e.preventDefault();
    if (!vouchSlug.trim()) return;
    setVouchBusy(true);
    setError(null);
    try {
      await api.vouchProject(vouchSlug.trim(), vouchComment.trim() || undefined);
      setFeedback(`Vouched for "${vouchSlug.trim()}"!`);
      setVouchSlug("");
      setVouchComment("");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Vouch failed");
    } finally {
      setVouchBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-5">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
            <Sparkles className="h-6 w-6 text-[#b83600]" aria-hidden="true" />
            <span>{dict.curations.title}</span>
          </h1>
          <p className="mt-1 text-sm text-[#45494f]">
            Back standout games with a refundable USDC stake (min 5 USDC) and earn 1–2% on referred
            pledges.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!user) {
              openAuthModal();
            } else {
              setListDialogOpen(true);
            }
          }}
          className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase tracking-wider"
        >
          <PlusCircle className="h-4 w-4" aria-hidden="true" />
          {dict.curations.newList}
        </button>
      </div>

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

      {/* Vouch Project Bar */}
      <section className="hw-plate p-5">
        <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
          <Award className="h-4 w-4 text-[#b83600]" aria-hidden="true" />
          Vouch for a Project
        </h2>
        {!user ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs text-[#45494f]">
            <span>Sign in as a verified creator, curator, or moderator to vouch for games.</span>
            <button
              type="button"
              onClick={openAuthModal}
              className="hw-btn-orange inline-flex min-h-8 items-center rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
            >
              Sign In
            </button>
          </div>
        ) : (
          <form onSubmit={handleVouch} className="mt-3 grid gap-3 sm:grid-cols-4">
            <div>
              <label
                htmlFor="vouch-slug"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Project Slug
              </label>
              <input
                id="vouch-slug"
                required
                value={vouchSlug}
                onChange={(e) => setVouchSlug(e.target.value)}
                placeholder="project-slug"
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
            <div className="sm:col-span-2">
              <label
                htmlFor="vouch-comment"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Endorsement Note
              </label>
              <input
                id="vouch-comment"
                value={vouchComment}
                onChange={(e) => setVouchComment(e.target.value)}
                placeholder="Verified clean indie release."
                className="hw-input min-h-10 w-full px-3 text-sm"
              />
            </div>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={vouchBusy}
                className="hw-btn-dark min-h-10 w-full rounded-lg px-4 font-mono text-xs font-bold uppercase"
              >
                {vouchBusy ? dict.common.loading : dict.curations.vouch}
              </button>
            </div>
          </form>
        )}
      </section>

      {loading ? (
        <div className="hw-plate h-64 animate-pulse" />
      ) : lists.length === 0 ? (
        <div className="hw-plate p-8 text-center text-sm text-[#45494f]">
          No curation lists created yet.
        </div>
      ) : (
        <div className="space-y-5">
          {lists.map((list) => {
            const isOwner = Boolean(user && user.id === list.curatorId);
            return (
              <section key={list.id} className="hw-plate p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-bold text-[#181a1d]">{list.title}</h2>
                      <span className="font-mono text-xs text-[#4e5258]">/{list.slug}</span>
                    </div>
                    <p className="mt-1 text-sm text-[#45494f]">{list.description}</p>
                    {list.curator ? (
                      <div className="mt-2 flex items-center gap-2 font-mono text-xs text-[#45494f]">
                        <ShieldCheck className="h-4 w-4 text-[#0b6b49]" aria-hidden="true" />
                        <span>
                          Curator:{" "}
                          <strong className="text-[#181a1d]">{list.curator.displayName}</strong> (
                          {shortenAddress(list.curator.walletAddress)})
                        </span>
                      </div>
                    ) : null}
                  </div>
                  {isOwner ? (
                    <button
                      type="button"
                      onClick={() => setStakeList(list)}
                      className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      <PlusCircle className="h-3.5 w-3.5" aria-hidden="true" />
                      {dict.curations.addPick}
                    </button>
                  ) : null}
                </div>

                {list.entries.length === 0 ? (
                  <p className="mt-4 text-xs text-[#45494f]">
                    No projects staked in this list yet.
                  </p>
                ) : (
                  <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {list.entries.map((entry) => {
                      const statusMeta = getCurationStatusMeta(entry.status);
                      const unbondingReady =
                        entry.status === "UNBONDING" &&
                        (!entry.unbondingEndsAt ||
                          new Date(entry.unbondingEndsAt).getTime() <= nowMs);

                      return (
                        <div
                          key={entry.id}
                          className="flex flex-col justify-between rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-4"
                        >
                          <div>
                            <div className="flex items-center justify-between gap-2 text-xs">
                              <span className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 font-mono font-bold text-[#114429]">
                                {formatUsdc(entry.stakeAmountUsdc, 2, locale)}{" "}
                                {dict.curations.staked}
                              </span>
                              <span className="font-mono font-bold text-[#b83600]">
                                {formatBps(entry.curatorSplitBps)} {dict.curations.referral}
                              </span>
                            </div>
                            <h3 className="mt-2 font-bold text-[#181a1d]">
                              {entry.project ? (
                                <Link
                                  href={`/projects/${encodeURIComponent(entry.project.slug)}`}
                                  className="hover:text-[#b83600]"
                                >
                                  {entry.project.title}
                                </Link>
                              ) : (
                                entry.projectId
                              )}
                            </h3>
                            {entry.note ? (
                              <p className="mt-1 text-xs text-[#45494f]">{entry.note}</p>
                            ) : null}
                          </div>

                          <div className="mt-3 space-y-2 border-t border-[#d4d4cc] pt-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={cn(
                                  "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                                  statusMeta.className,
                                )}
                              >
                                {statusMeta.label}
                              </span>

                              {isOwner && entry.status === "ACTIVE" ? (
                                <button
                                  type="button"
                                  disabled={unstakeBusyId === entry.id}
                                  onClick={() =>
                                    void handleRequestUnstake(
                                      entry.id,
                                      entry.stakeAmountUsdc,
                                      entry.project?.slug,
                                      list.slug,
                                      entry.onChainStakeId,
                                    )
                                  }
                                  className="inline-flex items-center gap-1 font-mono font-bold text-[#b81d35] hover:underline"
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  {unstakeBusyId === entry.id
                                    ? "Requesting…"
                                    : Number.parseFloat(entry.stakeAmountUsdc) > 0
                                      ? "Request Unstake (7d)"
                                      : "Unstake"}
                                </button>
                              ) : null}

                              {isOwner && entry.status === "UNBONDING" && unbondingReady ? (
                                <button
                                  type="button"
                                  disabled={unstakeBusyId === entry.id}
                                  onClick={() =>
                                    void handleCompleteUnstake(
                                      entry.id,
                                      entry.project?.slug,
                                      list.slug,
                                      entry.onChainStakeId,
                                    )
                                  }
                                  className="hw-btn-orange inline-flex items-center gap-1 rounded px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
                                >
                                  {unstakeBusyId === entry.id ? "Unstaking…" : "Unstake"}
                                </button>
                              ) : null}
                            </div>

                            {entry.status === "UNBONDING" &&
                            entry.unbondingEndsAt &&
                            !unbondingReady ? (
                              <div className="flex items-center gap-1.5 font-mono text-[11px] text-[#5c3d00]">
                                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  Unlocks in {formatCountdown(entry.unbondingEndsAt, nowMs)}
                                </span>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {/* Create List Dialog */}
      <DialogModal
        open={listDialogOpen}
        onClose={() => setListDialogOpen(false)}
        title="Create Curated List"
      >
        <form onSubmit={handleCreateList} className="space-y-3">
          <div>
            <label
              htmlFor="cur-slug"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              List Slug
            </label>
            <input
              id="cur-slug"
              required
              pattern={"[a-z0-9\\-]+"}
              value={listSlug}
              onChange={(e) => setListSlug(e.target.value)}
              placeholder="rust-gems"
              className="hw-input min-h-10 w-full px-3 font-mono text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="cur-title"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              List Title
            </label>
            <input
              id="cur-title"
              required
              value={listTitle}
              onChange={(e) => setListTitle(e.target.value)}
              placeholder="Best Rust & wgpu Indie Gems"
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="cur-desc"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Description
            </label>
            <textarea
              id="cur-desc"
              required
              minLength={5}
              rows={3}
              value={listDesc}
              onChange={(e) => setListDesc(e.target.value)}
              placeholder="Describe the curation theme and quality criteria…"
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            Create List
          </button>
        </form>
      </DialogModal>

      {/* Stake Entry Dialog */}
      <DialogModal
        open={Boolean(stakeList)}
        onClose={() => setStakeList(null)}
        title={`Stake USDC into ${stakeList?.title || "List"}`}
        subtitle="Minimum 5 USDC stake (7-day unbonding period). Unlocks 1–2% referral attribution."
      >
        <form onSubmit={handleStakeEntry} className="space-y-3">
          <div>
            <label
              htmlFor="stake-proj"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Project
            </label>
            <select
              id="stake-proj"
              value={entryProjectSlug}
              onChange={(e) => setEntryProjectSlug(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.title} ({p.slug})
                </option>
              ))}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="stake-amt"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Stake Amount (USDC, min 5)
              </label>
              <input
                id="stake-amt"
                type="number"
                min={5}
                step="0.01"
                required
                value={entryStakeUsdc}
                onChange={(e) => setEntryStakeUsdc(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
            <div>
              <label
                htmlFor="stake-pct"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                Referral Fee % (1–2%)
              </label>
              <input
                id="stake-pct"
                type="number"
                min={1}
                max={2}
                step={0.5}
                value={entrySplitPct}
                onChange={(e) => setEntrySplitPct(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>
          <div>
            <label
              htmlFor="stake-note"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              Curator Review Note
            </label>
            <textarea
              id="stake-note"
              rows={2}
              value={entryNote}
              onChange={(e) => setEntryNote(e.target.value)}
              placeholder="Why this game or fork deserves attention…"
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={stakeBusy}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            {stakeBusy ? "Staking…" : `Stake ${formatUsdc(entryStakeUsdc)} & Add Pick`}
          </button>
        </form>
      </DialogModal>
    </div>
  );
}
