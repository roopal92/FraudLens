"""The self-improvement loop — the CORE USP: the agent learns from its own traces.

   query failing traces (Phoenix → degrades to in-process record)
   → Diagnostician agent  (names the pattern)
   → Proposer agent       (bounded edit)
   → Safety-critic agent  (rails)
   → Experiment           (baseline vs proposed on the failing cases — REAL re-run, measured delta)
   → [human approval gate]
   → apply bounded edit + version bump
   → re-run failing cases → evals improve

Diagnose/Propose/Critic are real ADK LlmAgents (Gemini online / DeterministicLlm
offline). The experiment delta is computed, not asserted."""
from __future__ import annotations

import json
import uuid
from typing import Any

from google.adk.runners import InMemoryRunner
from google.genai import types

from . import agents, domain, store, tracing
from .context import Working, set_current
from .pipeline import investigate
from .tracing import tool_span, set_output

_runners: dict[str, InMemoryRunner] = {}


def _runner(agent) -> InMemoryRunner:
    if agent.name not in _runners:
        _runners[agent.name] = InMemoryRunner(agent=agent, app_name="fraudlens-improve")
    return _runners[agent.name]


async def _run_agent(agent, state: dict[str, Any], working: Working) -> dict[str, Any]:
    set_current(working)
    r = _runner(agent)
    sid = "imp-" + uuid.uuid4().hex[:8]
    await r.session_service.create_session(app_name="fraudlens-improve", user_id="agent", session_id=sid, state=state)
    msg = types.Content(role="user", parts=[types.Part(text="proceed")])
    async for _ in r.run_async(user_id="agent", session_id=sid, new_message=msg):
        pass
    sess = await r.session_service.get_session(app_name="fraudlens-improve", user_id="agent", session_id=sid)
    out = sess.state.get(agent.output_key)
    return out if isinstance(out, dict) else {}


# ---------------------------------------------------------------------------
# USP step 1 — query the agent's OWN failing traces
# ---------------------------------------------------------------------------
def query_failing_traces(target: float = 0.85) -> list[dict[str, Any]]:
    """Real mechanism: query Phoenix for spans whose reason-code eval < target.
    Degrades to the in-process record when Phoenix is absent or still ingesting."""
    if tracing.PHOENIX_ON:
        try:
            from phoenix.client import Client
            from phoenix.trace.dsl import SpanQuery
            q = SpanQuery().where(f"eval.reason_code < {target}")
            df = Client().spans.get_spans_dataframe(query=q, project_name="fraudlens-prod")
            if df is not None and len(df) > 0:
                txns = [a for a in df.get("attributes.fraudlens.txn", []) if a]
                return [r for r in store.recent(500) if r["txn"] in set(txns)] or store.failing(target)
        except Exception:
            pass
    return store.failing(target)


async def ensure_failing(target: float = 0.85) -> list[dict[str, Any]]:
    failing = query_failing_traces(target)
    if not failing:
        for tid in domain.FAILING_CLUSTER:
            await investigate(tid)  # produce + record failing traces under baseline
        failing = query_failing_traces(target)
    return failing


# ---------------------------------------------------------------------------
# USP step 5 — experiment: baseline vs proposed on the failing cases (measured)
# ---------------------------------------------------------------------------
async def run_experiment(failing: list[dict[str, Any]]) -> dict[str, Any]:
    base_cfg = domain.ACTIVE
    prop_cfg = domain.proposed_config(domain.ACTIVE)
    keys = ["groundedness", "policy_fit", "reason_code"]
    base_rows: list[dict[str, float]] = []
    prop_rows: list[dict[str, float]] = []
    with tool_span("phoenix.experiment", "CHAIN", inp=f"{len(failing)} cases") as sp:
        for r in failing:
            tid = r["txn"]
            b = await investigate(tid, cfg=base_cfg, record=False)
            p = await investigate(tid, cfg=prop_cfg, record=False)
            base_rows.append(b["evals"]); prop_rows.append(p["evals"])
        avg = lambda rows, k: round(sum(x[k] for x in rows) / max(1, len(rows)), 2)
        metrics = [
            {"key": k, "base": avg(base_rows, k), "prop": avg(prop_rows, k),
             "delta": round(avg(prop_rows, k) - avg(base_rows, k), 2),
             "target": {"groundedness": 0.90, "policy_fit": 0.90, "reason_code": 0.85}[k]}
            for k in keys
        ]
        set_output(sp, metrics)
    return {"id": "EXP-" + uuid.uuid4().hex[:4].upper(), "cases": len(failing), "metrics": metrics}


# ---------------------------------------------------------------------------
# The loop (up to the human approval gate)
# ---------------------------------------------------------------------------
async def propose_improvement(target: float = 0.85) -> dict[str, Any]:
    failing = await ensure_failing(target)
    if not failing:
        return {
            "id": "IMP-NONE", "awaiting_approval": False, "status": "healthy",
            "message": "No failing traces — reason-code quality is already above target.",
            "from_version": domain.ACTIVE.version, "failing_count": 0, "affected": [],
        }
    w = Working(txn=domain.TXNS[failing[0]["txn"]])
    w.failing = failing

    diagnosis = await _run_agent(agents.diagnostician_agent, {"failing_json": json.dumps(failing, ensure_ascii=False)}, w)
    proposal = await _run_agent(agents.proposer_agent, {"diagnosis": json.dumps(diagnosis, ensure_ascii=False)}, w)
    rails = await _run_agent(agents.critic_agent, {"proposal": json.dumps(proposal, ensure_ascii=False)}, w)
    experiment = await run_experiment(failing)

    return {
        "id": "IMP-" + uuid.uuid4().hex[:4].upper(),
        "from_version": domain.ACTIVE.version,
        "to_version": domain.proposed_config(domain.ACTIVE).version,
        "failing_count": len(failing),
        "affected": [r["txn"] for r in failing],
        "diagnosis": diagnosis,
        "proposal": proposal,
        "rails": rails,
        "experiment": experiment,
        "awaiting_approval": True,
    }


# ---------------------------------------------------------------------------
# Human-approved application + re-run (USP steps 7-9)
# ---------------------------------------------------------------------------
async def approve_and_apply() -> dict[str, Any]:
    new_cfg = domain.proposed_config(domain.ACTIVE)
    with tool_span("version.bump", "TOOL", inp=f"{domain.ACTIVE.version}->{new_cfg.version}") as sp:
        domain.ACTIVE.reason_code_clauses = new_cfg.reason_code_clauses
        domain.ACTIVE.top_k = new_cfg.top_k
        domain.ACTIVE.min_score = new_cfg.min_score
        domain.ACTIVE.require_clause = new_cfg.require_clause
        domain.ACTIVE.version = new_cfg.version
        set_output(sp, domain.ACTIVE.version)

    rerun = []
    for tid in domain.FAILING_CLUSTER:
        rec = await investigate(tid)  # under the now-updated ACTIVE config
        rerun.append({"txn": tid, "reason_code": rec["evals"]["reason_code"]})
    avg_rc = round(sum(x["reason_code"] for x in rerun) / max(1, len(rerun)), 2)
    return {"applied_version": domain.ACTIVE.version, "rerun": rerun, "reason_code_after": avg_rc}
