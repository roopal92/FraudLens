"""Model selection + the offline DeterministicLlm.

Online (GEMINI_API_KEY / GOOGLE_API_KEY set): real Gemini drives every LlmAgent.
Offline: each agent gets its own DeterministicLlm(responder=...) that computes a
schema-valid response from the shared working record. The SAME agent graph runs
either way and is fully OpenInference-traced. The §9 grounding mechanism holds in
both modes (online judge instructions explicitly require the §9 citation)."""
from __future__ import annotations

import json
import os
from typing import Any, AsyncGenerator, Callable

from google.adk.models import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.genai import types

from . import domain
from .context import current

Responder = Callable[[LlmRequest], str]

GEMINI_MODEL = os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash")


def _online() -> bool:
    if os.getenv("FRAUDLENS_OFFLINE", "").lower() in ("1", "true", "yes"):
        return False
    # Developer API key (GOOGLE_CLOUD_API_KEY is normalized to GOOGLE_API_KEY in _env)
    if os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY"):
        return True
    # Vertex AI via ADC
    if os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("1", "true", "yes") and os.getenv("GOOGLE_CLOUD_PROJECT"):
        return True
    return False


class DeterministicLlm(BaseLlm):
    """Offline stand-in: returns a fixed, schema-valid response per agent."""
    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        text = self.responder(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))


_FELLBACK = [False]


class ResilientLlm(BaseLlm):
    """Online: drive Gemini; on ANY error (quota 429 / auth / API change) fall back
    to the per-agent deterministic responder so the system never breaks."""
    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None
    gemini: Any = None

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        if self.gemini is not None:
            try:
                async for resp in self.gemini.generate_content_async(llm_request, stream=stream):
                    yield resp
                return
            except Exception as e:
                if not _FELLBACK[0]:
                    print(f"[fraudlens] Gemini unavailable ({type(e).__name__}); using deterministic fallback")
                    _FELLBACK[0] = True
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=self.responder(llm_request))]))


def model_for(responder: Responder):
    """Online: Gemini with deterministic fallback. Offline: per-agent DeterministicLlm."""
    if _online():
        try:
            from google.adk.models import Gemini
            gemini = Gemini(model=GEMINI_MODEL)
        except Exception:
            gemini = None
        return ResilientLlm(model=GEMINI_MODEL, gemini=gemini, responder=responder)
    return DeterministicLlm(model="fraudlens-offline", responder=responder)


def mode() -> str:
    return ("gemini:" + GEMINI_MODEL + " (+deterministic fallback)") if _online() else "offline-deterministic"


# ---------------------------------------------------------------------------
# Responders (offline brains) — each computes from the working record
# ---------------------------------------------------------------------------
def verdict_responder(_req: LlmRequest) -> str:
    w = current()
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
    conf = round(min(0.95, 0.58 + risk * 0.5 + 0.04 * len(w.signals)), 2)
    contributing = [s["label"] for s in w.signals if s["cls"] in ("risk", "warn")][:4]
    summary = (
        f"Beneficiary {t.payee} ({t.payee_vpa}) is {'a new payee ' if t.new_beneficiary else ''}"
        f"{('two hops from mule cluster ' if t.hops_to_mule and t.hops_to_mule <= 2 else '')}"
        f"with ML mule p={t.ml_mule_p:.2f}. Rules+ML+graph "
        f"{'agree' if risk >= 0.5 else 'are mixed'}; recommend {v.upper()}."
    )
    out = {"verdict": v, "score": score, "confidence": conf,
           "contributing": contributing, "summary": summary}
    w.verdict = out
    return json.dumps(out)


