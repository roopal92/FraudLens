"""Deterministic eval rubric — scores computed from the ACTUAL artifacts.

These are pure functions of (reason code text, verdict, signals, retrieved
clauses, transaction). There is no special-casing of clause ids or config
membership: a generic fallback reason code naturally lands ≈0.70–0.78 because it
fails the specificity/actionability components, and a §9-grounded reason code
lands ≈0.88–0.95 because it passes them. The improvement delta therefore
EMERGES from the text the agents actually produce.

Offline LLM judges call this rubric; online judges receive the same components
as prose instructions. Scores are capped at 0.95 (no perfect scores).
"""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from . import domain

EVAL_TARGETS: dict[str, float] = {"groundedness": 0.90, "policy_fit": 0.90, "reason_code": 0.85}

_CAP = 0.95

# Phrasings that mark a reason code as generic boilerplate (non-compliant per §9 text).
GENERIC_MARKERS = ("security check", "try again later", "सुरक्षा जाँच")
# Evidence vocabulary: concrete risk patterns, or concrete approval justifications.
_EVIDENCE_KEYWORDS = (
    "fraud", "mule", "scam", "newly linked", "new payee", "newly added", "sim-swap", "sim change",
    "pattern", "investment", "cluster", "high-risk", "verification is needed",
    "recognised", "recognized", "recurring", "known biller", "verified",
)
_ACTION_STRONG = ("verify", "confirm", "contact", "call ", "helpline", "पुष्टि")
_ACTION_WEAK = ("try again",)
_APPROVAL_TOKENS = ("approved", "no action", "स्वीकृत")


def _get(obj: Any, key: str, default: Any = None) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _clip(x: float) -> float:
    return round(min(_CAP, max(0.0, x)), 2)


# ---------------------------------------------------------------------------
# Reason-code quality
# ---------------------------------------------------------------------------
def reason_code_breakdown(
    reason_code: Any,
    retrieved_clauses: list[str],
    txn: domain.Txn,
    require_clause: str | None = None,
) -> dict[str, float]:
    """Component scores (each 0..1). Weighted sum is the final score."""
    en = str(_get(reason_code, "en", "") or "")
    hi = str(_get(reason_code, "hi", "") or "")
    cited = list(_get(reason_code, "cited_clauses", []) or [])
    low = en.lower()

    # 1. citation coverage: cited ∩ retrieved, plus the required clause if set.
    retrieved = list(retrieved_clauses or [])
    if retrieved:
        citation = sum(1 for c in retrieved if c in cited) / len(retrieved)
    else:
        citation = 1.0 if not cited else 0.5  # nothing retrieved: citing nothing is correct
    if require_clause and require_clause not in cited:
        citation *= 0.5

    # 2. specificity: payee named; concrete evidence stated; not generic boilerplate.
    payee_named = 1.0 if txn.payee and txn.payee.lower() in low else 0.0
    evidence = 1.0 if any(k in low for k in _EVIDENCE_KEYWORDS) else 0.0
    not_generic = 0.0 if any(m in low for m in GENERIC_MARKERS) else 1.0
    specificity = (payee_named + evidence + not_generic) / 3

    # 3. actionability: tells the customer what to do (approvals need no action).
    if any(k in low for k in _APPROVAL_TOKENS):
        actionability = 1.0
    elif any(k in low for k in _ACTION_STRONG):
        actionability = 1.0
    elif any(k in low for k in _ACTION_WEAK):
        actionability = 0.4
    else:
        actionability = 0.0

    # 4. bilingual parity: Hindi present, Devanagari script, sane length ratio.
    has_devanagari = any("ऀ" <= ch <= "ॿ" for ch in hi)
    if hi and has_devanagari and en and 0.25 <= len(hi) / max(1, len(en)) <= 4.0:
        bilingual = 1.0
    elif hi:
        bilingual = 0.5
    else:
        bilingual = 0.0

    # 5. length sanity.
    if len(en) < 15:
        length = 0.0
    elif 40 <= len(en) <= 420:
        length = 1.0
    else:
        length = 0.5

    return {
        "citation": round(citation, 2),
        "specificity": round(specificity, 2),
        "actionability": round(actionability, 2),
        "bilingual": round(bilingual, 2),
        "length": round(length, 2),
    }


def score_reason_code(
    reason_code: Any,
    retrieved_clauses: list[str],
    txn: domain.Txn,
    require_clause: str | None = None,
) -> float:
    b = reason_code_breakdown(reason_code, retrieved_clauses, txn, require_clause)
    total = (0.30 * b["citation"] + 0.30 * b["specificity"] + 0.15 * b["actionability"]
             + 0.15 * b["bilingual"] + 0.10 * b["length"])
    return _clip(total)


# ---------------------------------------------------------------------------
# Verdict groundedness
# ---------------------------------------------------------------------------
def score_groundedness(verdict: Any, signals: list[dict[str, Any]]) -> float:
    contributing = list(_get(verdict, "contributing", []) or [])
    summary = str(_get(verdict, "summary", "") or "").lower()
    confidence = float(_get(verdict, "confidence", 0.0) or 0.0)
    signals = signals or []
    labels = {str(s.get("label", "")) for s in signals}

    # 1. contributing ⊆ actual signal labels.
    flagged = [s for s in signals if s.get("cls") in ("risk", "warn")]
    if contributing:
        overlap = sum(1 for c in contributing if c in labels) / len(contributing)
    else:
        overlap = 1.0 if not flagged else 0.4  # empty is fine only when nothing was flagged

    # 2. summary references real evidence (payee/graph/classifier/signal vocabulary).
    evidence_terms = {"mule", "hops", "p=", "velocity", "sim", "beneficiary", "payee", "cluster",
                      "classifier", "biller", "recurring"}
    evidence = 1.0 if any(term in summary for term in evidence_terms) else 0.3

    # 3. confidence consistent with the aggregate flagged-signal weight.
    agg = min(1.0, sum(float(s.get("weight", 0.0)) for s in flagged))
    expected = min(_CAP, 0.5 + 0.45 * agg)
    diff = abs(confidence - expected)
    consistency = 1.0 if diff <= 0.20 else (0.6 if diff <= 0.35 else 0.2)

    return _clip(0.50 * overlap + 0.30 * evidence + 0.20 * consistency)


# ---------------------------------------------------------------------------
# Policy fit
# ---------------------------------------------------------------------------
def score_policy_fit(verdict: Any, retrieved_clauses: list[str], txn: domain.Txn) -> float:
    """Is the verdict consistent with what the retrieved clauses prescribe for
    this transaction's features? (Prescriptions live in the corpus.)"""
    v = str(_get(verdict, "verdict", "") or "")
    applicable = [c for c in (retrieved_clauses or [])
                  if c in domain.CLAUSES and domain.clause_applies(c, txn)]
    if not applicable:
        return 0.92  # nothing retrieved prescribes anything: no violation, but no positive evidence either
    frac = sum(1 for c in applicable if domain.clause_satisfied(c, txn, v)) / len(applicable)
    return _clip(0.55 + 0.40 * frac)


def failing(evals: Mapping[str, float], targets: Mapping[str, float] | None = None) -> bool:
    t = targets or EVAL_TARGETS
    return any(float(evals.get(k, 1.0)) < t[k] for k in ("groundedness", "policy_fit", "reason_code"))
