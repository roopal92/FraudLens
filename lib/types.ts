/* ============================================================
   FraudLens — shared domain types
   Two families live here:
   1. Cockpit/mock types (Txn, Trace, Graph, …) used by the demo
      data layer in lib/data.ts and by every screen.
   2. Agent contract types (Agent*, InvestigationDetail, PolicyInfo,
      DecisionRecord, PhoenixQuery, …) that mirror the backend API
      contract exactly. lib/agent.ts validates every payload into
      these shapes at runtime — no blind casts.
   ============================================================ */

export type VerdictKind = "allow" | "stepup" | "hold" | "block";
export type StatusState = "ok" | "warn" | "risk";
export type SignalClass = "risk" | "warn" | "ok";

/**
 * OpenInference span kinds. The known union covers everything the backend
 * emits (AGENT included); the `(string & {})` tail means an unknown kind
 * coming off the wire renders with a fallback style instead of crashing.
 */
export type SpanKind = "AGENT" | "LLM" | "CHAIN" | "TOOL" | "RETRIEVER" | (string & {});

/** Where a surface's data comes from. "agent" = real backend, "demo" = synthetic. */
export type DataSource = "agent" | "demo";

export interface Party {
  name: string;
  vpa: string;
  bank: string;
}

export interface Signal {
  src: string;
  label: string;
  w: number;
  cls: SignalClass;
  detail?: string;
}

export interface SimilarCase {
  id: string;
  match: number;
  outcome: string;
  amt?: number;
}

export interface PolicyCite {
  id: string;
  t: string;
  ver: string;
  /** clause body text — provided by the live backend; absent in demo mocks */
  text?: string;
}

export interface Txn {
  id: string;
  utr: string;
  amount: number;
  channel: string;
  time: string;
  ago: string;
  payer: Party;
  payee: Party;
  tenant: string;
  device: string;
  deviceNew: boolean;
  location: string;
  locFlag: string | null;
  score: number;
  band: string;
  conf: number;
  verdict: VerdictKind;
  status: "queue" | "cleared";
  sla: string;
  priority: number;
  signals: Signal[];
  reason_en: string;
  reason_hi: string;
  agent_summary: string;
  similar: SimilarCase[];
  policy_cites: PolicyCite[];
  recommend: string;
  trace: string;
}

export interface Span {
  id: string;
  name: string;
  kind: SpanKind;
  ms: number;
  t0: number;
  in: string;
  out: string;
  status: "ok" | "warn" | "error";
  cite?: string;
  warn?: string;
  model?: string;
}

export interface TraceEval {
  k: string;
  v: number;
  pass: boolean;
  note?: string;
}

/** Trace detail. totals are null when unknown (real backend traces never fabricate them). */
export interface Trace {
  id: string;
  txn: string;
  totalMs: number | null;
  tokens: number | null;
  cost: number | null;
  spans: Span[];
  evals: TraceEval[];
}

export interface GraphNode {
  id: string;
  label: string;
  x: number;
  y: number;
  type: "payer" | "payee" | "mid" | "mule";
  risk?: boolean;
  /** transient flag: node was just discovered this tick (for the entrance flash) */
  _new?: boolean;
  meta: { acct: string; bank: string; age: string; inbound: number; risk: string };
}

