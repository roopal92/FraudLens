/* ============================================================
   FraudLens — shared domain types
   These mirror the mock data layer (lib/data.ts). When a real
   Arize Phoenix / OpenInference feed and Google ADK agent are
   wired in, these are the contracts the live store must satisfy.
   ============================================================ */

export type VerdictKind = "allow" | "stepup" | "hold" | "block";
export type StatusState = "ok" | "warn" | "risk";
export type SignalClass = "risk" | "warn" | "ok";
export type SpanKind = "CHAIN" | "TOOL" | "RETRIEVER" | "LLM";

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
  amt: number;
}

export interface PolicyCite {
  id: string;
  t: string;
  ver: string;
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
  status: "ok" | "warn";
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

export interface Trace {
  id: string;
  txn: string;
  totalMs: number;
  tokens: number;
  cost: number;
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

/* ---- live data engine ---- */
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
  latency: number;
  tokens: number;
  spans: number;
  evals: { g: number; p: number; rc: number };
  failing: boolean;
  t: number;
}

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

export interface LiveState {
  tick: number;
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
  /** rolling history of each command-center KPI, so its sparkline reflects its own live trend */
  kpiHist: { suspicious: number[]; underInv: number[]; prevented: number[]; auto: number[] };
  highRisk: HighRiskCluster[];
  stream: LiveTrace[];
  mcp: McpEntry[];
  lastVerdict: VerdictKind | null;
}
