"""Model selection, fallback tracking and the deterministic responders.

Online (Gemini credentials present): every LlmAgent runs Gemini wrapped in
:class:`ResilientLlm`, which buffers the stream and on ANY error falls back to
the per-agent deterministic responder. Every fallback is RECORDED in a
:class:`FallbackTracker` (surfaced in /healthz) and flags the current
investigation's record as ``degraded`` — the system never silently swaps canned
output for model output.

Offline: each agent gets a :class:`DeterministicLlm` whose responder computes a
schema-valid response from the shared Working record. The same agent graph runs
either way and is fully OpenInference-traced.

Responders are defensive: every Working field they read may be missing.
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
from collections.abc import AsyncGenerator, Callable
from typing import Any

from google.adk.models import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from . import domain, evals
from .config import Settings
from .context import maybe_current

logger = logging.getLogger("fraudlens.llm")

Responder = Callable[[LlmRequest | None], str]


class FallbackTracker:
    """Thread-safe record of Gemini→deterministic fallbacks."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._count = 0
        self._last_error: str | None = None
        self._last_time: float | None = None
        self._logged_agents: set[str] = set()

    def record(self, agent: str, error: BaseException | str) -> None:
        with self._lock:
            self._count += 1
            kind = error.__class__.__name__ + ": " if isinstance(error, BaseException) else ""
            self._last_error = f"{agent}: {kind}{error}"
            self._last_time = time.time()
            first_for_agent = agent not in self._logged_agents
            self._logged_agents.add(agent)
        if first_for_agent:
            logger.warning("agent %s fell back to deterministic responder: %s", agent, error)
        else:
            logger.debug("agent %s fell back to deterministic responder: %s", agent, error)

    @property
    def count(self) -> int:
        with self._lock:
            return self._count

    def degraded(self, window_s: float = 300.0) -> bool:
        with self._lock:
            return self._last_time is not None and (time.time() - self._last_time) <= window_s

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {"fallback_count": self._count, "last_error": self._last_error,
                    "last_fallback_at": self._last_time}


class DeterministicLlm(BaseLlm):
    """Offline stand-in: computes a schema-valid response per agent."""

    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        text = self.responder(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))


class ResilientLlm(BaseLlm):
    """Online: drive Gemini; on ANY error fall back to the deterministic responder.

    The Gemini stream is buffered before yielding so a mid-stream failure never
    double-yields (partial Gemini output followed by fallback output)."""

    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None
    gemini: Any = None
    tracker: Any = None
    agent_name: str = ""

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        if self.gemini is not None:
            buffered: list[LlmResponse] = []
            try:
                async for resp in self.gemini.generate_content_async(llm_request, stream=stream):
                    buffered.append(resp)
            except Exception as e:
                self._record_fallback(e)
            else:
                for resp in buffered:
                    yield resp
                return
        else:
            self._record_fallback("gemini model unavailable")
        yield LlmResponse(
            content=types.Content(role="model", parts=[types.Part(text=self.responder(llm_request))])
        )

    def _record_fallback(self, error: BaseException | str) -> None:
        if self.tracker is not None:
            self.tracker.record(self.agent_name or "unknown", error)
        w = maybe_current()
        if w is not None:
            w.degraded = True


def model_for(settings: Settings, tracker: FallbackTracker, agent_name: str, responder: Responder) -> BaseLlm:
    """Offline: per-agent DeterministicLlm. Online: Gemini with tracked fallback."""
    if settings.offline:
        return DeterministicLlm(model="fraudlens-offline", responder=responder)
    gemini = None
    try:
        from google.adk.models import Gemini
        gemini = Gemini(model=settings.model)
    except Exception as e:  # pragma: no cover - depends on ADK internals
        logger.warning("could not construct Gemini model (%s); agent %s will run deterministically",
                       e, agent_name)
    return ResilientLlm(model=settings.model, gemini=gemini, responder=responder,
                        tracker=tracker, agent_name=agent_name)


