"use client";
/* ============================================================
   FraudLens UI — charts
   Spark, Stat (KPI card), SegBar, ExpCompare, LineChart.
   Hydration-safe: Spark uses useId() (not Math.random) for its
   gradient id.
   ============================================================ */
import { useId, type ReactNode } from "react";
import type { ExpMetric, VerdictBucket } from "@/lib/types";
import { EVAL_TARGETS_PCT, VERDICT_COLORS, evalPct } from "@/lib/constants";

/* ---- sparkline ---- */
export function Spark({
  data,
  w = 96,
  h = 28,
  color = "var(--ac)",
  fill = true,
}: {
  data: number[];
  w?: number;
  h?: number;
  color?: string;
  fill?: boolean;
}) {
  const id = "sp" + useId().replace(/:/g, "");
  const min = Math.min(...data);
  const max = Math.max(...data);
  const rng = max - min || 1;
  const pts = data.map((d, i) => {
    const x = (i / (data.length - 1)) * w;
    const y = h - 3 - ((d - min) / rng) * (h - 6);
    return [x, y] as [number, number];
  });
  const line = pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
  const area = line + ` L${w} ${h} L0 ${h} Z`;
  return (
    <svg width={w} height={h} style={{ display: "block", overflow: "visible" }}>
      {fill && (
        <>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity="0.22" />
              <stop offset="1" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={area} fill={`url(#${id})`} />
        </>
      )}
      <path d={line} fill="none" stroke={color} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={pts[pts.length - 1][0]} cy={pts[pts.length - 1][1]} r="2.4" fill={color} />
    </svg>
  );
}

/* ---- KPI stat card ---- */
export function Stat({
  label,
  value,
  sub,
  delta,
  accent,
  spark,
  sparkColor,
  tag,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  delta?: number;
  accent?: string;
  spark?: number[];
  sparkColor?: string;
  tag?: ReactNode;
}) {
  const up = delta !== undefined && delta > 0;
  return (
    <div className="card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 8, minHeight: 96 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
        <span className="eyebrow">{label}</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          {tag}
          {delta !== undefined && (
            <span className="num" style={{ fontSize: 11, color: up ? "var(--ok)" : "var(--risk)" }}>
              {up ? "▲" : "▼"} {Math.abs(delta)}%
            </span>
          )}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
        <span className="num" style={{ fontSize: 26, fontWeight: 600, color: accent || "var(--tx-hi)", letterSpacing: "-0.02em" }}>
          {value}
        </span>
        {spark && <Spark data={spark} color={sparkColor || "var(--ac)"} w={84} h={30} />}
      </div>
      {sub && <span style={{ fontSize: 11, color: "var(--tx-lo)" }}>{sub}</span>}
    </div>
  );
}

