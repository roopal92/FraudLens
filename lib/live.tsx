"use client";
/* ============================================================
   FraudLens — live data engine

   Two contexts, deliberately split so surfaces only re-render on
   the slice they read:
     • LiveStreamContext (high-frequency): trace stream rows,
       Phoenix self-queries, last verdict.
     • LiveAggContext   (low-frequency-ish): KPIs, eval health,
       verdict mix, queue, health snapshot.

   Honesty model:
     • Connection state lives in lib/agent-status.ts (no write-once
       latches). When the backend is live/degraded, the synthetic
       engine stops fabricating stream rows and stops drifting evals/
       verdicts/spans — real polls + SSE own them, and surfaces show
       a LIVE tag. When the backend is lost or off, synthetic drift
       resumes and every surface it feeds shows a DEMO tag.
     • Real SSE traces carry REAL latency/span counts (or null,
       rendered "—"). Nothing is stamped onto a real trace.

   Hydration-safe by construction: the providers' initial state is
   the deterministic seed from lib/data.ts; all randomness runs only
   inside intervals started in useEffect (client-only, post-mount).
   ============================================================ */
import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  KPI,
  EVALS,
  EVAL_SERIES,
  VERDICTS,
  TXNS,
  SYSTEM,
  LIVE_SEED_STREAM,
  LIVE_SEED_MCP,
  LIVE_SEED_KPIHIST,
  LIVE_SEED_HIGHRISK,
} from "./data";
import type {
  AgentHealthInfo,
  AgentRecord,
  AgentTraceEvent,
  AgentTxn,
  DataSource,
  EvalKey,
  LiveTrace,
  McpEntry,
  PhoenixQuery,
  QueueItem,
  SystemStatus,
  VerdictKind,
} from "./types";
import { EVAL_TARGETS } from "./constants";
import { agentEnabled, openTraceStream, getHealth, getTraces, getQueue, getPhoenixQueries } from "./agent";
import { getConnectionState, isLiveData, reportHealth, useConnectionState } from "./agent-status";

/* ============================================================
   state slices
   ============================================================ */
export interface LiveStreamState {
  stream: LiveTrace[];
  /** Phoenix self-query log rows (real: GET /api/phoenix/queries; demo: synthetic) */
  queries: McpEntry[];
  lastVerdict: VerdictKind | null;
  streamSource: DataSource;
  queriesSource: DataSource;
}

export interface LiveAggState {
  liveTxn: number;
  prevented: number;
  underInv: number;
  autoCleared: number;
  spans: number;
  spansPerMin: number;
  tracesToday: number;
  evals: Record<EvalKey, number>;
  evalSeries: Record<EvalKey, number[]>;
  verdicts: Record<VerdictKind, number>;
  kpiHist: { suspicious: number[]; underInv: number[]; prevented: number[]; auto: number[] };
  highRisk: { c: string; t: string; n: number; amt: number; trend: number[] }[];
  /** source of evals / verdict mix / span totals */
  aggSource: DataSource;
  /** how many real traces back the live aggregates (for honest captions) */
  traceWindow: number;
  health: AgentHealthInfo | null;
  /** real backend queue, or null → consumers fall back to the mock queue */
  queue: QueueItem[] | null;
}

/* ---- map a REAL SSE trace frame; null fields stay null, never invented ---- */
function mapAgentTrace(ev: AgentTraceEvent): LiveTrace {
  const evals = ev.evals ? { g: ev.evals.g, p: ev.evals.p, rc: ev.evals.rc } : null;
  return {
    key: ev.id + "-" + Math.random().toString(36).slice(2, 6),
    id: ev.id,
    txn: ev.txn,
    op: ev.op || "investigate · " + (ev.channel || "UPI"),
    payer: ev.payer || "—",
    payerBank: "",
    payee: ev.payee || "—",
    channel: ev.channel || "UPI",
    amount: ev.amount ?? 0,
    verdict: ev.verdict,
    latency: ev.latencyMs,
    tokens: null, // the contract never reports tokens per trace frame
    spans: ev.spans,
    evals,
    failing: evals ? evals.rc < EVAL_TARGETS.reason_code : false,
    t: 0,
  };
}

