/* ============================================================
   FraudLens — shared constants
   Single source of truth for eval SLO targets and verdict colors.
   Every threshold / color used by a screen or component must come
   from here (review finding: 5+ drifting duplicate copies).
   ============================================================ */
import type { EvalKey, VerdictKind } from "./types";

/** Eval SLO targets on the 0..1 scale — matches the backend contract. */
export const EVAL_TARGETS = {
  groundedness: 0.9,
  policy_fit: 0.9,
  reason_code: 0.85,
} as const;

/** Same targets on the 0..100 display scale, keyed by the UI EvalKey. */
export const EVAL_TARGETS_PCT: Record<EvalKey, number> = {
  groundedness: EVAL_TARGETS.groundedness * 100,
  policyfit: EVAL_TARGETS.policy_fit * 100,
  reasoncode: EVAL_TARGETS.reason_code * 100,
};

/** Display label / wire key → 0..1 target (trace eval rows carry display strings). */
export function evalTargetForLabel(label: string): number {
  const l = label.toLowerCase();
  if (l.includes("reason")) return EVAL_TARGETS.reason_code;
  if (l.includes("policy")) return EVAL_TARGETS.policy_fit;
  return EVAL_TARGETS.groundedness;
}

/** The one verdict→color map (was duplicated in CommandCenter/Phoenix/SegBar). */
export const VERDICT_COLORS: Record<VerdictKind, string> = {
  allow: "var(--ok)",
  stepup: "var(--ac)",
  hold: "var(--warn)",
  block: "var(--risk)",
};

/**
 * One shared eval display helper: backend evals are 0..1, multiply by 100
 * for display; mock data occasionally carries 0..100 already.
 */
export const evalPct = (v: number): number => Math.round(v <= 1 ? v * 100 : v);