/* ---- segmented bar (verdict distribution) ---- */
export function SegBar({ items, total }: { items: VerdictBucket[]; total?: number }) {
  const sum = total || items.reduce((s, x) => s + x.n, 0);
  return (
    <div>
      <div style={{ display: "flex", height: 10, borderRadius: 5, overflow: "hidden", gap: 2 }}>
        {items.map((it) => (
          <div key={it.k} title={it.label} style={{ width: (it.n / sum) * 100 + "%", background: VERDICT_COLORS[it.k], borderRadius: 2 }} />
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 16px", marginTop: 12 }}>
        {items.map((it) => (
          <div key={it.k} style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: VERDICT_COLORS[it.k] }} />
            <span style={{ fontSize: 11.5, color: "var(--tx-mid)" }}>{it.label}</span>
            <span className="num" style={{ fontSize: 11.5, color: "var(--tx-hi)" }}>
              {it.n.toLocaleString("en-IN")}
            </span>
            <span className="num" style={{ fontSize: 10.5, color: "var(--tx-lo)" }}>
              {((it.n / sum) * 100).toFixed(1)}%
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---- experiment comparison card (baseline vs proposed bars) ---- */
export function ExpCompare({ metrics, animate }: { metrics: ExpMetric[]; animate?: boolean }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {metrics.map((m) => {
        const basePct = evalPct(m.base);
        const propPct = evalPct(m.prop);
        const tgt = m.target <= 1 ? m.target * 100 : m.target;
        const delta = propPct - basePct;
        return (
          <div key={m.k}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 7 }}>
              <span style={{ fontSize: 12, color: "var(--tx-hi)" }}>{m.k}</span>
              <span className="num" style={{ fontSize: 11.5, color: delta >= 0 ? "var(--ok)" : "var(--risk)" }}>
                {delta >= 0 ? "+" : ""}{delta} pts
              </span>
            </div>
            <div style={{ position: "relative", display: "flex", flexDirection: "column", gap: 5 }}>
              <div
                style={{ position: "absolute", left: tgt + "%", top: -2, bottom: -2, width: 1, borderLeft: "1px dashed var(--tx-lo)", zIndex: 2 }}
                title={"target " + tgt}
              />
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="mono" style={{ fontSize: 9.5, color: "var(--tx-lo)", width: 52 }}>
                  baseline
                </span>
                <div className="meter" style={{ flex: 1, height: 9 }}>
                  <i style={{ width: basePct + "%", background: "var(--tx-lo)" }} />
                </div>
                <span className="num" style={{ fontSize: 11, color: "var(--tx-mid)", width: 24 }}>
                  {basePct}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="mono" style={{ fontSize: 9.5, color: "var(--ok)", width: 52 }}>
                  proposed
                </span>
                <div className="meter" style={{ flex: 1, height: 9 }}>
                  <i style={{ width: (animate ? propPct : basePct) + "%", background: "var(--ok)", transition: "width 1.1s cubic-bezier(.3,.9,.3,1)" }} />
                </div>
                <span className="num" style={{ fontSize: 11, color: "var(--ok)", width: 24 }}>
                  {animate ? propPct : basePct}
                </span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/* ---- line chart with two series (lab hero) ---- */
export function LineChart({
  labels,
  base,
  prop,
  revealProp,
  h = 200,
  target = EVAL_TARGETS_PCT.reasoncode,
}: {
  labels: string[];
  base: number[];
  prop: number[];
  revealProp?: boolean;
  h?: number;
  target?: number;
}) {
  const w = 560;
  const pad = { l: 28, r: 14, t: 14, b: 22 };
  const all = [...base, ...prop];
  const min = Math.min(...all) - 4;
  const max = Math.max(...all) + 4;
  const rng = max - min || 1;
  const X = (i: number) => pad.l + (i / (labels.length - 1)) * (w - pad.l - pad.r);
  const Y = (v: number) => pad.t + (1 - (v - min) / rng) * (h - pad.t - pad.b);
  const path = (arr: number[], upto: number) => arr.slice(0, upto).map((v, i) => (i ? "L" : "M") + X(i) + " " + Y(v)).join(" ");
  const tgtY = Y(target);
  const nowIdx = 6;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" style={{ display: "block" }}>
      {[40, 60, 80, 100].map((g) => (
        <g key={g}>
          <line x1={pad.l} x2={w - pad.r} y1={Y(g)} y2={Y(g)} stroke="var(--line)" strokeWidth="1" />
          <text x={4} y={Y(g) + 3} fontSize="9" fontFamily="var(--mono)" fill="var(--tx-dim)">
            {g}
          </text>
        </g>
      ))}
      <line x1={pad.l} x2={w - pad.r} y1={tgtY} y2={tgtY} stroke="var(--ok)" strokeWidth="1" strokeDasharray="4 3" strokeOpacity="0.7" />
      <text x={w - pad.r} y={tgtY - 4} fontSize="9" fontFamily="var(--mono)" fill="var(--ok)" textAnchor="end">
        target {target}
      </text>
      <line x1={X(nowIdx)} x2={X(nowIdx)} y1={pad.t} y2={h - pad.b} stroke="var(--tx-dim)" strokeWidth="1" strokeDasharray="2 3" />
      <text x={X(nowIdx)} y={h - 6} fontSize="9" fontFamily="var(--mono)" fill="var(--tx-lo)" textAnchor="middle">
        approve
      </text>
      {/* baseline (stays flat / failing) */}
      <path d={path(base, base.length)} fill="none" stroke="var(--tx-lo)" strokeWidth="1.6" strokeDasharray="3 3" />
      {/* proposed (improves after approval) */}
      {revealProp && (
        <path
          d={path(prop, prop.length)}
          fill="none"
          stroke="var(--ok)"
          strokeWidth="2.4"
          strokeLinejoin="round"
          style={{ strokeDasharray: 600, strokeDashoffset: 0, animation: "draw 1.4s ease forwards" }}
        />
      )}
      {revealProp && <circle cx={X(prop.length - 1)} cy={Y(prop[prop.length - 1])} r="3.5" fill="var(--ok)" />}
      {labels.map((l, i) =>
        i % 2 === 0 ? (
          <text key={i} x={X(i)} y={h - 6} fontSize="8.5" fontFamily="var(--mono)" fill="var(--tx-dim)" textAnchor="middle">
            {l}
          </text>
        ) : null,
      )}
    </svg>
  );
}
