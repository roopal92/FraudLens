"use client";
/* ============================================================
   FraudLens cockpit ↔ real ADK agent backend (optional).

   Enabled only when NEXT_PUBLIC_AGENT_URL is set; otherwise the
   cockpit runs entirely on its labeled demo engine.

   Every endpoint of the shared API contract is implemented here,
   and EVERY payload is validated with a hand-rolled runtime guard
   before it reaches a screen. An invalid payload is treated as
   "backend unavailable for this surface" (null / []), with a
   console.warn naming the surface — never a blind cast, never a
   crash, never fabricated data.

   Reads:   T | null  (null = unavailable/invalid)
   Mutations (propose/approve/decision): throw Error with the
   backend's `detail` message so callers can surface real failures.
   ============================================================ */
import type {
  AgentHealth,
  AgentProposal,
  AgentRecord,
  AgentTraceEvent,
  AgentTxn,
  ApproveResult,
  DecisionRecord,
  Graph,
  ImproveHistoryEntry,
  InvestigationDetail,
  PhoenixQuery,
  PolicyHistoryEntry,
  PolicyInfo,
  Trace,
  VerdictKind,
} from "./types";

const AGENT_URL = (process.env.NEXT_PUBLIC_AGENT_URL || "").replace(/\/$/, "");
const TIMEOUT_MS = 5000;
/** Long-running mutations (the self-improvement loop runs real LLM work server-side). */
const IMPROVE_TIMEOUT_MS = 180_000;
/** Full investigation detail runs the multi-agent pipeline — slower than a plain read. */
const DETAIL_TIMEOUT_MS = 30_000;

export function agentEnabled(): boolean {
  return AGENT_URL.length > 0;
}

/** True when a thrown mutation error was a client-side request timeout. The backend
 *  may STILL be applying the change — callers must not claim "nothing was shipped". */
export function isTimeoutError(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.message.startsWith("timeout:"));
}

/** HTTP status carried by a thrown mutation error, or null for non-HTTP failures
 *  (network, invalid payload). A 4xx/5xx means the backend genuinely did not apply. */
export function httpStatus(e: unknown): number | null {
  if (e instanceof Error && e.name === "HttpError") {
    const s = (e as Error & { status?: number }).status;
    if (typeof s === "number") return s;
  }
  return null;
}

/* ---------------- low-level fetch helpers ---------------- */

function warnInvalid(surface: string): null {
  console.warn(`[agent] invalid payload from backend — treating "${surface}" as unavailable`);
  return null;
}