/* ============================================================
   synthetic generators (client-only; never called during SSR)
   ============================================================ */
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
    failing: rc < EVAL_TARGETS.reason_code,
    t: Date.now(),
    synthetic: true,
  };
}

const _queryPool: (() => { call: string; res: string })[] = [
  () => ({ call: "query_spans(eval.reason_code < 0.85)", res: Math.round(_rand(28, 41)) + " spans" }),
  () => ({ call: "get_trace(" + "TR-" + _hx() + ")", res: _pick([9, 10, 11, 12]) + " spans · " + _rand(2.1, 3.4).toFixed(2) + "s" }),
  () => ({ call: "get_evaluations(cluster: reason-code)", res: "G .9" + Math.round(_rand(0, 4)) + " P .8" + Math.round(_rand(4, 9)) + " R .7" + Math.round(_rand(0, 6)) }),
  () => ({ call: "list_experiments(dataset: failing_rc)", res: "3 runs" }),
  () => ({ call: "span_annotations(" + "TR-" + _hx() + ")", res: "tagged · review" }),
  () => ({ call: "diff_versions(v2.4.0 → v2.4.1)", res: "1 clause Δ" }),
];

function genQuery(): McpEntry {
  const f = _pick(_queryPool)();
  const d = new Date();
  return { key: Math.random().toString(36).slice(2, 9), time: d.toLocaleTimeString("en-IN", { hour12: false }), ...f };
}

/* ============================================================
   deterministic initial state (matches SSR)
   ============================================================ */
const initialStream: LiveStreamState = {
  stream: LIVE_SEED_STREAM,
  queries: LIVE_SEED_MCP,
  lastVerdict: null,
  streamSource: "demo",
  queriesSource: "demo",
};

const initialAgg: LiveAggState = {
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
  aggSource: "demo",
  traceWindow: 0,
  health: null,
  queue: null,
};

/* ============================================================
   drift steps (demo mode only fabricates; live mode holds)
   ============================================================ */
function nextStream(s: LiveStreamState, opts: { liveNow: boolean; tick: number; streamFresh: boolean }): LiveStreamState {
  // When the backend owns the stream (live, or real frames still arriving),
  // never fabricate rows — return the slice unchanged: zero re-renders.
  if (opts.liveNow || opts.streamFresh) return s;
  const nt = genTrace();
  return {
    stream: [nt, ...s.stream].slice(0, 11),
    queries: opts.tick % 2 === 0 ? [genQuery(), ...s.queries].slice(0, 6) : s.queries,
    lastVerdict: nt.verdict,
    streamSource: "demo",
    queriesSource: opts.tick % 2 === 0 ? "demo" : s.queriesSource,
  };
}

