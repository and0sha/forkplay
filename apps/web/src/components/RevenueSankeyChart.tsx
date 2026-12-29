"use client";

import { useEffect, useId, useMemo, useState } from "react";
import type { SankeyGraph, SankeyLink, SankeyNode } from "@forkplay/shared";
import { cn, formatUsdc } from "@/lib/utils";
import { useT } from "@/components/I18nProvider";
import { playKeyClick } from "@/lib/sfx";

const CATEGORY_COLORS: Record<
  SankeyNode["category"],
  { fill: string; stroke: string; pill: string }
> = {
  direct: {
    fill: "#c93b00",
    stroke: "#8f2600",
    pill: "border-[#c93b00] bg-[#fff3ec] text-[#8f2600]",
  },
  fork_upstream: {
    fill: "#ffd400",
    stroke: "#9e7b00",
    pill: "border-[#c9a32a] bg-[#fff7d6] text-[#5c3d00]",
  },
  curator: {
    fill: "#0b6b49",
    stroke: "#074d34",
    pill: "border-[#78a68a] bg-[#d4e8da] text-[#114429]",
  },
  payout: {
    fill: "#25282c",
    stroke: "#121417",
    pill: "border-[#9c9c92] bg-[#e5e5df] text-[#181a1d]",
  },
};

interface LayoutNode extends SankeyNode {
  x: number;
  y: number;
  w: number;
  h: number;
  labelY: number;
  valueNum: number;
}

interface LayoutLink extends SankeyLink {
  pathD: string;
  opacity: number;
}

function truncateLabel(text: string, maxLen = 18): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function safeMicroToNumber(microStr: string): number {
  try {
    const val = Number(BigInt(microStr)) / 1_000_000;
    return Number.isFinite(val) && val > 0 ? val : 0;
  } catch {
    return 0;
  }
}