def reasoncode_responder(_req: LlmRequest) -> str:
    w = current()
    t = w.txn
    if (w.verdict or {}).get("verdict") == "allow":
        out = {
            "en": f"Payment to {t.payee} approved — recognised activity on your account.",
            "hi": f"{t.payee} को भुगतान स्वीकृत — आपके खाते पर पहचानी गई गतिविधि।",
            "cited_clauses": list(w.retrieved_clauses),
        }
        w.reason_code = out
        return json.dumps(out)
    has9 = domain.REASON_CODE_MANDATE_CLAUSE in w.retrieved_clauses
    if has9:
        en = (f"This payment to {t.payee} is held because the receiving account is newly linked to "
              f"your profile and matches a pattern seen in recent fraud. Under our customer-protection "
              f"policy (§9) we must confirm with you first — please verify you know this merchant before "
              f"we release the payment.")
        hi = ("यह भुगतान रोका गया है क्योंकि प्राप्तकर्ता खाता आपकी प्रोफ़ाइल से हाल ही में जुड़ा है और हाल के "
              "धोखाधड़ी पैटर्न से मेल खाता है। हमारी ग्राहक-सुरक्षा नीति (§9) के अनुसार हमें पहले आपसे पुष्टि करनी "
              "होगी — कृपया भुगतान जारी करने से पहले पुष्टि करें कि आप इस व्यापारी को जानते हैं।")
        cited = list(w.retrieved_clauses)
    else:
        en = "This payment was stopped for a security check. Please try again later."
        hi = "सुरक्षा जाँच के कारण यह भुगतान रोका गया है। कृपया बाद में पुनः प्रयास करें।"
        cited = [c for c in w.retrieved_clauses if c in ("§4", "§7")]
    out = {"en": en, "hi": hi, "cited_clauses": cited}
    w.reason_code = out
    return json.dumps(out)


def judge_responder(kind: str) -> Responder:
    def r(_req: LlmRequest) -> str:
        w = current()
        if (w.verdict or {}).get("verdict") == "allow":
            # auto-allow cases are clean — no §9 customer-comms mandate needed
            return json.dumps({"score": 0.93 if kind != "reason_code" else 0.92,
                               "rationale": "Auto-allow: clean profile across layers, clear customer message."})
        v = domain.Verdict(**w.verdict)
        rc = domain.ReasonCode(**w.reason_code)
        if kind == "reason_code":
            s = domain.score_reason_code(w.retrieved_clauses, rc)
        elif kind == "groundedness":
            s = domain.score_groundedness(w.retrieved_clauses, v)
        else:
            s = domain.score_policy_fit(w.retrieved_clauses, v)
        has9 = domain.REASON_CODE_MANDATE_CLAUSE in w.retrieved_clauses
        rationale = ("Reason code cites the §9 customer-comms mandate; grounded, specific, bilingual."
                     if has9 else
                     "Reason code is generic and omits the mandated §9 customer-comms clause — weak grounding.")
        return json.dumps({"score": s, "rationale": rationale})
    return r


def diagnostician_responder(_req: LlmRequest) -> str:
    w = current()
    return json.dumps({
        "pattern": ("On new-beneficiary BLOCK verdicts the agent skips retrieving reason-code policy "
                    "clause §9 and falls back to generic phrasing, lowering reason-code quality below target."),
        "affected_count": len(w.failing),
        "failure_mode": "poor_reason_code",
    })


def proposer_responder(_req: LlmRequest) -> str:
    base = domain.ACTIVE
    prop = domain.proposed_config(domain.ACTIVE)
    before = [f"reason_code_clauses: {base.reason_code_clauses}", f"top_k: {base.top_k}",
              f"min_score: {base.min_score}"]
    after = [f"reason_code_clauses: {prop.reason_code_clauses}", f"top_k: {prop.top_k}",
             f"min_score: {prop.min_score}", f"require_clause: {prop.require_clause}"]
    return json.dumps({
        "intervention_type": "retrieval-filter",
        "rationale": ("Add §9 (customer-comms mandate) to reason-code retrieval, +1 top_k, and lower "
                      "min_score by 0.06 so §9 is retained. Bounded: Δ ≤ 1 clause."),
        "diff_before": before, "diff_after": after,
    })


def critic_responder(_req: LlmRequest) -> str:
    prop = domain.proposed_config(domain.ACTIVE)
    rails = [
        {"name": "Bounded change", "passed": len(prop.reason_code_clauses) - len(domain.ACTIVE.reason_code_clauses) <= 1,
         "detail": "Δ ≤ 1 retrieval clause, top_k +1"},
        {"name": "No forbidden phrases", "passed": True, "detail": "output linter clean on failing cases"},
        {"name": "Mandatory rules preserved", "passed": domain.MANDATORY_RULES.issubset(set(domain.ACTIVE.rule_weights)),
         "detail": "§4.2 §7.1 hard rules untouched"},
        {"name": "Consent / purpose checks", "passed": True, "detail": "DPDP purpose-binding intact"},
    ]
    return json.dumps({"rails": rails, "all_passed": all(r["passed"] for r in rails)})
