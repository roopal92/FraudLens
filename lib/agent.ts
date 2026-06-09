"use client";
/* ============================================================
   FraudLens cockpit ↔ real ADK agent backend (optional).
   Enabled only when NEXT_PUBLIC_AGENT_URL is set; otherwise the
   cockpit runs entirely on its mock/live engine (unchanged).
   ============================================================ */

const AGENT_URL = (process.env.NEXT_PUBLIC_AGENT_URL || "").replace(/\/$/, "");

export function agentEnabled(): boolean {
  return AGENT_URL.length > 0;
}

export interface AgentTrace {
  type?: string;
  id: string;
  txn: string;
  payer?: string;
  payee?: string;
  channel?: string;
  amount?: number;
  op?: string;
  verdict: "allow" | "stepup" | "hold" | "block";
  score?: number;
  // tolerate either short ({g,p,rc}) or long eval keys, or missing
  evals?: { g?: number; p?: number; rc?: number; groundedness?: number; policy_fit?: number; reason_code?: number };
  version?: string;
}

export interface AgentHealth {
  ok: boolean;
  mode: string;
  tracing: { phoenix: boolean; spans: number; endpoint: string | null };
  investigations: number;
  policy_version: string;
}

export interface AgentRec {
  trace_id: string;
  txn: string;
  config_version: string;
  verdict: { verdict: "allow" | "stepup" | "hold" | "block"; score: number };
  evals: { groundedness: number; policy_fit: number; reason_code: number };
}

/** Backend health: real mode, Phoenix status, span count, policy version. */
export async function getHealth(): Promise<AgentHealth | null> {
  if (!agentEnabled()) return null;
  try {
    const r = await fetch(AGENT_URL + "/healthz", { cache: "no-store" });
    return r.ok ? ((await r.json()) as AgentHealth) : null;
  } catch {
    return null;
  }
}

/** Recent real investigations (for live eval/verdict aggregates). */
export async function getTraces(n = 80): Promise<AgentRec[]> {
  if (!agentEnabled()) return [];
  try {
    const r = await fetch(AGENT_URL + "/api/traces?n=" + n, { cache: "no-store" });
    return r.ok ? ((await r.json()) as AgentRec[]) : [];
  } catch {
    return [];
  }
}

/** Full real investigation detail for one transaction (verdict, signals, reason
 *  code, evals, policy cites, trace spans, beneficiary graph). */
export async function getInvestigationDetail(txnId: string): Promise<Record<string, unknown> | null> {
  if (!agentEnabled()) return null;
  try {
    const r = await fetch(AGENT_URL + "/api/investigation/" + encodeURIComponent(txnId), { cache: "no-store" });
    return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Run the self-improvement loop on the real backend (up to the approval gate). */
export async function proposeImprovement(): Promise<unknown> {
  const r = await fetch(AGENT_URL + "/api/improve/propose", { method: "POST" });
  if (!r.ok) throw new Error("propose failed: " + r.status);
  return r.json();
}

/** Human-approve → apply the bounded edit + re-run on the real backend. */
export async function approveImprovement(): Promise<unknown> {
  const r = await fetch(AGENT_URL + "/api/improve/approve", { method: "POST" });
  if (!r.ok) throw new Error("approve failed: " + r.status);
  return r.json();
}

/** Subscribe to the live SSE feed of REAL agent investigations. Returns an unsubscribe. */
export function openTraceStream(onTrace: (t: AgentTrace) => void): () => void {
  if (!agentEnabled() || typeof window === "undefined") return () => {};
  let es: EventSource | null = null;
  try {
    es = new EventSource(AGENT_URL + "/api/stream");
    es.addEventListener("trace", (e: MessageEvent) => {
      try {
        const d = JSON.parse(e.data);
        // only forward real trace frames; skip error/hello/other shapes
        if (d && d.type === "trace" && d.id) onTrace(d);
      } catch {
        /* ignore malformed frames */
      }
    });
  } catch {
    /* SSE unavailable */
  }
  return () => es?.close();
}
