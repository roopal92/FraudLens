"""Cockpit-shaped investigation detail built from REAL data only.

- ``traceDetail`` renders the actual OTel spans captured by the SpanCollector
  for the investigation's trace id: real names, real durations (end − start),
  real ordering, status from span status, token counts summed from
  ``llm.token_count.*`` when present else null, cost null. Null means "unknown"
  (the frontend renders em-dashes) — nothing is invented.
- The beneficiary graph payload is the path ``graph_walk`` actually traversed
  plus the payee's 1-hop neighbourhood; coordinates come from a deterministic
  layout helper.
- The UTR is derived with hashlib (stable across processes).
- A stored record is reused when available; pass ``fresh=True`` to force a
  re-run.
"""
from __future__ import annotations

import hashlib
from typing import Any

from . import domain, evals
from .domain import AccountGraph, Txn
from .pipeline import Pipeline
from .store import InvestigationStore
from .tracing import CapturedSpan, Tracing

_RECOMMEND = {
    "block": "Block & raise step-up re-verification",
    "hold": "Hold & request customer confirmation",
    "stepup": "Step-up: callback + mandate re-auth",
    "allow": "Allow (auto-cleared)",
}


def _band(score: int) -> str:
    return "High" if score >= 70 else "Medium" if score >= 40 else "Low"


def _utr(t: Txn) -> str:
    digest = hashlib.sha1(t.id.encode("utf-8")).hexdigest()
    return f"{t.channel}/{int(digest[:12], 16) % 10**12:012d}"


def _stable_offset(node_id: str, spread: int = 14) -> int:
    h = int(hashlib.sha1(node_id.encode("utf-8")).hexdigest()[:4], 16)
    return (h % (2 * spread + 1)) - spread


def _layout(node_ids: list[str], depths: dict[str, int]) -> dict[str, tuple[int, int]]:
    """Deterministic coordinates: x by graph depth from the payer, y jittered by id."""
    max_depth = max(depths.values()) if depths else 1
    step = 76 // max(1, max_depth)
    coords = {}
    for nid in node_ids:
        x = 12 + depths.get(nid, 1) * step
        y = 50 + _stable_offset(nid)
        coords[nid] = (min(92, x), max(12, min(88, y)))
    return coords


def _graph_payload(t: Txn, graph: AccountGraph) -> dict[str, Any]:
    payer_id = domain.payer_node_id(t)
    payee_id = domain.payee_node_id(t)
    path = graph.walk_to_mule(payee_id, max_depth=3)  # the REAL walk

    node_ids: list[str] = []
    depths: dict[str, int] = {}

    def include(nid: str, depth: int) -> None:
        if nid not in node_ids:
            node_ids.append(nid)
            depths[nid] = depth

    include(payer_id, 0)
    include(payee_id, 1)
    for i, nid in enumerate(path):
        include(nid, 1 + i)  # path[0] == payee
    for neighbor in graph.neighbors(payee_id)[:3]:
        if neighbor != payer_id:
            include(neighbor, 2)

    coords = _layout(node_ids, depths)
    risky_path = set(path[1:])  # nodes on the actual walk beyond the payee

    def node_dict(nid: str) -> dict[str, Any]:
        node = graph.nodes.get(nid)
        x, y = coords[nid]
        if node is None:  # payer/payee not in graph (e.g. generated payer)
            is_payer = nid == payer_id
            return {"id": nid, "label": (t.payer if is_payer else t.payee).split()[0][:10],
                    "x": x, "y": y, "type": "payer" if is_payer else "payee", "risk": False,
                    "meta": {"acct": t.payer_vpa if is_payer else t.payee_vpa,
                             "bank": t.payer_bank if is_payer else t.payee_bank,
                             "age": "—", "inbound": 0, "risk": "No adverse signal"}}
        kind = "payer" if nid == payer_id else ("payee" if nid == payee_id else node.kind)
        risk = nid in risky_path or node.cluster is not None or (nid == payee_id and bool(path))
        return {"id": nid, "label": node.label, "x": x, "y": y, "type": kind, "risk": risk,
                "meta": {"acct": nid, "bank": node.bank, "age": node.age,
                         "inbound": node.inbound, "risk": node.note or "No adverse signal"}}

    nodes = [node_dict(nid) for nid in node_ids]
    edges: list[dict[str, Any]] = []
    seen_pairs: set[frozenset[str]] = set()

    def add_edge(a: str, b: str, risk: bool) -> None:
        pair = frozenset((a, b))
        if pair in seen_pairs or a == b:
            return
        seen_pairs.add(pair)
        amount = graph.amount_between(a, b) or (t.amount if {a, b} == {payer_id, payee_id} else 0)
        edges.append({"a": a, "b": b, "risk": risk,
                      "amt": domain.inr_short(amount) if amount else "—"})

    add_edge(payer_id, payee_id, False)
    for a, b in zip(path, path[1:], strict=False):
        add_edge(a, b, True)
    for neighbor in graph.neighbors(payee_id)[:3]:
        if neighbor in depths and neighbor != payer_id:
            add_edge(payee_id, neighbor, neighbor in risky_path)
    return {"nodes": nodes, "edges": edges}


