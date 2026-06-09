"""Run a single investigation through the ADK multi-agent graph, fully traced.

Signals are computed as OpenInference TOOL/RETRIEVER spans, then the reasoning
SequentialAgent + eval ParallelAgent run via the ADK Runner. Works offline
(DeterministicLlm) and online (Gemini) unchanged."""
from __future__ import annotations

import json
import uuid
from typing import Any

from google.adk.agents import SequentialAgent
from google.adk.runners import InMemoryRunner
from google.genai import types

from . import agents, domain, store, tools
from .context import Working, set_current
from .tracing import set_output, tool_span, annotate_evals

_APP = "fraudlens"

# reasoning -> eval, as one runnable root agent
_ROOT = SequentialAgent(
    name="fraudlens_investigation",
    description="Investigate a suspicious transaction and self-evaluate the verdict.",
    sub_agents=[agents.reasoning_pipeline, agents.eval_panel],
)
_RUNNER = InMemoryRunner(agent=_ROOT, app_name=_APP)


def _compute_signals(t: domain.Txn, cfg: domain.PolicyConfig, w: Working) -> str:
    with tool_span("rules.evaluate", "TOOL", inp=t.id) as sp:
        s = tools.rules_evaluate(t, cfg); w.signals.append(s); set_output(sp, s)
    with tool_span("ml.risk_score", "TOOL", inp=t.id) as sp:
        s = tools.ml_risk_score(t); w.signals.append(s); set_output(sp, s)
    with tool_span("graph.walk", "TOOL", inp=t.payee_vpa) as sp:
        s, path = tools.graph_walk(t); w.signals.append(s); set_output(sp, path)
    with tool_span("agent.velocity", "TOOL", inp=t.id) as sp:
        s = tools.agent_signal(t); w.signals.append(s); set_output(sp, s)
    with tool_span("cases.fetch_similar", "RETRIEVER", inp=t.id) as sp:
        w.similar_cases = tools.fetch_similar_cases(t); set_output(sp, w.similar_cases)
    with tool_span("policy.search", "RETRIEVER", inp=cfg.reason_code_clauses) as sp:
        w.retrieved_clauses = tools.policy_search(t, cfg); set_output(sp, w.retrieved_clauses)
    return path


async def investigate(txn_id: str, cfg: domain.PolicyConfig | None = None, record: bool = True) -> dict[str, Any]:
    cfg = cfg or domain.ACTIVE
    t = domain.TXNS[txn_id]
    w = Working(txn=t)
    set_current(w)
    trace_id = "TR-" + uuid.uuid4().hex[:8].upper()

    with tool_span("investigation", "CHAIN", inp=txn_id) as root:
        root.set_attribute("fraudlens.txn", txn_id)
        root.set_attribute("fraudlens.trace_id", trace_id)
        root.set_attribute("fraudlens.policy_version", cfg.version)
        graph_path = _compute_signals(t, cfg, w)

        state = {
            "signals_json": json.dumps(w.signals, ensure_ascii=False),
            "clauses_json": json.dumps(w.retrieved_clauses, ensure_ascii=False),
            "similar_json": json.dumps(w.similar_cases, ensure_ascii=False),
            "graph_path": graph_path,
            "verdict": "", "reason_code": "", "failing_json": "[]",
        }
        sid = "sess-" + uuid.uuid4().hex[:8]
        await _RUNNER.session_service.create_session(app_name=_APP, user_id="agent", session_id=sid, state=state)
        msg = types.Content(role="user", parts=[types.Part(text=f"Investigate {txn_id}")])
        async for _ in _RUNNER.run_async(user_id="agent", session_id=sid, new_message=msg):
            pass
        sess = await _RUNNER.session_service.get_session(app_name=_APP, user_id="agent", session_id=sid)
        st = sess.state

        def _score(key: str) -> float:
            val = st.get(key)
            if isinstance(val, dict):
                return float(val.get("score", 0.0))
            return 0.0

        evals = {
            "groundedness": _score("eval_groundedness"),
            "policy_fit": _score("eval_policy_fit"),
            "reason_code": _score("eval_reason_code"),
        }
        annotate_evals(evals)
        verdict = st.get("verdict") or w.verdict
        reason_code = st.get("reason_code") or w.reason_code

    rec = {
        "trace_id": trace_id, "txn": txn_id, "config_version": cfg.version,
        "verdict": verdict, "reason_code": reason_code, "evals": evals,
        "signals": w.signals, "retrieved_clauses": w.retrieved_clauses,
        "similar_cases": w.similar_cases, "graph_path": graph_path,
    }
    if record:
        store.add(rec)
    return rec