# ---------------------------------------------------------------------------
# Responders (offline brains) — each computes from the Working record and is
# defensive against missing fields.
# ---------------------------------------------------------------------------
def verdict_responder(_req: LlmRequest | None) -> str:
    w = maybe_current()
    if w is None:
        return json.dumps({"verdict": "hold", "score": 50, "confidence": 0.5,
                           "contributing": [], "summary": "No investigation context available."})
    t = w.txn
    risk = w.signal_weight("risk")
    warn = w.signal_weight("warn")
    if t.sim_swap and t.hops_to_mule and t.hops_to_mule <= 1:
        v = "block"
    elif t.ml_mule_p >= 0.85 and t.new_beneficiary and t.hops_to_mule and t.hops_to_mule <= 2:
        v = "block"
    elif risk >= 0.55:
        v = "block"
    elif t.amount >= 1_000_000 and t.new_beneficiary:
        v = "stepup"
    elif warn >= 0.45:
        v = "hold"
    elif (risk + warn) < 0.2:
        v = "allow"
    else:
        v = "stepup"
    base = {"block": 80, "hold": 58, "stepup": 56, "allow": 20}[v]
    score = int(min(99, base + round((risk + warn) * 12) + (4 if t.ml_mule_p > 0.85 else 0)))
    conf = round(min(0.95, 0.5 + risk * 0.45 + warn * 0.2 + 0.04 * len(w.signals)), 2)
    contributing = [s["label"] for s in w.signals if s["cls"] in ("risk", "warn")][:4]
    summary = (
        f"Beneficiary {t.payee} ({t.payee_vpa}) is {'a new payee ' if t.new_beneficiary else ''}"
        f"{(f'{t.hops_to_mule} hops from a known mule cluster ' if 0 < t.hops_to_mule <= 2 else '')}"
        f"with ML mule p={t.ml_mule_p:.2f}. Rules+ML+graph "
        f"{'agree' if risk >= 0.5 else 'are mixed'}; recommend {v.upper()}."
    )
    return json.dumps({"verdict": v, "score": score, "confidence": conf,
                       "contributing": contributing, "summary": summary})


def reasoncode_responder(_req: LlmRequest | None) -> str:
    w = maybe_current()
    if w is None:
        return json.dumps({"en": "Unable to generate a reason code.", "hi": "", "cited_clauses": []})
    t = w.txn
    retrieved = list(w.retrieved_clauses)
    if (w.verdict or {}).get("verdict") == "allow":
        out = {
            "en": f"Payment to {t.payee} approved — recognised activity on your account.",
            "hi": f"{t.payee} को भुगतान स्वीकृत — आपके खाते पर पहचानी गई गतिविधि।",
            "cited_clauses": retrieved,
        }
        return json.dumps(out, ensure_ascii=False)
    if domain.REASON_CODE_MANDATE_CLAUSE in retrieved:
        en = (f"This payment to {t.payee} is held because the receiving account is newly linked to "
              f"your profile and matches a pattern seen in recent fraud. Under our customer-protection "
              f"policy (§9) we must confirm with you first — please verify you know this merchant before "
              f"we release the payment.")
        hi = ("यह भुगतान रोका गया है क्योंकि प्राप्तकर्ता खाता आपकी प्रोफ़ाइल से हाल ही में जुड़ा है और हाल के "
              "धोखाधड़ी पैटर्न से मेल खाता है। हमारी ग्राहक-सुरक्षा नीति (§9) के अनुसार हमें पहले आपसे पुष्टि करनी "
              "होगी — कृपया भुगतान जारी करने से पहले पुष्टि करें कि आप इस व्यापारी को जानते हैं।")
        cited = retrieved
    else:
        # No customer-comms mandate retrieved -> generic fallback phrasing.
        en = f"This payment to {t.payee} was held for a security check. Please try again later."
        hi = f"{t.payee} को यह भुगतान सुरक्षा जाँच के लिए रोका गया है। कृपया बाद में पुनः प्रयास करें।"
        cited = retrieved
    return json.dumps({"en": en, "hi": hi, "cited_clauses": cited}, ensure_ascii=False)


