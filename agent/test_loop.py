"""Verify the self-improvement loop (the USP) end-to-end: the agent reads its own
failing traces, diagnoses, proposes a bounded edit, experiments (measured delta),
and after human approval re-runs the failing cases with the eval number improved."""
import asyncio

from fraudlens_agent import domain, store
from fraudlens_agent.pipeline import investigate
from fraudlens_agent.improve import propose_improvement, approve_and_apply
from fraudlens_agent.tracing import setup_tracing, status
from fraudlens_agent.llm import mode


async def main():
    setup_tracing()
    print("MODE:", mode(), "| TRACING:", status())

    # 1. run investigations -> some fail (reason-code weak under baseline v2.4.0)
    for tid in ["TXN-9F3A21", "TXN-9F39E1", "TXN-9F39F4"]:
        await investigate(tid)
    failing = store.failing(0.85)
    print(f"\nStore: {store.count()} investigations · {len(failing)} failing reason-code")
    assert len(failing) >= 2, "expected failing traces under baseline"

    # 2-5. the loop reads its own failing traces and proposes a bounded fix
    imp = await propose_improvement()
    print("\n--- SELF-IMPROVEMENT PROPOSAL", imp["id"], "---")
    print("  diagnosis:", imp["diagnosis"]["pattern"][:80], "…")
    print("  failure_mode:", imp["diagnosis"]["failure_mode"], "| affected:", imp["affected"])
    print("  proposal:", imp["proposal"]["intervention_type"], "→", imp["proposal"]["diff_after"])
    print("  rails:", [(r["name"], r["passed"]) for r in imp["rails"]["rails"]], "all_passed=", imp["rails"]["all_passed"])
    print("  EXPERIMENT", imp["experiment"]["id"], f"({imp['experiment']['cases']} cases):")
    for m in imp["experiment"]["metrics"]:
        print(f"    {m['key']:12s} {m['base']:.2f} -> {m['prop']:.2f}  (+{round(m['delta']*100)} pts, target {m['target']})")

    assert imp["rails"]["all_passed"], "safety rails must pass"
    rc = next(m for m in imp["experiment"]["metrics"] if m["key"] == "reason_code")
    assert rc["delta"] > 0, "experiment must show a real reason-code improvement"

    # 6-9. human approves -> apply bounded edit + re-run
    print(f"\n[ACTIVE before approval: {domain.ACTIVE.version}, clauses {domain.ACTIVE.reason_code_clauses}]")
    applied = await approve_and_apply()
    print(f"[ACTIVE after approval:  {domain.ACTIVE.version}, clauses {domain.ACTIVE.reason_code_clauses}]")
    print("  re-run reason-code:", applied["rerun"], "→ avg", applied["reason_code_after"])

    assert domain.ACTIVE.version == "v2.4.1", "version should bump on approval"
    assert applied["reason_code_after"] >= 0.85, "re-run reason-code should clear target"
    print("\n=== SELF-IMPROVEMENT LOOP OK: learned from its own traces, fixed itself, eval improved (human-approved) ===")


if __name__ == "__main__":
    asyncio.run(main())
