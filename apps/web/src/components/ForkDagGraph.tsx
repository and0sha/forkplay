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
} from "@xyflow/react";
import type { ForkGraphResponse, ForkGraphNode } from "@/lib/api";
import { useT } from "@/components/I18nProvider";
import { cn, formatBps, formatPlaytime, getForkTypeLabel, getLineageBadgeMeta } from "@/lib/utils";

type CustomNodeData = {
  node: ForkGraphNode;
  titleById: Record<string, string>;
  isHorizontal: boolean;
  locale: string;
};

function ProjectDagNode({ data }: NodeProps<Node<CustomNodeData>>) {
  const { node, titleById, isHorizontal, locale } = data;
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
        <span className="inline-flex items-center gap-1.5 font-bold uppercase text-[#b83600]">
          <span
            className={cn("h-2 w-2 rounded-full", node.isFocus ? "bg-[#c93b00]" : "bg-[#eab800]")}
          />
          {node.depth === 0 ? "ORIGINAL" : `FORK DEPTH ${node.depth}`}
        </span>
        <span className="hw-lcd px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#112418]">
          {formatPlaytime(node.verifiedPlaytimeSeconds, locale)}
        </span>
      </div>
      <div className="mt-1.5 text-sm font-bold text-[#181a1d]">{node.title}</div>
      <div className="font-mono text-[11px] text-[#4e5258]">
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
          className="font-mono text-[11px] font-bold uppercase text-[#b83600] hover:underline"
        >
          Open Hub →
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
  const { locale } = useT();
  const [isDesktop, setIsDesktop] = useState(true);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    setIsDesktop(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const { nodes, edges } = useMemo(() => {
    const titleById: Record<string, string> = {};
    for (const n of graph.nodes) {
      titleById[n.id] = n.title;
    }

    const byDepth = new Map<number, ForkGraphNode[]>();
    for (const n of graph.nodes) {
      const list = byDepth.get(n.depth) ?? [];
      list.push(n);
      byDepth.set(n.depth, list);
    }

    const rfNodes: Node<CustomNodeData>[] = [];
    const sortedDepths = [...byDepth.keys()].sort((a, b) => a - b);

    for (const depth of sortedDepths) {
      const row = byDepth.get(depth) ?? [];
      row.forEach((n, index) => {
        if (isDesktop) {
          const colHeight = row.length * 240;
          rfNodes.push({
            id: n.id,
            type: "projectNode",
            position: {
              x: depth * 350,
              y: index * 240 - colHeight / 2 + 120,
            },
            data: { node: n, titleById, isHorizontal: true, locale },
          });
        } else {
          const rowWidth = row.length * 290;
          rfNodes.push({
            id: n.id,
            type: "projectNode",
            position: {
              x: index * 290 - rowWidth / 2 + 145,
              y: depth * 250,
            },
            data: { node: n, titleById, isHorizontal: false, locale },
          });
        }
      });
    }

    const rfEdges: Edge[] = graph.edges.map((e) => {
      const badge = getLineageBadgeMeta(e.badge);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        animated: e.verifiedLineage,
        label: `${getForkTypeLabel(e.forkType)} · ${formatBps(e.upstreamBps)} (${badge.label})`,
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

    return { nodes: rfNodes, edges: rfEdges };
  }, [graph, isDesktop, locale]);

  return (
    <div className="hw-well h-[24rem] w-full overflow-hidden md:h-[26rem]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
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