function nextAgg(a: LiveAggState, liveNow: boolean): LiveAggState {
  const drift = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v + _rand(-0.6, 0.6)));
  const pushN = (arr: number[], v: number) => [...arr.slice(1), v];

  // ---- always-demo operational KPIs (no contract backing; labeled DEMO in the UI) ----
  const liveTxn = a.liveTxn + Math.round(_rand(-3, 6));
  const blocked = Math.random() < 0.04;
  const prevented = blocked ? a.prevented + Math.round(_rand(40_000, 600_000)) : a.prevented;
  const underInv = Math.max(40_000_000, Math.min(56_000_000, a.underInv + _rand(-700_000, 700_000)));
  const autoCleared = Math.round(drift(a.autoCleared, 90.6, 92.2) * 10) / 10;
  const kpiHist = {
    suspicious: pushN(a.kpiHist.suspicious, liveTxn),
    underInv: pushN(a.kpiHist.underInv, underInv),
    prevented: pushN(a.kpiHist.prevented, prevented),
    auto: pushN(a.kpiHist.auto, autoCleared),
  };
  const highRisk = a.highRisk.map((h) => {
    const last = h.trend[h.trend.length - 1];
    return {
      ...h,
      n: h.n + (Math.random() < 0.22 ? 1 : 0),
      trend: [...h.trend.slice(1), Math.max(4, last + Math.round(_rand(-1, 3)))],
    };
  });

  if (liveNow) {
    // evals / verdicts / spans / tracesToday are backend-owned — held here.
    return { ...a, liveTxn, prevented, underInv, autoCleared, kpiHist, highRisk, spansPerMin: Math.round(drift(a.spansPerMin, 360, 470)) };
  }

  // ---- demo drift for the surfaces a live backend would own ----
  const evals = {
    groundedness: +drift(a.evals.groundedness, 89, 93).toFixed(0),
    policyfit: +drift(a.evals.policyfit, 84, 88).toFixed(0),
    reasoncode: +drift(a.evals.reasoncode, 76, 80).toFixed(0),
  };
  const evalSeries = {
    groundedness: pushN(a.evalSeries.groundedness, evals.groundedness),
    policyfit: pushN(a.evalSeries.policyfit, evals.policyfit),
    reasoncode: pushN(a.evalSeries.reasoncode, evals.reasoncode),
  };
  const verdicts: Record<VerdictKind, number> = {
    allow: a.verdicts.allow + Math.round(_rand(2, 7)),
    stepup: a.verdicts.stepup + Math.round(_rand(0, 2)),
    hold: a.verdicts.hold + Math.round(_rand(0, 0.6)),
    block: a.verdicts.block + (blocked ? 1 : 0),
  };
  return {
    ...a,
    liveTxn,
    prevented,
    underInv,
    autoCleared,
    kpiHist,
    highRisk,
    spans: a.spans + Math.round(_rand(60, 140)),
    spansPerMin: Math.round(drift(a.spansPerMin, 360, 470)),
    tracesToday: a.tracesToday + 1,
    evals,
    evalSeries,
    verdicts,
    aggSource: "demo",
    traceWindow: 0,
  };
}

/* ============================================================
   poll merge — allocates new state ONLY when something changed
   ============================================================ */
function toQueueItem(t: AgentTxn): QueueItem {
  return {
    id: t.id,
    amount: t.amount,
    channel: t.channel,
    payeeName: t.payee,
    score: null,
    verdict: null,
    sla: null,
    ago: null,
    status: "queue",
  };
}

function sameHealth(a: AgentHealthInfo | null, b: AgentHealthInfo): boolean {
  return (
    !!a &&
    a.mode === b.mode &&
    a.degraded === b.degraded &&
    a.phoenix === b.phoenix &&
    a.endpoint === b.endpoint &&
    a.project === b.project &&
    a.exportErrors === b.exportErrors &&
    a.policyVersion === b.policyVersion
  );
}

