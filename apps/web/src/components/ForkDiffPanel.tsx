"use client";

import { useState } from "react";
import {
  FileCode2,
  GitCommitHorizontal,
  GitCompareArrows,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { ForkDiffResponse } from "@forkplay/shared";
import { getDictionary, type Locale } from "@forkplay/shared/i18n";
import { cn, resolveIntlLocale } from "@/lib/utils";
import { HardwarePanel } from "./HardwarePrimitives";

export interface ForkDiffPanelProps {
  diff: ForkDiffResponse | null;
  loading?: boolean;
  error?: string | null;
  onRefresh?: () => void;
  refreshing?: boolean;
  canRefresh?: boolean;
  locale?: Locale;
  className?: string;
}

function getFileStatusBadge(status: "added" | "modified" | "removed") {
  switch (status) {
    case "added":
      return {
        label: "ADD",
        className: "border-[#78a68a] bg-[#d4e8da] text-[#114429]",
      };
    case "removed":
      return {
        label: "DEL",
        className: "border-[#d67a8a] bg-[#fde2e6] text-[#841426]",
      };
    default:
      return {
        label: "MOD",
        className: "border-[#c9a32a] bg-[#fff1b8] text-[#5c3d00]",
      };
  }
}

export function ForkDiffPanel({
  diff,
  loading = false,
  error = null,
  onRefresh,
  refreshing = false,
  canRefresh = false,
  locale = "en",
  className,
}: ForkDiffPanelProps) {
  const dict = getDictionary(locale);
  const [wrapSnippets, setWrapSnippets] = useState(true);

  if (loading) {
    return <div className={cn("hw-plate h-64 animate-pulse", className)} />;
  }

  if (error) {
    return (
      <div
        role="alert"
        className={cn(
          "rounded-xl border border-[#d67a8a] bg-[#fde2e6] p-4 font-mono text-xs text-[#841426]",
          className,
        )}
      >
        {error}
      </div>
    );
  }

  if (!diff) {
    return null;
  }

  const hasHooks =
    diff.hookChanges.added.length > 0 ||
    diff.hookChanges.removed.length > 0 ||
    diff.hookChanges.preserved.length > 0;

  return (
    <HardwarePanel
      header={dict.forks.forkDiff}
      rivets
      className={className}
      rightSlot={
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded border border-[#a8a89f] bg-[#f4f4f0] px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#2d3138]">
            <Sparkles className="h-3 w-3 text-[#a33000]" aria-hidden="true" />
            {diff.provider}
          </span>
          {canRefresh && onRefresh ? (
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="hw-btn-pill inline-flex min-h-7 items-center gap-1 rounded px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#181a1d]"
            >
              <RefreshCw
                className={cn("h-3 w-3", refreshing && "animate-spin")}
                aria-hidden="true"
              />
              {refreshing ? dict.common.loading : dict.forks.sync}
            </button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-4">
        {/* AI / Deterministic Summary */}
        <div className="hw-lcd p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] font-bold uppercase tracking-wider text-[#1f422c]">
            <span className="inline-flex items-center gap-1.5">
              <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />
              {diff.parentSlug} → {diff.childSlug}
            </span>
            <span>{new Date(diff.computedAt).toLocaleDateString(resolveIntlLocale(locale))}</span>
          </div>
          <p className="mt-2 font-mono text-xs leading-relaxed text-[#112418]">
            {diff.summaryText}
          </p>
        </div>

        {/* Before / After Visual Comparison */}
        {diff.beforeScreenshotUrl || diff.afterScreenshotUrl ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="min-w-0 rounded-xl border border-[#bdbdb4] bg-[#f4f4f0] p-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]">
                <span>{dict.forks.before}</span>
                <span className="truncate">{diff.parentSlug}</span>
              </div>
              <div className="aspect-video overflow-hidden rounded-lg border border-[#2c3036] bg-[#141619]">
                {diff.beforeScreenshotUrl ? (
                  <img
                    src={diff.beforeScreenshotUrl}
                    alt={`${diff.parentSlug} ${dict.forks.before}`}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center font-mono text-[11px] uppercase text-[#8f96a3]">
                    {dict.forks.before}
                  </div>
                )}
              </div>
            </div>

            <div className="min-w-0 rounded-xl border border-[#bdbdb4] bg-[#f4f4f0] p-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 font-mono text-[10px] font-bold uppercase tracking-wider text-[#a33000]">
                <span>{dict.forks.after}</span>
                <span className="truncate">{diff.childSlug}</span>
              </div>
              <div className="aspect-video overflow-hidden rounded-lg border border-[#a33000] bg-[#141619]">
                {diff.afterScreenshotUrl ? (
                  <img
                    src={diff.afterScreenshotUrl}
                    alt={`${diff.childSlug} ${dict.forks.after}`}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center font-mono text-[11px] uppercase text-[#8f96a3]">
                    {dict.forks.after}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : null}

        {/* Modding Hook Deltas */}
        {hasHooks ? (
          <div className="space-y-2 rounded-xl border border-[#c4c4bb] bg-[#f7f7f4] p-3">
            <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]">
              {dict.forks.hooks}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {diff.hookChanges.added.map((hook) => (
                <span
                  key={`add-${hook}`}
                  className="rounded border border-[#78a68a] bg-[#d4e8da] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#114429]"
                >
                  + {hook}
                </span>
              ))}
              {diff.hookChanges.removed.map((hook) => (
                <span
                  key={`rem-${hook}`}
                  className="rounded border border-[#d67a8a] bg-[#fde2e6] px-2 py-0.5 font-mono text-[11px] font-semibold text-[#841426]"
                >
                  - {hook}
                </span>
              ))}
              {diff.hookChanges.preserved.map((hook) => (
                <span
                  key={`keep-${hook}`}
                  className="rounded border border-[#bdbdb4] bg-[#ecece5] px-2 py-0.5 font-mono text-[11px] text-[#3a3e44]"
                >
                  = {hook}
                </span>
              ))}
            </div>
          </div>
        ) : null}

        {/* File Deltas */}
        {diff.changedFiles.length > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]">
              <span className="flex items-center gap-1.5">
                <FileCode2 className="h-3.5 w-3.5 text-[#a33000]" aria-hidden="true" />
                <span>
                  {dict.forks.files} ({diff.changedFiles.length})
                </span>
              </span>
              <button
                type="button"
                aria-pressed={wrapSnippets}
                onClick={() => setWrapSnippets((w) => !w)}
                className="hw-btn-pill min-h-6 rounded px-2 py-0.5 font-mono text-[10px] font-bold uppercase text-[#2d3138]"
              >
                {wrapSnippets ? "Wrap: ON" : "Wrap: OFF"}
              </button>
            </div>
            <div className="divide-y divide-[#d4d4cc] rounded-xl border border-[#bdbdb4] bg-[#f7f7f4]">
              {diff.changedFiles.slice(0, 10).map((file) => {
                const badge = getFileStatusBadge(file.status);
                return (
                  <div key={file.path} className="min-w-0 px-3 py-2 font-mono text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cn(
                            "shrink-0 rounded border px-1.5 py-0.5 text-[9px] font-bold",
                            badge.className,
                          )}
                        >
                          {badge.label}
                        </span>
                        <span className="truncate font-semibold text-[#181a1d]">{file.path}</span>
                      </div>
                      <span className="shrink-0 text-[11px] tabular-nums">
                        <span className="text-[#0b6b49]">+{file.additions}</span>{" "}
                        <span className="text-[#841426]">-{file.deletions}</span>
                      </span>
                    </div>
                    {file.snippet ? (
                      <div
                        className={cn(
                          "mt-1 rounded bg-[#1c1f24] px-2 py-1 text-[11px] text-[#cde6d4]",
                          wrapSnippets
                            ? "whitespace-pre-wrap break-all"
                            : "overflow-x-auto whitespace-nowrap",
                        )}
                      >
                        {file.snippet}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Commits */}
        {diff.commits.length > 0 ? (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-mono text-[10px] font-bold uppercase tracking-wider text-[#45494f]">
              <GitCommitHorizontal className="h-3.5 w-3.5 text-[#0b6b49]" aria-hidden="true" />
              <span>Commits ({diff.commits.length})</span>
            </div>
            <ul className="space-y-1.5 font-mono text-xs">
              {diff.commits.slice(0, 5).map((commit) => (
                <li
                  key={commit.sha}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[#c4c4bb] bg-[#f7f7f4] px-3 py-1.5"
                >
                  <span className="min-w-0 truncate text-[#181a1d]">
                    <span className="mr-2 font-bold text-[#a33000]">{commit.sha}</span>
                    {commit.message}
                  </span>
                  <span className="shrink-0 text-[10px] text-[#45494f]">{commit.author}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </HardwarePanel>
  );
}
