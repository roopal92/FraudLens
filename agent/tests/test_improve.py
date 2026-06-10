"""The self-improvement loop: propose → approve, with a real gate."""
import asyncio

import pytest

from fraudlens_agent import domain


async def _seed_failing(rt):
    for tid in rt.registry.seed_ids():
        await rt.pipeline.investigate(tid)


async def test_propose_then_approve_flow(rt):
    await _seed_failing(rt)
    proposal = await rt.improver.propose_improvement()

    assert proposal["awaiting_approval"] is True
    assert proposal["id"].startswith("IMP-")
    assert proposal["from_version"] == "v2.4.0"
    assert proposal["to_version"] == "v2.4.1"  # derived from current, not hardcoded
    assert proposal["source"] in ("phoenix", "store")
    assert proposal["failing_count"] == len(proposal["affected"])
    assert len(proposal["affected"]) == len(set(proposal["affected"]))  # deduped
    assert len(proposal["affected"]) <= rt.settings.improve_case_cap

    diagnosis = proposal["diagnosis"]
    assert "§9" in diagnosis["pattern"]  # computed from the summary, names the missing clause
    assert diagnosis["failure_mode"] == "poor_reason_code"

    changes = proposal["proposal"]["config_changes"]
    assert changes["add_clauses"] == ["§9"]
    assert changes["require_clause"] == "§9"
    assert changes["top_k_delta"] == 1
    assert -0.10 <= changes["min_score_delta"] < 0  # computed from corpus relevance

    assert proposal["rails"]["all_passed"] is True
    experiment = proposal["experiment"]
    assert experiment["source"] == "local"  # no Phoenix in tests
    rc_metric = next(m for m in experiment["metrics"] if m["key"] == "reason_code")
    assert rc_metric["delta"] > 0.05  # the measured improvement
    assert rc_metric["base"] < 0.85 <= rc_metric["prop"]

    # pending proposal is persisted
    assert rt.policy.pending is not None and rt.policy.pending["id"] == proposal["id"]
    history = rt.policy.improve_history()
    assert history[0]["id"] == proposal["id"] and history[0]["status"] == "pending"

    applied = await rt.improver.approve_and_apply(proposal["id"])
    assert applied["applied_version"] == "v2.4.1"
    assert applied["proposal_id"] == proposal["id"]
    assert applied["reason_code_after"] >= 0.85
    assert {r["txn"] for r in applied["rerun"]} == set(proposal["affected"])

    # state advanced atomically
    assert rt.policy.current.version == "v2.4.1"
    assert "§9" in rt.policy.current.reason_code_clauses
    assert rt.policy.pending is None
    assert rt.policy.improve_history()[0]["status"] == "applied"
    versions = [h["version"] for h in rt.policy.history()]
    assert versions == ["v2.4.0", "v2.4.1"]


async def test_approve_without_pending_raises(rt):
    with pytest.raises(domain.NoPendingProposalError):
        await rt.improver.approve_and_apply("IMP-XXXX")


async def test_approve_with_wrong_id_raises(rt):
    await _seed_failing(rt)
    proposal = await rt.improver.propose_improvement()
    assert proposal["awaiting_approval"]
    with pytest.raises(domain.ProposalMismatchError):
        await rt.improver.approve_and_apply("IMP-WRONG")
    # the pending proposal survives a mismatched approval attempt
    assert rt.policy.pending is not None


async def test_rails_failed_proposal_cannot_apply(rt):
    rt.policy.set_pending({
        "id": "IMP-BAD1", "from_version": "v2.4.0", "to_version": "v2.4.1",
        "failing_count": 1, "affected": ["TXN-9F3A21"],
        "config": domain.PolicyConfig(version="v2.4.1"),
        "rails_passed": False, "experiment": None, "summary": "rails failed", "payload": {},
    })
    with pytest.raises(domain.RailsFailedError):
        await rt.improver.approve_and_apply("IMP-BAD1")
    assert rt.policy.current.version == "v2.4.0"  # nothing applied