/** GET + JSON parse, gated on agentEnabled(), with a request timeout. */
async function getJson(path: string, timeoutMs: number = TIMEOUT_MS): Promise<unknown | null> {
  if (!agentEnabled()) return null;
  try {
    const r = await fetch(AGENT_URL + path, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return null;
    return (await r.json()) as unknown;
  } catch {
    return null;
  }
}

/** POST + JSON parse. Throws with the backend's `detail` on non-2xx (name "HttpError",
 *  status attached); throws a recognizable "TimeoutError" when the request timed out. */
async function postJson(path: string, body?: unknown, timeoutMs: number = TIMEOUT_MS): Promise<unknown> {
  if (!agentEnabled()) throw new Error("agent backend not configured (NEXT_PUBLIC_AGENT_URL unset)");
  let r: Response;
  try {
    r = await fetch(AGENT_URL + path, {
      method: "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      const err = new Error(`timeout: no response within ${Math.round(timeoutMs / 1000)}s`);
      err.name = "TimeoutError";
      throw err;
    }
    throw e;
  }
  let parsed: unknown = null;
  try {
    parsed = (await r.json()) as unknown;
  } catch {
    parsed = null;
  }
  if (!r.ok) {
    const detail =
      isObj(parsed) && typeof parsed.detail === "string" ? parsed.detail : `HTTP ${r.status}`;
    const err = new Error(detail) as Error & { status: number };
    err.name = "HttpError";
    err.status = r.status;
    throw err;
  }
  return parsed;
}

/* ---------------- runtime type guards ---------------- */

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

const VERDICTS_SET = new Set(["allow", "stepup", "hold", "block"]);
const isVerdict = (v: unknown): v is VerdictKind => isStr(v) && VERDICTS_SET.has(v);

function isHealth(v: unknown): v is AgentHealth {
  if (!isObj(v)) return false;
  const t = v.tracing;
  return (
    isBool(v.ok) &&
    isStr(v.mode) &&
    isStr(v.policy_version) &&
    isObj(t) &&
    isBool(t.phoenix) &&
    isStr(t.project) &&
    isNum(t.spans)
  );
}

function isAgentTxn(v: unknown): v is AgentTxn {
  return isObj(v) && isStr(v.id) && isNum(v.amount) && isStr(v.channel) && isStr(v.payer) && isStr(v.payee);
}

function isAgentRecord(v: unknown): v is AgentRecord {
  if (!isObj(v)) return false;
  const vd = v.verdict;
  const e = v.evals;
  return (
    isStr(v.trace_id) &&
    isStr(v.txn) &&
    isObj(vd) &&
    isVerdict(vd.verdict) &&
    isNum(vd.score) &&
    isObj(e) &&
    isNum(e.groundedness) &&
    isNum(e.policy_fit) &&
    isNum(e.reason_code)
  );
}

function isParty(v: unknown): v is { name: string; vpa: string; bank: string } {
  return isObj(v) && isStr(v.name) && isStr(v.vpa) && isStr(v.bank);
}

function isSignal(v: unknown): boolean {
  return isObj(v) && isStr(v.src) && isStr(v.label) && isNum(v.w) && isStr(v.cls);
}

function isPolicyCite(v: unknown): boolean {
  return isObj(v) && isStr(v.id) && isStr(v.t) && isStr(v.ver) && (v.text === undefined || isStr(v.text));
}

function isSimilar(v: unknown): boolean {
  return isObj(v) && isStr(v.id) && isNum(v.match) && isStr(v.outcome);
}

/** Validate the real account-graph payload — exact nodes/edges, nothing invented. */
function asGraph(v: unknown): Graph | null {
  if (!isObj(v) || !Array.isArray(v.nodes) || !Array.isArray(v.edges)) return null;
  const nodesOk = v.nodes.every(
    (n: unknown) => isObj(n) && isStr(n.id) && isStr(n.label) && isNum(n.x) && isNum(n.y) && isStr(n.type) && isObj(n.meta),
  );
  const edgesOk = v.edges.every((e: unknown) => isObj(e) && isStr(e.a) && isStr(e.b));
  return nodesOk && edgesOk ? (v as unknown as Graph) : null;
}

/** Validate the REAL captured-span trace detail. totals stay null when unknown. */
function asTraceDetail(v: unknown): Trace | null {
  if (!isObj(v) || !Array.isArray(v.spans) || !Array.isArray(v.evals)) return null;
  const spansOk = v.spans.every(
    (s: unknown) => isObj(s) && isStr(s.id) && isStr(s.name) && isStr(s.kind) && isNum(s.ms) && isNum(s.t0),
  );
  const evalsOk = v.evals.every((e: unknown) => isObj(e) && isStr(e.k) && isNum(e.v) && isBool(e.pass));
  if (!spansOk || !evalsOk) return null;
  return {
    id: isStr(v.id) ? v.id : "—",
    txn: isStr(v.txn) ? v.txn : "—",
    totalMs: isNum(v.totalMs) ? v.totalMs : null,
    tokens: isNum(v.tokens) ? v.tokens : null,
    cost: isNum(v.cost) ? v.cost : null,
    spans: v.spans as Trace["spans"],
    evals: v.evals as Trace["evals"],
  };
}

function asInvestigationDetail(v: unknown): InvestigationDetail | null {
  if (!isObj(v)) return null;
  if (
    !isStr(v.id) ||
    !isNum(v.amount) ||
    !isStr(v.channel) ||
    !isVerdict(v.verdict) ||
    !isNum(v.score) ||
    !isNum(v.conf) ||
    !isParty(v.payer) ||
    !isParty(v.payee) ||
    !isStr(v.reason_en) ||
    !isStr(v.reason_hi) ||
    !isStr(v.agent_summary) ||
    !isStr(v.recommend) ||
    !Array.isArray(v.signals) ||
    !v.signals.every(isSignal) ||
    !Array.isArray(v.policy_cites) ||
    !v.policy_cites.every(isPolicyCite) ||
    !Array.isArray(v.similar) ||
    !v.similar.every(isSimilar)
  ) {
    return null;
  }
  const d = v as unknown as InvestigationDetail;
  // sub-payloads degrade per-panel: invalid graph/trace → null, the rest of the screen stays up
  return {
    ...d,
    graph: asGraph(v.graph),
    traceDetail: asTraceDetail(v.traceDetail),
    retrieved_clauses: isStrArr(v.retrieved_clauses) ? v.retrieved_clauses : undefined,
  };
}

function isPolicyInfo(v: unknown): v is PolicyInfo {
  return isObj(v) && isStr(v.version) && isStrArr(v.reason_code_clauses) && isNum(v.top_k) && isNum(v.min_score);
}

function isPolicyHistoryEntry(v: unknown): v is PolicyHistoryEntry {
  return isObj(v) && isStr(v.version) && isStr(v.applied_at) && isStr(v.summary);
}

function isExperiment(v: unknown): boolean {
  return (
    isObj(v) &&
    isStr(v.id) &&
    isNum(v.cases) &&
    Array.isArray(v.metrics) &&
    v.metrics.every((m: unknown) => isObj(m) && isStr(m.key) && isNum(m.base) && isNum(m.prop))
  );
}

function asProposal(v: unknown): AgentProposal | null {
  if (!isObj(v) || !isStr(v.id) || !isBool(v.awaiting_approval)) return null;
  if (!v.awaiting_approval) return v as unknown as AgentProposal; // healthy / IMP-NONE case
  const diag = v.diagnosis;
  const prop = v.proposal;
  const rails = v.rails;
  const ok =
    isNum(v.failing_count) &&
    isStrArr(v.affected) &&
    isObj(diag) &&
    isStr(diag.pattern) &&
    isObj(prop) &&
    isStr(prop.intervention_type) &&
    isStrArr(prop.diff_before) &&
    isStrArr(prop.diff_after) &&
    isObj(rails) &&
    Array.isArray(rails.rails) &&
    rails.rails.every((r: unknown) => isObj(r) && isStr(r.name) && isBool(r.passed) && isStr(r.detail)) &&
    isExperiment(v.experiment);
  return ok ? (v as unknown as AgentProposal) : null;
}

function isApproveResult(v: unknown): v is ApproveResult {
  return (
    isObj(v) &&
    isStr(v.applied_version) &&
    isNum(v.reason_code_after) &&
    Array.isArray(v.rerun) &&
    v.rerun.every((r: unknown) => isObj(r) && isStr(r.txn) && isNum(r.reason_code))
  );
}

function isImproveHistoryEntry(v: unknown): v is ImproveHistoryEntry {
  return isObj(v) && isStr(v.id) && isStr(v.status) && isStr(v.from_version) && isStr(v.to_version);
}

function isDecisionRecord(v: unknown): v is DecisionRecord {
  return isObj(v) && isStr(v.id) && isStr(v.txn_id) && isStr(v.action) && isStr(v.at) && isStr(v.policy_version);
}

function isPhoenixQuery(v: unknown): v is PhoenixQuery {
  return isObj(v) && isStr(v.at) && isStr(v.query) && isStr(v.result);
}

function isTraceEvent(v: unknown): v is AgentTraceEvent {
  if (!isObj(v) || v.type !== "trace" || !isStr(v.id) || !isStr(v.txn) || !isVerdict(v.verdict)) return false;
  if (v.evals !== undefined && v.evals !== null) {
    const e = v.evals;
    if (!isObj(e) || !isNum(e.g) || !isNum(e.p) || !isNum(e.rc)) return false;
  }
  return true;
}

function guardedList<T>(v: unknown, guard: (x: unknown) => x is T, surface: string): T[] | null {
  if (!Array.isArray(v)) {
    warnInvalid(surface);
    return null;
  }
  const out: T[] = [];
  for (const item of v) {
    if (guard(item)) out.push(item);
    else return warnInvalid(surface) as null;
  }
  return out;
}

/* ---------------- contract endpoints ---------------- */

/** GET /healthz — real mode, Phoenix status, span count, policy version. */
export async function getHealth(): Promise<AgentHealth | null> {
  const v = await getJson("/healthz");
  if (v === null) return null;
  if (!isHealth(v)) return warnInvalid("health");
  return {
    ...v,
    degraded: isBool(v.degraded) ? v.degraded : false,
    fallback_count: isNum(v.fallback_count) ? v.fallback_count : 0,
    investigations: isNum(v.investigations) ? v.investigations : 0,
    tracing: {
      ...v.tracing,
      endpoint: isStr(v.tracing.endpoint) ? v.tracing.endpoint : null,
      export_errors: isNum(v.tracing.export_errors) ? v.tracing.export_errors : 0,
    },
  };
}

/** GET /api/queue — the REAL backend review queue (no leaked labels). */
export async function getQueue(): Promise<AgentTxn[] | null> {
  const v = await getJson("/api/queue");
  if (v === null) return null;
  return guardedList(v, isAgentTxn, "queue");
}

/** GET /api/traces?n= — recent real investigations (eval/verdict aggregates). */
export async function getTraces(n = 80): Promise<AgentRecord[] | null> {
  const v = await getJson("/api/traces?n=" + n);
  if (v === null) return null;
  return guardedList(v, isAgentRecord, "traces");
}

/** GET /api/investigation/{txn} — full validated investigation detail. */
export async function getInvestigationDetail(txnId: string): Promise<InvestigationDetail | null> {
  const v = await getJson("/api/investigation/" + encodeURIComponent(txnId), DETAIL_TIMEOUT_MS);
  if (v === null) return null;
  const d = asInvestigationDetail(v);
  if (!d) return warnInvalid("investigation-detail");
  return d;
}

/** POST /api/investigate — run a fresh investigation for a known txn. */
export async function investigate(txnId: string): Promise<AgentRecord | null> {
  const v = await postJson("/api/investigate", { txn_id: txnId });
  if (!isAgentRecord(v)) return warnInvalid("investigate");
  return v;
}

/** GET /api/policy — the active policy config. */
export async function getPolicy(): Promise<PolicyInfo | null> {
  const v = await getJson("/api/policy");
  if (v === null) return null;
  if (!isPolicyInfo(v)) return warnInvalid("policy");
  return { ...v, require_clause: isStr(v.require_clause) ? v.require_clause : null, rule_weights: isObj(v.rule_weights) ? (v.rule_weights as Record<string, number>) : {} };
}

/** GET /api/policy/history — applied policy versions. */
export async function getPolicyHistory(): Promise<PolicyHistoryEntry[] | null> {
  const v = await getJson("/api/policy/history");
  if (v === null) return null;
  return guardedList(v, isPolicyHistoryEntry, "policy-history");
}

/** POST /api/improve/propose — run the real self-improvement loop up to the approval gate.
 *  Throws on transport/HTTP failure; returns null on an invalid payload. */
export async function proposeImprovement(): Promise<AgentProposal | null> {
  const v = await postJson("/api/improve/propose", undefined, IMPROVE_TIMEOUT_MS);
  const p = asProposal(v);
  if (!p) return warnInvalid("improve-propose");
  return p;
}

/** POST /api/improve/approve — human-approve THE pending proposal by id.
 *  Throws with the backend's detail on 409 (no pending / mismatch / rails failed). */
export async function approveImprovement(proposalId: string): Promise<ApproveResult | null> {
  const v = await postJson("/api/improve/approve", { proposal_id: proposalId }, IMPROVE_TIMEOUT_MS);
  if (!isApproveResult(v)) return warnInvalid("improve-approve");
  return v;
}

/** GET /api/improve/history — past proposals + their experiments. */
export async function getImproveHistory(): Promise<ImproveHistoryEntry[] | null> {
  const v = await getJson("/api/improve/history");
  if (v === null) return null;
  return guardedList(v, isImproveHistoryEntry, "improve-history");
}

/** POST /api/decisions — persist an analyst decision. Throws on failure. */
export async function postDecision(input: {
  txn_id: string;
  action: "approve" | "block" | "stepup" | "escalate";
  note?: string;
}): Promise<DecisionRecord | null> {
  const v = await postJson("/api/decisions", input);
  if (!isDecisionRecord(v)) return warnInvalid("decisions");
  return v;
}

/** GET /api/decisions?n= — persisted analyst decisions. */
export async function getDecisions(n = 50): Promise<DecisionRecord[] | null> {
  const v = await getJson("/api/decisions?n=" + n);
  if (v === null) return null;
  return guardedList(v, isDecisionRecord, "decisions");
}

/** GET /api/phoenix/queries?n= — the REAL Phoenix self-query log. */
export async function getPhoenixQueries(n = 20): Promise<PhoenixQuery[] | null> {
  const v = await getJson("/api/phoenix/queries?n=" + n);
  if (v === null) return null;
  return guardedList(v, isPhoenixQuery, "phoenix-queries");
}

/** Subscribe to the live SSE feed of REAL agent investigations. Returns an unsubscribe.
 *  Frames are validated; malformed frames are dropped (with a warn), never patched. */
export function openTraceStream(onTrace: (t: AgentTraceEvent) => void): () => void {
  if (!agentEnabled() || typeof window === "undefined") return () => {};
  let es: EventSource | null = null;
  try {
    es = new EventSource(AGENT_URL + "/api/stream");
    es.addEventListener("trace", (e: MessageEvent) => {
      try {
        const d: unknown = JSON.parse(e.data);
        if (isTraceEvent(d)) {
          onTrace({
            ...d,
            latencyMs: isNum(d.latencyMs) ? d.latencyMs : null,
            spans: isNum(d.spans) ? d.spans : null,
          });
        }
      } catch {
        /* malformed frame — ignore */
      }
    });
    // EventSource auto-reconnects; connection liveness is owned by the
    // health-poll state machine in lib/agent-status.ts, not by SSE events.
    es.onerror = () => {};
  } catch {
    /* SSE unavailable */
  }
  return () => es?.close();
}
