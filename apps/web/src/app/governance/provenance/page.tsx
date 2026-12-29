"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, FileSearch, Gavel, GitFork, ShieldAlert } from "lucide-react";
import { type ForkType } from "@forkplay/shared";
import { api, type DisputeItem, type ProvenanceReportItem } from "@/lib/api";
import { cn, formatBps, formatRelativeDate } from "@/lib/utils";
import { DialogModal } from "@/components/DialogModal";
import { useT } from "@/components/I18nProvider";
import { useAuth } from "@/components/Providers";

export default function ProvenanceQueuePage() {
  const { user, openAuthModal } = useAuth();
  const { locale, dict } = useT();
  const [disputes, setDisputes] = useState<DisputeItem[]>([]);
  const [reports, setReports] = useState<ProvenanceReportItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  useEffect(() => {
    document.title = `${dict.provenance.title} — ForkPlay`;
  }, [dict.provenance.title]);

  // Scan trigger form
  const [scanSlug, setScanSlug] = useState("");
  const [scanBusy, setScanBusy] = useState(false);

  // Open Dispute form
  const [disputeSlug, setDisputeSlug] = useState("");
  const [disputeReason, setDisputeReason] = useState("");
  const [disputeBusy, setDisputeBusy] = useState(false);

  // Moderator Resolve Modal
  const [resolvingDispute, setResolvingDispute] = useState<DisputeItem | null>(null);
  const [outcome, setOutcome] = useState<
    "RESOLVED_PARASITE" | "RESOLVED_ATTACH_SPLIT" | "DISMISSED"
  >("RESOLVED_PARASITE");
  const [resolutionText, setResolutionText] = useState("");
  const [parentSlug, setParentSlug] = useState("");
  const [attachForkType, setAttachForkType] = useState<ForkType>("FORK");
  const [attachPct, setAttachPct] = useState("15");
  const [resolveBusy, setResolveBusy] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listDisputes();
      setDisputes(res.disputes);
      setReports(res.provenanceReports ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load provenance queue");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  async function handleRunScan(e: React.FormEvent) {
    e.preventDefault();
    setScanBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await api.scanProvenance(scanSlug.trim());
      setFeedback(
        res.isSuspectedParasite || res.suspectedParasite
          ? `Code similarity scan flagged "${scanSlug.trim()}" for review.`
          : `Provenance scan completed for "${scanSlug.trim()}" (${res.reports.length} comparisons).`,
      );
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Provenance scan failed");
    } finally {
      setScanBusy(false);
    }
  }

  async function handleCreateDispute(e: React.FormEvent) {
    e.preventDefault();
    setDisputeBusy(true);
    setError(null);
    try {
      await api.createDispute({
        projectSlug: disputeSlug.trim(),
        reason: disputeReason.trim(),
        evidenceJson: {},
      });
      setDisputeSlug("");
      setDisputeReason("");
      setFeedback("Dispute filed for moderator review.");
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open dispute");
    } finally {
      setDisputeBusy(false);
    }
  }

  async function handleResolveSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!resolvingDispute) return;
    setResolveBusy(true);
    setResolveError(null);
    try {
      const pct = Number.parseFloat(attachPct);
      const upstreamBps = Math.max(
        0,
        Math.min(5000, Math.round((Number.isFinite(pct) ? pct : 15) * 100)),
      );

      await api.resolveDispute(resolvingDispute.id, {
        outcome,
        resolution: resolutionText.trim(),
        ...(outcome === "RESOLVED_ATTACH_SPLIT"
          ? {
              parentProjectSlug: parentSlug.trim(),
              forkType: attachForkType,
              upstreamBps,
            }
          : {}),
      });
      setResolvingDispute(null);
      setResolveError(null);
      setResolutionText("");
      setFeedback(`Dispute resolved with outcome: ${outcome}.`);
      await loadQueue();
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : "Moderator resolution failed");
    } finally {
      setResolveBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="hw-plate p-5">
        <h1 className="flex items-center gap-2.5 text-2xl font-bold text-[#181a1d] sm:text-3xl">
          <ShieldAlert className="h-6 w-6 text-[#b81d35]" aria-hidden="true" />
          <span>{dict.provenance.title}</span>
        </h1>
        <p className="mt-1 text-sm text-[#45494f]">{dict.provenance.subtitle}</p>
      </div>

      {!user ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#c9a32a] bg-[#fff1b8] p-4 text-sm font-medium text-[#5c3d00]">
          <span>{dict.provenance.signInPrompt}</span>
          <button
            type="button"
            onClick={openAuthModal}
            className="hw-btn-orange inline-flex min-h-9 items-center rounded-lg px-4 py-1.5 font-mono text-xs font-bold uppercase"
          >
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

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Run Provenance Scan */}
        <section className="hw-plate p-5">
          <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
            <FileSearch className="h-4 w-4 text-[#a33000]" aria-hidden="true" />
            {dict.provenance.reports}
          </h2>
          <form onSubmit={handleRunScan} className="mt-3 flex flex-wrap gap-2">
            <label htmlFor="scan-slug" className="visually-hidden">
              {dict.provenance.scanPlaceholder}
            </label>
            <input
              id="scan-slug"
              required
              value={scanSlug}
              onChange={(e) => setScanSlug(e.target.value)}
              placeholder={dict.provenance.scanPlaceholder}
              className="hw-input min-h-10 min-w-0 flex-1 px-3 font-mono text-sm"
            />
            <button
              type="submit"
              disabled={scanBusy || !user}
              className="hw-btn-orange min-h-10 rounded-lg px-4 font-mono text-xs font-bold uppercase"
            >
              {scanBusy ? dict.common.loading : dict.provenance.scan}
            </button>
          </form>
        </section>

        {/* File New Dispute */}
        <section className="hw-plate p-5">
          <h2 className="flex items-center gap-2 font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
            <Gavel className="h-4 w-4 text-[#b81d35]" aria-hidden="true" />
            {dict.provenance.openDispute}
          </h2>
          <form
            onSubmit={handleCreateDispute}
            className="mt-3 grid gap-2 sm:grid-cols-[1fr_2fr_auto]"
          >
            <input
              aria-label={dict.provenance.scanPlaceholder}
              required
              value={disputeSlug}
              onChange={(e) => setDisputeSlug(e.target.value)}
              placeholder={dict.provenance.scanPlaceholder}
              className="hw-input min-h-10 px-3 font-mono text-xs"
            />
            <input
              aria-label={dict.provenance.disputeReasonPlaceholder}
              required
              minLength={10}
              value={disputeReason}
              onChange={(e) => setDisputeReason(e.target.value)}
              placeholder={dict.provenance.disputeReasonPlaceholder}
              className="hw-input min-h-10 px-3 text-xs"
            />
            <button
              type="submit"
              disabled={disputeBusy || !user}
              className="hw-btn-dark min-h-10 rounded-lg px-3 font-mono text-xs font-bold uppercase"
            >
              {disputeBusy ? dict.common.loading : dict.provenance.fileDispute}
            </button>
          </form>
        </section>
      </div>

      {/* Disputes Queue */}
      <section className="space-y-4">
        <h2 className="font-mono text-base font-bold uppercase tracking-wider text-[#181a1d]">
          {dict.provenance.disputes} ({disputes.length})
        </h2>
        {loading ? (
          <div className="hw-plate h-48 animate-pulse" />
        ) : disputes.length === 0 ? (
          <div className="hw-plate p-6 text-sm text-[#45494f]">{dict.provenance.emptyQueue}</div>
        ) : (
          <div className="space-y-3">
            {disputes.map((d) => {
              const pr = d.provenanceReport;
              const isOpen = d.status === "OPEN" || d.status === "UNDER_REVIEW";
              return (
                <article key={d.id} className="hw-plate p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={cn(
                            "rounded border px-2 py-0.5 font-mono text-[10px] font-bold uppercase",
                            isOpen
                              ? "border-[#d67a8a] bg-[#fde2e6] text-[#841426]"
                              : "border-[#78a68a] bg-[#d4e8da] text-[#114429]",
                          )}
                        >
                          {d.status}
                        </span>
                        {d.project ? (
                          <Link
                            href={`/projects/${encodeURIComponent(d.project.slug)}`}
                            className="text-base font-bold text-[#181a1d] hover:text-[#a33000]"
                          >
                            {d.project.title} ({d.project.slug})
                          </Link>
                        ) : null}
                        <span className="font-mono text-xs text-[#45494f]">
                          {dict.provenance.filedPrefix} {formatRelativeDate(d.createdAt, locale)}
                        </span>
                      </div>

                      <p className="text-sm text-[#2d3138]">{d.reason}</p>

                      {pr ? (
                        <div className="hw-lcd flex flex-wrap gap-4 px-3.5 py-2 font-mono text-xs">
                          <span className="text-[#841426]">
                            {dict.provenance.codeOverlap}{" "}
                            <strong>{(pr.jaccardScore * 100).toFixed(1)}%</strong>{" "}
                            {dict.provenance.jaccardHint}
                          </span>
                          <span className="text-[#5c3d00]">
                            {dict.provenance.fingerprintDistance}{" "}
                            <strong>
                              {pr.simhashDistance} {dict.provenance.bitsUnit}
                            </strong>{" "}
                            {dict.provenance.lowerCloser}
                          </span>
                          <span>
                            {dict.provenance.githubLineage}{" "}
                            <strong>
                              {pr.githubLineageMatch
                                ? dict.provenance.matched
                                : dict.provenance.missing}
                            </strong>
                          </span>
                          <span>
                            {dict.provenance.verdictLabel} <strong>{pr.verdict}</strong>
                          </span>
                        </div>
                      ) : null}

                      {d.resolution ? (
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-[#0b6b49]">
                          <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                          <span>
                            {dict.provenance.resolutionPrefix} {d.resolution}
                          </span>
                        </div>
                      ) : null}
                    </div>

                    {isOpen && user?.isModerator ? (
                      <button
                        type="button"
                        onClick={() => {
                          setResolveError(null);
                          setResolvingDispute(d);
                        }}
                        className="hw-btn-yellow inline-flex min-h-10 items-center gap-1.5 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
                      >
                        <Gavel className="h-4 w-4" aria-hidden="true" />
                        {dict.provenance.resolve}
                      </button>
                    ) : isOpen ? (
                      <span className="rounded border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-1.5 font-mono text-[11px] text-[#45494f]">
                        {dict.provenance.pendingModReview}
                      </span>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {reports.length > 0 ? (
        <section className="space-y-3">
          <h2 className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]">
            {dict.provenance.recentReports}
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {reports.map((r) => (
              <div key={r.id} className="hw-plate p-4 font-mono text-xs">
                <div className="flex justify-between gap-2">
                  <span className="truncate font-bold text-[#181a1d]">
                    {r.candidateProject?.slug || r.candidateProjectId} →{" "}
                    {r.matchedProject?.slug || r.matchedProjectId}
                  </span>
                  <span className="shrink-0 font-bold text-[#b81d35]">{r.verdict}</span>
                </div>
                <div className="mt-1 text-[#45494f]">
                  {dict.provenance.overlapLabel} {(r.jaccardScore * 100).toFixed(1)}% ·{" "}
                  {dict.provenance.fpDistLabel} {r.simhashDistance} / 64
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Moderator Resolution Modal */}
      <DialogModal
        open={Boolean(resolvingDispute)}
        onClose={() => {
          setResolvingDispute(null);
          setResolveError(null);
        }}
        title={dict.provenance.modalTitle}
        subtitle={dict.provenance.modalSubtitle}
        error={resolveError}
      >
        <form onSubmit={handleResolveSubmit} className="space-y-3">
          <div>
            <label
              htmlFor="res-outcome"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.provenance.outcomeLabel}
            </label>
            <select
              id="res-outcome"
              value={outcome}
              onChange={(e) =>
                setOutcome(
                  e.target.value as "RESOLVED_PARASITE" | "RESOLVED_ATTACH_SPLIT" | "DISMISSED",
                )
              }
              className="hw-input min-h-10 w-full px-3 text-sm"
            >
              <option value="RESOLVED_PARASITE">{dict.provenance.outcomeParasite}</option>
              <option value="RESOLVED_ATTACH_SPLIT">{dict.provenance.outcomeAttachSplit}</option>
              <option value="DISMISSED">{dict.provenance.outcomeDismiss}</option>
            </select>
          </div>

          {outcome === "RESOLVED_ATTACH_SPLIT" ? (
            <div className="hw-well grid grid-cols-1 gap-2 p-3 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="res-parent"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  {dict.provenance.parentSlugLabel}
                </label>
                <input
                  id="res-parent"
                  required
                  value={parentSlug}
                  onChange={(e) => setParentSlug(e.target.value)}
                  placeholder="coral-drift"
                  className="hw-input min-h-9 w-full px-2 font-mono text-xs"
                />
              </div>
              <div>
                <label
                  htmlFor="res-forktype"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  {dict.provenance.forkTypeLabel}
                </label>
                <select
                  id="res-forktype"
                  value={attachForkType}
                  onChange={(e) => setAttachForkType(e.target.value as ForkType)}
                  className="hw-input min-h-9 w-full px-2 text-xs"
                >
                  <option value="FORK">{dict.forks.fork}</option>
                  <option value="MOD">{dict.forks.mod}</option>
                  <option value="TOTAL_CONVERSION">{dict.forks.totalConversion}</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="res-pct"
                  className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
                >
                  {dict.provenance.upstreamPctLabel}
                </label>
                <input
                  id="res-pct"
                  type="number"
                  min={1}
                  max={50}
                  step={0.5}
                  value={attachPct}
                  onChange={(e) => setAttachPct(e.target.value)}
                  className="hw-input min-h-9 w-full px-2 font-mono text-xs"
                />
                <span className="mt-0.5 block font-mono text-[10px] text-[#45494f]">
                  {formatBps(Math.round((Number.parseFloat(attachPct) || 15) * 100))}
                </span>
              </div>
            </div>
          ) : null}

          <div>
            <label
              htmlFor="res-notes"
              className="mb-1 block font-mono text-[10px] font-bold uppercase text-[#45494f]"
            >
              {dict.provenance.rationaleLabel}
            </label>
            <textarea
              id="res-notes"
              required
              minLength={3}
              rows={3}
              value={resolutionText}
              onChange={(e) => setResolutionText(e.target.value)}
              placeholder={dict.provenance.rationalePlaceholder}
              className="hw-input w-full px-3 py-2 text-sm"
            />
          </div>

          <button
            type="submit"
            disabled={resolveBusy}
            className="hw-btn-orange inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg px-4 py-2 font-mono text-xs font-bold uppercase"
          >
            <GitFork className="h-4 w-4" aria-hidden="true" />
            {resolveBusy ? dict.common.loading : dict.common.confirm}
          </button>
        </form>
      </DialogModal>
    </div>
  );
}
