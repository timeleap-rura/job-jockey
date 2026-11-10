// How long the recent executions or pipeline runs took, oldest to newest: one column per run,
// coloured by its status (with a glyph over it besides the colour, since the status colours are
// not told apart by everyone), counting up while it runs. Hovering or focusing a column tells its
// details; clicking it opens it. The table under it lists the same runs.
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import type { ExecutionStatus } from "@job-jockey/proto";
import { useEffect, useRef, useState } from "react";
import { useNow } from "./components.tsx";
import { formatSeconds, formatTime, isActive, ms, statusLabel, statusTone } from "./format.ts";

export type DurationRun = {
  id: string;
  status: ExecutionStatus;
  startedAt?: Timestamp;
  finishedAt?: Timestamp;
};

type Tone = "ok" | "bad" | "active" | "muted";
// Marks the statuses other than success, in the columns and the legend.
const GLYPH: Record<Tone, string> = { ok: "", bad: "✕", active: "▸", muted: "–" };

const HEIGHT = 180;
const MARGIN = { top: 18, right: 8, bottom: 24, left: 52 };
const MAX_BAR = 24;
const GAP = 2;
const RADIUS = 4;
const DEFAULT_WIDTH = 640;

// Steps for the duration axis, in seconds.
const STEPS = [
  1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400,
];
export function durationTicks(max: number): number[] {
  const step = STEPS.find((s) => max / s <= 4) ?? Math.ceil(max / 4 / 86400) * 86400;
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks: number[] = [];
  for (let t = 0; t <= top; t += step) ticks.push(t);
  return ticks;
}

// To the tenth of a second under 10s, where whole seconds would round short runs to "0s".
export const formatRunSeconds = (s: number) =>
  s < 10 ? `${Math.round(s * 10) / 10}s` : formatSeconds(s);

// A column rising from the baseline, with its top corners rounded.
const columnPath = (x: number, y: number, w: number, h: number) => {
  const r = Math.min(RADIUS, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
};

// The width of the element, followed as it changes.
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.clientWidth > 0) setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry && entry.contentRect.width > 0) setWidth(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

export function DurationChart({
  items,
  label,
  onOpen,
}: {
  items: DurationRun[];
  label: string;
  onOpen: (id: string) => void;
}) {
  // Lists come newest first; runs not started yet have no duration.
  const runs = items.filter((r) => r.startedAt !== undefined).reverse();
  const now = useNow(runs.some((r) => r.finishedAt === undefined || isActive(r.status)));
  const [ref, width] = useWidth();
  const [hovered, setHovered] = useState<string | null>(null);
  if (runs.length === 0) return null;

  const points = runs.map((r) => {
    const start = ms(r.startedAt) ?? now;
    const end = ms(r.finishedAt) ?? now;
    return {
      run: r,
      tone: statusTone(r.status) as Tone,
      seconds: Math.max(0, (end - start) / 1000),
    };
  });
  const ticks = durationTicks(Math.max(1, ...points.map((p) => p.seconds)));
  const top = ticks[ticks.length - 1] ?? 1;
  const plotW = Math.max(1, width - MARGIN.left - MARGIN.right);
  const plotH = HEIGHT - MARGIN.top - MARGIN.bottom;
  const slot = plotW / points.length;
  const barW = Math.max(1, Math.min(MAX_BAR, slot - GAP));
  const y = (s: number) => MARGIN.top + plotH - (s / top) * plotH;
  const tones = [...new Set(points.map((p) => p.tone))];
  const active = points.find((p) => p.run.id === hovered);
  const activeIndex = active ? points.indexOf(active) : -1;
  const first = points[0];
  const last = points[points.length - 1];

  return (
    <figure className="duration-chart" aria-label={label}>
      <ul className="chart-legend">
        {tones.map((tone) => {
          const statuses = [
            ...new Set(points.filter((p) => p.tone === tone).map((p) => statusLabel(p.run.status))),
          ];
          return (
            <li key={tone}>
              <span className={`chart-swatch tone-${tone}`} aria-hidden="true" />
              {GLYPH[tone] && <span aria-hidden="true">{GLYPH[tone]} </span>}
              {statuses.join(", ")}
            </li>
          );
        })}
      </ul>
      <div className="chart-plot" ref={ref}>
        <svg width={width} height={HEIGHT} role="group" aria-label={label}>
          {ticks.map((t) => (
            <g key={t}>
              <line
                className={t === 0 ? "chart-baseline" : "chart-grid"}
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={y(t)}
                y2={y(t)}
              />
              <text
                className="chart-tick"
                x={MARGIN.left - 6}
                y={y(t)}
                dy="0.32em"
                textAnchor="end"
              >
                {formatSeconds(t)}
              </text>
            </g>
          ))}
          {points.map((p, i) => {
            const x = MARGIN.left + slot * i + (slot - barW) / 2;
            const h = Math.max(1, y(0) - y(p.seconds));
            const name = `${statusLabel(p.run.status)}, ${formatRunSeconds(p.seconds)}, started ${formatTime(p.run.startedAt)}`;
            return (
              <g
                key={p.run.id}
                role="button"
                tabIndex={0}
                aria-label={name}
                className={`chart-mark${hovered === p.run.id ? " is-hovered" : ""}`}
                onPointerEnter={() => setHovered(p.run.id)}
                onPointerLeave={() => setHovered(null)}
                onFocus={() => setHovered(p.run.id)}
                onBlur={() => setHovered(null)}
                onClick={() => onOpen(p.run.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpen(p.run.id);
                  }
                }}
              >
                {/* The whole slot answers to the pointer, not only the painted column. */}
                <rect
                  className="chart-hit"
                  x={MARGIN.left + slot * i}
                  y={MARGIN.top}
                  width={slot}
                  height={plotH}
                />
                <path className={`chart-bar tone-${p.tone}`} d={columnPath(x, y(0) - h, barW, h)} />
                {GLYPH[p.tone] && (
                  <text
                    className="chart-glyph"
                    x={x + barW / 2}
                    y={y(0) - h - 4}
                    textAnchor="middle"
                  >
                    {GLYPH[p.tone]}
                  </text>
                )}
              </g>
            );
          })}
          {first && (
            <text className="chart-tick" x={MARGIN.left} y={HEIGHT - 6} textAnchor="start">
              {formatTime(first.run.startedAt)}
            </text>
          )}
          {last && last !== first && (
            <text className="chart-tick" x={width - MARGIN.right} y={HEIGHT - 6} textAnchor="end">
              {formatTime(last.run.startedAt)}
            </text>
          )}
        </svg>
        {active && (
          <div
            className="chart-tooltip"
            role="tooltip"
            style={{
              left: Math.min(
                Math.max(MARGIN.left + slot * (activeIndex + 0.5), 80),
                Math.max(80, width - 80),
              ),
              top: Math.max(0, y(active.seconds) - 8),
            }}
          >
            <strong>{formatRunSeconds(active.seconds)}</strong>
            <span>
              <span className={`chart-key tone-${active.tone}`} aria-hidden="true" />
              {statusLabel(active.run.status)}
            </span>
            <span className="muted">{formatTime(active.run.startedAt)}</span>
            <code>{active.run.id.slice(-8)}</code>
          </div>
        )}
      </div>
    </figure>
  );
}
