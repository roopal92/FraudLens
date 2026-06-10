"""The FraudLens multi-agent graph (ADK 2.2) — built per Pipeline, never global.

Reasoning  : SequentialAgent[ VerdictAgent -> ReasonCodeAgent ]
Evaluation : ParallelAgent[ GroundednessJudge | PolicyFitJudge | ReasonCodeJudge ]
Improve    : DiagnosticianAgent -> ProposerAgent -> SafetyCriticAgent  (see improve.py)

Judge instructions describe the SAME rubric components as evals.py in prose.
There is deliberately no clause-specific scoring mandate in any instruction:
the §9 mechanism lives only in the data/config (retrieval), never in the
evaluators.

Each reasoning agent carries an ``after_agent_callback`` that copies its parsed
output from session state into the per-investigation Working record. This works
for BOTH model paths, so a deterministic judge fallback never sees a missing
verdict when Gemini produced it (the online+quota mixed-mode crash).
"""
from __future__ import annotations

import logging

from google.adk.agents import LlmAgent, ParallelAgent, SequentialAgent

from . import domain, llm
from .config import Settings
from .context import maybe_current

logger = logging.getLogger("fraudlens.agents")


def _sync_output_to_working(key: str):
    """after_agent_callback: copy the agent's parsed output (session state) into
    the current Working record — regardless of which model produced it."""

    def callback(callback_context) -> None:
        value = None
        try:
            value = callback_context.state.get(key)
        except Exception:  # pragma: no cover - defensive against ADK internals
            logger.debug("could not read %r from callback state", key, exc_info=True)
        if isinstance(value, dict):
            w = maybe_current()
            if w is not None:
                setattr(w, key, value)
        return None

    return callback


def _agent(settings: Settings, tracker: llm.FallbackTracker, name: str, responder, schema,
           instruction: str, output_key: str, sync_to_working: bool = False) -> LlmAgent:
    return LlmAgent(
        name=name,
        model=llm.model_for(settings, tracker, name, responder),
        instruction=instruction,
        output_schema=schema,
        output_key=output_key,
        after_agent_callback=_sync_output_to_working(output_key) if sync_to_working else None,
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
    )


def build_investigation_root(settings: Settings, tracker: llm.FallbackTracker) -> SequentialAgent:
    """reasoning(SequentialAgent) -> judge panel(ParallelAgent), as one runnable root."""
    verdict_agent = _agent(
        settings, tracker, "verdict_agent", llm.verdict_responder, domain.Verdict,
        instruction=(
            "You are FraudLens' verdict agent. Given the investigation signals, decide a "
            "verdict (allow/stepup/hold/block), a 0-100 risk score, a confidence 0-1, the "
            "contributing signals (verbatim signal labels only), and a one-paragraph summary "
            "that references the concrete evidence.\n"
            "SIGNALS: {signals_json}\nGRAPH PATH: {graph_path}\nSIMILAR CASES: {similar_json}"
        ),
        output_key="verdict",
        sync_to_working=True,
    )
    reasoncode_agent = _agent(
        settings, tracker, "reasoncode_agent", llm.reasoncode_responder, domain.ReasonCode,
        instruction=(
            "You are FraudLens' customer reason-code agent. Write a clear customer-facing "
            "reason code in English (en) and Hindi (hi) explaining the verdict, grounded ONLY "
            "in the retrieved policy clauses, and list the cited_clauses. Follow whatever the "
            "retrieved clauses mandate about customer communications.\n"
            "VERDICT: {verdict}\nRETRIEVED POLICY CLAUSES: {clauses_json}"
        ),
        output_key="reason_code",
        sync_to_working=True,
    )
    reasoning = SequentialAgent(
        name="investigation_reasoning",
        description="Synthesise signals into a verdict, then a grounded bilingual reason code.",
        sub_agents=[verdict_agent, reasoncode_agent],
    )

    groundedness_judge = _agent(
        settings, tracker, "groundedness_judge", llm.judge_responder("groundedness"), domain.JudgeScore,
        instruction=(
            "Judge how well the verdict is grounded in the extracted signals. Score 0.0-1.0 with a "
            "one-line rationale, weighing: (1) every item in `contributing` is an actual signal label; "
            "(2) the summary references concrete evidence (payee, graph path, classifier output); "
            "(3) the stated confidence is consistent with the aggregate weight of flagged signals.\n"
            "VERDICT: {verdict}\nSIGNALS: {signals_json}"
        ),
        output_key="eval_groundedness",
    )
    policyfit_judge = _agent(
        settings, tracker, "policyfit_judge", llm.judge_responder("policy_fit"), domain.JudgeScore,
        instruction=(
            "Judge whether the verdict is consistent with what the retrieved policy clauses prescribe "
            "for this transaction's features (e.g. a clause mandating a block for SIM-swap + new-device "
            "transfers is violated by an allow). Score 0.0-1.0 with a one-line rationale.\n"
            "VERDICT: {verdict}\nRETRIEVED POLICY CLAUSES: {clauses_json}"
        ),
        output_key="eval_policy_fit",
    )
    reasoncode_judge = _agent(
        settings, tracker, "reasoncode_judge", llm.judge_responder("reason_code"), domain.JudgeScore,
        instruction=(
            "Judge the customer reason-code quality. Score 0.0-1.0 with a one-line rationale, weighing: "
            "citation coverage of the retrieved clauses; specificity (names the payee and the concrete "
            "risk pattern — generic 'security check' boilerplate scores poorly); actionability (tells "
            "the customer what to do next); bilingual parity (en and hi); sane length.\n"
            "REASON CODE: {reason_code}\nRETRIEVED POLICY CLAUSES: {clauses_json}"
        ),
        output_key="eval_reason_code",
    )
    eval_panel = ParallelAgent(
        name="eval_panel",
        description="LLM-as-judge panel: groundedness, policy-fit, reason-code quality.",
        sub_agents=[groundedness_judge, policyfit_judge, reasoncode_judge],
    )

    return SequentialAgent(
        name="fraudlens_investigation",
        description="Investigate a suspicious transaction and self-evaluate the verdict.",
        sub_agents=[reasoning, eval_panel],
    )


