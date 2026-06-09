"""Deterministic investigation signals (rules / ML / graph / cases) and the
policy retriever. These are the agent's tools — genuinely deterministic
computations (that's realistic: signal extraction isn't an LLM job; synthesis
and judgement are). `policy_search` reads the editable retrieval-filter config,
so it is the exact surface the self-improvement loop bounded-edits."""
from __future__ import annotations

from typing import Any

from .domain import PolicyConfig, Txn


def rules_evaluate(t: Txn, cfg: PolicyConfig) -> dict[str, Any]:
    if t.sim_swap:
        return {"src": "Rules", "label": "SIM-swap within 24h + new device", "weight": 0.33, "cls": "risk"}
    if t.new_beneficiary and t.amount > 100_000:
        w = round(cfg.rule_weights.get("§4.2", 0.31), 2)
        return {"src": "Rules", "label": "New beneficiary + amount > 30-day max", "weight": w, "cls": "risk"}
    if t.new_beneficiary:
        return {"src": "Rules", "label": "First transfer to this payee", "weight": 0.28, "cls": "warn"}
    return {"src": "Rules", "label": "Recurring verified biller", "weight": 0.05, "cls": "ok"}


def ml_risk_score(t: Txn) -> dict[str, Any]:
    p = t.ml_mule_p
    cls = "risk" if p >= 0.85 else "warn" if p >= 0.5 else "ok"
    weight = 0.27 if cls == "risk" else 0.24 if cls == "warn" else 0.04
    return {"src": "ML", "label": "Mule-account classifier", "weight": round(weight, 2),
            "cls": cls, "detail": f"p={p:.2f}"}


def graph_walk(t: Txn) -> tuple[dict[str, Any], str]:
    if t.hops_to_mule and t.hops_to_mule <= 2:
        return ({"src": "Graph", "label": f"Payee {t.hops_to_mule} hops from known mule cluster",
                 "weight": 0.22, "cls": "risk"},
                f"{t.hops_to_mule}-hop path to mule cluster C-1183 · 6 nodes")
    if t.hops_to_mule == 3:
        return ({"src": "Graph", "label": "Payee shares director with cluster C-0912",
                 "weight": 0.30, "cls": "risk"}, "shared-director link to C-0912")
    return ({"src": "Graph", "label": "No adverse links found", "weight": 0.10, "cls": "ok"},
            "no adverse path within depth 3")


def agent_signal(t: Txn) -> dict[str, Any]:
    if t.velocity_payees_9min >= 5:
        return {"src": "Agent", "label": f"Velocity: {t.velocity_payees_9min} payees in 9 min",
                "weight": 0.20, "cls": "warn"}
    if t.amount >= 1_000_000:
        return {"src": "Agent", "label": "Beneficiary added same day", "weight": 0.22, "cls": "warn"}
    return {"src": "Agent", "label": "Consistent narration & KYC", "weight": 0.03, "cls": "ok"}


def fetch_similar_cases(t: Txn) -> list[dict[str, Any]]:
    if t.expected_verdict == "block":
        return [{"id": "FRD-7741", "match": 0.93, "outcome": "Confirmed fraud"},
                {"id": "FRD-7689", "match": 0.88, "outcome": "Confirmed fraud"}]
    if t.expected_verdict in ("hold", "stepup"):
        return [{"id": "FRD-7598", "match": 0.74, "outcome": "Confirmed fraud"}]
    return []


def policy_search(t: Txn, cfg: PolicyConfig) -> list[str]:
    """Retrieve reason-code grounding clauses per the (editable) retrieval-filter.
    Baseline omits §9 -> generic reason code -> low reason-code eval."""
    return list(cfg.reason_code_clauses)
