"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarClock, GitPullRequest, PlusCircle, Trophy } from "lucide-react";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import {
  bountyEscrowAbi,
  mockUsdcAbi,
  parseUsdcToBaseUnits,
  type BountyStatus,
} from "@forkplay/shared";
import { api, type BountyListItem, type ProjectListItem } from "@/lib/api";
import { cn, formatRelativeDate, formatUsdc, getBountyStatusMeta } from "@/lib/utils";
import { DialogModal } from "@/components/DialogModal";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function BountiesPage() {
  const { user, contracts, openAuthModal, refreshChainBalances } = useAuth();
  const { locale, dict } = useT();
  const { address: walletAddress } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();

  useEffect(() => {
    document.title = "Bounties — ForkPlay";
  }, []);

  const [bounties, setBounties] = useState<BountyListItem[]>([]);
  const [projects, setProjects] = useState<ProjectListItem[]>([]);
  const [statusFilter, setStatusFilter] = useState<BountyStatus | "">("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Create Bounty dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedSlug, setSelectedSlug] = useState("");
  const [issueOwner, setIssueOwner] = useState("");
  const [issueRepo, setIssueRepo] = useState("");
  const [issueNumber, setIssueNumber] = useState("");
  const [bountyTitle, setBountyTitle] = useState("");
  const [bountyDesc, setBountyDesc] = useState("");
  const [deadlineStr, setDeadlineStr] = useState(() => {
    const d = new Date(Date.now() + 14 * 86400 * 1000);
    return d.toISOString().slice(0, 16);
  });
  const [initialAmount, setInitialAmount] = useState("50");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [failedFundingBountyId, setFailedFundingBountyId] = useState<string | null>(null);
  const projectInitRef = useRef(false);

  useEffect(() => {
    document.title = `${dict.bounties.title} — ForkPlay`;
  }, [dict.bounties.title]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [bountyList, projectList] = await Promise.all([
        api.listBounties(statusFilter ? { status: statusFilter } : undefined),
        api.listProjects().catch(() => [] as ProjectListItem[]),
      ]);
      setBounties(bountyList);
      setProjects(projectList);
      if (projectList.length > 0 && !projectInitRef.current) {
        projectInitRef.current = true;
        const first = projectList[0]!;
        setSelectedSlug(first.slug);
        setIssueOwner(first.githubOwner);
        setIssueRepo(first.githubRepo);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load bounties");
    } finally {
      setLoading(false);
    }
  }, [statusFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  function handleSelectProject(slug: string) {
    setSelectedSlug(slug);
    const match = projects.find((p) => p.slug === slug);
    if (match) {
      setIssueOwner(match.githubOwner);
      setIssueRepo(match.githubRepo);
    }
  }

  async function handleCreateBounty(e: React.FormEvent) {
    e.preventDefault();
    setCreateBusy(true);
    setCreateError(null);
    setFailedFundingBountyId(null);

    let createdBountyId: string | null = null;
    try {
      const parsedIssueNum = Number.parseInt(issueNumber, 10);
      if (!Number.isFinite(parsedIssueNum) || parsedIssueNum <= 0) {
        throw new Error("GitHub issue number must be a positive integer.");
      }

      const deadlineIso = new Date(deadlineStr).toISOString();
      const amountNum = Number.parseFloat(initialAmount || "0");

      // Step 1: Create bounty record and receive oracle EIP-712 creationSig
      const created = await api.createBounty({
        projectSlug: selectedSlug,
        githubIssueOwner: issueOwner.trim(),
        githubIssueRepo: issueRepo.trim(),
        githubIssueNumber: parsedIssueNum,
        title: bountyTitle.trim(),
        description: bountyDesc.trim(),
        deadline: deadlineIso,
      });
      createdBountyId = created.bounty.id;

      // Step 2: If initial amount > 0 and wallet connected, create + fund on-chain with createBountyWithSig
      if (amountNum > 0 && walletAddress && publicClient) {
        const amountUnits = parseUsdcToBaseUnits(initialAmount);
        const sig =
          created.bountyCreationSig ??
          (await api.createBountyCreationSig(created.bounty.id)).bountyCreationSig;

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

        const txHash = await writeContractAsync({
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
        await publicClient.waitForTransactionReceipt({ hash: txHash });

        await api.contributeBounty(created.bounty.id, {
          amountUsdc: initialAmount.trim(),
          txHash,
        });
        refreshChainBalances();
      }

      setCreateOpen(false);
      setIssueNumber("");
      setBountyTitle("");
      setBountyDesc("");
      await loadData();
    } catch (err) {
      if (createdBountyId) {
        setFailedFundingBountyId(createdBountyId);
      }
      setCreateError(err instanceof Error ? err.message : "Failed to create bounty");
    } finally {
      setCreateBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="hw-plate flex flex-wrap items-center justify-between gap-4 p-5">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
            <Trophy className="h-6 w-6 text-[#a33000]" aria-hidden="true" />
            <span>{dict.bounties.title}</span>
          </h1>
          <p className="mt-1 text-sm text-[#45494f]">{dict.bounties.subtitle}</p>
        </div>

        <button
          type="button"
          onClick={() => {
            if (!user) {
              openAuthModal();
            } else {
              setCreateError(null);
              setCreateOpen(true);
            }
          }}
          className="hw-btn-orange inline-flex min-h-10 items-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase tracking-wider"
        >
          <PlusCircle className="h-4 w-4" aria-hidden="true" />
          {dict.bounties.newBounty}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {(["", "OPEN", "PENDING_SETTLEMENT", "CLAIMED", "CANCELLED", "EXPIRED"] as const).map(
          (st) => (
            <button
              key={st || "ALL"}
              type="button"
              data-active={statusFilter === st ? "true" : undefined}
              onClick={() => setStatusFilter(st)}
              className={cn(
                "hw-btn-pill min-h-8 rounded-full px-3.5 py-1.5 font-mono text-[11px] font-bold uppercase",
                statusFilter === st && "border-[#a33000] text-[#a33000]",
              )}
            >
              {st ? getBountyStatusMeta(st, locale).label : dict.bounties.allBounties}
            </button>
          ),
        )}
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-4 text-sm font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {[1, 2].map((i) => (
            <div key={i} className="hw-plate h-44 animate-pulse" />
          ))}
        </div>
      ) : bounties.length === 0 ? (
        <div className="hw-plate p-8 text-center text-sm text-[#45494f]">
          {dict.bounties.emptyFilter}
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {bounties.map((bounty) => {
            const st = getBountyStatusMeta(bounty.status, locale);
            return (
              <article
                key={bounty.id}
                className="hw-plate flex min-w-0 flex-col justify-between p-5 transition hover:-translate-y-0.5"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={cn(
                        "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                        st.className,
                      )}
                    >
                      {st.label}
                    </span>
                    <span className="hw-lcd px-3 py-1 font-mono text-base font-bold text-[#112418]">
                      {formatUsdc(bounty.totalEscrowedUsdc, 2, locale)} USDC
                    </span>
                  </div>

                  <h2 className="mt-3 text-lg font-bold text-[#181a1d]">
                    <Link
                      href={`/bounties/${encodeURIComponent(bounty.id)}`}
                      className="hover:text-[#a33000]"
                    >
                      {bounty.title}
                    </Link>
                  </h2>
                  <p className="mt-1 line-clamp-2 text-xs text-[#45494f]">{bounty.description}</p>
                </div>

                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[#c4c4bb] pt-3 text-xs">
                  <div className="min-w-0 space-y-0.5 font-mono text-[#45494f]">
                    <div className="truncate font-semibold text-[#181a1d]">
                      {bounty.githubIssueOwner}/{bounty.githubIssueRepo}#{bounty.githubIssueNumber}
                    </div>
                    <div className="flex items-center gap-1 text-[11px]">
                      <CalendarClock className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                      <span>
                        {dict.bounties.deadline}: {formatRelativeDate(bounty.deadline, locale)}
                      </span>
                    </div>
                  </div>
                  <Link
                    href={`/bounties/${encodeURIComponent(bounty.id)}`}
                    className="hw-btn-dark inline-flex min-h-8 items-center gap-1.5 rounded-lg px-3.5 py-1.5 font-mono text-[11px] font-bold uppercase"
                  >
                    <GitPullRequest className="h-3.5 w-3.5 text-[#ffd400]" aria-hidden="true" />
                    {dict.common.open}
                  </Link>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <DialogModal
        open={createOpen}
        onClose={() => {
          setCreateOpen(false);
          setCreateError(null);
        }}
        title={dict.bounties.newBounty}
        subtitle={dict.bounties.createSubtitle}
      >
        <form onSubmit={handleCreateBounty} className="space-y-3">
          {createError ? (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-[#d67a8a] bg-[#fde2e6] p-3 text-xs font-medium text-[#841426]"
            >
              <div>{createError}</div>
              {failedFundingBountyId ? (
                <Link
                  href={`/bounties/${encodeURIComponent(failedFundingBountyId)}`}
                  className="hw-btn-orange inline-flex min-h-8 items-center rounded-md px-3 py-1 font-mono text-[11px] font-bold uppercase"
                >
                  {dict.bounties.fund} →
                </Link>
              ) : null}
            </div>
          ) : null}

          {Number.parseFloat(initialAmount || "0") > 0 && !walletAddress ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#c9a32a] bg-[#fff1b8] p-3 text-xs font-medium text-[#5c3d00]"
            >
              <span>
                {dict.wallet.connect} ({formatUsdc(initialAmount)} USDC) —{" "}
                {dict.bounties.connectNotice}
              </span>
              <button
                type="button"
                onClick={openAuthModal}
                className="hw-btn-pill min-h-7 rounded px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
              >
                {dict.common.connect}
              </button>
            </div>
          ) : null}

          <div>
            <label
              htmlFor="bounty-proj"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.bounties.projectLabel}
            </label>
            <select
              id="bounty-proj"
              required
              value={selectedSlug}
              onChange={(e) => handleSelectProject(e.target.value)}
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.title} ({p.slug})
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label
                htmlFor="bounty-owner"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.bounties.githubOwner}
              </label>
              <input
                id="bounty-owner"
                required
                readOnly
                value={issueOwner}
                className="hw-input min-h-10 w-full bg-[#ecece6] px-3 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="bounty-repo"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.bounties.githubRepo}
              </label>
              <input
                id="bounty-repo"
                required
                readOnly
                value={issueRepo}
                className="hw-input min-h-10 w-full bg-[#ecece6] px-3 font-mono text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="bounty-issue"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.bounties.issueNumber}
              </label>
              <input
                id="bounty-issue"
                type="number"
                min={1}
                required
                value={issueNumber}
                onChange={(e) => setIssueNumber(e.target.value)}
                placeholder="101"
                className="hw-input min-h-10 w-full px-3 font-mono text-xs"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="bounty-title"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.bounties.bountyTitle}
            </label>
            <input
              id="bounty-title"
              required
              minLength={3}
              value={bountyTitle}
              onChange={(e) => setBountyTitle(e.target.value)}
              placeholder={dict.bounties.bountyTitlePlaceholder}
              className="hw-input min-h-10 w-full px-3 text-sm"
            />
          </div>

          <div>
            <label
              htmlFor="bounty-desc"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.bounties.acceptanceCriteria}
            </label>
            <textarea
              id="bounty-desc"
              required
              minLength={10}
              rows={3}
              value={bountyDesc}
              onChange={(e) => setBountyDesc(e.target.value)}
              placeholder={dict.bounties.acceptancePlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="bounty-deadline"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.bounties.deadline}
              </label>
              <input
                id="bounty-deadline"
                type="datetime-local"
                required
                value={deadlineStr}
                onChange={(e) => setDeadlineStr(e.target.value)}
                className="hw-input min-h-10 w-full px-3 text-xs"
              />
            </div>
            <div>
              <label
                htmlFor="bounty-init-usdc"
                className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
              >
                {dict.bounties.initialUsdc}
              </label>
              <input
                id="bounty-init-usdc"
                value={initialAmount}
                onChange={(e) => setInitialAmount(e.target.value)}
                className="hw-input min-h-10 w-full px-3 font-mono text-sm"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={createBusy}
            className="hw-btn-orange min-h-10 w-full rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            {createBusy ? dict.common.loading : dict.publish.publishNow}
          </button>
        </form>
      </DialogModal>
    </div>
  );
}
