"use client";
/* ============================================================
   FraudLens — live data engine

   A single ticking store (React context) that streams new traces
   in and drifts the KPIs, so every subscribed surface feels alive.

   Hydration-safe by construction: the provider's initial state is
   the deterministic seed from lib/data.ts (identical on server and
   client), and all randomness runs only inside the interval tick,
   which is started in useEffect — i.e. client-only, after hydration.

   SEAM: nextState() is where a real Arize Phoenix trace feed / ADK
   agent stream would push instead of synthesising traces locally.
   ============================================================ */
import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  KPI,
  EVALS,
  EVAL_SERIES,
  VERDICTS,
  LIVE_SEED_STREAM,
  LIVE_SEED_MCP,
  LIVE_SEED_KPIHIST,
  LIVE_SEED_HIGHRISK,
} from "./data";
import type { LiveState, LiveTrace, McpEntry, VerdictKind } from "./types";
import { agentEnabled, openTraceStream, getHealth, getTraces, type AgentTrace } from "./agent";

// when a real agent SSE feed is attached, the synthetic engine stops fabricating
// stream rows (real investigations fill them) but keeps drifting the KPIs.
let agentStreamActive = false;
// when real backend aggregates are polled, the synthetic engine stops drifting the
// eval scores / verdict counts / span totals — the real numbers own them.
let agentDataActive = false;

function mapAgentTrace(tr: AgentTrace): LiveTrace {
  // tolerate either {g,p,rc} or {groundedness,policy_fit,reason_code}, or missing
  const e = (tr.evals || {}) as Record<string, number | undefined>;
  const g = e.g ?? e.groundedness ?? 0.9;
  const p = e.p ?? e.policy_fit ?? 0.9;
  const rc = e.rc ?? e.reason_code ?? 0.9;
  return {
    key: (tr.id || "TR") + "-" + Math.random().toString(36).slice(2, 6),
    id: tr.id || "TR-?",
    txn: tr.txn || "—",
    op: tr.op || "investigate · " + (tr.channel || "UPI"),
    payer: tr.payer || "—",
    payerBank: "",
    payee: tr.payee || "—",
    channel: tr.channel || "UPI",
    amount: tr.amount || 0,
    verdict: tr.verdict || "allow",
    latency: 2400,
    tokens: 9000,
    spans: 11,
    evals: { g, p, rc },
    failing: rc < 0.85,
    t: 0,
  };
}

/* ---- synthetic generators (client-only; never called during SSR) ---- */
const _payers: [string, string, string][] = [
  ["Rohan Mehta", "okhdfc", "HDFC"], ["Anjali Verma", "oksbi", "SBI"], ["Karthik Iyer", "okhdfc", "HDFC"],
  ["Priya Nair", "okaxis", "Axis"], ["Deepak Shah", "okicici", "ICICI"], ["Sana Khan", "okhdfc", "HDFC"],
  ["Vikram Rao", "okaxis", "Axis"], ["Meera Joshi", "oksbi", "SBI"], ["Arjun Pillai", "okkotak", "Kotak"],
  ["Neha Gupta", "okicici", "ICICI"], ["Imran Sheikh", "okhdfc", "HDFC"], ["Lakshmi Menon", "okaxis", "Axis"],
];
const _payees = [
  "QuickKart Retail", "Simran Kaur", "GD Enterprises", "Invest4U Capital", "BESCOM Electricity",
  "Meera Properties", "PhonePe Merchant", "Zentro Tech", "Aakash Stores", "FastCash Loans",
  "SwiftPay Wallet", "GreenMart", "Nova Traders", "Bright Future Fund",
];
const _channels = ["UPI", "UPI", "UPI", "UPI", "IMPS", "NEFT"];
const _ops = ["investigate · UPI", "investigate · IMPS", "investigate · NEFT", "re-score · UPI"];

let _seq = 0x9f3a40;
const _hx = () => (_seq++).toString(16).toUpperCase().slice(-6);

function _rand(a: number, b: number) {
  return a + Math.random() * (b - a);
}
function _pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function _genVerdict(): VerdictKind {
  const r = Math.random();
  if (r < 0.79) return "allow";
  if (r < 0.9) return "stepup";
  if (r < 0.96) return "hold";
  return "block";
}

function genTrace(): LiveTrace {
  const v = _genVerdict();
  const risky = v === "block" || v === "hold";
  const payer = _pick(_payers);
  const payee = _pick(_payees);
  const ch = _pick(_channels);
  const amt = Math.round(_rand(800, risky ? 900000 : 120000) / 100) * 100;
  const g = +_rand(risky ? 0.84 : 0.88, 0.97).toFixed(2);
  const p = +_rand(risky ? 0.8 : 0.85, 0.95).toFixed(2);
  const rc = +_rand(risky ? 0.7 : 0.8, 0.93).toFixed(2);
  return {
    key: "TR-" + _hx() + "-" + Math.random().toString(36).slice(2, 5),
    id: "TR-" + _hx(),
    txn: "TXN-" + _hx(),
    op: _pick(_ops),
    payer: payer[0],
    payerBank: payer[2],
    payee,
    channel: ch,
    amount: amt,
    verdict: v,
    latency: Math.round(_rand(1.8, 3.6) * 1000),
    tokens: Math.round(_rand(6, 12) * 1000),
    spans: Math.round(_rand(8, 13)),
    evals: { g, p, rc },
    failing: rc < 0.85,
    t: Date.now(),
  };
}

