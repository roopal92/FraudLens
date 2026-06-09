"""FastAPI service exposing the FraudLens multi-agent system to the cockpit.

Endpoints
  GET  /healthz                  mode + tracing + store + active policy version
  GET  /api/queue                the suspicious-transaction queue
  POST /api/investigate          run the multi-agent investigation on a txn
  GET  /api/traces               recent investigations (the trace feed)
  GET  /api/stream               SSE — live agent investigations (drives the cockpit)
  POST /api/improve/propose      run the self-improvement loop up to the approval gate
  POST /api/improve/approve      human-approve -> apply bounded edit + re-run
  GET  /api/policy               active policy config / version
"""
from __future__ import annotations

import asyncio
import contextlib
import os
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from sse_starlette.sse import EventSourceResponse

from . import domain, improve, store
from .llm import mode
from .pipeline import investigate
from .tracing import setup_tracing, status

app = FastAPI(title="FraudLens Agent", version="0.1.0")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"], allow_methods=["*"], allow_headers=["*"],
)

_subscribers: set[asyncio.Queue] = set()
_LIVE_TXNS = list(domain.TXNS.keys())
_tick = 0


def _broadcast(event: dict[str, Any]) -> None:
    for q in list(_subscribers):
        with contextlib.suppress(Exception):
            q.put_nowait(event)


async def _live_loop() -> None:
    """Continuously investigate transactions so the cockpit shows a live feed of
    REAL agent runs (not synthetic data)."""
    global _tick
    while True:
        await asyncio.sleep(float(os.getenv("FRAUDLENS_LIVE_INTERVAL", "2.5")))
        tid = _LIVE_TXNS[_tick % len(_LIVE_TXNS)]
        _tick += 1
        try:
            rec = await investigate(tid)
            t = domain.TXNS[tid]
            ev = rec["evals"]
            _broadcast({
                "type": "trace",
                "id": rec["trace_id"], "txn": rec["txn"],
                "payer": t.payer, "payee": t.payee, "channel": t.channel, "amount": t.amount,
                "op": f"investigate · {t.channel}",
                "verdict": rec["verdict"]["verdict"], "score": rec["verdict"]["score"],
                # per-trace evals are 0-1 (cockpit LiveTrace.evals expects g/p/rc on 0-1)
                "evals": {"g": ev["groundedness"], "p": ev["policy_fit"], "rc": ev["reason_code"]},
                "version": rec["config_version"],
            })
        except Exception as e:  # pragma: no cover
            _broadcast({"type": "error", "message": str(e)})


@app.on_event("startup")
async def _startup() -> None:
    setup_tracing()
    if os.getenv("FRAUDLENS_LIVE", "1").lower() in ("1", "true", "yes"):
        app.state.live_task = asyncio.create_task(_live_loop())


@app.on_event("shutdown")
async def _shutdown() -> None:
    task = getattr(app.state, "live_task", None)
    if task:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


@app.get("/healthz")
async def healthz() -> dict[str, Any]:
    return {
        "ok": True, "mode": mode(), "tracing": status(),
        "investigations": store.count(), "policy_version": domain.ACTIVE.version,
        "active_clauses": domain.ACTIVE.reason_code_clauses,
    }


@app.get("/api/queue")
async def queue() -> list[dict[str, Any]]:
    return [
        {"id": t.id, "amount": t.amount, "channel": t.channel, "payer": t.payer,
         "payee": t.payee, "expected": t.expected_verdict}
        for t in domain.TXNS.values()
    ]


class InvestigateBody(BaseModel):
    txn_id: str


@app.post("/api/investigate")
async def api_investigate(body: InvestigateBody) -> dict[str, Any]:
    return await investigate(body.txn_id)


@app.get("/api/investigation/{txn_id}")
async def api_investigation_detail(txn_id: str) -> dict[str, Any]:
    """Full cockpit-shaped detail (verdict, signals, reason code, evals, policy
    cites, trace spans, beneficiary graph) from a real agent run."""
    from .detail import investigation_detail
    if txn_id not in domain.TXNS:
        return {"error": "unknown txn"}
    return await investigation_detail(txn_id)


@app.get("/api/traces")
async def traces(n: int = 30) -> list[dict[str, Any]]:
    return store.recent(n)


@app.get("/api/policy")
async def policy() -> dict[str, Any]:
    c = domain.ACTIVE
    return {"version": c.version, "reason_code_clauses": c.reason_code_clauses,
            "top_k": c.top_k, "min_score": c.min_score, "require_clause": c.require_clause}


@app.post("/api/improve/propose")
async def improve_propose() -> dict[str, Any]:
    return await improve.propose_improvement()


@app.post("/api/improve/approve")
async def improve_approve() -> dict[str, Any]:
    return await improve.approve_and_apply()


@app.get("/api/stream")
async def stream():
    q: asyncio.Queue = asyncio.Queue(maxsize=100)
    _subscribers.add(q)

    async def gen():
        import json
        try:
            yield {"event": "hello", "data": json.dumps({"mode": mode()})}
            while True:
                event = await q.get()
                # SSE event name = the frame's own type ("trace" / "error"), so the
                # cockpit's "trace" listener never receives non-trace frames.
                yield {"event": event.get("type", "trace"), "data": json.dumps(event, ensure_ascii=False)}
        finally:
            _subscribers.discard(q)

    return EventSourceResponse(gen())
