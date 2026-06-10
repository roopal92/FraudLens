"""`fraudlens` CLI — demo and operate the self-improving multi-agent system.

Commands:
  demo            full story: investigate → diagnose → propose → experiment →
                  (simulated) approval → re-run. Approval is explicitly noted
                  as simulated.
  investigate ID  one transaction, JSON record on stdout
  improve         run the loop UP TO the approval gate; --approve applies it
  serve           run the HTTP/SSE service
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging

from . import evals
from .config import load_settings
from .runtime import Runtime, build_runtime


def _hr(title: str) -> None:
    print("\n" + "─" * 64 + f"\n  {title}\n" + "─" * 64)


async def _demo(rt: Runtime) -> None:
    print(f"FraudLens · multi-agent investigation · mode={rt.settings.mode} "
          f"· tracing={rt.tracing.status()}")

    _hr("1. Investigate the suspicious-transaction queue (real ADK agents)")
    target = evals.EVAL_TARGETS["reason_code"]
    for tid in rt.registry.seed_ids():
        rec = await rt.pipeline.investigate(tid)
        e = rec["evals"]
        print(f"  {tid}  {rec['verdict']['verdict']:6s} score={rec['verdict']['score']:>3}  "
              f"G={e['groundedness']:.2f} P={e['policy_fit']:.2f} RC={e['reason_code']:.2f}"
              + ("   ← reason-code below target" if e["reason_code"] < target else ""))

    failing = rt.store.failing(target)
    _hr(f"2. Continuous evals flag {len(failing)} weak verdicts → agent reads its OWN traces")
    proposal = await rt.improver.propose_improvement()
    if not proposal.get("awaiting_approval"):
        print(f"  {proposal.get('message', 'healthy — nothing to improve')}")
        return
    print(f"  source    : failing traces read from {proposal['source']}")
    print(f"  diagnosis : {proposal['diagnosis']['pattern']}")
    print(f"  proposal  : {proposal['proposal']['intervention_type']} — "
          f"{proposal['proposal']['rationale']}")
    print(f"  changes   : {proposal['proposal']['config_changes']}")
    print(f"  rails     : all_passed={proposal['rails']['all_passed']}")
    exp = proposal["experiment"]
    print(f"  experiment {exp['id']} ({exp['cases']} cases, source={exp['source']}, "
          f"baseline vs proposed):")
    for m in exp["metrics"]:
        print(f"    {m['key']:12s} {m['base']:.2f} → {m['prop']:.2f}  "
              f"({round(m['delta'] * 100):+d} pts, target {m['target']})")

    _hr("3. Approval gate")
    before = rt.policy.current
    print("  NOTE: this demo SIMULATES the human approval — in the cockpit/API a human")
    print(f"  must POST /api/improve/approve with proposal_id={proposal['id']}.")
    print(f"  before: {before.version}  clauses={list(before.reason_code_clauses)}")
    applied = await rt.improver.approve_and_apply(proposal["id"])
    after = rt.policy.current
    rc_before = exp["metrics"][-1]["base"]
    print(f"  after : {after.version}  clauses={list(after.reason_code_clauses)}")
    print(f"  re-run reason-code → {applied['reason_code_after']:.2f}  (was {rc_before:.2f})")
    print("\n  ✓ The agent learned from its own traces and fixed itself — measured, audited,"
          " approval simulated above.")


async def _improve(rt: Runtime, approve: bool) -> dict:
    proposal = await rt.improver.propose_improvement()
    out: dict = {"proposal": proposal}
    if approve and proposal.get("awaiting_approval"):
        out["applied"] = await rt.improver.approve_and_apply(proposal["id"])
    elif not approve and proposal.get("awaiting_approval"):
        out["note"] = ("proposal is pending; re-run with --approve (or POST /api/improve/approve) "
                       "to apply it")
    return out


def main() -> None:
    parser = argparse.ArgumentParser(prog="fraudlens",
                                     description="FraudLens self-improving multi-agent system")
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("demo", help="run the full self-improvement story (approval simulated)")
    p_inv = sub.add_parser("investigate", help="investigate one transaction")
    p_inv.add_argument("txn")
    p_imp = sub.add_parser("improve", help="run the self-improvement loop up to the approval gate")
    p_imp.add_argument("--approve", action="store_true",
                       help="apply the proposal after the gate (explicit human action)")
    p_srv = sub.add_parser("serve", help="run the HTTP/SSE service")
    p_srv.add_argument("--port", type=int, default=8088)
    p_srv.add_argument("--host", default="0.0.0.0")
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s · %(message)s")
    logging.getLogger("fraudlens").setLevel(logging.WARNING)  # CLI output stays readable

    if args.cmd == "serve":
        import uvicorn
        uvicorn.run("fraudlens_agent.server:create_app", factory=True,
                    host=args.host, port=args.port)
        return

    rt = build_runtime(load_settings())
    try:
        if args.cmd == "investigate":
            print(json.dumps(asyncio.run(rt.pipeline.investigate(args.txn)),
                             indent=2, ensure_ascii=False))
        elif args.cmd == "improve":
            print(json.dumps(asyncio.run(_improve(rt, args.approve)), indent=2, ensure_ascii=False))
        else:
            asyncio.run(_demo(rt))
    finally:
        rt.tracing.shutdown()  # flush spans on CLI exit


if __name__ == "__main__":
    main()
