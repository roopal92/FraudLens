"use client";
/* ============================================================
   FraudLens UI — beneficiary graph mini-map

   Honesty rules (review findings):
   • State RESYNCS when the `data` prop changes — a newly fetched
     real graph always replaces what is on screen.
   • The "keeps tracing" evolution (probabilistic fan-out, amount
     moves, risk flips, pruning) is DEMO THEATER: it only runs when
     `simulate` is true (the mock graph path). Real backend graphs
     render exactly the nodes/edges given — nothing is invented.
   ============================================================ */
import { useEffect, useRef, useState } from "react";
import type { Graph, GraphEdge, GraphNode } from "@/lib/types";
import { Kvs } from "./primitives";

const _GRAPH_ANCHORS = new Set(["payer", "payee", "mule"]);
const _GRAPH_BANKS = ["HDFC Bank", "Axis Bank", "ICICI Bank", "Yes Bank", "Paytm PB", "SBI"];

/** Synthetic graph evolution — demo mode only. */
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

/* ---- beneficiary graph mini-map (interactive + animated money-flow) ---- */
export function GraphMini({ data, h = 200, simulate = false }: { data: Graph; h?: number; simulate?: boolean }) {
  const [graph, setGraph] = useState<Graph>(data);
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const seq = useRef(0x4500);
  const W = 340;
  const H = h;

  // resync whenever new (e.g. real backend) graph data arrives — render-time
  // adjustment (React's "storing information from previous renders" pattern),
  // which avoids the extra commit an effect-based resync would cause
  const [prevData, setPrevData] = useState<Graph>(data);
  if (prevData !== data) {
    setPrevData(data);
    setGraph(data);
    setSel(null);
  }

  // demo-only evolution — pause while the analyst is inspecting a node
  const paused = sel !== null || hover !== null;
  useEffect(() => {
    if (!simulate || paused) return;
    const id = setInterval(() => setGraph((g) => evolveGraph(g, seq)), 2600);
    return () => clearInterval(id);
  }, [simulate, paused]);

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
              role="button"
              tabIndex={0}
              aria-label={"Inspect account " + n.label}
              style={{ cursor: "pointer", opacity: dim ? 0.32 : 1, transition: "opacity .2s", outline: "none" }}
              onMouseEnter={() => setHover(n.id)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(n.id)}
              onBlur={() => setHover(null)}
              onKeyDown={(ev) => {
                if (ev.key === "Enter" || ev.key === " ") {
                  ev.preventDefault();
                  setSel(sel === n.id ? null : n.id);
                }
              }}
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
              <span className="mono" style={{ color: "var(--tx-lo)" }}>{simulate ? "tracing" : "graph"}</span> · {graph.nodes.length} accounts · hover to inspect
            </span>
          </>
        )}
      </div>
    </div>
  );
}
