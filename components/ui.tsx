"use client";
/* ============================================================
   FraudLens — shared UI primitives
   Ported from the prototype's components.jsx. Hydration-safe:
   Spark uses useId() (not Math.random) for its gradient id.
   ============================================================ */
import { useEffect, useId, useRef, useState, type ReactNode, type CSSProperties } from "react";
import type {
  VerdictKind,
  Graph,
  GraphNode,
  GraphEdge,
  Signal,
  VerdictBucket,
  ExpMetric,
} from "@/lib/types";

/* ---- verdict badge ---- */
export function Verdict({ v, big }: { v: VerdictKind; big?: boolean }) {
  const map: Record<VerdictKind, { cls: string; t: string }> = {
    block: { cls: "block", t: "Block" },
    hold: { cls: "hold", t: "Hold" },
    stepup: { cls: "stepup", t: "Step-up" },
    allow: { cls: "allow", t: "Allow" },
  };
  const m = map[v] || map.allow;
  return (
    <span className={"verdict " + m.cls} style={big ? { fontSize: 14, padding: "9px 15px" } : undefined}>
      <span className="v-dot" />
      {m.t}
    </span>
  );
}

/* ---- generic status dot + label ---- */
export function Status({
  state,
  children,
  pulse,
}: {
  state: string;
  children: ReactNode;
  pulse?: boolean;
}) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
      <span className={"dot " + state + (pulse ? " pulse" : "")} />
      {children}
    </span>
  );
}

