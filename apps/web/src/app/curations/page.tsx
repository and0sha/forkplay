"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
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

function CurationsPageInner() {
  const searchParams = useSearchParams();
  const vouchParam = searchParams.get("vouch")?.trim() ?? "";
  const { user, contracts, openAuthModal, refreshChainBalances } = useAuth();
  const { locale, dict } = useT();
  const { address: walletAddress } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  useEffect(() => {
    document.title = `${dict.curations.title} — ForkPlay`;
  }, [dict.curations.title]);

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
  const [listError, setListError] = useState<string | null>(null);

  // Stake Entry Dialog
  const [stakeList, setStakeList] = useState<CurationListItem | null>(null);
  const [entryProjectSlug, setEntryProjectSlug] = useState("");
  const [entryNote, setEntryNote] = useState("");
  const [entryStakeUsdc, setEntryStakeUsdc] = useState("25");
  const [entrySplitPct, setEntrySplitPct] = useState("2");
  const [stakeBusy, setStakeBusy] = useState(false);
  const [stakeError, setStakeError] = useState<string | null>(null);
  const [unstakeBusyId, setUnstakeBusyId] = useState<string | null>(null);

  // Vouch project form
  const [vouchSlug, setVouchSlug] = useState("");
  const [vouchComment, setVouchComment] = useState("");
  const [vouchBusy, setVouchBusy] = useState(false);
  const projectInitRef = useRef(false);
  const vouchEditedRef = useRef(false);
  const vouchScrolledRef = useRef(false);
  const vouchFocusedRef = useRef(false);
  const vouchSectionRef = useRef<HTMLElement>(null);
  const vouchSlugInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!vouchParam) return;
    if (!vouchEditedRef.current) {
      setVouchSlug(vouchParam);
    }
    if (!vouchScrolledRef.current && vouchSectionRef.current) {
      vouchScrolledRef.current = true;
      vouchSectionRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    if (!vouchFocusedRef.current && vouchSlugInputRef.current) {
      vouchFocusedRef.current = true;
      vouchSlugInputRef.current.focus();
    }
  }, [vouchParam, user]);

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
    setListError(null);
    try {
      await api.createCurationList({
        slug: listSlug.trim(),
        title: listTitle.trim(),
        description: listDesc.trim(),
        isPublic: true,
      });
      setListDialogOpen(false);
      setListError(null);
      setListSlug("");
      setListTitle("");
      setListDesc("");
      setFeedback("Curated list created.");
      await loadAll();
    } catch (err) {
      setListError(err instanceof Error ? err.message : "Failed to create curation list");
    }
  }

  async function handleStakeEntry(e: React.FormEvent) {
    e.preventDefault();
    if (!stakeList) return;
    setStakeBusy(true);
    setStakeError(null);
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
      setStakeError(null);
      setEntryNote("");
      setFeedback(`Staked ${formatUsdc(entryStakeUsdc)} on ${entryProjectSlug}!`);
      await loadAll();
    } catch (err) {
      setStakeError(err instanceof Error ? err.message : "Failed to stake curation entry");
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
      vouchEditedRef.current = true;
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
            <Sparkles className="h-6 w-6 text-[#a33000]" aria-hidden="true" />
            <span>{dict.curations.title}</span>
          </h1>
          <p className="mt-1 text-sm text-[#45494f]">{dict.curations.subtitle}</p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!user) {
              openAuthModal();
            } else {
              setListError(null);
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
      <section ref={vouchSectionRef} className="hw-plate p-5">
        <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
          <Award className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
          {dict.curations.vouch}
        </h2>
        {!user ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#bdbdb4] bg-[#f7f7f4] p-3 text-xs text-[#45494f]">
            <span>{dict.curations.vouchSignInPrompt}</span>
            <button
              type="button"
              onClick={openAuthModal}
              className="hw-btn-orange inline-flex min-h-8 items-center rounded-lg px-3 py-1 font-mono text-[11px] font-bold uppercase"
            >
              {dict.nav.signIn}
            </button>
          </div>
        ) : (
          <form onSubmit={handleVouch} className="mt-3 grid gap-3 sm:grid-cols-4">
            <div>
              <label
                htmlFor="vouch-slug"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.curations.projectSlugLabel}
              </label>
              <input
                ref={vouchSlugInputRef}
                id="vouch-slug"
                required
                value={vouchSlug}
                onChange={(e) => {
                  vouchEditedRef.current = true;
                  setVouchSlug(e.target.value);
                }}
                placeholder="project-slug"
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
            <div className="sm:col-span-2">
              <label
                htmlFor="vouch-comment"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.curations.endorsementNoteLabel}
              </label>
              <input
                id="vouch-comment"
                value={vouchComment}
                onChange={(e) => setVouchComment(e.target.value)}
                placeholder={dict.curations.endorsementPlaceholder}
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
          {dict.curations.emptyLists}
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
                          {dict.curations.curatorLabel}{" "}
                          <strong className="text-[#181a1d]">{list.curator.displayName}</strong> (
                          {shortenAddress(list.curator.walletAddress)})
                        </span>
                      </div>
                    ) : null}
                  </div>
                  {isOwner ? (
                    <button
                      type="button"
                      onClick={() => {
                        setStakeError(null);
                        setStakeList(list);
                      }}
                      className="hw-btn-orange inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 font-mono text-xs font-bold uppercase"
                    >
                      <PlusCircle className="h-3.5 w-3.5" aria-hidden="true" />
                      {dict.curations.addPick}
                    </button>
                  ) : null}
                </div>

                {list.entries.length === 0 ? (
                  <p className="mt-4 text-xs text-[#45494f]">{dict.curations.emptyEntries}</p>
                ) : (
                  <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {list.entries.map((entry) => {
                      const statusMeta = getCurationStatusMeta(entry.status, locale);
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
                              <span className="font-mono font-bold text-[#a33000]">
                                {formatBps(entry.curatorSplitBps)} {dict.curations.referral}
                              </span>
                            </div>
                            <h3 className="mt-2 font-bold text-[#181a1d]">
                              {entry.project ? (
                                <Link
                                  href={`/projects/${encodeURIComponent(entry.project.slug)}`}
                                  className="hover:text-[#a33000]"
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
                                  className="inline-flex min-h-7 items-center gap-1 font-mono font-bold text-[#b81d35] hover:underline"
                                >
                                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  {unstakeBusyId === entry.id
                                    ? dict.common.loading
                                    : dict.curations.unstake}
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
                                  className="hw-btn-orange inline-flex min-h-8 items-center gap-1 rounded px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
                                >
                                  {unstakeBusyId === entry.id
                                    ? dict.common.loading
                                    : dict.curations.unstake}
                                </button>
                              ) : null}
                            </div>

                            {entry.status === "UNBONDING" &&
                            entry.unbondingEndsAt &&
                            !unbondingReady ? (
                              <div className="flex items-center gap-1.5 font-mono text-[11px] text-[#5c3d00]">
                                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>{formatCountdown(entry.unbondingEndsAt, nowMs, locale)}</span>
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
        onClose={() => {
          setListDialogOpen(false);
          setListError(null);
        }}
        title={dict.curations.createListTitle}
        error={listError}
      >
        <form onSubmit={handleCreateList} className="space-y-3">
          <div>
            <label
              htmlFor="cur-slug"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.curations.listSlugLabel}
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
              {dict.curations.listTitleLabel}
            </label>
            <input
              id="cur-title"
              required
              value={listTitle}
              onChange={(e) => setListTitle(e.target.value)}
              placeholder={dict.curations.listTitlePlaceholder}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>
          <div>
            <label
              htmlFor="cur-desc"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.curations.listDescLabel}
            </label>
            <textarea
              id="cur-desc"
              required
              minLength={5}
              rows={3}
              value={listDesc}
              onChange={(e) => setListDesc(e.target.value)}
              placeholder={dict.curations.listDescPlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            {dict.curations.createListButton}
          </button>
        </form>
      </DialogModal>

      {/* Stake Entry Dialog */}
      <DialogModal
        open={Boolean(stakeList)}
        onClose={() => {
          setStakeList(null);
          setStakeError(null);
        }}
        title={dict.curations.stakeTitle.replace(
          "{title}",
          stakeList?.title || dict.curations.stakeFallbackTitle,
        )}
        subtitle={dict.curations.stakeSubtitle}
        error={stakeError}
      >
        <form onSubmit={handleStakeEntry} className="space-y-3">
          <div>
            <label
              htmlFor="stake-proj"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.curations.projectLabel}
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
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="stake-amt"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.curations.amountMin5Label.replace("{amount}", dict.wallet.amount)}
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
                {dict.curations.referralPctLabel.replace("{referral}", dict.curations.referral)}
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
              {dict.wallet.note}
            </label>
            <textarea
              id="stake-note"
              rows={2}
              value={entryNote}
              onChange={(e) => setEntryNote(e.target.value)}
              placeholder={dict.curations.notePlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={stakeBusy}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            {stakeBusy ? dict.common.loading : dict.curations.stakeAddPick}
          </button>
        </form>
      </DialogModal>
    </div>
  );
}

export default function CurationsPage() {
  return (
    <Suspense fallback={<div className="hw-plate h-96 animate-pulse" />}>
      <CurationsPageInner />
    </Suspense>
  );
}