function mergeAgg(
  a: LiveAggState,
  h: Awaited<ReturnType<typeof getHealth>>,
  traces: AgentRecord[] | null,
  queue: AgentTxn[] | null,
): LiveAggState {
  let changed = false;
  const n: LiveAggState = { ...a };

  if (h) {
    const info: AgentHealthInfo = {
      mode: h.mode,
      degraded: h.degraded,
      phoenix: h.tracing.phoenix,
      endpoint: h.tracing.endpoint,
      project: h.tracing.project,
      exportErrors: h.tracing.export_errors,
      policyVersion: h.policy_version,
    };
    if (!sameHealth(a.health, info)) {
      n.health = info;
      changed = true;
    }
    // accept 0 — a real zero must replace the fabricated demo seed count
    if (typeof h.tracing.spans === "number" && h.tracing.spans !== a.spans) {
      n.spans = h.tracing.spans;
      changed = true;
    }
    if (h.investigations !== a.tracesToday) {
      n.tracesToday = h.investigations;
      changed = true;
    }
  }

  if (traces && traces.length) {
    const avg = (k: "groundedness" | "policy_fit" | "reason_code") =>
      traces.reduce((acc, t) => acc + t.evals[k], 0) / traces.length;
    const evals = {
      groundedness: Math.round(avg("groundedness") * 100),
      policyfit: Math.round(avg("policy_fit") * 100),
      reasoncode: Math.round(avg("reason_code") * 100),
    };
    const vc: Record<VerdictKind, number> = { allow: 0, stepup: 0, hold: 0, block: 0 };
    for (const t of traces) vc[t.verdict.verdict] += 1;
    const evalChanged =
      evals.groundedness !== a.evals.groundedness ||
      evals.policyfit !== a.evals.policyfit ||
      evals.reasoncode !== a.evals.reasoncode;
    if (evalChanged) {
      n.evals = evals;
      n.evalSeries = {
        groundedness: [...a.evalSeries.groundedness.slice(1), evals.groundedness],
        policyfit: [...a.evalSeries.policyfit.slice(1), evals.policyfit],
        reasoncode: [...a.evalSeries.reasoncode.slice(1), evals.reasoncode],
      };
      changed = true;
    }
    if (
      vc.allow !== a.verdicts.allow ||
      vc.stepup !== a.verdicts.stepup ||
      vc.hold !== a.verdicts.hold ||
      vc.block !== a.verdicts.block
    ) {
      n.verdicts = vc;
      changed = true;
    }
    if (a.traceWindow !== traces.length || a.aggSource !== "agent") {
      n.traceWindow = traces.length;
      n.aggSource = "agent";
      changed = true;
    }
  }

  if (queue) {
    const q = queue.map(toQueueItem);
    const prev = a.queue;
    const same =
      prev !== null && prev.length === q.length && prev.every((p, i) => p.id === q[i].id && p.amount === q[i].amount);
    if (!same) {
      n.queue = q;
      changed = true;
    }
  }

  return changed ? n : a;
}

function mergeQueries(s: LiveStreamState, queries: PhoenixQuery[]): LiveStreamState {
  const mapped: McpEntry[] = queries.slice(0, 6).map((q, i) => ({
    key: q.at + "-" + i,
    time: new Date(q.at).toLocaleTimeString("en-IN", { hour12: false }),
    call: q.query,
    res: q.result + (q.source ? " · " + q.source : ""),
  }));
  const same =
    s.queriesSource === "agent" &&
    s.queries.length === mapped.length &&
    s.queries.every((p, i) => p.key === mapped[i].key);
  if (same) return s;
  return { ...s, queries: mapped, queriesSource: "agent" };
}

/* ============================================================
   providers + hooks
   ============================================================ */
const LiveStreamContext = createContext<LiveStreamState>(initialStream);
const LiveAggContext = createContext<LiveAggState>(initialAgg);

