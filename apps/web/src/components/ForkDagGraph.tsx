"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type ReactFlowInstance,
} from "@xyflow/react";
import type { ForkGraphEdge, ForkGraphNode, ForkGraphResponse } from "@/lib/api";
import { useT } from "@/components/I18nProvider";
import { cn, formatBps, formatPlaytime, getForkTypeLabel, getLineageBadgeMeta } from "@/lib/utils";
import { getDictionary } from "@forkplay/shared/i18n";

const MAX_VISIBLE_SIBLINGS = 6;

type CustomNodeData = {
  node: ForkGraphNode;
  titleById: Record<string, string>;
  isHorizontal: boolean;
  locale: string;
};

function ProjectDagNode({ data }: NodeProps<Node<CustomNodeData>>) {
  const { node, titleById, isHorizontal, locale } = data;
  const dict = getDictionary(locale);
  return (
    <div
      className={cn(
        "w-64 rounded-xl border bg-gradient-to-b from-[#f6f6f2] to-[#e7e7e0] p-3.5 shadow-[0_6px_16px_rgba(24,26,29,0.14)]",
        node.isFocus ? "border-[#c93b00] ring-2 ring-[#c93b00]/30" : "border-[#a8a89f]",
      )}
    >
      <Handle
        type="target"
        position={isHorizontal ? Position.Left : Position.Top}
        className="!h-3 !w-3 !border-2 !border-[#f4f4f0] !bg-[#181a1d]"
      />
      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
        <span className="inline-flex items-center gap-1.5 font-bold uppercase text-[#a33000]">
          <span
            className={cn("h-2 w-2 rounded-full", node.isFocus ? "bg-[#c93b00]" : "bg-[#eab800]")}
          />
          {node.depth === 0 ? dict.forks.original : `${dict.forks.forkDepth} ${node.depth}`}
        </span>
        <span className="hw-lcd px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#112418]">
          {formatPlaytime(node.verifiedPlaytimeSeconds, locale)}
        </span>
      </div>
      <div className="mt-1.5 truncate text-sm font-bold text-[#181a1d]">{node.title}</div>
      <div className="truncate font-mono text-[11px] text-[#4e5258]">
        {node.engine} · {node.language}
      </div>

      {(node.splits ?? node.splitSummary) && (node.splits ?? node.splitSummary)!.length > 0 ? (
        <div className="mt-2.5 space-y-1 border-t border-[#c6c6bd] pt-2 text-[11px]">
          {(node.splits ?? node.splitSummary)!.map((s, idx) => {
            const pid = s.recipientProjectId ?? s.projectId;
            const label =
              s.recipientTitle ||
              s.recipientSlug ||
              (pid ? titleById[pid] : undefined) ||
              (s.role === "CREATOR" ? node.title : "Upstream");
            return (
              <div key={idx} className="flex justify-between gap-2 font-mono">
                <span className="truncate text-[#2d3138]">{label}</span>
                <span className="shrink-0 font-bold text-[#0b6b49]">{formatBps(s.bps)}</span>
              </div>
            );
          })}
        </div>
      ) : null}

      <div className="mt-2.5 flex justify-end">
        <Link
          href={`/projects/${encodeURIComponent(node.slug)}`}
          className="font-mono text-[11px] font-bold uppercase text-[#a33000] hover:underline"
        >
          {dict.forks.openHub}
        </Link>
      </div>
      <Handle
        type="source"
        position={isHorizontal ? Position.Right : Position.Bottom}
        className="!h-3 !w-3 !border-2 !border-[#f4f4f0] !bg-[#c93b00]"
      />
    </div>
  );
}

const nodeTypes = {
  projectNode: ProjectDagNode,
};