export interface GraphEdge {
  a: string;
  b: string;
  risk: boolean;
  amt: string;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface ExpMetric {
  k: string;
  base: number;
  prop: number;
  target: number;
}

/** The DEMO proposal shape used by the scripted Lab loop (lib/data.ts). */
export interface Proposal {
  id: string;
  window: string;
  failingTraces: number;
  cluster: string;
  diagnosis: string;
  affected: string[];
  evalBreakdown: { k: string; n: number; cls: SignalClass }[];
  interventionType: string;
  interventionAlt: string[];
  diff: { file: string; before: string[]; after: string[] };
  rails: { k: string; detail: string; pass: boolean }[];
  experiment: { id: string; cases: number; runtime: string; metrics: ExpMetric[] };
}

export interface LabChart {
  labels: string[];
  reasoncode_base: number[];
  reasoncode_prop: number[];
}

export interface EvalStat {
  v: number;
  d: number;
  target: number;
}

export type EvalKey = "groundedness" | "policyfit" | "reasoncode";

export interface SystemStatus {
  id: string;
  k: string;
  detail: string;
  state: StatusState;
  note: string;
}

export interface VerdictBucket {
  k: VerdictKind;
  label: string;
  n: number;
  cls: string;
}

export interface GovData {
  policyVersion: string;
  policyActiveSince: string;
  auditChain: { state: StatusState; entries: number; lastHash: string; verified: boolean };
  fairness: { slice: string; n: number; fpr: number; flag: StatusState }[];
  drift: { k: string; v: number; state: StatusState }[];
  dpdp: { k: string; state: StatusState; detail: string }[];
  rbiReady: { state: StatusState; pct: number; detail: string };
  njQueue: number;
  exceptions: { id: string; t: string; sev: StatusState; age: string }[];
}

export interface PolicyVersion {
  id: string;
  type: "policy.yaml" | "prompt" | "retrieval-filter";
  active: boolean;
  proposed: boolean;
  title: string;
  author: string;
  when: string;
  exp: string;
  impact: { groundedness: number; policyfit: number; reasoncode: number };
  status: "active" | "pending" | "superseded" | "rolled-back";
}

export interface AuditEntry {
  id: string;
  t: string;
  who: string;
  txn: string;
  when: string;
  kind: "verdict" | "eval" | "improve" | "exp" | "human" | "version";
}

export interface ProposalRecent {
  id: string;
  t: string;
  cluster: string;
  delta: number;
  status: "pending" | "approved" | "rejected";
  when: string;
}

/* ============================================================
   live data engine
   ============================================================ */

/**
 * A row in the live trace stream. For REAL backend traces, latency/tokens/
 * spans/evals are whatever the SSE frame carried — null when unknown,
 * rendered as "—". They are never fabricated for real traces.
 */
export interface LiveTrace {
  key: string;
  id: string;
  txn: string;
  op: string;
  payer: string;
  payerBank: string;
  payee: string;
  channel: string;
  amount: number;
  verdict: VerdictKind;
  latency: number | null;
  tokens: number | null;
  spans: number | null;
  /** compact eval keys g/p/rc = groundedness / policy_fit / reason_code (0..1) */
  evals: { g: number; p: number; rc: number } | null;
  failing: boolean;
  t: number;
  /** fabricated demo row (seed or drift) — purged from the stream once real SSE frames arrive */
  synthetic?: boolean;
}

/** A Phoenix self-query log row (real: GET /api/phoenix/queries; demo: synthetic). */
export interface McpEntry {
  key: string;
  time: string;
  call: string;
  res: string;
}

export interface HighRiskCluster {
  c: string;
  t: string;
  n: number;
  amt: number;
  trend: number[];
}

/** Slimmed health snapshot kept in live state for labels/badges. */
export interface AgentHealthInfo {
  mode: string;
  degraded: boolean;
  phoenix: boolean;
  endpoint: string | null;
  project: string;
  exportErrors: number;
  policyVersion: string;
}

/** A row in the review queue, normalized across mock and live sources.
 *  Live queue items have no verdict/score/SLA until investigated — null, not invented. */
export interface QueueItem {
  id: string;
  amount: number;
  channel: string;
  payeeName: string;
  score: number | null;
  verdict: VerdictKind | null;
  sla: string | null;
  ago: string | null;
  status: "queue" | "cleared";
}

/* ============================================================
   Agent backend contract types (mirror fraudlens-contract.md)
   ============================================================ */

export interface AgentHealth {
  ok: boolean;
  mode: string;
  degraded: boolean;
  fallback_count: number;
  tracing: {
    phoenix: boolean;
    endpoint: string | null;
    project: string;
    spans: number;
    export_errors: number;
  };
  investigations: number;
  policy_version: string;
}

/** GET /api/queue item (no expected_verdict — labels are never leaked). */
export interface AgentTxn {
  id: string;
  amount: number;
  channel: string;
  payer: string;
  payer_vpa: string;
  payee: string;
  payee_vpa: string;
  new_beneficiary: boolean;
  device_new: boolean;
  sim_swap: boolean;
}

/** Signal item as it appears on the agent wire — uses `weight`, not the cockpit Signal's `w`. */
export interface AgentSignal {
  src: string;
  label: string;
  weight: number;
  cls: SignalClass;
  detail?: string;
}

export interface AgentRecord {
  trace_id: string;
  txn: string;
  config_version: string;
  verdict: {
    verdict: VerdictKind;
    score: number;
    confidence?: number;
    contributing?: string[];
    summary?: string;
  };
  reason_code?: { en: string; hi: string; cited_clauses: string[] };
  evals: { groundedness: number; policy_fit: number; reason_code: number };
  signals?: AgentSignal[];
  retrieved_clauses?: string[];
  similar_cases?: { id: string; match: number; outcome: string }[];
  graph_path?: string;
  degraded: boolean;
}

/** GET /api/investigation/{txn} — record fields plus cockpit fields. */
export interface InvestigationDetail {
  id: string;
  utr?: string;
  amount: number;
  channel: string;
  time?: string;
  ago?: string;
  payer: Party;
  payee: Party;
  tenant?: string;
  device?: string;
  deviceNew?: boolean;
  location?: string;
  locFlag?: string | null;
  score: number;
  band?: string;
  conf: number;
  verdict: VerdictKind;
  status?: string;
  sla?: string;
  priority?: number;
  signals: Signal[];
  reason_en: string;
  reason_hi: string;
  agent_summary: string;
  similar: SimilarCase[];
  policy_cites: PolicyCite[];
  recommend: string;
  trace?: string;
  evals?: { groundedness: number; policy_fit: number; reason_code: number };
  /** real account-graph walk — null if the payload was missing/invalid */
  graph?: Graph | null;
  /** real captured OTel spans — null if the payload was missing/invalid */
  traceDetail?: Trace | null;
  config_version?: string;
  retrieved_clauses?: string[];
  degraded?: boolean;
}

export interface PolicyInfo {
  version: string;
  reason_code_clauses: string[];
  top_k: number;
  min_score: number;
  require_clause: string | null;
  rule_weights: Record<string, number>;
}

export interface PolicyHistoryEntry {
  version: string;
  applied_at: string;
  summary: string;
  proposal_id: string | null;
}

export interface AgentExperiment {
  id: string;
  cases: number;
  source: string;
  metrics: { key: string; base: number; prop: number; delta: number; target: number }[];
}

/** POST /api/improve/propose result. Healthy case: awaiting_approval=false + status "healthy". */
export interface AgentProposal {
  id: string;
  from_version: string;
  to_version?: string;
  failing_count: number;
  affected: string[];
  source?: "phoenix" | "store";
  awaiting_approval: boolean;
  status?: string;
  message?: string;
  diagnosis?: { pattern: string; affected_count: number; failure_mode: string };
  proposal?: {
    intervention_type: string;
    rationale: string;
    diff_before: string[];
    diff_after: string[];
    config_changes: {
      add_clauses: string[];
      top_k_delta: number;
      min_score_delta: number;
      require_clause: string | null;
    };
  };
  rails?: { rails: { name: string; passed: boolean; detail: string }[]; all_passed: boolean };
  experiment?: AgentExperiment;
}

export interface ApproveResult {
  applied_version: string;
  proposal_id: string;
  rerun: { txn: string; reason_code: number }[];
  reason_code_after: number;
}

export interface ImproveHistoryEntry {
  id: string;
  proposed_at: string;
  from_version: string;
  to_version: string;
  status: "pending" | "applied" | "superseded";
  failing_count: number;
  experiment: AgentExperiment | null;
  applied_at: string | null;
}

export interface DecisionRecord {
  id: string;
  txn_id: string;
  action: "approve" | "block" | "stepup" | "escalate";
  note: string | null;
  at: string;
  policy_version: string;
}

export interface PhoenixQuery {
  at: string;
  query: string;
  result: string;
  source: "phoenix" | "store";
}

/** SSE `trace` event frame. latencyMs/spans are REAL values or null — never fabricated. */
export interface AgentTraceEvent {
  type: "trace";
  id: string;
  txn: string;
  payer?: string;
  payee?: string;
  channel?: string;
  amount?: number;
  op?: string;
  verdict: VerdictKind;
  score?: number;
  evals?: { g: number; p: number; rc: number };
  version?: string;
  degraded?: boolean;
  latencyMs: number | null;
  spans: number | null;
}
