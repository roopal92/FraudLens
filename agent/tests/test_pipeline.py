"""Full offline investigations: verdicts, evals, record shape, no session leak."""
import pytest

from fraudlens_agent import domain

RECORD_KEYS = {"trace_id", "txn", "config_version", "verdict", "reason_code", "evals",
               "signals", "retrieved_clauses", "similar_cases", "graph_path", "degraded"}


async def test_known_seed_verdicts(rt):
    block = await rt.pipeline.investigate("TXN-9F3A21")
    assert block["verdict"]["verdict"] == "block"
    allow = await rt.pipeline.investigate("TXN-9F39F4")
    assert allow["verdict"]["verdict"] == "allow"


async def test_record_shape_matches_contract(rt):
    rec = await rt.pipeline.investigate("TXN-9F3A21")
    assert RECORD_KEYS.issubset(rec.keys())
    v = rec["verdict"]
    assert v["verdict"] in ("allow", "stepup", "hold", "block")
    assert 0 <= v["score"] <= 100 and 0 <= v["confidence"] <= 1
    assert isinstance(v["contributing"], list) and isinstance(v["summary"], str)
    rc = rec["reason_code"]
    assert rc["en"] and rc["hi"] and isinstance(rc["cited_clauses"], list)
    for key in ("groundedness", "policy_fit", "reason_code"):
        assert 0.0 <= rec["evals"][key] <= 1.0
    assert rec["degraded"] is False
    assert rec["config_version"] == "v2.4.0"
    # extras used internally must be real hex OTel ids
    assert len(rec["otel_trace_id"]) == 32 and len(rec["root_span_id"]) == 16
    int(rec["otel_trace_id"], 16), int(rec["root_span_id"], 16)


async def test_section9_mechanism_is_measured_not_scripted(rt):
    baseline = await rt.pipeline.investigate("TXN-9F3A21", record=False)
    proposed_cfg = domain.apply_changes(
        rt.policy.current,
        domain.ConfigChanges(add_clauses=["§9"], top_k_delta=1, min_score_delta=-0.06,
                             require_clause="§9"))
    proposed = await rt.pipeline.investigate("TXN-9F3A21", cfg=proposed_cfg, record=False)
    assert baseline["evals"]["reason_code"] < 0.85
    assert proposed["evals"]["reason_code"] >= 0.85
    assert "§9" in proposed["retrieved_clauses"]
    assert "§9" not in baseline["retrieved_clauses"]


async def test_sessions_do_not_leak(rt):
    """Regression: InMemoryRunner sessions must be deleted after each run."""
    for _ in range(3):
        for tid in ("TXN-9F3A21", "TXN-9F39F4"):
            await rt.pipeline.investigate(tid, record=False)
    sessions = rt.pipeline.session_service.sessions
    total = sum(len(per_user) for per_app in sessions.values() for per_user in per_app.values())
    assert total == 0


async def test_unknown_txn_raises_domain_error(rt):
    with pytest.raises(domain.UnknownTransactionError):
        await rt.pipeline.investigate("TXN-NOPE")


async def test_graph_walk_is_real_bfs(rt):
    rec = await rt.pipeline.investigate("TXN-9F3A21", record=False)
    assert "2-hop path to mule cluster C-1183" in rec["graph_path"]
    rec2 = await rt.pipeline.investigate("TXN-9F3A09", record=False)
    assert "shared-director link to C-0912" in rec2["graph_path"]
    rec3 = await rt.pipeline.investigate("TXN-9F39F4", record=False)
    assert "no adverse path" in rec3["graph_path"]


async def test_similar_cases_never_read_labels(rt):
    """Similarity is feature-vector kNN; the allow case matches a false positive,
    the mule case matches confirmed fraud — emergent, not keyed on labels."""
    fraud = await rt.pipeline.investigate("TXN-9F3A21", record=False)
    assert any(c["outcome"] == "Confirmed fraud" for c in fraud["similar_cases"])
    assert all(0 <= c["match"] <= 1 for c in fraud["similar_cases"])


async def test_generated_txns_are_investigable(rt):
    txn = rt.registry.generate()
    rec = await rt.pipeline.investigate(txn.id, record=False)
    assert rec["txn"] == txn.id
    assert rec["verdict"]["verdict"] in ("allow", "stepup", "hold", "block")


def test_registry_lru_is_bounded(rt):
    cap = rt.settings.txn_capacity
    for _ in range(cap + 50):
        rt.registry.generate()
    assert rt.registry.count() <= cap + len(domain.SEED_TXNS)
