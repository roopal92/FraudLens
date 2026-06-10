"""Regression for the online+quota mixed-mode crash: Gemini produces the verdict
(session state only), a judge falls back to its deterministic responder and must
NOT crash on a missing Working.verdict."""
import json

from fraudlens_agent import llm
from fraudlens_agent.context import Working, set_current
from fraudlens_agent.domain import SEED_TXNS
from fraudlens_agent.llm import FallbackTracker, ResilientLlm


def test_judge_responder_safe_with_empty_working():
    """The original crash point: Verdict(**None). Judges must score defensively."""
    w = Working(txn=SEED_TXNS[0])  # verdict/reason_code never populated
    set_current(w)
    for kind in ("groundedness", "policy_fit", "reason_code"):
        out = json.loads(llm.judge_responder(kind)(None))
        assert 0.0 <= out["score"] <= 1.0
        assert isinstance(out["rationale"], str)


def test_judge_responder_safe_with_no_context_at_all():
    set_current(None)  # type: ignore[arg-type]
    out = json.loads(llm.judge_responder("reason_code")(None))
    assert out["score"] == 0.0


class _ExplodingGemini:
    """Stub Gemini that fails mid-stream (yields once, then raises)."""

    def __init__(self, explode_after: int = 0):
        self._explode_after = explode_after

    async def generate_content_async(self, llm_request, stream=False):
        from google.adk.models.llm_response import LlmResponse
        from google.genai import types
        for _ in range(self._explode_after):
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text="partial")]))
        raise RuntimeError("429 RESOURCE_EXHAUSTED (simulated quota error)")


async def _collect(model, n=5):
    out = []
    async for resp in model.generate_content_async(None, stream=True):
        out.append(resp)
        if len(out) > n:
            break
    return out


async def test_resilient_llm_falls_back_and_never_double_yields():
    tracker = FallbackTracker()
    w = Working(txn=SEED_TXNS[0])
    set_current(w)
    model = ResilientLlm(model="gemini-test", gemini=_ExplodingGemini(explode_after=1),
                         responder=lambda _req: '{"score": 0.9, "rationale": "fallback"}',
                         tracker=tracker, agent_name="test_judge")
    responses = await _collect(model)
    # Buffered stream: the partial Gemini output is discarded, only the fallback yields.
    assert len(responses) == 1
    assert responses[0].content.parts[0].text == '{"score": 0.9, "rationale": "fallback"}'
    assert tracker.count == 1
    assert tracker.degraded()
    assert w.degraded is True


async def test_full_run_with_failing_gemini_judge_does_not_crash(rt):
    """End-to-end mixed-mode: the verdict agent succeeds (its output reaches the
    Working record via the after_agent_callback) while one judge's model dies and
    falls back. The run must complete and be flagged degraded."""
    tracker = rt.tracker
    root = rt.pipeline._runner.agent
    eval_panel = root.sub_agents[1]
    judge = eval_panel.sub_agents[0]  # groundedness judge
    original_responder = judge.model.responder
    judge.model = ResilientLlm(model="gemini-test", gemini=_ExplodingGemini(),
                               responder=original_responder, tracker=tracker,
                               agent_name=judge.name)

    rec = await rt.pipeline.investigate("TXN-9F3A21")
    assert rec["verdict"]["verdict"] == "block"          # reasoning intact
    assert 0.0 < rec["evals"]["groundedness"] <= 1.0     # judge scored via fallback, no crash
    assert rec["degraded"] is True                       # honestly flagged
    assert tracker.count >= 1