const _mcpPool: (() => { call: string; res: string })[] = [
  () => ({ call: "query_spans(eval.reason_code < 0.85)", res: Math.round(_rand(28, 41)) + " spans" }),
  () => ({ call: "get_trace(" + "TR-" + _hx() + ")", res: _pick([9, 10, 11, 12]) + " spans · " + _rand(2.1, 3.4).toFixed(2) + "s" }),
  () => ({ call: "get_evaluations(cluster: reason-code)", res: "G .9" + Math.round(_rand(0, 4)) + " P .8" + Math.round(_rand(4, 9)) + " R .7" + Math.round(_rand(0, 6)) }),
  () => ({ call: "list_experiments(dataset: failing_rc)", res: "3 runs" }),
  () => ({ call: "span_annotations(" + "TR-" + _hx() + ")", res: "tagged · review" }),
  () => ({ call: "diff_versions(v2.4.0 → v2.4.1)", res: "1 clause Δ" }),
];

function genMcp(): McpEntry {
  const f = _pick(_mcpPool)();
  const d = new Date();
  return { key: Math.random().toString(36).slice(2, 9), time: d.toLocaleTimeString("en-IN", { hour12: false }), ...f };
}

/* ---- deterministic initial state (matches SSR) ---- */
const initialState: LiveState = {
  tick: 0,
  liveTxn: KPI.liveTxn,
  prevented: KPI.prevented,
  underInv: KPI.underInvestigation,
  autoCleared: KPI.autoCleared,
  spans: 1842930,
  spansPerMin: 412,
  tracesToday: 84219,
  evals: { groundedness: EVALS.groundedness.v, policyfit: EVALS.policyfit.v, reasoncode: EVALS.reasoncode.v },
  evalSeries: {
    groundedness: [...EVAL_SERIES.groundedness],
    policyfit: [...EVAL_SERIES.policyfit],
    reasoncode: [...EVAL_SERIES.reasoncode],
  },
  verdicts: Object.fromEntries(VERDICTS.map((v) => [v.k, v.n])) as Record<VerdictKind, number>,
  kpiHist: {
    suspicious: [...LIVE_SEED_KPIHIST.suspicious],
    underInv: [...LIVE_SEED_KPIHIST.underInv],
    prevented: [...LIVE_SEED_KPIHIST.prevented],
    auto: [...LIVE_SEED_KPIHIST.auto],
  },
  highRisk: LIVE_SEED_HIGHRISK.map((h) => ({ ...h, trend: [...h.trend] })),
  stream: LIVE_SEED_STREAM,
  mcp: LIVE_SEED_MCP,
  lastVerdict: null,
};

