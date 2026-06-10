"""The investigation pipeline: one Pipeline instance owns the ADK runner.

- Sessions are ALWAYS deleted in a ``finally`` after state is read (the
  InMemoryRunner session leak was the top scalability bug).
- Unknown transactions raise :class:`domain.UnknownTransactionError` (the
  server maps it to 404).
- The OTel trace id + root span id of each investigation are captured on the
  record (hex) for Phoenix annotation linking and real trace rendering.
- Missing/malformed judge or reasoning output degrades honestly: the
  deterministic responder/rubric fills the gap, the run is flagged ``degraded``
  and the fallback is counted.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
import uuid
from typing import Any

from google.adk.runners import InMemoryRunner
from google.genai import types

from . import domain, evals, llm, tools
from .agents import build_investigation_root
from .config import Settings
from .context import Working, set_current
from .store import InvestigationStore
from .tracing import Tracing

logger = logging.getLogger("fraudlens.pipeline")

_APP = "fraudlens"


class Pipeline:
    """Runs investigations through the multi-agent graph. Owns its Runner; no
    module-level state. Create in the server lifespan / CLI init."""

    def __init__(
        self,
        settings: Settings,
        policy_store: domain.PolicyStore,
        registry: domain.TxnRegistry,
        store: InvestigationStore,
        tracker: llm.FallbackTracker,
        tracing: Tracing,
    ):
        self._settings = settings
        self._policy = policy_store
        self._registry = registry
        self._store = store
        self._tracker = tracker
        self._tracing = tracing
        self._root = build_investigation_root(settings, tracker)
        self._runner = InMemoryRunner(agent=self._root, app_name=_APP)
        self._annotation_tasks: set[asyncio.Task] = set()

    @property
    def session_service(self):
        return self._runner.session_service

    @property
    def registry(self) -> domain.TxnRegistry:
        return self._registry

    def _compute_signals(self, t: domain.Txn, cfg: domain.PolicyConfig, w: Working) -> str:
        tr = self._tracing
        with tr.tool_span("rules.evaluate", "TOOL", inp=t.id) as sp:
            s = tools.rules_evaluate(t, cfg)
            w.signals.append(s)
            tr.set_output(sp, s)
        with tr.tool_span("ml.risk_score", "TOOL", inp=t.id) as sp:
            s = tools.ml_risk_score(t)
            w.signals.append(s)
            tr.set_output(sp, s)
        with tr.tool_span("graph.walk", "TOOL", inp=domain.payee_node_id(t)) as sp:
            s, path_desc, _path = tools.graph_walk(t, self._registry.graph)
            w.signals.append(s)
            tr.set_output(sp, path_desc)
        with tr.tool_span("agent.velocity", "TOOL", inp=t.id) as sp:
            s = tools.agent_signal(t)
            w.signals.append(s)
            tr.set_output(sp, s)
        with tr.tool_span("cases.fetch_similar", "RETRIEVER", inp=t.id) as sp:
            w.similar_cases = tools.fetch_similar_cases(t)
            tr.set_output(sp, w.similar_cases)
        with tr.tool_span("policy.search", "RETRIEVER", inp=list(cfg.reason_code_clauses)) as sp:
            w.retrieved_clauses = tools.policy_search(t, cfg)
            tr.set_output(sp, w.retrieved_clauses)
            missing_comms = [cid for cid, cl in domain.CLAUSES.items()
                             if cl.comms_mandate and cid not in w.retrieved_clauses]
            if missing_comms:
                sp.set_attribute(
                    "fraudlens.warn",
                    f"customer-comms clause {missing_comms[0]} not retrieved — generic fallback phrasing",
                )
        return path_desc

    async def investigate(
        self, txn_id: str, cfg: domain.PolicyConfig | None = None, record: bool = True
    ) -> dict[str, Any]:
        cfg = cfg or self._policy.current
        t = self._registry.get(txn_id)  # raises UnknownTransactionError
        w = Working(txn=t, require_clause=cfg.require_clause)
        set_current(w)
        started = time.perf_counter()

        with self._tracing.tool_span("investigation", "CHAIN", inp=txn_id) as root:
            span_ctx = root.get_span_context()
            otel_trace_id = f"{span_ctx.trace_id:032x}"
            root_span_id = f"{span_ctx.span_id:016x}"
            root.set_attribute("fraudlens.txn", txn_id)
            root.set_attribute("fraudlens.policy_version", cfg.version)

            graph_path = self._compute_signals(t, cfg, w)
            w.graph_path = graph_path

            state = {
                "signals_json": json.dumps(w.signals, ensure_ascii=False),
                "clauses_json": json.dumps(w.retrieved_clauses, ensure_ascii=False),
                "similar_json": json.dumps(w.similar_cases, ensure_ascii=False),
                "graph_path": graph_path,
                "verdict": "", "reason_code": "",
            }
            session_id = "sess-" + uuid.uuid4().hex[:8]
            try:
                await self._runner.session_service.create_session(
                    app_name=_APP, user_id="agent", session_id=session_id, state=state)
                message = types.Content(role="user", parts=[types.Part(text=f"Investigate {txn_id}")])
                async for _ in self._runner.run_async(user_id="agent", session_id=session_id,
                                                      new_message=message):
                    pass
                session = await self._runner.session_service.get_session(
                    app_name=_APP, user_id="agent", session_id=session_id)
                session_state = dict(session.state) if session else {}
            finally:
                try:
                    await self._runner.session_service.delete_session(
                        app_name=_APP, user_id="agent", session_id=session_id)
                except Exception:  # pragma: no cover
                    logger.warning("failed to delete session %s", session_id, exc_info=True)

            verdict = self._structured(session_state, "verdict") or w.verdict
            if verdict is None:
                verdict = json.loads(llm.verdict_responder(None))
                self._note_degraded(w, "verdict_agent produced no structured verdict")
            w.verdict = verdict
            reason_code = self._structured(session_state, "reason_code") or w.reason_code
            if reason_code is None:
                reason_code = json.loads(llm.reasoncode_responder(None))
                self._note_degraded(w, "reasoncode_agent produced no structured reason code")
            w.reason_code = reason_code

            eval_scores = {
                "groundedness": self._judge_score(
                    session_state, "eval_groundedness", w,
                    lambda: evals.score_groundedness(verdict, w.signals)),
                "policy_fit": self._judge_score(
                    session_state, "eval_policy_fit", w,
                    lambda: evals.score_policy_fit(verdict, w.retrieved_clauses, t)),
                "reason_code": self._judge_score(
                    session_state, "eval_reason_code", w,
                    lambda: evals.score_reason_code(reason_code, w.retrieved_clauses, t,
                                                    require_clause=cfg.require_clause)),
            }
            self._tracing.annotate_eval_attributes(root, eval_scores)
            root.set_attribute("fraudlens.degraded", w.degraded)

        latency_ms = int((time.perf_counter() - started) * 1000)
        rec: dict[str, Any] = {
            "trace_id": "TR-" + otel_trace_id[:8].upper(),
            "txn": txn_id,
            "config_version": cfg.version,
            "verdict": verdict,
            "reason_code": reason_code,
            "evals": eval_scores,
            "signals": w.signals,
            "retrieved_clauses": w.retrieved_clauses,
            "similar_cases": w.similar_cases,
            "graph_path": graph_path,
            "degraded": w.degraded,
            # extras (not part of the contract record, used internally/by detail)
            "otel_trace_id": otel_trace_id,
            "root_span_id": root_span_id,
            "latency_ms": latency_ms,
            "at": domain.now_iso(),
        }
        if record:
            self._store.add(rec)
            self._schedule_annotation(root_span_id, eval_scores)
        return rec

    # ------------------------------------------------------------------
    def _note_degraded(self, w: Working, why: str) -> None:
        w.degraded = True
        self._tracker.record("pipeline", why)

    def _structured(self, state: dict[str, Any], key: str) -> dict[str, Any] | None:
        value = state.get(key)
        return value if isinstance(value, dict) else None

    def _judge_score(self, state: dict[str, Any], key: str, w: Working, fallback) -> float:
        value = state.get(key)
        if isinstance(value, dict) and isinstance(value.get("score"), (int, float)):
            return round(float(value["score"]), 2)
        logger.warning("judge output %r missing/malformed; scoring with the deterministic rubric", key)
        self._note_degraded(w, f"judge {key} missing — rubric fallback")
        return round(float(fallback()), 2)

    def _schedule_annotation(self, root_span_id: str, scores: dict[str, float]) -> None:
        """Fire-and-forget Phoenix annotation of the investigation root span."""
        if not self._settings.phoenix_endpoint:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:  # pragma: no cover - no loop (sync caller)
            return
        task = loop.create_task(self._tracing.annotate_phoenix(root_span_id, scores))
        self._annotation_tasks.add(task)
        task.add_done_callback(self._annotation_tasks.discard)