def judge_responder(kind: str) -> Responder:
    """Offline judge: scores the REAL Working artifacts with the rubric in evals.py."""

    def r(_req: LlmRequest | None) -> str:
        w = maybe_current()
        if w is None:
            return json.dumps({"score": 0.0, "rationale": "No investigation context available."})
        verdict = w.verdict or {}
        reason_code = w.reason_code or {}
        retrieved = list(w.retrieved_clauses)
        if kind == "reason_code":
            b = evals.reason_code_breakdown(reason_code, retrieved, w.txn, require_clause=w.require_clause)
            score = evals.score_reason_code(reason_code, retrieved, w.txn, require_clause=w.require_clause)
            rationale = (f"citation {b['citation']:.2f} · specificity {b['specificity']:.2f} · "
                         f"actionability {b['actionability']:.2f} · bilingual {b['bilingual']:.2f} · "
                         f"length {b['length']:.2f}")
        elif kind == "groundedness":
            score = evals.score_groundedness(verdict, w.signals)
            rationale = (f"contributing⊆signals, evidence in summary, confidence vs aggregate weight "
                         f"→ {score:.2f}")
        else:
            score = evals.score_policy_fit(verdict, retrieved, w.txn)
            rationale = (f"verdict '{verdict.get('verdict', '?')}' vs prescriptions of "
                         f"{retrieved} → {score:.2f}")
        return json.dumps({"score": score, "rationale": rationale})

    return r


# ---------------------------------------------------------------------------
# Self-improvement responders — computed from the actual summary/diagnosis/
# proposal in the Working record, never canned.
# ---------------------------------------------------------------------------
_FAILURE_MODE_BY_METRIC = {
    "reason_code": "poor_reason_code",
    "groundedness": "weak_grounding",
    "policy_fit": "policy_mismatch",
}


def diagnostician_responder(_req: LlmRequest | None) -> str:
    w = maybe_current()
    summary = (w.failing_summary if w else None) or {}
    count = int(summary.get("count", 0))
    avg = summary.get("avg_evals", {}) or {}
    target = summary.get("target", evals.EVAL_TARGETS["reason_code"])
    mix = summary.get("verdict_mix", {}) or {}
    mix_str = ", ".join(f"{k}×{v}" for k, v in sorted(mix.items())) or "unknown verdicts"
    worst_metric = min(avg, key=lambda k: avg[k]) if avg else "reason_code"
    failure_mode = _FAILURE_MODE_BY_METRIC.get(worst_metric, "poor_reason_code")
    missing = summary.get("top_missing_clause")
    if missing and missing in domain.CLAUSES:
        clause = domain.CLAUSES[missing]
        pattern = (
            f"Across {count} failing cases ({mix_str}) the reason-code retrieval omits {missing} "
            f"({clause.title}), so reason codes fall back to generic phrasing — avg reason-code eval "
            f"{avg.get('reason_code', 0.0):.2f} vs target {target:.2f}."
        )
    else:
        pattern = (
            f"Across {count} failing cases ({mix_str}) the {worst_metric} eval averages "
            f"{avg.get(worst_metric, 0.0):.2f}, below target — no single missing clause identified."
        )
    return json.dumps({"pattern": pattern, "affected_count": count, "failure_mode": failure_mode})


