"""The eval rubric is an honest, pure function of the actual artifacts."""
import copy
import json

from fraudlens_agent import domain, evals, llm
from fraudlens_agent.context import Working, set_current

TXN = domain.SEED_TXNS[0]  # TXN-9F3A21, QuickKart Retail


def _reason_code(retrieved: list[str], verdict: str = "block") -> dict:
    """Produce the REAL responder text under the given retrieval result."""
    w = Working(txn=TXN)
    w.retrieved_clauses = list(retrieved)
    w.verdict = {"verdict": verdict}
    set_current(w)
    return json.loads(llm.reasoncode_responder(None))


def test_grounded_reason_code_scores_high():
    rc = _reason_code(["§4", "§7", "§9"])
    score = evals.score_reason_code(rc, ["§4", "§7", "§9"], TXN, require_clause="§9")
    assert score >= 0.85
    assert score <= 0.95  # no perfect scores


def test_generic_fallback_scores_below_target():
    rc = _reason_code(["§4", "§7"])
    score = evals.score_reason_code(rc, ["§4", "§7"], TXN)
    assert score < 0.80
    assert score >= 0.65  # generic, not catastrophic


def test_uncited_required_clause_is_penalized():
    rc = _reason_code(["§4", "§7", "§9"])
    rc["cited_clauses"] = ["§4", "§7"]  # drop the required citation
    with_req = evals.score_reason_code(rc, ["§4", "§7", "§9"], TXN, require_clause="§9")
    without_req = evals.score_reason_code(rc, ["§4", "§7", "§9"], TXN)
    assert with_req < without_req


def test_groundedness_drops_when_contributing_not_in_signals():
    signals = [
        {"src": "Rules", "label": "New beneficiary + amount > 30-day max", "weight": 0.31, "cls": "risk"},
        {"src": "ML", "label": "Mule-account classifier", "weight": 0.27, "cls": "risk"},
    ]
    grounded = {"verdict": "block", "score": 84, "confidence": 0.78,
                "contributing": ["New beneficiary + amount > 30-day max", "Mule-account classifier"],
                "summary": "Beneficiary QuickKart Retail is 2 hops from a known mule cluster."}
    hallucinated = dict(grounded, contributing=["A signal that does not exist", "Another fake one"])
    assert evals.score_groundedness(grounded, signals) > evals.score_groundedness(hallucinated, signals)
    assert evals.score_groundedness(hallucinated, signals) < 0.70


def test_policy_fit_reflects_clause_prescriptions():
    sim_swap_txn = domain.SEED_TXNS[1]  # TXN-9F39E1: sim_swap + new device
    blocked = {"verdict": "block"}
    allowed = {"verdict": "allow"}
    # §6 prescribes BLOCK for sim-swap + new-device
    assert evals.score_policy_fit(blocked, ["§6"], sim_swap_txn) >= 0.90
    assert evals.score_policy_fit(allowed, ["§6"], sim_swap_txn) < 0.70


def test_rubric_is_pure_function_of_artifacts():
    rc = _reason_code(["§4", "§7", "§9"])
    retrieved = ["§4", "§7", "§9"]
    args = (copy.deepcopy(rc), list(retrieved), TXN)
    first = evals.score_reason_code(*copy.deepcopy(args))
    second = evals.score_reason_code(*copy.deepcopy(args))
    assert first == second
    # inputs are not mutated
    assert args[0] == rc and args[1] == retrieved
