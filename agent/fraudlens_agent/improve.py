"""The self-improvement loop: the agent reads its OWN traces and fixes itself.

   query failing traces (Phoenix SpanQuery → degrades to the in-process store,
                         every read appended to the self-query log)
   → Diagnostician agent  (computes the pattern from a SUMMARY of failing cases)
   → Proposer agent       (computes a machine-applicable bounded config edit)
   → Safety-critic agent  (validates the ACTUAL proposal against the rails)
   → Experiment           (baseline vs proposed, measured by the real rubric;
                           a real Phoenix dataset + experiment when reachable)
   → proposal PERSISTED as pending (PolicyStore)
   → approve_and_apply(proposal_id): validates pending/id/rails, applies the
     STORED proposal via an atomic PolicyStore.swap, re-runs the affected txns.

Diagnose/Propose/Critic are real ADK LlmAgents (Gemini online, deterministic
responders offline). Failing cases are DEDUPED by txn id and capped.
"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections import Counter
from typing import Any

from google.adk.runners import InMemoryRunner
from google.genai import types

from . import domain, evals, llm
from .agents import build_improve_agents
from .config import Settings
from .context import Working, set_current
from .pipeline import Pipeline
from .store import InvestigationStore, QueryLog
from .tracing import Tracing, phoenix_client

logger = logging.getLogger("fraudlens.improve")

_APP = "fraudlens-improve"
# SpanQuery budgets: the outer wait_for must cover BOTH inner client calls plus slack.
_SPANQUERY_CLIENT_TIMEOUT_S = 8.0
_SPANQUERY_BUDGET_S = 2 * _SPANQUERY_CLIENT_TIMEOUT_S + 2.0


class Improver:
    def __init__(
        self,
        settings: Settings,
        pipeline: Pipeline,
        policy_store: domain.PolicyStore,
        registry: domain.TxnRegistry,
        store: InvestigationStore,
        query_log: QueryLog,
        tracker: llm.FallbackTracker,
        tracing: Tracing,
    ):
        self._settings = settings
        self._pipeline = pipeline
        self._policy = policy_store
        self._registry = registry
        self._store = store
        self._query_log = query_log
        self._tracker = tracker
        self._tracing = tracing
        diagnostician, proposer, critic = build_improve_agents(settings, tracker)
        self._agents = {"diagnosis": diagnostician, "proposal": proposer, "rails": critic}
        self._runners = {name: InMemoryRunner(agent=agent, app_name=_APP)
                         for name, agent in self._agents.items()}
        self._experiment_sem = asyncio.Semaphore(2)

    # ------------------------------------------------------------------
    # Agent execution (sessions deleted in finally)
    # ------------------------------------------------------------------
    async def _run_agent(self, name: str, state: dict[str, Any], working: Working) -> dict[str, Any]:
        set_current(working)
        agent = self._agents[name]
        runner = self._runners[name]
        session_id = "imp-" + uuid.uuid4().hex[:8]
        try:
            await runner.session_service.create_session(
                app_name=_APP, user_id="agent", session_id=session_id, state=state)
            message = types.Content(role="user", parts=[types.Part(text="proceed")])
            async for _ in runner.run_async(user_id="agent", session_id=session_id, new_message=message):
                pass
            session = await runner.session_service.get_session(
                app_name=_APP, user_id="agent", session_id=session_id)
            out = session.state.get(agent.output_key) if session else None
        finally:
            try:
                await runner.session_service.delete_session(
                    app_name=_APP, user_id="agent", session_id=session_id)
            except Exception:  # pragma: no cover
                logger.warning("failed to delete improve session %s", session_id, exc_info=True)
        return out if isinstance(out, dict) else {}

    def _validated(self, name: str, raw: dict[str, Any], schema, responder,
                   working: Working) -> dict[str, Any]:
        """Validate agent output against its schema; degrade to the deterministic
        responder when the (online) model produced something unusable."""
        try:
            return schema.model_validate(raw).model_dump()
        except Exception as e:
            self._tracker.record(
                name, f"schema-invalid output — deterministic fallback ({e.__class__.__name__})")
            set_current(working)
            return schema.model_validate(json.loads(responder(None))).model_dump()

    # ------------------------------------------------------------------
    # Step 1 — query the agent's OWN failing traces
    # ------------------------------------------------------------------
    async def query_failing_traces(self, target: float | None = None) -> tuple[list[dict[str, Any]], str]:
        """Returns (failing records, source). Phoenix SpanQuery primary (annotation
        predicate, then attribute predicate), in a thread with timeout; degrades to
        the in-process store. Every read is appended to the self-query log."""
        target = target if target is not None else evals.EVAL_TARGETS["reason_code"]
        if self._settings.phoenix_endpoint:
            try:
                txns = await asyncio.wait_for(
                    asyncio.to_thread(self._phoenix_failing_txns, target),
                    timeout=_SPANQUERY_BUDGET_S)
            except Exception as e:
                self._query_log.add(query=f"SpanQuery reason_code < {target}",
                                    result=f"error: {e.__class__.__name__}", source="phoenix")
                logger.warning("phoenix failing-trace query failed: %s", e)
                txns = None
            if txns:
                records = [r for r in self._latest_per_txn() if r["txn"] in txns
                           and r["evals"].get("reason_code", 1.0) < target]
                if records:
                    return records, "phoenix"
        failing = [r for r in self._latest_per_txn()
                   if r["evals"].get("reason_code", 1.0) < target]
        self._query_log.add(query=f"store: latest-per-txn evals.reason_code < {target}",
                            result=f"{len(failing)} records", source="store")
        return failing, "store"

    def _latest_per_txn(self) -> list[dict[str, Any]]:
        """Newest record per transaction, restricted to the CURRENT config version —
        traces produced under a superseded policy are no longer actionable. Records
        whose txn has been evicted from the registry LRU are dropped too."""
        current_version = self._policy.current.version
        latest: dict[str, dict[str, Any]] = {}
        for rec in self._store.recent(self._settings.store_capacity):  # newest first
            latest.setdefault(rec["txn"], rec)
        return [r for r in latest.values()
                if r.get("config_version") == current_version and r["txn"] in self._registry]

    def _phoenix_failing_txns(self, target: float) -> set[str] | None:
        """Sync Phoenix read (runs in a thread). Returns failing txn ids or None."""
        from phoenix.client.types.spans import SpanQuery

        client = phoenix_client(self._settings)
        conditions = [
            f"annotations['reason_code'].score < {target}",   # real eval annotations
            f"eval.reason_code < {target}",                   # attribute fallback
        ]
        for condition in conditions:
            query_repr = f"SpanQuery().where(\"{condition}\")"
            try:
                df = client.spans.get_spans_dataframe(
                    query=SpanQuery().where(condition),
                    project_name=self._settings.phoenix_project, limit=1000,
                    timeout=_SPANQUERY_CLIENT_TIMEOUT_S)
            except Exception as e:
                self._query_log.add(query=query_repr, result=f"error: {e.__class__.__name__}",
                                    source="phoenix")
                continue
            n = 0 if df is None else len(df)
            txn_col = next((c for c in (df.columns if n else []) if c.endswith("fraudlens.txn")), None)
            txns = {v for v in df[txn_col].tolist() if v} if (n and txn_col) else set()
            self._query_log.add(query=query_repr,
                                result=f"{n} spans · {len(txns)} txns", source="phoenix")
            if txns:
                return txns
        return None

    async def ensure_failing(self, target: float | None = None) -> tuple[list[dict[str, Any]], str]:
        failing, source = await self.query_failing_traces(target)
        if not failing and self._store.count() == 0:
            # Cold start: produce real traces under the current config first.
            for tid in self._registry.seed_ids():
                await self._pipeline.investigate(tid)
            failing, source = await self.query_failing_traces(target)
        return failing, source

    # ------------------------------------------------------------------
    # Summary for the diagnostician (counts + stats, never a raw record dump)
    # ------------------------------------------------------------------
    def _dedupe(self, failing: list[dict[str, Any]]) -> list[dict[str, Any]]:
        seen: dict[str, dict[str, Any]] = {}
        for rec in failing:  # store is newest-first: keep the latest per txn
            seen.setdefault(rec["txn"], rec)
        return list(seen.values())[: self._settings.improve_case_cap]

    def _summarize(self, failing: list[dict[str, Any]],
                   target: float) -> tuple[dict[str, Any], list[domain.Txn]]:
        failing = [r for r in failing if r["txn"] in self._registry]  # skip evicted txns
        txns = [self._registry.get(r["txn"]) for r in failing]
        keys = ("groundedness", "policy_fit", "reason_code")
        avg = {k: round(sum(r["evals"][k] for r in failing) / len(failing), 2) for k in keys}
        verdict_mix = Counter((r.get("verdict") or {}).get("verdict", "?") for r in failing)
        missing_counts: Counter = Counter()
        for rec in failing:
            cited = set((rec.get("reason_code") or {}).get("cited_clauses") or [])
            for cid, clause in domain.CLAUSES.items():
                if clause.comms_mandate and cid not in cited:
                    missing_counts[cid] += 1
        top_missing = None
        if missing_counts:
            cid, count = missing_counts.most_common(1)[0]
            if count >= max(1, len(failing) // 2):
                top_missing = cid
        summary = {
            "count": len(failing),
            "txns": [r["txn"] for r in failing],
            "avg_evals": avg,
            "target": target,
            "verdict_mix": dict(verdict_mix),
            "feature_counts": {
                "new_beneficiary": sum(1 for t in txns if t.new_beneficiary),
                "sim_swap": sum(1 for t in txns if t.sim_swap),
                "device_new": sum(1 for t in txns if t.device_new),
                "high_value": sum(1 for t in txns if t.amount >= 1_000_000),
            },
            "uncited_comms_clause_counts": dict(missing_counts),
            "top_missing_clause": top_missing,
        }
        return summary, txns

    # ------------------------------------------------------------------
    # Experiment: baseline vs proposed, measured by the real rubric
    # ------------------------------------------------------------------
    async def run_experiment(
        self, txn_ids: list[str], base_cfg: domain.PolicyConfig, prop_cfg: domain.PolicyConfig
    ) -> dict[str, Any]:
        txn_ids = [tid for tid in txn_ids if tid in self._registry]  # skip evicted txns

        async def one(tid: str) -> tuple[dict[str, float], dict[str, float]]:
            async with self._experiment_sem:
                base = await self._pipeline.investigate(tid, cfg=base_cfg, record=False)
                prop = await self._pipeline.investigate(tid, cfg=prop_cfg, record=False)
                return base["evals"], prop["evals"]

        with self._tracing.tool_span("improve.experiment", "CHAIN", inp=f"{len(txn_ids)} cases") as sp:
            rows = await asyncio.gather(*(one(tid) for tid in txn_ids))
            keys = ("groundedness", "policy_fit", "reason_code")

            def avg(idx: int, key: str) -> float:
                return round(sum(r[idx][key] for r in rows) / max(1, len(rows)), 2)

            metrics = [{"key": k, "base": avg(0, k), "prop": avg(1, k),
                        "delta": round(avg(1, k) - avg(0, k), 2),
                        "target": evals.EVAL_TARGETS[k]} for k in keys]
            self._tracing.set_output(sp, metrics)

        experiment_id = "EXP-" + uuid.uuid4().hex[:4].upper()
        source = "local"
        if self._settings.phoenix_endpoint:
            try:
                experiment_id = await asyncio.wait_for(
                    asyncio.to_thread(self._phoenix_experiment, txn_ids, prop_cfg), timeout=120.0)
                source = "phoenix"
            except Exception as e:
                logger.warning("phoenix experiment failed; using local comparison: %s", e)
        return {"id": experiment_id, "cases": len(txn_ids), "source": source, "metrics": metrics}

    def _phoenix_experiment(self, txn_ids: list[str], prop_cfg: domain.PolicyConfig) -> str:
        """Create a real Phoenix dataset of the failing cases and run a real
        experiment (task = investigate under the proposed config, evaluators =
        the rubric). Sync; runs in a thread."""
        client = phoenix_client(self._settings)
        suffix = uuid.uuid4().hex[:6]
        dataset = client.datasets.create_dataset(
            name=f"fraudlens-failing-{suffix}",
            inputs=[{"txn_id": tid} for tid in txn_ids],
            outputs=[{} for _ in txn_ids],
            dataset_description="FraudLens failing reason-code cases (auto-created by the improve loop)",
        )
        # A dedicated Pipeline: this thread runs its own event loop via asyncio.run.
        exp_pipeline = Pipeline(self._settings, self._policy, self._registry,
                                self._store, self._tracker, self._tracing)

        def task(example) -> dict[str, Any]:
            tid = dict(example["input"])["txn_id"]
            rec = asyncio.run(exp_pipeline.investigate(tid, cfg=prop_cfg, record=False))
            return {"txn_id": tid, "verdict": rec["verdict"], "reason_code": rec["reason_code"],
                    "retrieved_clauses": rec["retrieved_clauses"], "signals": rec["signals"]}

        def reason_code(output) -> float:
            t = self._registry.get(output["txn_id"])
            return evals.score_reason_code(output["reason_code"], output["retrieved_clauses"], t,
                                           require_clause=prop_cfg.require_clause)

        def groundedness(output) -> float:
            return evals.score_groundedness(output["verdict"], output["signals"])

        def policy_fit(output) -> float:
            t = self._registry.get(output["txn_id"])
            return evals.score_policy_fit(output["verdict"], output["retrieved_clauses"], t)

        ran = client.experiments.run_experiment(
            dataset=dataset, task=task,
            evaluators={"reason_code": reason_code, "groundedness": groundedness,
                        "policy_fit": policy_fit},
            experiment_name=f"proposed-{prop_cfg.version}-{suffix}",
            experiment_description="Baseline-vs-proposed rerun under the proposed policy config",
            print_summary=False, timeout=60,
        )
        self._query_log.add(query=f"experiments.run_experiment(proposed-{prop_cfg.version})",
                            result=f"experiment {ran['experiment_id']} · {len(txn_ids)} cases",
                            source="phoenix")
        return str(ran["experiment_id"])

    # ------------------------------------------------------------------
    # The loop, up to the human approval gate
    # ------------------------------------------------------------------
    async def propose_improvement(self, target: float | None = None) -> dict[str, Any]:
        target = target if target is not None else evals.EVAL_TARGETS["reason_code"]
        failing_raw, source = await self.ensure_failing(target)
        cfg = self._policy.current
        if not failing_raw:
            return {
                "id": "IMP-NONE", "awaiting_approval": False, "status": "healthy",
                "message": "No failing traces — eval quality is already above target.",
                "from_version": cfg.version, "failing_count": 0, "affected": [],
            }
        failing = self._dedupe(failing_raw)
        summary, failing_txns = self._summarize(failing, target)

        working = Working(txn=failing_txns[0])
        working.policy = cfg
        working.failing_summary = summary
        working.failing_txns = failing_txns

        summary_json = json.dumps(summary, ensure_ascii=False)
        diagnosis_raw = await self._run_agent("diagnosis", {"failing_summary_json": summary_json}, working)
        diagnosis = self._validated("diagnostician_agent", diagnosis_raw, domain.Diagnosis,
                                    llm.diagnostician_responder, working)
        working.diagnosis = diagnosis

        proposal_raw = await self._run_agent("proposal", {
            "diagnosis": json.dumps(diagnosis, ensure_ascii=False),
            "policy_json": json.dumps(cfg.as_dict(), ensure_ascii=False),
            "failing_summary_json": summary_json,
        }, working)
        proposal = self._validated("proposer_agent", proposal_raw, domain.Proposal,
                                   llm.proposer_responder, working)
        working.proposal = proposal

        rails_raw = await self._run_agent("rails", {
            "proposal": json.dumps(proposal, ensure_ascii=False)}, working)
        rails = self._validated("critic_agent", rails_raw, domain.RailReport,
                                llm.critic_responder, working)

        changes = domain.ConfigChanges.model_validate(proposal["config_changes"])
        proposed_cfg = domain.apply_changes(cfg, changes)
        affected = [t.id for t in failing_txns]
        experiment = await self.run_experiment(affected, cfg, proposed_cfg)

        proposal_id = "IMP-" + uuid.uuid4().hex[:4].upper()
        payload = {
            "id": proposal_id,
            "from_version": cfg.version,
            "to_version": proposed_cfg.version,
            "failing_count": len(failing),
            "affected": affected,
            "source": source,
            "diagnosis": diagnosis,
            "proposal": proposal,
            "rails": rails,
            "experiment": experiment,
            "awaiting_approval": True,
        }
        self._policy.set_pending({
            "id": proposal_id,
            "from_version": cfg.version,
            "to_version": proposed_cfg.version,
            "failing_count": len(failing),
            "affected": affected,
            "config": proposed_cfg,
            "rails_passed": bool(rails.get("all_passed")),
            "experiment": experiment,
            "summary": (f"{proposal['intervention_type']}: "
                        f"+{changes.add_clauses or 'no clauses'} · top_k {changes.top_k_delta:+d} · "
                        f"min_score {changes.min_score_delta:+.2f} · require {changes.require_clause}"),
            "payload": payload,
        })
        return payload

    # ------------------------------------------------------------------
    # Human-approved application + re-run
    # ------------------------------------------------------------------
    async def approve_and_apply(self, proposal_id: str) -> dict[str, Any]:
        pending = self._policy.pending
        if pending is None:
            raise domain.NoPendingProposalError()
        if proposal_id != pending["id"]:
            raise domain.ProposalMismatchError()
        if pending["from_version"] != self._policy.current.version:
            raise domain.StaleProposalError()
        if not pending["rails_passed"]:
            raise domain.RailsFailedError()

        new_cfg: domain.PolicyConfig = pending["config"]
        with self._tracing.tool_span(
                "policy.swap", "TOOL", inp=f"{pending['from_version']} -> {new_cfg.version}") as sp:
            await self._policy.swap(new_cfg, pending["id"], summary=pending["summary"])
            self._tracing.set_output(sp, new_cfg.version)

        rerun = []
        skipped = []
        for tid in pending["affected"]:
            try:
                rec = await self._pipeline.investigate(tid)  # under the now-active config
            except domain.UnknownTransactionError:
                skipped.append(tid)  # evicted from the registry LRU since the proposal
                continue
            rerun.append({"txn": tid, "reason_code": rec["evals"]["reason_code"]})
        avg_rc = round(sum(x["reason_code"] for x in rerun) / max(1, len(rerun)), 2)
        result = {"applied_version": new_cfg.version, "proposal_id": pending["id"],
                  "rerun": rerun, "reason_code_after": avg_rc}
        if skipped:
            result["skipped"] = skipped
        return result
