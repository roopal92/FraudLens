"""`fraudlens` CLI — demo the self-improving multi-agent system end to end."""
from __future__ import annotations

import argparse
import asyncio
import json


def _hr(title: str) -> None:
    print("\n" + "─" * 64 + f"\n  {title}\n" + "─" * 64)


async def _demo() -> None:
    from . import domain, store
    from .improve import approve_and_apply, propose_improvement
    from .llm import mode
    from .pipeline import investigate
    from .tracing import status

    print(f"FraudLens · multi-agent investigation · model={mode()} · tracing={status()}")

    _hr("1. Investigate the suspicious-transaction queue (real ADK agents)")
    for tid in domain.TXNS:
        r = await investigate(tid)
        e = r["evals"]
        print(f"  {tid}  {r['verdict']['verdict']:6s} score={r['verdict']['score']:>3}  "
              f"G={e['groundedness']:.2f} P={e['policy_fit']:.2f} RC={e['reason_code']:.2f}"
              + ("   ← reason-code below target" if e["reason_code"] < 0.85 else ""))

    failing = store.failing(0.85)
    _hr(f"2. Continuous evals flag {len(failing)} weak verdicts → agent reads its OWN traces")
    imp = await propose_improvement()
    print(f"  diagnosis : {imp['diagnosis']['pattern']}")
    print(f"  proposal  : {imp['proposal']['intervention_type']} — {imp['proposal']['rationale']}")
    print(f"  rails     : all_passed={imp['rails']['all_passed']}")
    print(f"  experiment {imp['experiment']['id']} ({imp['experiment']['cases']} cases, baseline vs proposed):")
    for m in imp["experiment"]["metrics"]:
        print(f"    {m['key']:12s} {m['base']:.2f} → {m['prop']:.2f}  (+{round(m['delta']*100)} pts, target {m['target']})")

    _hr("3. Human approves the bounded edit → version bump → re-run failing cases")
    print(f"  before: {domain.ACTIVE.version}  clauses={domain.ACTIVE.reason_code_clauses}")
    applied = await approve_and_apply()
    print(f"  after : {domain.ACTIVE.version}  clauses={domain.ACTIVE.reason_code_clauses}")
    print(f"  re-run reason-code → {applied['reason_code_after']}  (was 0.72)")
    print("\n  ✓ The agent learned from its own traces and fixed itself — human-approved, fully audited.")


def main() -> None:
    p = argparse.ArgumentParser(prog="fraudlens", description="FraudLens self-improving multi-agent system")
    sub = p.add_subparsers(dest="cmd")
    sub.add_parser("demo", help="run the full self-improvement story")
    iv = sub.add_parser("investigate", help="investigate one transaction")
    iv.add_argument("txn")
    sub.add_parser("improve", help="run the self-improvement loop")
    sv = sub.add_parser("serve", help="run the HTTP/SSE service")
    sv.add_argument("--port", type=int, default=8088)
    sv.add_argument("--host", default="0.0.0.0")
    args = p.parse_args()

    if args.cmd == "serve":
        import uvicorn
        uvicorn.run("fraudlens_agent.server:app", host=args.host, port=args.port)
        return

    from .tracing import setup_tracing
    setup_tracing()

    if args.cmd == "investigate":
        from .pipeline import investigate
        print(json.dumps(asyncio.run(investigate(args.txn)), indent=2, ensure_ascii=False))
    elif args.cmd == "improve":
        from .improve import approve_and_apply, propose_improvement

        async def _run():
            imp = await propose_improvement()
            applied = await approve_and_apply()
            return {"proposal": imp, "applied": applied}
        print(json.dumps(asyncio.run(_run()), indent=2, ensure_ascii=False))
    else:
        asyncio.run(_demo())


if __name__ == "__main__":
    main()
