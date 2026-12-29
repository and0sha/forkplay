"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { BarChart3 } from "lucide-react";
import type {
  AnalyticsWindow,
  CreatorAnalyticsResponse,
  ProjectAnalyticsResponse,
} from "@forkplay/shared";
import { api } from "@/lib/api";
import { cn, formatUsdc, resolveIntlLocale } from "@/lib/utils";
import { LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { RetentionCohortChart } from "@/components/RetentionCohortChart";
import { RevenueSankeyChart } from "@/components/RevenueSankeyChart";
import { playKeyClick } from "@/lib/sfx";

const WINDOWS: Array<{ id: AnalyticsWindow; label: string }> = [
  { id: "7d", label: "7D" },
  { id: "30d", label: "30D" },
  { id: "90d", label: "90D" },
  { id: "all", label: "ALL" },
];

export function CreatorAnalyticsSection({
  projectSlug,
  creatorHandleOrId,
  defaultWindow = "30d",
  layout = "hub",
}: {
  projectSlug?: string;
  creatorHandleOrId?: string;
  defaultWindow?: AnalyticsWindow;
  layout?: "hub" | "full";
}) {
  const { locale, dict } = useT();
  const pctFmt = new Intl.NumberFormat(resolveIntlLocale(locale), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const [windowKey, setWindowKey] = useState<AnalyticsWindow>(defaultWindow);
  const [data, setData] = useState<ProjectAnalyticsResponse | CreatorAnalyticsResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadAnalytics = useCallback(async () => {
    if (!projectSlug && !creatorHandleOrId) {
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = projectSlug
        ? await api.getProjectAnalytics(projectSlug, windowKey)
        : await api.getCreatorAnalytics(creatorHandleOrId!, windowKey);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load analytics");
    } finally {
      setLoading(false);
    }
  }, [projectSlug, creatorHandleOrId, windowKey]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  if (!projectSlug && !creatorHandleOrId) {
    return null;
  }

  return (
    <section className="space-y-4" aria-labelledby="creator-analytics-heading">
      <div className="hw-plate flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-5 w-5 text-[#a33000]" aria-hidden="true" />
          <h2
            id="creator-analytics-heading"
            className="font-mono text-sm font-bold uppercase tracking-wider text-[#181a1d]"
          >
            {dict.analytics.analytics}
          </h2>
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Analytics window">
          {WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              data-active={windowKey === w.id}
              onClick={() => {
                playKeyClick();
                setWindowKey(w.id);
              }}
              className={cn(
                "hw-btn-pill min-h-8 rounded-lg px-3 font-mono text-xs font-bold uppercase",
              )}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-xl border border-[#d67a8a] bg-[#fde2e6] px-4 py-3 text-xs font-medium text-[#841426]"
        >
          {error}
        </div>
      ) : null}

      {loading && !data ? (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="hw-plate h-72 animate-pulse" />
          <div className="hw-plate h-72 animate-pulse" />
        </div>
      ) : data ? (
        <>
          {/* Exact Micro-USDC KPI Telemetry Strip */}
          <div className={cn("grid gap-3 sm:grid-cols-2", layout === "full" && "lg:grid-cols-4")}>
            <LcdReadout
              label="Creator Net"
              value={formatUsdc(data.summary.totalCreatorNetUsdc, 2, locale)}
              sublabel={`${data.summary.totalEntriesCount} entries`}
              ledColor="orange"
            />
            <LcdReadout
              label={dict.analytics.directUsdc}
              value={formatUsdc(data.summary.directCreatorUsdc, 2, locale)}
              sublabel="Primary"
              ledColor="orange"
            />
            <LcdReadout
              label={dict.analytics.forkRoyalties}
              value={formatUsdc(data.summary.forkUpstreamUsdc, 2, locale)}
              sublabel={`${data.forkInflows.length} forks`}
              ledColor="yellow"
            />
            <LcdReadout
              label={dict.analytics.curatorPool}
              value={formatUsdc(data.summary.curatorFeeUsdc, 2, locale)}
              sublabel={`Gross ${formatUsdc(data.summary.curatorReferredGrossUsdc, 2, locale)}`}
              ledColor="green"
            />
          </div>

          {/* Sankey Revenue Graph + D1/D7/D30 Retention Cohorts */}
          <div className={cn("grid gap-4", layout === "full" ? "xl:grid-cols-2" : "grid-cols-1")}>
            <RevenueSankeyChart
              sankey={data.sankey}
              curatorReferredGrossUsdc={data.summary.curatorReferredGrossUsdc}
            />
            <RetentionCohortChart retention={data.retention} />
          </div>

          {/* Fork Inflow & Rail Breakdown Strips */}
          {data.forkInflows.length > 0 || data.railBreakdown.length > 0 ? (
            <div className="grid gap-4 md:grid-cols-2">
              {data.forkInflows.length > 0 ? (
                <div className="hw-plate p-4">
                  <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                    {dict.analytics.forkRoyalties}
                  </h3>
                  <ul className="mt-2.5 space-y-2 text-xs">
                    {data.forkInflows.map((f) => (
                      <li
                        key={f.projectId}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2"
                      >
                        <div className="min-w-0">
                          <Link
                            href={`/projects/${encodeURIComponent(f.slug)}`}
                            className="truncate font-bold text-[#181a1d] hover:text-[#a33000]"
                          >
                            {f.title}
                          </Link>
                          <span className="ml-2 font-mono text-[10px] text-[#45494f]">
                            Hop {f.depth}
                          </span>
                        </div>
                        <span className="shrink-0 font-mono font-bold text-[#0b6b49]">
                          {formatUsdc(f.amountUsdc, 2, locale)} ({pctFmt.format(f.sharePct)}%)
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {data.railBreakdown.length > 0 ? (
                <div className="hw-plate p-4">
                  <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
                    Rails
                  </h3>
                  <ul className="mt-2.5 space-y-2 text-xs">
                    {data.railBreakdown.map((r) => {
                      const railLabel =
                        r.rail === "USDC_ONCHAIN"
                          ? dict.modals.usdc
                          : r.rail === "FIAT_ADAPTER"
                            ? dict.modals.card
                            : r.rail === "TELEGRAM_TRIBUTE"
                              ? dict.modals.tribute
                              : r.rail;
                      return (
                        <li
                          key={r.rail}
                          className="flex items-center justify-between gap-2 rounded-lg border border-[#bdbdb4] bg-[#f7f7f4] px-3 py-2 font-mono"
                        >
                          <span className="font-bold text-[#181a1d]">{railLabel}</span>
                          <span className="font-bold text-[#0b6b49]">
                            {formatUsdc(r.amountUsdc, 2, locale)} ({pctFmt.format(r.sharePct)}%)
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