export function ForkDagGraph({ graph }: { graph: ForkGraphResponse }) {
  const { locale, dict } = useT();
  const [isDesktop, setIsDesktop] = useState(true);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [showAllSiblings, setShowAllSiblings] = useState(false);
  const [selectedEdge, setSelectedEdge] = useState<ForkGraphEdge | null>(null);
  const [rfInstance, setRfInstance] = useState<ReactFlowInstance<
    Node<CustomNodeData>,
    Edge
  > | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    setIsDesktop(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", onChange);

    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(motionMq.matches);
    const onMotionChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    motionMq.addEventListener("change", onMotionChange);

    return () => {
      mq.removeEventListener("change", onChange);
      motionMq.removeEventListener("change", onMotionChange);
    };
  }, []);

  const hasCollapsedSiblings = useMemo(() => {
    const counts = new Map<number, number>();
    for (const n of graph.nodes) {
      counts.set(n.depth, (counts.get(n.depth) ?? 0) + 1);
    }
    return [...counts.values()].some((c) => c > MAX_VISIBLE_SIBLINGS);
  }, [graph.nodes]);

  const { nodes, edges, hiddenCount } = useMemo(() => {
    const titleById: Record<string, string> = {};
    for (const n of graph.nodes) {
      titleById[n.id] = n.title;
    }

    const parentIdsWithChildren = new Set(graph.edges.map((e) => e.source));
    const byDepth = new Map<number, ForkGraphNode[]>();
    for (const n of graph.nodes) {
      const list = byDepth.get(n.depth) ?? [];
      list.push(n);
      byDepth.set(n.depth, list);
    }

    const visibleNodes: ForkGraphNode[] = [];
    const sortedDepths = [...byDepth.keys()].sort((a, b) => a - b);
    let hidden = 0;

    for (const depth of sortedDepths) {
      const row = byDepth.get(depth) ?? [];
      if (!showAllSiblings && row.length > MAX_VISIBLE_SIBLINGS) {
        const prioritized = [...row].sort((a, b) => {
          const scoreA =
            (a.isFocus ? 4 : 0) +
            (parentIdsWithChildren.has(a.id) ? 2 : 0) +
            (a.verifiedLineage ? 1 : 0);
          const scoreB =
            (b.isFocus ? 4 : 0) +
            (parentIdsWithChildren.has(b.id) ? 2 : 0) +
            (b.verifiedLineage ? 1 : 0);
          return scoreB - scoreA;
        });
        visibleNodes.push(...prioritized.slice(0, MAX_VISIBLE_SIBLINGS));
        hidden += row.length - MAX_VISIBLE_SIBLINGS;
      } else {
        visibleNodes.push(...row);
      }
    }

    const visibleIds = new Set(visibleNodes.map((n) => n.id));
    const visibleByDepth = new Map<number, ForkGraphNode[]>();
    for (const n of visibleNodes) {
      const list = visibleByDepth.get(n.depth) ?? [];
      list.push(n);
      visibleByDepth.set(n.depth, list);
    }

    const rfNodes: Node<CustomNodeData>[] = [];
    for (const depth of sortedDepths) {
      const row = visibleByDepth.get(depth) ?? [];
      row.forEach((n, index) => {
        if (isDesktop) {
          const colHeight = row.length * 260;
          rfNodes.push({
            id: n.id,
            type: "projectNode",
            position: {
              x: depth * 360,
              y: index * 260 - colHeight / 2 + 130,
            },
            data: { node: n, titleById, isHorizontal: true, locale },
          });
        } else {
          const rowWidth = row.length * 300;
          rfNodes.push({
            id: n.id,
            type: "projectNode",
            position: {
              x: index * 300 - rowWidth / 2 + 150,
              y: depth * 260,
            },
            data: { node: n, titleById, isHorizontal: false, locale },
          });
        }
      });
    }

    const rfEdges: Edge[] = graph.edges
      .filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target))
      .map((e) => {
        const badge = getLineageBadgeMeta(e.badge, locale);
        const fullLabel = `${getForkTypeLabel(e.forkType, locale)} · ${formatBps(e.upstreamBps)} (${badge.label})`;
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          animated: e.verifiedLineage && !reducedMotion,
          label: formatBps(e.upstreamBps),
          ariaLabel: fullLabel,
          style: {
            stroke: e.verifiedLineage ? "#c93b00" : "#9e7b00",
            strokeWidth: 2.5,
          },
          labelStyle: {
            fill: "#181a1d",
            fontSize: 11,
            fontWeight: 700,
            fontFamily: "monospace",
          },
          labelBgStyle: {
            fill: "#f4f4f0",
            fillOpacity: 0.96,
            stroke: "#b8b8ae",
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: e.verifiedLineage ? "#c93b00" : "#9e7b00",
          },
        };
      });

    return { nodes: rfNodes, edges: rfEdges, hiddenCount: hidden };
  }, [graph, isDesktop, locale, reducedMotion, showAllSiblings]);

  useEffect(() => {
    if (!rfInstance) return;
    const frameId = requestAnimationFrame(() => {
      void rfInstance.fitView({ padding: 0.2, duration: reducedMotion ? 0 : 180 });
    });
    return () => cancelAnimationFrame(frameId);
  }, [rfInstance, isDesktop, nodes.length, reducedMotion]);

  const edgeById = useMemo(() => new Map(graph.edges.map((e) => [e.id, e])), [graph.edges]);

  return (
    <div
      role="region"
      aria-label={dict.forks.forkGraph}
      className="hw-well relative h-[24rem] w-full overflow-hidden md:h-[26rem]"
    >
      {(hasCollapsedSiblings || selectedEdge) && (
        <div className="absolute right-2.5 top-2.5 z-10 flex flex-wrap items-center gap-2">
          {selectedEdge ? (
            <span className="rounded-lg border border-[#b8b8ae] bg-[#f4f4f0]/95 px-2.5 py-1 font-mono text-[11px] font-bold text-[#181a1d] shadow-sm">
              {getForkTypeLabel(selectedEdge.forkType, locale)} ·{" "}
              {formatBps(selectedEdge.upstreamBps)} ·{" "}
              {getLineageBadgeMeta(selectedEdge.badge, locale).label}
            </span>
          ) : null}
          {hasCollapsedSiblings ? (
            <button
              type="button"
              onClick={() => setShowAllSiblings((prev) => !prev)}
              className="hw-btn-pill min-h-8 rounded-lg px-2.5 py-1 font-mono text-[10px] font-bold uppercase"
            >
              {showAllSiblings
                ? `Top ${MAX_VISIBLE_SIBLINGS}`
                : `${dict.common.all} (+${hiddenCount})`}
            </button>
          ) : null}
        </div>
      )}

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onInit={setRfInstance}
        onEdgeClick={(_evt, edge) => setSelectedEdge(edgeById.get(edge.id) ?? null)}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background color="#b5b5ac" gap={20} />
        <Controls />
        <MiniMap
          className="hidden md:block"
          nodeColor={(n) => ((n.data as CustomNodeData)?.node?.isFocus ? "#c93b00" : "#25282c")}
          maskColor="rgba(221, 221, 215, 0.72)"
        />
      </ReactFlow>
    </div>
  );
}