def build_improve_agents(
    settings: Settings, tracker: llm.FallbackTracker
) -> tuple[LlmAgent, LlmAgent, LlmAgent]:
    """Diagnostician, Proposer, Safety-critic (run individually by improve.py)."""
    diagnostician = _agent(
        settings, tracker, "diagnostician_agent", llm.diagnostician_responder, domain.Diagnosis,
        instruction=(
            "You read a SUMMARY of the agent's own failing traces (low evals) and name the single "
            "common failure pattern, the affected_count, and the failure_mode (weak_grounding | "
            "policy_mismatch | poor_reason_code). Use the summary's eval averages, verdict mix and "
            "uncited-clause statistics; cite the clause id if one is commonly missing.\n"
            "FAILING-TRACE SUMMARY: {failing_summary_json}"
        ),
        output_key="diagnosis",
    )
    proposer = _agent(
        settings, tracker, "proposer_agent", llm.proposer_responder, domain.Proposal,
        instruction=(
            "Propose ONE bounded edit (retrieval-filter / rule-weight / prompt-template) fixing the "
            "diagnosed pattern. Keep it minimal: at most one added clause, top_k delta within ±1, "
            "min_score delta within ±0.10. Output machine-applicable config_changes "
            "{add_clauses, top_k_delta, min_score_delta, require_clause} plus diff_before/diff_after "
            "computed from the CURRENT policy.\n"
            "DIAGNOSIS: {diagnosis}\nCURRENT POLICY: {policy_json}\n"
            "FAILING-TRACE SUMMARY: {failing_summary_json}"
        ),
        output_key="proposal",
    )
    critic = _agent(
        settings, tracker, "critic_agent", llm.critic_responder, domain.RailReport,
        instruction=(
            "You are the safety critic. Validate the ACTUAL proposal content against the rails: "
            "bounded change (≤1 clause, |Δtop_k| ≤ 1, |Δmin_score| ≤ 0.10), known clauses only, "
            "mandatory rules (§4.2 §7.1) preserved, no forbidden phrases. Report each rail with "
            "passed + detail and whether all_passed.\nPROPOSAL: {proposal}"
        ),
        output_key="rails",
    )
    return diagnostician, proposer, critic
