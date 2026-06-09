"""The FraudLens multi-agent graph (ADK 2.2).

Reasoning  : SequentialAgent[ VerdictAgent -> ReasonCodeAgent ]
Evaluation : ParallelAgent[ GroundednessJudge | PolicyFitJudge | ReasonCodeJudge ]  (LLM-as-judge)
Improve    : DiagnosticianAgent -> ProposerAgent -> SafetyCriticAgent  (the USP loop, see improve.py)

Signal extraction (rules/ML/graph/cases/policy) is deterministic tooling traced
as OpenInference TOOL spans (see pipeline.py) — realistic, since signal
extraction isn't an LLM job; synthesis and judgement are.
"""
from __future__ import annotations

from google.adk.agents import LlmAgent, ParallelAgent, SequentialAgent

from . import domain, llm

_JUDGE_RULE = (
    "Score 0.0-1.0 with a one-line rationale. CRITICAL: a customer reason code that "
    "does not cite the §9 customer-communications mandate clause is poorly grounded — "
    "score it below 0.80."
)


def _agent(name, responder, schema, instruction, output_key):
    return LlmAgent(
        name=name,
        model=llm.model_for(responder),
        instruction=instruction,
        output_schema=schema,
        output_key=output_key,
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
    )


# ---- reasoning ----
verdict_agent = _agent(
    "verdict_agent", llm.verdict_responder, domain.Verdict,
    instruction=(
        "You are FraudLens' verdict agent. Given the investigation signals, decide a "
        "verdict (allow/stepup/hold/block), a 0-100 risk score, a confidence 0-1, the "
        "contributing signals, and a one-paragraph summary.\n"
        "SIGNALS: {signals_json}\nGRAPH PATH: {graph_path}\nSIMILAR CASES: {similar_json}"
    ),
    output_key="verdict",
)

reasoncode_agent = _agent(
    "reasoncode_agent", llm.reasoncode_responder, domain.ReasonCode,
    instruction=(
        "You are FraudLens' customer reason-code agent. Write a clear customer-facing "
        "reason code in English (en) and Hindi (hi) explaining the verdict, grounded ONLY "
        "in the retrieved policy clauses, and list the cited_clauses. If clause §9 (the "
        "customer-communications mandate) is present you MUST follow it and cite it.\n"
        "VERDICT: {verdict}\nRETRIEVED POLICY CLAUSES: {clauses_json}"
    ),
    output_key="reason_code",
)

reasoning_pipeline = SequentialAgent(
    name="investigation_reasoning",
    description="Synthesise signals into a verdict, then a grounded bilingual reason code.",
    sub_agents=[verdict_agent, reasoncode_agent],
)


# ---- evaluation (LLM-as-judge panel, parallel) ----
groundedness_judge = _agent(
    "groundedness_judge", llm.judge_responder("groundedness"), domain.JudgeScore,
    instruction="Judge how well the verdict is grounded in the signals. " + _JUDGE_RULE
    + "\nVERDICT: {verdict}\nCLAUSES: {clauses_json}",
    output_key="eval_groundedness",
)
policyfit_judge = _agent(
    "policyfit_judge", llm.judge_responder("policy_fit"), domain.JudgeScore,
    instruction="Judge how well the verdict fits retrieved policy. " + _JUDGE_RULE
    + "\nVERDICT: {verdict}\nCLAUSES: {clauses_json}",
    output_key="eval_policy_fit",
)
reasoncode_judge = _agent(
    "reasoncode_judge", llm.judge_responder("reason_code"), domain.JudgeScore,
    instruction="Judge the customer reason-code quality (clarity, bilingual, policy-cited). "
    + _JUDGE_RULE + "\nREASON CODE: {reason_code}\nCLAUSES: {clauses_json}",
    output_key="eval_reason_code",
)

eval_panel = ParallelAgent(
    name="eval_panel",
    description="LLM-as-judge panel: groundedness, policy-fit, reason-code quality.",
    sub_agents=[groundedness_judge, policyfit_judge, reasoncode_judge],
)


# ---- self-improvement agents (the USP) ----
diagnostician_agent = _agent(
    "diagnostician_agent", llm.diagnostician_responder, domain.Diagnosis,
    instruction=(
        "You read the agent's OWN failing traces (low reason-code evals) and name the single "
        "common failure pattern, the affected_count, and the failure_mode.\n"
        "FAILING TRACES: {failing_json}"
    ),
    output_key="diagnosis",
)
proposer_agent = _agent(
    "proposer_agent", llm.proposer_responder, domain.Proposal,
    instruction=(
        "Propose ONE bounded edit (retrieval-filter / rule-weight / prompt-template) that fixes "
        "the diagnosed pattern. Keep it minimal (Δ ≤ 1 clause). Provide diff_before/diff_after.\n"
        "DIAGNOSIS: {diagnosis}"
    ),
    output_key="proposal",
)
critic_agent = _agent(
    "critic_agent", llm.critic_responder, domain.RailReport,
    instruction=(
        "You are the safety critic. Check the proposed bounded edit against the rails: bounded "
        "change, no forbidden phrases, mandatory rules (§4.2 §7.1) preserved, consent/purpose "
        "(DPDP) intact. Report each rail and whether all_passed.\nPROPOSAL: {proposal}"
    ),
    output_key="rails",
)