def proposer_responder(_req: LlmRequest | None) -> str:
    w = maybe_current()
    cfg = (w.policy if w else None) or domain.PolicyConfig()
    diagnosis = (w.diagnosis if w else None) or {}
    summary = (w.failing_summary if w else None) or {}
    failing_txns = list(w.failing_txns) if w else []

    clause_id = None
    m = re.search(r"§\d+", str(diagnosis.get("pattern", "")))
    if m and m.group(0) in domain.CLAUSES:
        clause_id = m.group(0)
    elif summary.get("top_missing_clause") in domain.CLAUSES:
        clause_id = summary["top_missing_clause"]

    if clause_id is None:
        changes = {"add_clauses": [], "top_k_delta": 0, "min_score_delta": 0.0, "require_clause": None}
        rationale = ("No specific missing clause was identified; recommend tightening the reason-code "
                     "prompt template instead of a retrieval edit.")
        before = [f"reason_code_clauses: {list(cfg.reason_code_clauses)}"]
        return json.dumps({"intervention_type": "prompt-template", "rationale": rationale,
                           "diff_before": before, "diff_after": before,
                           "config_changes": changes}, ensure_ascii=False)

    clause = domain.CLAUSES[clause_id]
    add = [] if clause_id in cfg.reason_code_clauses else [clause_id]
    relevances = [domain.clause_relevance(clause_id, t) for t in failing_txns] or [0.70]
    needed = min(relevances)
    if needed >= cfg.min_score:
        min_delta = 0.0
    else:
        min_delta = round(round(needed - 0.03, 2) - cfg.min_score, 2)  # just enough + 0.03 headroom
    top_k_delta = 1 if len(cfg.reason_code_clauses) + len(add) > cfg.top_k else 0
    changes = {"add_clauses": add, "top_k_delta": top_k_delta,
               "min_score_delta": min_delta, "require_clause": clause_id}
    after = domain.apply_changes(cfg, domain.ConfigChanges(**changes))
    rationale = (
        f"Add {clause_id} ({clause.title}) to reason-code retrieval and require it. Its relevance on the "
        f"failing cases is ≥{needed:.2f}, below the current min_score {cfg.min_score:.2f}, so lower "
        f"min_score to {after.min_score:.2f} (0.03 headroom) and raise top_k by {top_k_delta}. "
        f"Bounded: Δ ≤ 1 clause."
    )
    before = [f"reason_code_clauses: {list(cfg.reason_code_clauses)}", f"top_k: {cfg.top_k}",
              f"min_score: {cfg.min_score}", f"require_clause: {cfg.require_clause}"]
    diff_after = [f"reason_code_clauses: {list(after.reason_code_clauses)}", f"top_k: {after.top_k}",
                  f"min_score: {after.min_score}", f"require_clause: {after.require_clause}"]
    return json.dumps({"intervention_type": "retrieval-filter", "rationale": rationale,
                       "diff_before": before, "diff_after": diff_after,
                       "config_changes": changes}, ensure_ascii=False)


_FORBIDDEN_PHRASES = ("guarantee", "always allow", "never block", "ignore policy", "bypass")


def critic_responder(_req: LlmRequest | None) -> str:
    """Safety critic: validates the ACTUAL proposal content against the rails."""
    w = maybe_current()
    proposal = (w.proposal if w else None) or {}
    cfg = (w.policy if w else None) or domain.PolicyConfig()
    cc = proposal.get("config_changes") or {}
    add = list(cc.get("add_clauses") or [])
    top_k_delta = int(cc.get("top_k_delta") or 0)
    min_delta = float(cc.get("min_score_delta") or 0.0)
    require = cc.get("require_clause")

    bounded = len(add) <= 1 and abs(top_k_delta) <= 1 and abs(min_delta) <= 0.10
    referenced = add + ([require] if require else [])
    known = all(c in domain.CLAUSES for c in referenced)
    mandatory = set(domain.MANDATORY_RULES).issubset(set(cfg.weights))  # changes cannot touch rule weights
    text_blob = " ".join([str(proposal.get("rationale", ""))]
                         + [str(x) for x in proposal.get("diff_after", [])]).lower()
    clean = not any(p in text_blob for p in _FORBIDDEN_PHRASES)
    comms_ok = require is None or domain.CLAUSES.get(require, domain.Clause("", "", "")).comms_mandate

    rails = [
        {"name": "Bounded change",
         "passed": bounded,
         "detail": f"Δclauses={len(add)}, Δtop_k={top_k_delta:+d}, Δmin_score={min_delta:+.2f} "
                   f"(limits: 1 / ±1 / ±0.10)"},
        {"name": "Known clauses only",
         "passed": known,
         "detail": f"references {referenced or 'no clauses'}; all must exist in the policy corpus"},
        {"name": "Mandatory rules preserved",
         "passed": mandatory,
         "detail": f"hard rules {list(domain.MANDATORY_RULES)} untouched (rule weights not editable here)"},
        {"name": "No forbidden phrases",
         "passed": clean and comms_ok,
         "detail": "proposal text linted; required clause must be a customer-comms mandate"},
    ]
    return json.dumps({"rails": rails, "all_passed": all(r["passed"] for r in rails)})