export function LiveProvider({ children }: { children: React.ReactNode }) {
  const [stream, setStream] = useState<LiveStreamState>(initialStream);
  const [agg, setAgg] = useState<LiveAggState>(initialAgg);
  const tickRef = useRef(0);
  const lastFrameAt = useRef(0);

  // drift tick — fabricates only when the backend does not own a surface
  useEffect(() => {
    const id = setInterval(() => {
      const liveNow = isLiveData(getConnectionState());
      const tick = ++tickRef.current;
      const streamFresh = Date.now() - lastFrameAt.current < 7000;
      setStream((s) => nextStream(s, { liveNow, tick, streamFresh }));
      setAgg((a) => nextAgg(a, liveNow));
    }, 2200);
    return () => clearInterval(id);
  }, []);

  // REAL agent investigations over SSE (gated on NEXT_PUBLIC_AGENT_URL)
  useEffect(() => {
    if (!agentEnabled()) return;
    return openTraceStream((ev) => {
      lastFrameAt.current = Date.now();
      setStream((s) => ({
        ...s,
        // real frames purge synthetic rows (seed + drift) so the LIVE-tagged
        // panel and the Phoenix p50/p95/pass-rate only aggregate real traces
        stream: [mapAgentTrace(ev), ...s.stream.filter((r) => !r.synthetic)].slice(0, 11),
        streamSource: "agent",
        lastVerdict: ev.verdict,
      }));
    });
  }, []);

  // poll REAL backend aggregates → health (drives the connection state
  // machine), eval health, verdict mix, span totals, queue, self-queries.
  useEffect(() => {
    if (!agentEnabled()) return;
    let stop = false;
    let cycle = 0;
    let inFlight = false; // overlap guard — out-of-order health results would flap the badge
    const poll = async () => {
      if (inFlight) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const slow = cycle % 3 === 0; // queue + self-queries every 3rd cycle (~9s)
        cycle += 1;
        const [h, traces, queue, queries] = await Promise.all([
          getHealth(),
          getTraces(80),
          slow ? getQueue() : Promise.resolve(null),
          slow ? getPhoenixQueries(8) : Promise.resolve(null),
        ]);
        reportHealth(h);
        if (stop) return;
        setAgg((a) => mergeAgg(a, h, traces, queue));
        if (queries && queries.length) setStream((s) => mergeQueries(s, queries));
      } finally {
        inFlight = false;
      }
    };
    poll();
    const id = setInterval(poll, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, []);

  return (
    <LiveAggContext.Provider value={agg}>
      <LiveStreamContext.Provider value={stream}>{children}</LiveStreamContext.Provider>
    </LiveAggContext.Provider>
  );
}

/** High-frequency slice: trace stream + self-queries. */
export function useLiveStream(): LiveStreamState {
  return useContext(LiveStreamContext);
}

/** Aggregate slice: KPIs, eval health, verdict mix, health, queue. */
export function useLiveAgg(): LiveAggState {
  return useContext(LiveAggContext);
}

/* ---- demo queue derived once from the mock txns ---- */
const DEMO_QUEUE: QueueItem[] = TXNS.map((t) => ({
  id: t.id,
  amount: t.amount,
  channel: t.channel,
  payeeName: t.payee.name,
  score: t.score,
  verdict: t.verdict,
  sla: t.sla,
  ago: t.ago,
  status: t.status,
}));

/** Review queue: real backend queue when live, mock queue otherwise.
 *  One source for the Investigation rail, CommandCenter table and NavRail badge. */
export function useQueue(): { items: QueueItem[]; source: DataSource } {
  const agg = useLiveAgg();
  const conn = useConnectionState();
  if (isLiveData(conn) && agg.queue) return { items: agg.queue, source: "agent" };
  return { items: DEMO_QUEUE, source: "demo" };
}

/** System pills: derived from the real health snapshot when live, mock otherwise. */
export function useSystemPills(): { pills: SystemStatus[]; source: DataSource } {
  const agg = useLiveAgg();
  const conn = useConnectionState();
  if (isLiveData(conn) && agg.health) {
    const h = agg.health;
    return {
      source: "agent",
      pills: [
        { id: "tracing", k: "Tracing", detail: "OpenInference", state: h.phoenix ? "ok" : "warn", note: "Ingesting" },
        { id: "evals", k: "Evals", detail: "LLM-as-judge", state: "ok", note: "Live" },
        { id: "phoenix", k: "Phoenix", detail: h.project, state: h.phoenix ? "ok" : "warn", note: h.phoenix ? "Connected" : "Exporter off" },
        { id: "agent", k: "ADK Agent", detail: h.mode, state: h.degraded ? "warn" : "ok", note: h.degraded ? "Degraded · fallback" : "Online" },
        { id: "policy", k: "Policy", detail: "policy.yaml", state: "ok", note: h.policyVersion },
      ],
    };
  }
  return { pills: SYSTEM, source: "demo" };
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