async def test_approve_applies_and_skips_evicted_txn(rt):
    """An affected txn evicted from the registry LRU must not fail the approval:
    the swap still happens and the evicted txn is reported as skipped."""
    rt.policy.set_pending({
        "id": "IMP-EVCT", "from_version": "v2.4.0", "to_version": "v2.4.1",
        "failing_count": 2, "affected": ["TXN-9F3A21", "TXN-GONE99"],  # second one unknown
        "config": domain.apply_changes(rt.policy.current, domain.ConfigChanges(
            add_clauses=["§9"], top_k_delta=1, min_score_delta=-0.06, require_clause="§9")),
        "rails_passed": True, "experiment": None, "summary": "evicted-txn test", "payload": {},
    })
    applied = await rt.improver.approve_and_apply("IMP-EVCT")
    assert applied["applied_version"] == "v2.4.1"     # the swap happened
    assert rt.policy.current.version == "v2.4.1"
    assert applied["skipped"] == ["TXN-GONE99"]       # reported, never raised
    assert [r["txn"] for r in applied["rerun"]] == ["TXN-9F3A21"]
    assert applied["reason_code_after"] >= 0.85


async def test_approve_stale_from_version_raises(rt):
    """A pending proposal computed against a superseded policy version cannot apply."""
    rt.policy.set_pending({
        "id": "IMP-STAL", "from_version": "v1.0.0", "to_version": "v1.0.1",
        "failing_count": 1, "affected": ["TXN-9F3A21"],
        "config": domain.PolicyConfig(version="v1.0.1"),
        "rails_passed": True, "experiment": None, "summary": "stale proposal", "payload": {},
    })
    with pytest.raises(domain.StaleProposalError):
        await rt.improver.approve_and_apply("IMP-STAL")
    assert rt.policy.current.version == "v2.4.0"  # nothing applied


async def test_failing_cases_deduped_by_txn(rt):
    for _ in range(3):  # same txn investigated repeatedly -> many failing records
        await rt.pipeline.investigate("TXN-9F3A21")
    proposal = await rt.improver.propose_improvement()
    assert proposal["affected"].count("TXN-9F3A21") == 1


async def test_healthy_when_nothing_fails(rt):
    await _seed_failing(rt)
    proposal = await rt.improver.propose_improvement()
    await rt.improver.approve_and_apply(proposal["id"])
    # after the fix everything clears the target -> next propose reports healthy
    healthy = await rt.improver.propose_improvement()
    assert healthy["id"] == "IMP-NONE"
    assert healthy["awaiting_approval"] is False
    assert healthy["status"] == "healthy"
    assert healthy["failing_count"] == 0 and healthy["affected"] == []
    assert healthy["from_version"] == "v2.4.1"


async def test_second_proposal_supersedes_pending(rt):
    await _seed_failing(rt)
    first = await rt.improver.propose_improvement()
    second = await rt.improver.propose_improvement()
    assert rt.policy.pending["id"] == second["id"]
    statuses = {h["id"]: h["status"] for h in rt.policy.improve_history()}
    assert statuses[first["id"]] == "superseded"
    assert statuses[second["id"]] == "pending"
    with pytest.raises(domain.ProposalMismatchError):
        await rt.improver.approve_and_apply(first["id"])


async def test_policy_swap_is_atomic_under_concurrent_reads(rt):
    store = rt.policy
    seen: list[domain.PolicyConfig] = []
    stop = asyncio.Event()

    async def hammer():
        while not stop.is_set():
            cfg = store.current
            # a frozen dataclass reference: must always be internally consistent
            assert isinstance(cfg.version, str) and isinstance(cfg.top_k, int)
            seen.append(cfg)
            await asyncio.sleep(0)

    readers = [asyncio.create_task(hammer()) for _ in range(4)]
    new_cfg = domain.apply_changes(store.current, domain.ConfigChanges(
        add_clauses=["§9"], top_k_delta=1, min_score_delta=-0.06, require_clause="§9"))
    for _ in range(10):
        await asyncio.sleep(0)
    await store.swap(new_cfg, "IMP-ATOM", "atomicity test")
    for _ in range(10):
        await asyncio.sleep(0)
    stop.set()
    await asyncio.gather(*readers)

    versions = {cfg.version for cfg in seen}
    assert versions <= {"v2.4.0", "v2.4.1"}  # only ever the old or the new snapshot
    for cfg in seen:  # torn reads are impossible: each snapshot is self-consistent
        if cfg.version == "v2.4.1":
            assert "§9" in cfg.reason_code_clauses and cfg.min_score == 0.68
        else:
            assert "§9" not in cfg.reason_code_clauses and cfg.min_score == 0.74
