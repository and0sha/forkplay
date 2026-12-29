"use client";

import { useEffect, useMemo, useState } from "react";
import type { RetentionAnalytics } from "@forkplay/shared";
import { cn, resolveIntlLocale } from "@/lib/utils";
import { LcdReadout } from "@/components/HardwarePrimitives";
import { useT } from "@/components/I18nProvider";
import { playKeyClick } from "@/lib/sfx";

function formatPct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${Math.round(rate * 100)}%`;
}

export function RetentionCohortChart({ retention }: { retention: RetentionAnalytics }) {
  const { locale, dict } = useT();
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const numberFmt = new Intl.NumberFormat(resolveIntlLocale(locale));

  useEffect(() => {
    setSelectedDay(null);
  }, [retention]);

  const d1Point = retention.curve.find((c) => c.day === 1);
  const d7Point = retention.curve.find((c) => c.day === 7);
  const d30Point = retention.curve.find((c) => c.day === 30);

  const chart = useMemo(() => {
    const width = 620;
    const height = 200;
    const padLeft = 42;
    const padRight = 22;
    const padTop = 20;
    const padBottom = 32;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const count = retention.curve.length;
    const coords = retention.curve.map((pt, idx) => {
      const x = count > 1 ? padLeft + (idx / (count - 1)) * plotW : padLeft + plotW / 2;
      const validRate = pt.rate !== null && Number.isFinite(pt.rate);
      const y = validRate ? padTop + (1 - Math.max(0, Math.min(1, pt.rate!))) * plotH : null;
      return { ...pt, x, y };
    });

    const validPts = coords.filter(
      (c): c is typeof c & { y: number } =>
        c.y !== null && Number.isFinite(c.x) && Number.isFinite(c.y),
    );

    const lineD =
      validPts.length >= 2
        ? validPts
            .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
            .join(" ")
        : "";

    const baselineY = padTop + plotH;
    const areaD =
      validPts.length >= 2
        ? `${lineD} L ${validPts[validPts.length - 1]!.x.toFixed(2)} ${baselineY.toFixed(2)} L ${validPts[0]!.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : "";

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      plotW,
      plotH,
      baselineY,
      coords,
      lineD,
      areaD,
    };
  }, [retention.curve]);

  const activePoint =
    selectedDay !== null
      ? (retention.curve.find((p) => p.day === selectedDay) ?? null)
      : (d7Point ?? retention.curve[0] ?? null);

  return (
    <div className="hw-plate relative min-w-0 p-4 sm:p-5">
      <span className="hw-rivet pointer-events-none left-2.5 top-2.5" aria-hidden="true" />
      <span className="hw-rivet pointer-events-none right-2.5 top-2.5" aria-hidden="true" />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-3">
        <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
          {dict.analytics.retention}
        </h3>
        <span className="font-mono text-[10px] font-bold uppercase text-[#4e5258]">
          {dict.analytics.verifiedPlayers}: {numberFmt.format(retention.totalVerifiedPlayers)}
        </span>
      </div>

      {/* D1 / D7 / D30 LCD Telemetry Tiles */}
      <div className="grid gap-3 sm:grid-cols-3">
        <LcdReadout
          label="D1"
          value={formatPct(d1Point?.rate ?? null)}
          sublabel={
            d1Point && d1Point.eligible > 0
              ? `${d1Point.retained}/${d1Point.eligible}`
              : dict.analytics.noCohort
          }
          ledColor={d1Point?.rate !== null && d1Point !== undefined ? "green" : undefined}
        />
        <LcdReadout
          label="D7"
          value={formatPct(d7Point?.rate ?? null)}
          sublabel={
            d7Point && d7Point.eligible > 0
              ? `${d7Point.retained}/${d7Point.eligible}`
              : dict.analytics.noCohort
          }
          ledColor={d7Point?.rate !== null && d7Point !== undefined ? "yellow" : undefined}
        />
        <LcdReadout
          label="D30"
          value={formatPct(d30Point?.rate ?? null)}
          sublabel={
            d30Point && d30Point.eligible > 0
              ? `${d30Point.retained}/${d30Point.eligible}`
              : dict.analytics.noCohort
          }
          ledColor={d30Point?.rate !== null && d30Point !== undefined ? "orange" : undefined}
        />
      </div>

      {/* Responsive SVG Retention Curve */}
      <div className="hw-well mt-4 overflow-x-auto p-2">
        <svg
          viewBox={`0 0 ${chart.width} ${chart.height}`}
          className="block h-auto min-w-[480px] w-full"
          role="img"
          aria-label="Verified player retention curve D0 through D30"
        >
          <rect width={chart.width} height={chart.height} fill="#f5f5f1" rx="6" />

          {[0, 0.25, 0.5, 0.75, 1].map((tick) => {
            const y = chart.padTop + (1 - tick) * chart.plotH;
            return (
              <g key={tick}>
                <line
                  x1={chart.padLeft}
                  x2={chart.width - chart.padRight}
                  y1={y}
                  y2={y}
                  stroke="rgba(24,26,29,0.12)"
                  strokeDasharray={tick === 0 ? undefined : "3 3"}
                />
                <text
                  x={chart.padLeft - 6}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-[#4e5258] font-mono text-[9px]"
                >
                  {Math.round(tick * 100)}%
                </text>
              </g>
            );
          })}

          {chart.areaD ? <path d={chart.areaD} fill="rgba(11,107,73,0.16)" /> : null}
          {chart.lineD ? (
            <path
              d={chart.lineD}
              fill="none"
              stroke="#0b6b49"
              strokeWidth={2.5}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {chart.coords.map((pt) => {
            const isActive = activePoint?.day === pt.day;
            return (
              <g key={pt.day}>
                <text
                  x={pt.x}
                  y={chart.height - 10}
                  textAnchor="middle"
                  className={cn(
                    "font-mono text-[10px] font-bold",
                    isActive ? "fill-[#c93b00]" : "fill-[#45494f]",
                  )}
                >
                  {pt.label}
                </text>
                {pt.y !== null ? (
                  <g
                    tabIndex={0}
                    role="button"
                    aria-label={`${pt.label}: ${formatPct(pt.rate)} (${pt.retained} of ${pt.eligible})`}
                    className="cursor-pointer focus-visible:outline-2 focus-visible:outline-[#c93b00]"
                    onMouseEnter={() => setSelectedDay(pt.day)}
                    onFocus={() => setSelectedDay(pt.day)}
                    onClick={() => {
                      playKeyClick();
                      setSelectedDay(pt.day);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        playKeyClick();
                        setSelectedDay(pt.day);
                      }
                    }}
                  >
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={isActive ? 6 : 4.5}
                      fill={isActive ? "#c93b00" : "#0b6b49"}
                      stroke="#f5f5f1"
                      strokeWidth={2}
                    />
                  </g>
                ) : (
                  <circle
                    cx={pt.x}
                    cy={chart.baselineY}
                    r={3}
                    fill="#bdbdb4"
                    aria-label={`${pt.label}: No cohort`}
                  />
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Live checkpoint LCD readout */}
      {activePoint ? (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-[#2d3138]">
          <span className="hw-lcd px-3 py-1" aria-live="polite">
            <strong>{activePoint.label}</strong>:{" "}
            {activePoint.rate !== null
              ? `${formatPct(activePoint.rate)} (${activePoint.retained}/${activePoint.eligible})`
              : dict.analytics.noEligibleCohort}
          </span>
          <span className="text-[10px] uppercase text-[#4e5258]">
            {dict.analytics.verifiedPlaySessions}
          </span>
        </div>
      ) : null}

      {/* Cohort Breakdown Table */}
      {retention.cohorts.length > 0 ? (
        <div className="table-wrapper mt-3 overflow-x-auto">
          <table>
            <thead>
              <tr className="text-left font-mono text-[10px] font-bold uppercase tracking-wider text-[#2d3138]">
                <th scope="col" className="whitespace-nowrap px-3 py-2">
                  {dict.analytics.cohort}
                </th>
                <th scope="col" className="px-3 py-2">
                  {dict.analytics.players}
                </th>
                <th scope="col" className="px-3 py-2">
                  D1
                </th>
                <th scope="col" className="px-3 py-2">
                  D7
                </th>
                <th scope="col" className="px-3 py-2">
                  D30
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#d4d4cc] font-mono text-xs">
              {retention.cohorts.slice(0, 6).map((row) => (
                <tr key={row.cohortDate}>
                  <th
                    scope="row"
                    className="whitespace-nowrap px-3 py-2 text-left font-semibold text-[#181a1d]"
                  >
                    {row.cohortDate}
                  </th>
                  <td className="px-3 py-2 text-[#45494f]">{row.players}</td>
                  <td className="px-3 py-2 font-bold text-[#0b6b49]">{formatPct(row.d1Rate)}</td>
                  <td className="px-3 py-2 font-bold text-[#5c3d00]">{formatPct(row.d7Rate)}</td>
                  <td className="px-3 py-2 font-bold text-[#a33000]">{formatPct(row.d30Rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
