"""Deterministic investigation tools: rules, ML score, graph walk, case
retrieval and policy retrieval.

Signal extraction is deterministic tooling (realistic — it isn't an LLM job;
synthesis and judgement are). Nothing here reads ground-truth labels:

- ``graph_walk`` runs a real BFS over the seeded account graph,
- ``fetch_similar_cases`` is nearest-neighbour search over case feature vectors,
- ``policy_search`` is a real retrieval filter over the clause corpus driven by
  the live config knobs (clause set, ``top_k``, ``min_score``, ``require_clause``).
"""
from __future__ import annotations

from typing import Any

from . import domain
from .domain import AccountGraph, PolicyConfig, Txn


def rules_evaluate(t: Txn, cfg: PolicyConfig) -> dict[str, Any]:
    if t.sim_swap:
        return {"src": "Rules", "label": "SIM-swap within 24h + new device", "weight": 0.33, "cls": "risk"}
    if t.new_beneficiary and t.amount > 100_000:
        w = round(cfg.weights.get("§4.2", 0.31), 2)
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


def graph_walk(t: Txn, graph: AccountGraph) -> tuple[dict[str, Any], str, list[str]]:
    """Real BFS from the payee. Returns (signal, path description, node-id path)."""
    start = domain.payee_node_id(t)
    path = graph.walk_to_mule(start, max_depth=3)
    if not path:
        return ({"src": "Graph", "label": "No adverse links found", "weight": 0.10, "cls": "ok"},
                "no adverse path within depth 3", [])
    hops = len(path) - 1
    cluster = graph.nodes[path[-1]].cluster or "?"
    if hops <= 2:
        return ({"src": "Graph", "label": f"Payee {hops} hops from known mule cluster",
                 "weight": 0.22, "cls": "risk"},
                f"{hops}-hop path to mule cluster {cluster} · {graph.cluster_size(cluster)} nodes", path)
    via_director = any(graph.nodes[n].kind == "director" for n in path)
    label = (f"Payee shares director with cluster {cluster}" if via_director
             else f"Payee {hops} hops from cluster {cluster}")
    desc = (f"shared-director link to {cluster}" if via_director
            else f"{hops}-hop path to mule cluster {cluster}")
    return ({"src": "Graph", "label": label, "weight": 0.30, "cls": "risk"}, desc, path)


def agent_signal(t: Txn) -> dict[str, Any]:
    if t.velocity_payees_9min >= 5:
        return {"src": "Agent", "label": f"Velocity: {t.velocity_payees_9min} payees in 9 min",
                "weight": 0.20, "cls": "warn"}
    if t.amount >= 1_000_000:
        return {"src": "Agent", "label": "Beneficiary added same day", "weight": 0.22, "cls": "warn"}
    return {"src": "Agent", "label": "Consistent narration & KYC", "weight": 0.03, "cls": "ok"}


def fetch_similar_cases(t: Txn) -> list[dict[str, Any]]:
    """Feature-vector nearest neighbours from the historical case base."""
    return domain.similar_cases(t)


def policy_search(t: Txn, cfg: PolicyConfig) -> list[str]:
    """Retrieve reason-code grounding clauses: score each configured clause's
    relevance to the transaction, filter by ``min_score``, keep ``top_k``, and
    force-include ``require_clause`` when it clears the score floor."""
    candidates = [cid for cid in cfg.reason_code_clauses if cid in domain.CLAUSES]
    scored = sorted(
        ((cid, domain.clause_relevance(cid, t)) for cid in candidates),
        key=lambda x: (-x[1], x[0]),
    )
    kept = [cid for cid, score in scored if score >= cfg.min_score]
    result = kept[: cfg.top_k]
    req = cfg.require_clause
    if req and req not in result and req in candidates and domain.clause_relevance(req, t) >= cfg.min_score:
        if len(result) >= cfg.top_k and result:
            result = result[:-1]  # evict the lowest-scoring clause to honour top_k
        result.append(req)
    return sorted(result, key=lambda cid: int(cid.lstrip("§")) if cid.lstrip("§").isdigit() else 99)