export function RevenueSankeyChart({
  sankey,
  curatorReferredGrossUsdc,
}: {
  sankey: SankeyGraph;
  curatorReferredGrossUsdc?: string;
}) {
  const { locale, dict } = useT();
  const gridId = useId();
  const [activeSelection, setActiveSelection] = useState<{
    kind: "node" | "link";
    id: string;
    label: string;
    amountUsdc: string;
    sharePct: number;
  } | null>(null);

  useEffect(() => {
    setActiveSelection(null);
  }, [sankey]);

  const getNodeLabel = (node: SankeyNode): string => {
    if (node.category === "direct") return dict.analytics.directUsdc;
    if (node.id === "chan:upstream") return dict.analytics.forkRoyalties;
    if (node.category === "curator") return dict.analytics.curatorPool;
    return node.label;
  };

  const layout = useMemo(() => {
    const width = 680;
    const topPad = 44;
    const bottomPad = 20;
    if (sankey.nodes.length === 0 || sankey.links.length === 0) {
      return { width, height: 296, nodes: [] as LayoutNode[], links: [] as LayoutLink[] };
    }

    const colNodes: Record<0 | 1 | 2, SankeyNode[]> = { 0: [], 1: [], 2: [] };
    for (const node of sankey.nodes) {
      colNodes[node.column].push(node);
    }

    const maxEndColCount = Math.max(colNodes[0].length, colNodes[2].length, 1);
    const height = Math.max(296, topPad + bottomPad + maxEndColCount * 44);
    const usableH = height - topPad - bottomPad;

    const colX: Record<0 | 1 | 2, number> = { 0: 152, 1: 330, 2: 508 };
    const nodeWidth = 20;

    const nodeValues = new Map<string, number>();
    for (const n of sankey.nodes) {
      nodeValues.set(n.id, safeMicroToNumber(n.amountMicroUsdc));
    }

    // Scale factor uses the column with the largest sum + gap budget so all columns fit cleanly
    let maxColTotal = 0;
    for (const col of [0, 1, 2] as const) {
      const sum = colNodes[col].reduce((acc, n) => acc + (nodeValues.get(n.id) ?? 0), 0);
      if (sum > maxColTotal) maxColTotal = sum;
    }

    if (maxColTotal <= 0) {
      return { width, height, nodes: [] as LayoutNode[], links: [] as LayoutLink[] };
    }

    const maxGapBudget = Math.max(
      0,
      ...[0, 1, 2].map((col) => Math.max(0, colNodes[col as 0 | 1 | 2].length - 1) * 24),
    );
    const scaleableH = Math.max(60, usableH - maxGapBudget);
    const pxPerUsdc = scaleableH / maxColTotal;

    const layoutNodesById = new Map<string, LayoutNode>();
    const laidOutNodes: LayoutNode[] = [];

    for (const col of [0, 1, 2] as const) {
      const list = colNodes[col];
      if (list.length === 0) continue;

      const minGap = col === 1 ? 18 : 8;
      const rawHeights = list.map((n) => Math.max(14, (nodeValues.get(n.id) ?? 0) * pxPerUsdc));
      const totalRawH = rawHeights.reduce((a, b) => a + b, 0);
      const gap =
        list.length > 1
          ? Math.min(26, Math.max(minGap, (usableH - totalRawH) / (list.length - 1)))
          : 0;
      const compression =
        totalRawH + gap * Math.max(0, list.length - 1) > usableH
          ? (usableH - gap * Math.max(0, list.length - 1)) / Math.max(1, totalRawH)
          : 1;

      const finalHeights = rawHeights.map((h) => Math.max(8, h * compression));
      const stackH = finalHeights.reduce((a, b) => a + b, 0) + gap * Math.max(0, list.length - 1);
      let cursorY = topPad + Math.max(0, (usableH - stackH) / 2);

      list.forEach((n, idx) => {
        const h = Number.isFinite(finalHeights[idx]) ? finalHeights[idx]! : 14;
        const laid: LayoutNode = {
          ...n,
          x: colX[col],
          y: cursorY,
          w: nodeWidth,
          h,
          labelY: cursorY + h / 2,
          valueNum: nodeValues.get(n.id) ?? 0,
        };
        layoutNodesById.set(n.id, laid);
        laidOutNodes.push(laid);
        cursorY += h + gap;
      });
    }

    // Post-layout label y-separation relaxation pass (>= 38px gap in columns 0 and 2 for 2-line labels)
    const minLabelGap = 38;
    const minLabelY = topPad + 14;
    const maxLabelY = height - bottomPad - 14;
    for (const col of [0, 2] as const) {
      const colList = laidOutNodes
        .filter((n) => n.column === col)
        .sort((a, b) => a.labelY - b.labelY);
      if (colList.length <= 1) continue;
      for (let i = 1; i < colList.length; i++) {
        const prev = colList[i - 1]!;
        const curr = colList[i]!;
        if (curr.labelY - prev.labelY < minLabelGap) {
          curr.labelY = prev.labelY + minLabelGap;
        }
      }
      const last = colList[colList.length - 1]!;
      if (last.labelY > maxLabelY) {
        last.labelY = maxLabelY;
        for (let i = colList.length - 2; i >= 0; i--) {
          const next = colList[i + 1]!;
          const curr = colList[i]!;
          if (next.labelY - curr.labelY < minLabelGap) {
            curr.labelY = next.labelY - minLabelGap;
          }
        }
      }
      if (colList[0]!.labelY < minLabelY) {
        colList[0]!.labelY = minLabelY;
        for (let i = 1; i < colList.length; i++) {
          const prev = colList[i - 1]!;
          const curr = colList[i]!;
          if (curr.labelY - prev.labelY < minLabelGap) {
            curr.labelY = Math.min(maxLabelY, prev.labelY + minLabelGap);
          }
        }
      }
    }

    // Two-pass ribbon height calculation so Math.max(2, ...) never overflows node bounds
    const rawLinks: Array<{
      link: SankeyLink;
      src: LayoutNode;
      tgt: LayoutNode;
      rawSrcH: number;
      rawTgtH: number;
    }> = [];
    const srcRawSum = new Map<string, number>();
    const tgtRawSum = new Map<string, number>();

    for (const link of sankey.links) {
      const src = layoutNodesById.get(link.source);
      const tgt = layoutNodesById.get(link.target);
      const val = safeMicroToNumber(link.valueMicroUsdc);
      if (!src || !tgt || val <= 0 || src.valueNum <= 0 || tgt.valueNum <= 0) {
        continue;
      }
      const rawSrcH = Math.max(2, (val / src.valueNum) * src.h);
      const rawTgtH = Math.max(2, (val / tgt.valueNum) * tgt.h);
      rawLinks.push({ link, src, tgt, rawSrcH, rawTgtH });
      srcRawSum.set(src.id, (srcRawSum.get(src.id) ?? 0) + rawSrcH);
      tgtRawSum.set(tgt.id, (tgtRawSum.get(tgt.id) ?? 0) + rawTgtH);
    }

    const srcOffsets = new Map<string, number>();
    const tgtOffsets = new Map<string, number>();
    const laidOutLinks: LayoutLink[] = [];

    for (const { link, src, tgt, rawSrcH, rawTgtH } of rawLinks) {
      const srcScale = Math.min(1, src.h / Math.max(1e-6, srcRawSum.get(src.id) ?? src.h));
      const tgtScale = Math.min(1, tgt.h / Math.max(1e-6, tgtRawSum.get(tgt.id) ?? tgt.h));
      const srcH = rawSrcH * srcScale;
      const tgtH = rawTgtH * tgtScale;

      const sOff = srcOffsets.get(src.id) ?? 0;
      const tOff = tgtOffsets.get(tgt.id) ?? 0;
      srcOffsets.set(src.id, sOff + srcH);
      tgtOffsets.set(tgt.id, tOff + tgtH);

      const x0 = src.x + src.w;
      const y0 = src.y + sOff;
      const x1 = tgt.x;
      const y1 = tgt.y + tOff;
      const cx = (x0 + x1) / 2;

      if (![x0, y0, x1, y1, cx, srcH, tgtH].every(Number.isFinite)) {
        continue;
      }

      const pathD = [
        `M ${x0.toFixed(2)} ${y0.toFixed(2)}`,
        `C ${cx.toFixed(2)} ${y0.toFixed(2)}, ${cx.toFixed(2)} ${y1.toFixed(2)}, ${x1.toFixed(2)} ${y1.toFixed(2)}`,
        `L ${x1.toFixed(2)} ${(y1 + tgtH).toFixed(2)}`,
        `C ${cx.toFixed(2)} ${(y1 + tgtH).toFixed(2)}, ${cx.toFixed(2)} ${(y0 + srcH).toFixed(2)}, ${x0.toFixed(2)} ${(y0 + srcH).toFixed(2)}`,
        "Z",
      ].join(" ");

      laidOutLinks.push({
        ...link,
        pathD,
        opacity: 0.42,
      });
    }

    return { width, height, nodes: laidOutNodes, links: laidOutLinks };
  }, [sankey]);

  const defaultReadout = useMemo(() => {
    const creatorOut = sankey.nodes.find((n) => n.id === "out:creator");
    if (creatorOut) {
      return {
        label: creatorOut.label,
        amountUsdc: creatorOut.amountUsdc,
        sharePct: creatorOut.sharePct ?? 100,
      };
    }
    const first = sankey.nodes[0];
    return first
      ? {
          label: first.label,
          amountUsdc: first.amountUsdc,
          sharePct: first.sharePct ?? 0,
        }
      : null;
  }, [sankey]);

  const labelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of sankey.nodes) {
      if (node.category === "direct") map.set(node.id, dict.analytics.directUsdc);
      else if (node.id === "chan:upstream") map.set(node.id, dict.analytics.forkRoyalties);
      else if (node.category === "curator") map.set(node.id, dict.analytics.curatorPool);
      else map.set(node.id, node.label);
    }
    return map;
  }, [sankey.nodes, dict]);

  const displayed = activeSelection ?? defaultReadout;

  return (
    <div className="hw-plate relative min-w-0 p-4 sm:p-5">
      <span className="hw-rivet pointer-events-none left-2.5 top-2.5" aria-hidden="true" />
      <span className="hw-rivet pointer-events-none right-2.5 top-2.5" aria-hidden="true" />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-3">
        <h3 className="font-mono text-xs font-bold uppercase tracking-wider text-[#181a1d]">
          {dict.analytics.revenueFlow}
        </h3>
        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] font-bold uppercase">
          <span className="inline-flex items-center gap-1 text-[#8f2600]">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#c93b00]" aria-hidden="true" />
            {dict.analytics.directUsdc}
          </span>
          <span className="inline-flex items-center gap-1 text-[#5c3d00]">
            <span
              className="h-2.5 w-2.5 rounded-sm bg-[#ffd400] ring-1 ring-[#9e7b00]"
              aria-hidden="true"
            />
            {dict.analytics.forkRoyalties}
          </span>
          <span className="inline-flex items-center gap-1 text-[#114429]">
            <span className="h-2.5 w-2.5 rounded-sm bg-[#0b6b49]" aria-hidden="true" />
            {dict.analytics.curatorPool}
          </span>
        </div>
      </div>

      {layout.nodes.length === 0 ? (
        <div className="hw-well flex min-h-48 items-center justify-center p-6 text-center font-mono text-xs text-[#45494f]">
          {dict.analytics.noFlows}
        </div>
      ) : (
        <>
          <div className="hw-well overflow-x-auto p-2">
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="block h-auto min-w-[540px] w-full"
              role="img"
              aria-label={dict.analytics.sankeyAriaLabel}
            >
              <defs>
                <pattern id={gridId} width="20" height="20" patternUnits="userSpaceOnUse">
                  <path
                    d="M 20 0 L 0 0 0 20"
                    fill="none"
                    stroke="rgba(24,26,29,0.06)"
                    strokeWidth="1"
                  />
                </pattern>
              </defs>
              <rect width={layout.width} height={layout.height} fill="#f5f5f1" rx="6" />
              <rect width={layout.width} height={layout.height} fill={`url(#${gridId})`} rx="6" />

              {/* Column headers */}
              <text
                x={162}
                y={15}
                textAnchor="middle"
                className="fill-[#4e5258] font-mono text-[10px] font-bold uppercase"
              >
                {dict.analytics.source}
              </text>
              <text
                x={340}
                y={15}
                textAnchor="middle"
                className="fill-[#4e5258] font-mono text-[10px] font-bold uppercase"
              >
                {dict.analytics.channel}
              </text>
              <text
                x={518}
                y={15}
                textAnchor="middle"
                className="fill-[#4e5258] font-mono text-[10px] font-bold uppercase"
              >
                {dict.analytics.payout}
              </text>

              {/* Flow Ribbons */}
              {layout.links.map((link) => {
                const palette = CATEGORY_COLORS[link.category];
                const isSelected =
                  activeSelection?.kind === "link" && activeSelection.id === link.id;
                const isConnected =
                  activeSelection?.kind === "node" &&
                  (link.source === activeSelection.id || link.target === activeSelection.id);
                const srcLabel = labelById.get(link.source) ?? link.source;
                const tgtLabel = labelById.get(link.target) ?? link.target;
                const linkSelection = {
                  kind: "link" as const,
                  id: link.id,
                  label:
                    link.category === "fork_upstream"
                      ? dict.analytics.forkRoyalties
                      : link.category === "curator"
                        ? dict.analytics.curatorPool
                        : dict.analytics.directUsdc,
                  amountUsdc: link.valueUsdc,
                  sharePct: link.sharePct,
                };
                return (
                  <path
                    key={link.id}
                    d={link.pathD}
                    fill={palette.fill}
                    fillOpacity={isSelected || isConnected ? 0.78 : link.opacity}
                    stroke={isSelected ? palette.stroke : "none"}
                    strokeWidth={isSelected ? 1.5 : 0}
                    tabIndex={0}
                    role="button"
                    aria-label={`${srcLabel} → ${tgtLabel}: ${formatUsdc(link.valueUsdc, 2, locale)}`}
                    className="cursor-pointer transition-opacity focus-visible:outline-2 focus-visible:outline-[#c93b00]"
                    onMouseEnter={() => setActiveSelection(linkSelection)}
                    onFocus={() => setActiveSelection(linkSelection)}
                    onClick={() => {
                      playKeyClick();
                      setActiveSelection(linkSelection);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        playKeyClick();
                        setActiveSelection(linkSelection);
                      }
                    }}
                  />
                );
              })}

              {/* Nodes */}
              {layout.nodes.map((node) => {
                const palette = CATEGORY_COLORS[node.category];
                const isSelected =
                  activeSelection?.kind === "node" && activeSelection.id === node.id;
                const centerY = node.labelY;
                const displayLabel = getNodeLabel(node);
                const nodeSelection = {
                  kind: "node" as const,
                  id: node.id,
                  label: displayLabel,
                  amountUsdc: node.amountUsdc,
                  sharePct: node.sharePct ?? 0,
                };

                return (
                  <g
                    key={node.id}
                    tabIndex={0}
                    role="button"
                    aria-label={`${displayLabel}: ${formatUsdc(node.amountUsdc, 2, locale)}`}
                    className="cursor-pointer focus-visible:outline-2 focus-visible:outline-[#c93b00]"
                    onMouseEnter={() => setActiveSelection(nodeSelection)}
                    onFocus={() => setActiveSelection(nodeSelection)}
                    onClick={() => {
                      playKeyClick();
                      setActiveSelection(nodeSelection);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        playKeyClick();
                        setActiveSelection(nodeSelection);
                      }
                    }}
                  >
                    <rect
                      x={node.x}
                      y={node.y}
                      width={node.w}
                      height={node.h}
                      rx={4}
                      fill={palette.fill}
                      stroke={isSelected ? "#181a1d" : palette.stroke}
                      strokeWidth={isSelected ? 2 : 1}
                    />
                    {node.column === 0 ? (
                      <>
                        <text
                          x={node.x - 8}
                          y={centerY - 2}
                          textAnchor="end"
                          className="fill-[#181a1d] font-sans text-[11px] font-bold"
                        >
                          {truncateLabel(displayLabel, 18)}
                        </text>
                        <text
                          x={node.x - 8}
                          y={centerY + 11}
                          textAnchor="end"
                          className="fill-[#45494f] font-mono text-[10px]"
                        >
                          {formatUsdc(node.amountUsdc, 2, locale)}
                        </text>
                      </>
                    ) : node.column === 1 ? (
                      <text
                        x={node.x + node.w / 2}
                        y={node.y - 5}
                        textAnchor="middle"
                        className="fill-[#181a1d] font-mono text-[10px] font-bold"
                      >
                        {truncateLabel(displayLabel, 14)}
                      </text>
                    ) : (
                      <>
                        <text
                          x={node.x + node.w + 8}
                          y={centerY - 2}
                          textAnchor="start"
                          className="fill-[#181a1d] font-sans text-[11px] font-bold"
                        >
                          {truncateLabel(displayLabel, 18)}
                        </text>
                        <text
                          x={node.x + node.w + 8}
                          y={centerY + 11}
                          textAnchor="start"
                          className="fill-[#0b6b49] font-mono text-[10px] font-bold"
                        >
                          {formatUsdc(node.amountUsdc, 2, locale)}
                        </text>
                      </>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Interactive Keyboard Node Pills + Live LCD Readout */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {sankey.nodes
                .filter((n) => n.column !== 1)
                .map((node) => {
                  const palette = CATEGORY_COLORS[node.category];
                  const active = activeSelection?.kind === "node" && activeSelection.id === node.id;
                  const displayLabel = getNodeLabel(node);
                  return (
                    <button
                      key={`pill-${node.id}`}
                      type="button"
                      onClick={() => {
                        playKeyClick();
                        setActiveSelection({
                          kind: "node",
                          id: node.id,
                          label: displayLabel,
                          amountUsdc: node.amountUsdc,
                          sharePct: node.sharePct ?? 0,
                        });
                      }}
                      className={cn(
                        "rounded border px-2 py-1 font-mono text-[10px] font-bold transition-transform active:translate-y-0.5",
                        palette.pill,
                        active && "ring-2 ring-[#181a1d]",
                      )}
                    >
                      {truncateLabel(displayLabel, 16)} · {formatUsdc(node.amountUsdc, 2, locale)}
                    </button>
                  );
                })}
            </div>

            {displayed ? (
              <div className="hw-lcd px-3 py-1.5 font-mono text-xs" aria-live="polite">
                <span className="font-bold uppercase text-[#1f422c]">{displayed.label}: </span>
                <strong className="text-[#112418]">
                  {formatUsdc(displayed.amountUsdc, 2, locale)}
                </strong>
                <span className="ml-1.5 text-[#1f422c]">({displayed.sharePct.toFixed(1)}%)</span>
                {curatorReferredGrossUsdc && Number(curatorReferredGrossUsdc) > 0 ? (
                  <span className="ml-2 border-l border-[#96ab9c] pl-2 text-[11px] text-[#1f422c]">
                    {dict.analytics.referredGross}:{" "}
                    {formatUsdc(curatorReferredGrossUsdc, 2, locale)}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