/* ---- eval-score badge (0..1 or 0..100) ---- */
export function EvalBadge({
  label,
  v,
  target,
  compact,
}: {
  label?: string;
  v: number;
  target?: number;
  compact?: boolean;
}) {
  const pct = v <= 1 ? Math.round(v * 100) : Math.round(v);
  const tgt = target ? (target <= 1 ? target * 100 : target) : 85;
  const pass = pct >= tgt;
  const cls = pass ? "ok" : pct >= tgt - 8 ? "warn" : "risk";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: compact ? 0 : 120 }}>
      {label && (
        <span style={{ fontSize: 11, color: "var(--tx-lo)", width: compact ? "auto" : 92 }}>{label}</span>
      )}
      <div style={{ flex: 1, minWidth: 40 }}>
        <div className="meter">
          <i style={{ width: pct + "%", background: cls === "ok" ? "var(--ok)" : cls === "warn" ? "var(--warn)" : "var(--risk)" }} />
        </div>
      </div>
      <span
        className="num"
        style={{
          fontSize: 12,
          color: cls === "ok" ? "var(--ok)" : cls === "warn" ? "#ffc46b" : "#ff8a86",
          width: 26,
          textAlign: "right",
        }}
      >
        {pct}
      </span>
    </div>
  );
}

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
  const id = "sp" + useId().replace(/:/g, "");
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
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  delta?: number;
  accent?: string;
  spark?: number[];
  sparkColor?: string;
}) {
  const up = delta !== undefined && delta > 0;
  return (
    <div className="card" style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 8, minHeight: 96 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <span className="eyebrow">{label}</span>
        {delta !== undefined && (
          <span className="num" style={{ fontSize: 11, color: up ? "var(--ok)" : "var(--risk)" }}>
            {up ? "▲" : "▼"} {Math.abs(delta)}%
          </span>
        )}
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

/* ---- live beneficiary-graph evolution ----
   The agent keeps tracing the network: each tick the layout breathes and,
   probabilistically, a new account fans out, an amount moves, a node's risk
   flips, or an old leaf is pruned. Driven by React state so the change is
   visible regardless of SMIL/CSS-animation support. Client-only (interval). */
const _GRAPH_ANCHORS = new Set(["payer", "payee", "mule"]);
const _GRAPH_BANKS = ["HDFC Bank", "Axis Bank", "ICICI Bank", "Yes Bank", "Paytm PB", "SBI"];

function evolveGraph(g: Graph, seq: { current: number }): Graph {
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const MAXN = 9;

  // clear last tick's flash, then gently breathe every non-anchor node (visible drift)
  let nodes: GraphNode[] = g.nodes.map((n) =>
    _GRAPH_ANCHORS.has(n.id)
      ? { ...n, _new: false }
      : { ...n, _new: false, x: clamp(n.x + rnd(-2.5, 2.5), 16, 96), y: clamp(n.y + rnd(-3.5, 3.5), 12, 88) },
  );
  let edges: GraphEdge[] = g.edges.map((e) => ({ ...e }));

  const roll = Math.random();
  if (roll < 0.42 && nodes.length < MAXN) {
    // ADD — a new account fans out from a risky node (the agent traces another hop)
    const pool = nodes.filter((n) => n.id !== "payer");
    const risky = pool.filter((n) => n.risk);
    const src = risky.length ? risky : pool;
    const parent = src[Math.floor(Math.random() * src.length)];
    const hex = Math.floor(rnd(1000, 9999));
    const isRisk = Math.random() < 0.5;
    const id = "n" + (seq.current++).toString(36);
    nodes = [
      ...nodes,
      {
        id,
        label: "acc·" + hex,
        type: "mid",
        risk: isRisk,
        x: clamp(parent.x + rnd(6, 16), 18, 96),
        y: clamp(parent.y + rnd(-26, 26), 12, 88),
        _new: true,
        meta: {
          acct: "xxxx" + hex + (isRisk ? "@okybl" : "@okhdfc"),
          bank: _GRAPH_BANKS[Math.floor(Math.random() * _GRAPH_BANKS.length)],
          age: Math.floor(rnd(2, 40)) + " days",
          inbound: Math.floor(rnd(2, 34)),
          risk: isRisk ? "New fan-out · elevated inbound velocity" : "No adverse signal yet",
        },
      },
    ];
    edges = [...edges, { a: parent.id, b: id, risk: Boolean(parent.risk && isRisk), amt: "₹" + rnd(0.2, 2.2).toFixed(1) + "L" }];
  } else if (roll < 0.72) {
    // UPDATE — a money amount moves; a mid node may be re-scored
    if (edges.length) {
      const i = Math.floor(Math.random() * edges.length);
      edges = edges.map((e, k) => (k === i ? { ...e, amt: "₹" + rnd(0.2, 2.4).toFixed(1) + "L" } : e));
    }
    const mids = nodes.filter((n) => n.type === "mid");
    if (mids.length && Math.random() < 0.5) {
      const t = mids[Math.floor(Math.random() * mids.length)].id;
      nodes = nodes.map((n) => (n.id === t ? { ...n, risk: !n.risk } : n));
    }
  } else if (nodes.length > 6) {
    // PRUNE — an old leaf is cleared / re-scored out of the cluster
    const removable = nodes.filter((n) => !_GRAPH_ANCHORS.has(n.id) && n.type === "mid");
    const victim = removable[removable.length - 1];
    if (victim) {
      nodes = nodes.filter((n) => n.id !== victim.id);
      edges = edges.filter((e) => e.a !== victim.id && e.b !== victim.id);
    }
  }

  // hard cap
  if (nodes.length > MAXN) {
    const victim = nodes.find((n) => !_GRAPH_ANCHORS.has(n.id) && n.type === "mid");
    if (victim) {
      nodes = nodes.filter((n) => n.id !== victim.id);
      edges = edges.filter((e) => e.a !== victim.id && e.b !== victim.id);
    }
  }
  return { nodes, edges };
}

/* ---- beneficiary graph mini-map (live + interactive + animated money-flow) ---- */
export function GraphMini({ data, h = 200 }: { data: Graph; h?: number }) {
  const [graph, setGraph] = useState<Graph>(data);
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const seq = useRef(0x4500);
  const W = 340;
  const H = h;

  // keep tracing — pause only while the analyst is inspecting a node
  const paused = sel !== null || hover !== null;
  useEffect(() => {
    if (paused) return;
    const id = setInterval(() => setGraph((g) => evolveGraph(g, seq)), 2600);
    return () => clearInterval(id);
  }, [paused]);

  const px = (n: GraphNode) => (n.x / 100) * W;
  const py = (n: GraphNode) => (n.y / 100) * H;
  const find = (id: string) => graph.nodes.find((n) => n.id === id);
  const activeRaw = sel || hover;
  const active = activeRaw && graph.nodes.some((n) => n.id === activeRaw) ? activeRaw : null;
  const touches = (nodeId: string) =>
    Boolean(active && (active === nodeId || graph.edges.some((e) => (e.a === active && e.b === nodeId) || (e.b === active && e.a === nodeId))));
  const edgeActive = (e: GraphEdge) => Boolean(active && (e.a === active || e.b === active));

  const nodeColor = (n: GraphNode) => {
    const c: Record<string, string> = {
      payer: "var(--ac)",
      payee: n.risk ? "var(--risk)" : "var(--warn)",
      mid: n.risk ? "var(--risk)" : "var(--tx-lo)",
      mule: "var(--risk)",
    };
    return c[n.type] || "var(--tx-lo)";
  };
  const selNode = sel ? find(sel) : null;
  const lineTrans = "x1 .9s ease, y1 .9s ease, x2 .9s ease, y2 .9s ease";
  const dotTrans = "cx .9s ease, cy .9s ease";

  return (
    <div style={{ position: "relative" }}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ display: "block" }} onClick={() => setSel(null)}>
        <defs>
          <filter id="glow">
            <feGaussianBlur stdDeviation="2.4" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>
        {/* edge rail (gliding backbone) */}
        {graph.edges.map((e) => {
          const a = find(e.a);
          const b = find(e.b);
          if (!a || !b) return null;
          const dim = active && !edgeActive(e);
          return (
            <line
              key={e.a + "-" + e.b}
              x1={px(a)}
              y1={py(a)}
              x2={px(b)}
              y2={py(b)}
              stroke={e.risk ? "var(--risk)" : "var(--line-2)"}
              strokeWidth={e.risk ? 1.8 : 1.2}
              strokeDasharray={e.risk ? "0" : "4 4"}
              strokeOpacity={dim ? 0.12 : e.risk ? 0.6 : 0.4}
              style={{ transition: lineTrans }}
            />
          );
        })}
        {/* animated money-flow — marching dashes make the direction + movement obvious */}
        {graph.edges.map((e) => {
          const a = find(e.a);
          const b = find(e.b);
          if (!a || !b) return null;
          const dim = active && !edgeActive(e);
          if (dim) return null;
          const dur = e.risk ? 0.9 : 1.8; // suspicious path flows faster
          return (
            <line
              key={"flow" + e.a + "-" + e.b}
              x1={px(a)}
              y1={py(a)}
              x2={px(b)}
              y2={py(b)}
              stroke={e.risk ? "var(--risk)" : "var(--ac)"}
              strokeWidth={e.risk ? 2.4 : 1.6}
              strokeLinecap="round"
              strokeDasharray="2 6"
              strokeOpacity={e.risk ? 0.95 : 0.6}
              filter={e.risk ? "url(#glow)" : undefined}
              style={{ animation: `flowDash ${dur}s linear infinite`, transition: lineTrans }}
            />
          );
        })}
        {/* glowing comet head riding each edge */}
        {graph.edges.map((e) => {
          const a = find(e.a);
          const b = find(e.b);
          if (!a || !b) return null;
          const dim = active && !edgeActive(e);
          if (dim) return null;
          const path = `M${px(a)} ${py(a)} L${px(b)} ${py(b)}`;
          const dur = e.risk ? 1.4 : 2.6;
          return (
            <circle key={"f" + e.a + "-" + e.b} r={e.risk ? 3.4 : 2.6} fill={e.risk ? "var(--risk)" : "var(--ac-hi)"} opacity={e.risk ? 1 : 0.85} filter="url(#glow)">
              <animateMotion dur={dur + "s"} repeatCount="indefinite" path={path} />
            </circle>
          );
        })}
        {/* nodes */}
        {graph.nodes.map((n) => {
          const c = nodeColor(n);
          const r = n.type === "mule" || n.type === "payer" || n.type === "payee" ? 8 : 6;
          const isOn = active === n.id;
          const near = touches(n.id);
          const dim = active && !near;
          return (
            <g
              key={n.id}
              style={{ cursor: "pointer", opacity: dim ? 0.32 : 1, transition: "opacity .2s" }}
              onMouseEnter={() => setHover(n.id)}
              onMouseLeave={() => setHover(null)}
              onClick={(ev) => {
                ev.stopPropagation();
                setSel(sel === n.id ? null : n.id);
              }}
            >
              {(n.risk || n._new) && (
                <circle
                  cx={px(n)}
                  cy={py(n)}
                  r={r + 5}
                  fill="none"
                  stroke={n._new ? "var(--ac-hi)" : "var(--risk)"}
                  strokeOpacity={n._new ? "0.6" : "0.35"}
                  strokeWidth="1"
                  className="pulse"
                  style={{ transition: dotTrans }}
                />
              )}
              <circle
                cx={px(n)}
                cy={py(n)}
                r={isOn ? r + 2 : r}
                fill={c}
                stroke="var(--bg-2)"
                strokeWidth="2"
                filter={isOn || n._new ? "url(#glow)" : undefined}
                style={{ transition: dotTrans + ", r .15s" }}
              />
              <text
                x={px(n)}
                y={py(n) + r + 13}
                textAnchor="middle"
                fontSize="9.5"
                fontFamily="var(--mono)"
                fill={isOn ? "var(--tx-hi)" : n.risk ? "#ff8a86" : "var(--tx-lo)"}
                fontWeight={isOn ? 600 : 400}
                style={{ transition: "x .9s ease, y .9s ease" }}
              >
                {n.label}
              </text>
            </g>
          );
        })}
      </svg>

      {/* inspector popover */}
      {selNode && (
        <div
          className="fade-in"
          style={{
            position: "absolute",
            right: 8,
            top: 8,
            width: 184,
            background: "var(--bg-3)",
            border: "1px solid " + (selNode.risk ? "var(--risk-line)" : "var(--line-2)"),
            borderRadius: "var(--r-sm)",
            padding: 11,
            boxShadow: "var(--sh-2)",
            zIndex: 5,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span className="mono" style={{ fontSize: 11, color: "var(--tx-hi)" }}>
              {selNode.label}
            </span>
            <span className={"badge " + (selNode.risk ? "risk" : "ok")} style={{ fontSize: 8.5 }}>
              {selNode.type}
            </span>
          </div>
          <div className="num" style={{ fontSize: 10, color: "var(--ac-hi)", marginTop: 4, wordBreak: "break-all" }}>
            {selNode.meta.acct}
          </div>
          <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
            <Kvs k="Bank" v={selNode.meta.bank} />
            <Kvs k="Acct age" v={selNode.meta.age} />
            <Kvs k="Inbound 24h" v={selNode.meta.inbound} />
          </div>
          <div
            style={{
              marginTop: 8,
              paddingTop: 8,
              borderTop: "1px solid var(--line)",
              fontSize: 10.5,
              color: selNode.risk ? "#ff9b97" : "var(--tx-mid)",
            }}
          >
            {selNode.meta.risk}
          </div>
        </div>
      )}
      <div style={{ fontSize: 10.5, color: "var(--tx-dim)", marginTop: 2, textAlign: "center", display: "flex", alignItems: "center", justifyContent: "center", gap: 7 }}>
        {sel ? (
          "Inspecting · click background to clear"
        ) : (
          <>
            <span className="dot risk pulse" style={{ width: 5, height: 5 }} />
            <span>
              <span className="mono" style={{ color: "var(--tx-lo)" }}>tracing</span> · {graph.nodes.length} accounts · hover to inspect
            </span>
          </>
        )}
      </div>
    </div>
  );
}

export function Kvs({ k, v }: { k: ReactNode; v: ReactNode }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
      <span style={{ color: "var(--tx-lo)" }}>{k}</span>
      <span className="num" style={{ color: "var(--tx-mid)" }}>
        {v}
      </span>
    </div>
  );
}

/* ---- segmented bar (verdict distribution) ---- */
export function SegBar({ items, total }: { items: VerdictBucket[]; total?: number }) {
  const sum = total || items.reduce((s, x) => s + x.n, 0);
  const col: Record<string, string> = {
    allow: "var(--ok)",
    stepup: "var(--ac)",
    hold: "var(--warn)",
    block: "var(--risk)",
  };
  return (
    <div>
      <div style={{ display: "flex", height: 10, borderRadius: 5, overflow: "hidden", gap: 2 }}>
        {items.map((it) => (
          <div key={it.k} title={it.label} style={{ width: (it.n / sum) * 100 + "%", background: col[it.k], borderRadius: 2 }} />
        ))}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 16px", marginTop: 12 }}>
        {items.map((it) => (
          <div key={it.k} style={{ display: "flex", alignItems: "center", gap: 7 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: col[it.k] }} />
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

/* ---- signal contribution row ---- */
export function SignalRow({ s }: { s: Signal }) {
  const c = s.cls === "risk" ? "var(--risk)" : s.cls === "warn" ? "var(--warn)" : "var(--ok)";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--line-soft)" }}>
      <span className="badge neu" style={{ width: 50, justifyContent: "center" }}>
        {s.src}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, color: "var(--tx-hi)" }}>
          {s.label}
          {s.detail && (
            <span className="num" style={{ color: "var(--tx-lo)", marginLeft: 6 }}>
              {s.detail}
            </span>
          )}
        </div>
        <div className="meter" style={{ marginTop: 5, height: 4 }}>
          <i style={{ width: (s.w * 100) / 0.35 + "%", background: c }} />
        </div>
      </div>
      <span className="num" style={{ fontSize: 11, color: c, width: 34, textAlign: "right" }}>
        {(s.w * 100).toFixed(0)}%
      </span>
    </div>
  );
}

/* ---- modal shell ---- */
export function Modal({
  title,
  sub,
  children,
  onClose,
  footer,
  accent,
}: {
  title: ReactNode;
  sub?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  accent?: string;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="scrim" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--line)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 12,
          }}
        >
          <div>
            <h3 style={{ fontSize: 15, color: accent || "var(--tx-hi)", lineHeight: 1.25 }}>{title}</h3>
            {sub && <div style={{ fontSize: 12, color: "var(--tx-lo)", marginTop: 5 }}>{sub}</div>}
          </div>
          <button className="btn ghost sm" onClick={onClose} style={{ fontFamily: "var(--mono)" }}>
            ESC
          </button>
        </div>
        <div style={{ padding: 20 }}>{children}</div>
        {footer && (
          <div style={{ padding: "14px 20px", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "flex-end", gap: 10 }}>
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---- safety-rail check row ---- */
export function RailCheck({ k, detail, pass }: { k: ReactNode; detail: ReactNode; pass: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", borderBottom: "1px solid var(--line-soft)" }}>
      <span
        style={{
          width: 18,
          height: 18,
          borderRadius: 5,
          flex: "none",
          display: "grid",
          placeItems: "center",
          background: pass ? "var(--ok-soft)" : "var(--risk-soft)",
          border: "1px solid " + (pass ? "var(--ok-line)" : "var(--risk-line)"),
          color: pass ? "var(--ok)" : "var(--risk)",
          fontSize: 11,
          fontWeight: 700,
        }}
      >
        {pass ? "✓" : "✕"}
      </span>
      <span style={{ fontSize: 12, color: "var(--tx-hi)", flex: "none" }}>{k}</span>
      <span style={{ fontSize: 11, color: "var(--tx-lo)", marginLeft: "auto", textAlign: "right" }}>{detail}</span>
    </div>
  );
}

/* ---- diff viewer (before/after) ---- */
export function DiffView({ diff }: { diff: { file: string; before: string[]; after: string[] } }) {
  const Row = ({ line, kind }: { line: string; kind: "add" | "del" | "ctx" }) => (
    <div
      className="mono"
      style={{
        fontSize: 11.5,
        padding: "2px 12px",
        whiteSpace: "pre",
        background: kind === "add" ? "rgba(53,194,129,0.10)" : kind === "del" ? "rgba(239,83,80,0.09)" : "transparent",
        color: kind === "add" ? "#7fe3b0" : kind === "del" ? "#ff9b97" : "var(--tx-mid)",
        borderLeft: "2px solid " + (kind === "add" ? "var(--ok)" : kind === "del" ? "var(--risk)" : "transparent"),
      }}
    >
      <span style={{ color: "var(--tx-dim)", marginRight: 10, userSelect: "none" }}>
        {kind === "add" ? "+" : kind === "del" ? "−" : " "}
      </span>
      {line}
    </div>
  );
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 1,
        background: "var(--line)",
        borderRadius: "var(--r-sm)",
        overflow: "hidden",
        border: "1px solid var(--line)",
      }}
    >
      <div style={{ background: "var(--bg-1)" }}>
        <div style={{ padding: "7px 12px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}>
          <span className="eyebrow">Baseline</span>
          <span className="mono" style={{ fontSize: 10, color: "var(--tx-dim)" }}>
            {diff.file}
          </span>
        </div>
        {diff.before.map((l, i) => (
          <Row key={i} line={l} kind={diff.after.includes(l) ? "ctx" : "del"} />
        ))}
      </div>
      <div style={{ background: "var(--bg-1)" }}>
        <div style={{ padding: "7px 12px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}>
          <span className="eyebrow" style={{ color: "var(--ok)" }}>
            Proposed
          </span>
          <span className="mono" style={{ fontSize: 10, color: "var(--tx-dim)" }}>
            {diff.file}
          </span>
        </div>
        {diff.after.map((l, i) => (
          <Row key={i} line={l} kind={diff.before.includes(l) ? "ctx" : "add"} />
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
        const basePct = Math.round(m.base <= 1 ? m.base * 100 : m.base);
        const propPct = Math.round(m.prop <= 1 ? m.prop * 100 : m.prop);
        const tgt = m.target <= 1 ? m.target * 100 : m.target;
        const delta = propPct - basePct;
        return (
          <div key={m.k}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 7 }}>
              <span style={{ fontSize: 12, color: "var(--tx-hi)" }}>{m.k}</span>
              <span className="num" style={{ fontSize: 11.5, color: "var(--ok)" }}>
                +{delta} pts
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
}: {
  labels: string[];
  base: number[];
  prop: number[];
  revealProp?: boolean;
  h?: number;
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
  const tgtY = Y(85);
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
        target 85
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

export type { CSSProperties };