/* ---- one drift step ---- */
function nextState(state: LiveState): LiveState {
  const nt = genTrace();
  // real agent traces arrive over SSE; don't fabricate stream rows when attached
  const newStream = agentStreamActive ? state.stream : [nt, ...state.stream].slice(0, 11);
  let prevented = state.prevented;
  const liveTxn = state.liveTxn + Math.round(_rand(-3, 6));
  if (nt.verdict === "block") prevented += nt.amount;
  const drift = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v + _rand(-0.6, 0.6)));
  const evals = {
    groundedness: +drift(state.evals.groundedness, 89, 93).toFixed(0),
    policyfit: +drift(state.evals.policyfit, 84, 88).toFixed(0),
    reasoncode: +drift(state.evals.reasoncode, 76, 80).toFixed(0),
  };
  const pushSeries = (arr: number[], v: number) => [...arr.slice(1), v];
  const evalSeries = {
    groundedness: pushSeries(state.evalSeries.groundedness, evals.groundedness),
    policyfit: pushSeries(state.evalSeries.policyfit, evals.policyfit),
    reasoncode: pushSeries(state.evalSeries.reasoncode, evals.reasoncode),
  };
  const mcp = state.tick % 2 === 0 ? [genMcp(), ...state.mcp].slice(0, 6) : state.mcp;

  // ---- command-center operational drift (subtle, on-theme) ----
  const underInv = Math.max(40_000_000, Math.min(56_000_000, state.underInv + _rand(-700_000, 700_000)));
  const autoCleared = Math.round(drift(state.autoCleared, 90.6, 92.2) * 10) / 10;
  const verdicts: Record<VerdictKind, number> = {
    allow: state.verdicts.allow + Math.round(_rand(2, 7)),
    stepup: state.verdicts.stepup + Math.round(_rand(0, 2)),
    hold: state.verdicts.hold + (nt.verdict === "hold" ? 1 : Math.round(_rand(0, 0.6))),
    block: state.verdicts.block + (nt.verdict === "block" ? 1 : Math.round(_rand(0, 0.3))),
  };
  const pushN = (arr: number[], v: number) => [...arr.slice(1), v];
  const kpiHist = {
    suspicious: pushN(state.kpiHist.suspicious, liveTxn),
    underInv: pushN(state.kpiHist.underInv, underInv),
    prevented: pushN(state.kpiHist.prevented, prevented),
    auto: pushN(state.kpiHist.auto, autoCleared),
  };
  const highRisk = state.highRisk.map((h) => {
    const last = h.trend[h.trend.length - 1];
    return {
      ...h,
      n: h.n + (Math.random() < 0.22 ? 1 : 0),
      trend: [...h.trend.slice(1), Math.max(4, last + Math.round(_rand(-1, 3)))],
    };
  });

  return {
    ...state,
    tick: state.tick + 1,
    liveTxn,
    prevented,
    underInv,
    autoCleared,
    // backend-owned when real data is polled; synthetic otherwise
    spans: agentDataActive ? state.spans : state.spans + Math.round(_rand(60, 140)),
    spansPerMin: Math.round(drift(state.spansPerMin, 360, 470)),
    tracesToday: agentDataActive ? state.tracesToday : state.tracesToday + 1,
    evals: agentDataActive ? state.evals : evals,
    evalSeries: agentDataActive ? state.evalSeries : evalSeries,
    verdicts: agentDataActive ? state.verdicts : verdicts,
    kpiHist,
    highRisk,
    stream: newStream,
    mcp,
    lastVerdict: nt.verdict,
  };
}

/* ---- provider + hook ---- */
const LiveContext = createContext<LiveState>(initialState);

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<LiveState>(initialState);
  useEffect(() => {
    const id = setInterval(() => setState((s) => nextState(s)), 2200);
    return () => clearInterval(id);
  }, []);
  // optional: stream REAL agent investigations into the feed (gated on NEXT_PUBLIC_AGENT_URL)
  useEffect(() => {
    if (!agentEnabled()) return;
    const close = openTraceStream((tr) => {
      agentStreamActive = true;
      setState((s) => ({
        ...s,
        stream: [mapAgentTrace(tr), ...s.stream].slice(0, 11),
        tracesToday: s.tracesToday + 1,
        spans: s.spans + 11,
        lastVerdict: tr.verdict,
      }));
    });
    return close;
  }, []);
  // optional: poll REAL backend aggregates → eval health, verdict mix, span totals
  // become real and move as the agent investigates + self-improves.
  useEffect(() => {
    if (!agentEnabled()) return;
    let stop = false;
    const poll = async () => {
      const [h, traces] = await Promise.all([getHealth(), getTraces(80)]);
      if (stop) return;
      setState((s) => {
        const n = { ...s };
        if (h) {
          agentDataActive = true;
          if (h.tracing?.spans) n.spans = h.tracing.spans;
          if (typeof h.investigations === "number") n.tracesToday = h.investigations;
        }
        if (traces && traces.length) {
          agentDataActive = true;
          const avg = (k: "groundedness" | "policy_fit" | "reason_code") =>
            traces.reduce((a, t) => a + (t.evals?.[k] ?? 0), 0) / traces.length;
          const g = Math.round(avg("groundedness") * 100);
          const p = Math.round(avg("policy_fit") * 100);
          const rc = Math.round(avg("reason_code") * 100);
          n.evals = { groundedness: g, policyfit: p, reasoncode: rc };
          n.evalSeries = {
            groundedness: [...s.evalSeries.groundedness.slice(1), g],
            policyfit: [...s.evalSeries.policyfit.slice(1), p],
            reasoncode: [...s.evalSeries.reasoncode.slice(1), rc],
          };
          const vc: Record<VerdictKind, number> = { allow: 0, stepup: 0, hold: 0, block: 0 };
          for (const t of traces) {
            const v = t.verdict?.verdict;
            if (v && v in vc) vc[v] += 1;
          }
          n.verdicts = vc;
        }
        return n;
      });
    };
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);
  return <LiveContext.Provider value={state}>{children}</LiveContext.Provider>;
}

export function useLive(): LiveState {
  return useContext(LiveContext);
}

/* ---- smoothly tweened number ---- */
export function AnimatedNumber({
  value,
  format,
  dur = 700,
}: {
  value: number;
  format?: (n: number) => string;
  dur?: number;
}) {
  const [disp, setDisp] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    const b = value;
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / dur);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      setDisp(a + (b - a) * e);
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = b;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, dur]);
  return <span>{format ? format(disp) : Math.round(disp).toLocaleString("en-IN")}</span>;
}