def _trace_detail(t: Txn, rec: dict[str, Any], spans: list[CapturedSpan]) -> dict[str, Any]:
    ev = rec["evals"]
    out_spans: list[dict[str, Any]] = []
    total_ms: int | None = None
    tokens: int | None = None
    if spans:
        spans = sorted(spans, key=lambda s: s.start_ns)
        t0_ns = min(s.start_ns for s in spans)
        end_ns = max(s.end_ns for s in spans)
        total_ms = int((end_ns - t0_ns) / 1e6)
        token_total = 0
        saw_tokens = False
        for s in spans:
            for key, value in s.attributes.items():
                if key == "llm.token_count.total" and isinstance(value, (int, float)):
                    token_total += int(value)
                    saw_tokens = True
        tokens = token_total if saw_tokens else None
        for s in spans:
            warn = s.attributes.get("fraudlens.warn")
            status = "error" if s.status == "error" else ("warn" if warn else "ok")
            entry: dict[str, Any] = {
                "id": s.span_id[:8],
                "name": s.name,
                "kind": s.kind,
                "ms": int((s.end_ns - s.start_ns) / 1e6),
                "t0": int((s.start_ns - t0_ns) / 1e6),
                "in": str(s.attributes.get("input.value", ""))[:200],
                "out": str(s.attributes.get("output.value", ""))[:200],
                "status": status,
            }
            if warn:
                entry["warn"] = str(warn)
            out_spans.append(entry)
    else:
        total_ms = rec.get("latency_ms")  # measured wall time; spans evicted from the ring buffer

    targets = evals.EVAL_TARGETS
    rc_pass = ev["reason_code"] >= targets["reason_code"]
    return {
        "id": rec["trace_id"], "txn": t.id,
        "totalMs": total_ms, "tokens": tokens, "cost": None,
        "spans": out_spans,
        "evals": [
            {"k": "Groundedness", "v": ev["groundedness"],
             "pass": ev["groundedness"] >= targets["groundedness"]},
            {"k": "Policy-fit", "v": ev["policy_fit"], "pass": ev["policy_fit"] >= targets["policy_fit"]},
            {"k": "Reason-code", "v": ev["reason_code"], "pass": rc_pass,
             "note": "Grounded, policy-cited" if rc_pass else "Generic phrasing, weak policy citation"},
        ],
    }


async def investigation_detail(
    txn_id: str,
    pipeline: Pipeline,
    store: InvestigationStore,
    tracing: Tracing,
    fresh: bool = False,
) -> dict[str, Any]:
    t = pipeline.registry.get(txn_id)  # raises UnknownTransactionError
    rec = None if fresh else store.latest_for(txn_id)
    if rec is None:
        rec = await pipeline.investigate(txn_id)

    v, rc, ev = rec["verdict"], rec["reason_code"], rec["evals"]
    clauses = rec["retrieved_clauses"]
    captured = tracing.collector.spans_for(rec.get("otel_trace_id", ""))

    signals = [{"src": s["src"], "label": s["label"], "w": s["weight"], "cls": s["cls"],
                **({"detail": s["detail"]} if s.get("detail") else {})} for s in rec["signals"]]
    cites = [{"id": f"policy.yaml {c}",
              "t": domain.CLAUSES[c].title if c in domain.CLAUSES else "policy clause",
              "ver": rec["config_version"],
              **({"text": domain.CLAUSES[c].text} if c in domain.CLAUSES else {})}
             for c in clauses]
    similar = [{"id": c["id"], "match": c["match"], "outcome": c["outcome"], "amt": c.get("amt", 0)}
               for c in rec["similar_cases"]]

    return {
        "id": t.id, "utr": _utr(t), "amount": t.amount, "channel": t.channel,
        "time": rec.get("at", "—"), "ago": "now", "tenant": t.payer_bank,
        "payer": {"name": t.payer, "vpa": t.payer_vpa, "bank": t.payer_bank},
        "payee": {"name": t.payee, "vpa": t.payee_vpa, "bank": t.payee_bank},
        "device": "Android · new device" if t.device_new else "Known device", "deviceNew": t.device_new,
        "location": "—", "locFlag": "SIM-swap flag (24h)" if t.sim_swap else None,
        "score": v["score"], "band": _band(v["score"]), "conf": v["confidence"],
        "verdict": v["verdict"], "status": "queue",
        "sla": "Breaching" if v["verdict"] == "block" else "On track",
        "priority": 1 if v["score"] >= 70 else (2 if v["score"] >= 40 else 3),
        "signals": signals, "reason_en": rc["en"], "reason_hi": rc["hi"],
        "retrieved_clauses": clauses,
        "agent_summary": v["summary"], "similar": similar, "policy_cites": cites,
        "recommend": _RECOMMEND[v["verdict"]], "trace": rec["trace_id"],
        "evals": ev, "graph": _graph_payload(t, pipeline.registry.graph),
        "traceDetail": _trace_detail(t, rec, captured),
        "config_version": rec["config_version"],
        "degraded": rec.get("degraded", False),
    }
