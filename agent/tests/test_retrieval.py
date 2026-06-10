"""The retrieval-filter story is mechanical: top_k / min_score / require_clause
are real knobs that genuinely include or exclude §9."""
from fraudlens_agent import domain, tools

TXN = domain.SEED_TXNS[0]  # TXN-9F3A21 (new beneficiary, 2 hops from C-1183)

BASELINE = domain.PolicyConfig()  # v2.4.0: (§4, §7), top_k=2, min_score=0.74
PROPOSED_CHANGES = domain.ConfigChanges(
    add_clauses=["§9"], top_k_delta=1, min_score_delta=-0.06, require_clause="§9")


def test_baseline_config_excludes_section9():
    retrieved = tools.policy_search(TXN, BASELINE)
    assert retrieved == ["§4", "§7"]
    assert "§9" not in retrieved


def test_proposed_config_retrieves_section9():
    proposed = domain.apply_changes(BASELINE, PROPOSED_CHANGES)
    assert proposed.version == "v2.4.1"
    retrieved = tools.policy_search(TXN, proposed)
    assert "§9" in retrieved
    assert set(retrieved) == {"§4", "§7", "§9"}


def test_section9_relevance_sits_between_the_two_min_scores():
    """The mechanism: 0.68 (proposed) < relevance(§9) < 0.74 (baseline)."""
    proposed = domain.apply_changes(BASELINE, PROPOSED_CHANGES)
    for txn in domain.SEED_TXNS:
        rel = domain.clause_relevance("§9", txn)
        assert proposed.min_score < rel < BASELINE.min_score


def test_adding_clause_without_lowering_min_score_is_not_enough():
    cfg = domain.apply_changes(BASELINE, domain.ConfigChanges(add_clauses=["§9"], top_k_delta=1))
    assert "§9" not in tools.policy_search(TXN, cfg)  # still filtered by min_score


def test_top_k_actually_truncates():
    cfg = domain.PolicyConfig(reason_code_clauses=("§4", "§7"), top_k=1, min_score=0.5)
    assert len(tools.policy_search(TXN, cfg)) == 1


def test_min_score_actually_filters():
    cfg = domain.PolicyConfig(reason_code_clauses=("§4", "§7"), top_k=5, min_score=0.99)
    assert tools.policy_search(TXN, cfg) == []


def test_require_clause_forces_inclusion_within_top_k():
    cfg = domain.PolicyConfig(reason_code_clauses=("§4", "§7", "§9"), top_k=1,
                              min_score=0.68, require_clause="§9")
    retrieved = tools.policy_search(TXN, cfg)
    assert "§9" in retrieved
    assert len(retrieved) <= cfg.top_k


def test_require_clause_respects_min_score_floor():
    cfg = domain.PolicyConfig(reason_code_clauses=("§4", "§7", "§9"), top_k=3,
                              min_score=0.90, require_clause="§9")
    assert "§9" not in tools.policy_search(TXN, cfg)


def test_policy_config_is_immutable():
    import dataclasses

    import pytest
    with pytest.raises(dataclasses.FrozenInstanceError):
        BASELINE.top_k = 99  # type: ignore[misc]


def test_version_bump_derives_from_current():
    assert domain.bump_version("v2.4.0") == "v2.4.1"
    assert domain.bump_version("v2.4.7") == "v2.4.8"
    assert domain.bump_version("v3.0.9") == "v3.0.10"
