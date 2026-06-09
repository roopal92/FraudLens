"""Verify the investigation pipeline runs and the §9 weakness is REAL:
baseline config -> weak reason-code eval; proposed config (+§9) -> improved."""
import asyncio

from fraudlens_agent import domain
from fraudlens_agent.pipeline import investigate
from fraudlens_agent.tracing import setup_tracing
from fraudlens_agent.llm import mode


async def main():
    setup_tracing()
    print("MODE:", mode())

    base = await investigate("TXN-9F3A21", cfg=domain.baseline_config(), record=False)
    print("\n[BASELINE v2.4.0]  verdict=", base["verdict"]["verdict"],
          "score=", base["verdict"]["score"], "evals=", base["evals"])
    print("  reason(en):", base["reason_code"]["en"][:90], "…")
    print("  cited:", base["reason_code"]["cited_clauses"])

    prop = await investigate("TXN-9F3A21", cfg=domain.proposed_config(domain.ACTIVE), record=False)
    print("\n[PROPOSED v2.4.1 +§9]  evals=", prop["evals"])
    print("  reason(en):", prop["reason_code"]["en"][:90], "…")
    print("  cited:", prop["reason_code"]["cited_clauses"])

    allow = await investigate("TXN-9F39F4", cfg=domain.baseline_config(), record=False)
    print("\n[ALLOW case TXN-9F39F4]  verdict=", allow["verdict"]["verdict"])

    rc_base = base["evals"]["reason_code"]
    rc_prop = prop["evals"]["reason_code"]
    print(f"\nMEASURED reason-code delta: {rc_base:.2f} -> {rc_prop:.2f} (+{round((rc_prop-rc_base)*100)} pts)")
    assert base["verdict"]["verdict"] == "block", "expected BLOCK"
    assert allow["verdict"]["verdict"] == "allow", "expected ALLOW"
    assert rc_base < 0.85, "baseline reason-code should be weak (no §9)"
    assert rc_prop >= 0.85, "proposed reason-code should improve (§9 added)"
    assert rc_prop > rc_base, "delta must be positive"
    print("\n=== PIPELINE OK: multi-agent investigation runs; §9 weakness is real and measurable ===")


if __name__ == "__main__":
    asyncio.run(main())
