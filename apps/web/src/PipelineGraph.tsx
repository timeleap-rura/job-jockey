// A pipeline's nodes and dependencies as a left-to-right graph, coloured by status when drawn for
// a run. Nodes with an execution open it.

import { type NodeStatus, type TriggerRule, TriggerRuleSchema } from "@job-jockey/proto";
import { useNavigate } from "@tanstack/react-router";
import type { KeyboardEvent } from "react";
import { layoutDag } from "./dag.ts";
import { lowerLabel, statusLabel, statusTone } from "./format.ts";

type GraphNode = {
  id: string;
  job: string;
  dependsOn: string[];
  triggerRule: TriggerRule;
  status?: NodeStatus;
  executionId?: string;
};

const W = 190;
const H = 52;
const GAP_X = 70;
const GAP_Y = 24;
const PAD = 8;

export function PipelineGraph({ nodes }: { nodes: GraphNode[] }) {
  const navigate = useNavigate();
  const { placed, edges, columns, rows } = layoutDag(nodes);
  const at = new Map(
    placed.map((p) => [p.id, { x: PAD + p.column * (W + GAP_X), y: PAD + p.row * (H + GAP_Y) }]),
  );
  const width = PAD * 2 + columns * W + Math.max(0, columns - 1) * GAP_X;
  const height = PAD * 2 + rows * H + Math.max(0, rows - 1) * GAP_Y;
  const open = (executionId: string) =>
    void navigate({ to: "/executions/$id", params: { id: executionId } });

  return (
    <div className="graph">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label="pipeline graph"
      >
        <defs>
          <marker
            id="arrow"
            viewBox="0 0 10 10"
            refX="10"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto"
          >
            <path d="M0,0 L10,5 L0,10 z" className="graph-arrow" />
          </marker>
        </defs>
        {edges.map(({ from, to }) => {
          const a = at.get(from) as { x: number; y: number };
          const b = at.get(to) as { x: number; y: number };
          const x1 = a.x + W;
          const y1 = a.y + H / 2;
          const x2 = b.x;
          const y2 = b.y + H / 2;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={`${from}->${to}`}
              d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
              className="graph-edge"
              markerEnd="url(#arrow)"
            />
          );
        })}
        {nodes.map((n) => {
          const { x, y } = at.get(n.id) as { x: number; y: number };
          const executionId = n.executionId;
          const status = n.status ? statusLabel(n.status) : undefined;
          const tone = n.status ? statusTone(n.status) : "plain";
          const label = `${n.id}${status ? `: ${status}` : ""}`;
          return (
            <g
              key={n.id}
              transform={`translate(${x},${y})`}
              className={`graph-node graph-${tone}${executionId ? " graph-link" : ""}`}
              {...(executionId
                ? {
                    role: "link",
                    tabIndex: 0,
                    "aria-label": label,
                    onClick: () => open(executionId),
                    onKeyDown: (e: KeyboardEvent) => {
                      if (e.key === "Enter" || e.key === " ") open(executionId);
                    },
                  }
                : { "aria-label": label })}
            >
              <title>{`${n.id} (job ${n.job}${n.dependsOn.length > 0 ? `, ${lowerLabel(TriggerRuleSchema, n.triggerRule)}` : ""})`}</title>
              <rect width={W} height={H} rx={8} />
              <text x={12} y={21} className="graph-title">
                {n.id.length > 22 ? `${n.id.slice(0, 21)}…` : n.id}
              </text>
              <text x={12} y={39} className="graph-sub">
                {status ?? `job ${n.job}`}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
