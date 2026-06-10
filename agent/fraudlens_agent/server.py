"""FastAPI service exposing the FraudLens multi-agent system to the cockpit.

Implements the shared API contract exactly (see /tmp contract or README):
queue/investigate/investigation-detail/traces, policy + history, the improve
propose/approve flow (404/409/422 semantics, never 200-with-error), persisted
analyst decisions, the Phoenix self-query log and the SSE stream.

Everything is built in the lifespan context and hangs off ``app.state.rt`` —
no module-level mutable globals. Run with::

    uvicorn fraudlens_agent.server:create_app --factory
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import Depends, FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sse_starlette.sse import EventSourceResponse

from . import domain
from .config import Settings, load_settings
from .detail import investigation_detail
from .runtime import Runtime, build_runtime

logger = logging.getLogger("fraudlens.server")


# ---------------------------------------------------------------------------
# Request bodies (module level so FastAPI can resolve the annotations)
# ---------------------------------------------------------------------------
class InvestigateBody(BaseModel):
    txn_id: str


class ApproveBody(BaseModel):
    proposal_id: str


class DecisionBody(BaseModel):
    txn_id: str
    action: Literal["approve", "block", "stepup", "escalate"]
    note: str | None = None


# ---------------------------------------------------------------------------
# SSE broadcasting (bounded per-subscriber queues; overflow drops oldest)
# ---------------------------------------------------------------------------
class Broadcaster:
    def __init__(self, queue_size: int = 64):
        self._queue_size = queue_size
        self._subscribers: set[asyncio.Queue] = set()
        self.dropped = 0  # frames dropped due to slow subscribers (visible in /healthz "sse")

    @property
    def subscribers(self) -> int:
        return len(self._subscribers)

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self._queue_size)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    def publish(self, event: dict[str, Any]) -> None:
        for q in list(self._subscribers):
            if q.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    q.get_nowait()  # drop the oldest frame
                    self.dropped += 1
            with contextlib.suppress(asyncio.QueueFull):
                q.put_nowait(event)


def _trace_event(rt: Runtime, rec: dict[str, Any], t: domain.Txn) -> dict[str, Any]:
    ev = rec["evals"]
    spans = len(rt.tracing.collector.spans_for(rec.get("otel_trace_id", ""))) or None
    return {
        "type": "trace",
        "id": rec["trace_id"], "txn": rec["txn"],
        "payer": t.payer, "payee": t.payee, "channel": t.channel, "amount": t.amount,
        "op": f"investigate · {t.channel}",
        "verdict": rec["verdict"]["verdict"], "score": rec["verdict"]["score"],
        "evals": {"g": ev["groundedness"], "p": ev["policy_fit"], "rc": ev["reason_code"]},
        "version": rec["config_version"],
        "degraded": rec.get("degraded", False),
        "latencyMs": rec.get("latency_ms"),   # measured, or null
        "spans": spans,                       # counted from real spans, or null
    }


async def _live_loop(rt: Runtime, broadcaster: Broadcaster) -> None:
    """Investigate a mix of seeded and generated transactions so the cockpit has a
    live feed of REAL runs. Suspends when nobody is consuming (no SSE subscribers
    and no recent /api/traces poll) so it never burns model quota for no one."""
    seeds = rt.registry.seed_ids()
    tick = 0
    seed_idx = 0
    while True:
        await asyncio.sleep(rt.settings.live_interval)
        idle = (time.monotonic() - rt.last_poll) > rt.settings.live_idle_suspend_s
        if broadcaster.subscribers == 0 and idle:
            continue
        if tick % 3 == 2:  # every third run: a freshly generated transaction
            txn_id = rt.registry.generate().id
        else:
            txn_id = seeds[seed_idx % len(seeds)]
            seed_idx += 1
        tick += 1
        try:
            rec = await rt.pipeline.investigate(txn_id)
            broadcaster.publish(_trace_event(rt, rec, rt.registry.get(txn_id)))
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.exception("live-loop investigation failed for %s", txn_id)
            broadcaster.publish({"type": "error", "message": str(e)})


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------
def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        rt = build_runtime(settings)
        broadcaster = Broadcaster()
        app.state.rt = rt
        app.state.broadcaster = broadcaster
        live_task: asyncio.Task | None = None
        if settings.live_enabled:
            live_task = asyncio.create_task(_live_loop(rt, broadcaster))
        try:
            yield
        finally:
            if live_task is not None:
                live_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await live_task
            rt.tracing.shutdown()  # flush + shutdown the provider

    app = FastAPI(title="FraudLens Agent", version="1.0.0", lifespan=lifespan)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.cors_origins),
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def rt(request: Request) -> Runtime:
        return request.app.state.rt

    def broadcaster(request: Request) -> Broadcaster:
        return request.app.state.broadcaster

    RT = Depends(rt)
    BC = Depends(broadcaster)

    # -- error mapping (404 unknown resource, 409 invalid state) ----------
    @app.exception_handler(domain.UnknownTransactionError)
    async def _unknown_txn(_req: Request, exc: domain.UnknownTransactionError):
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    @app.exception_handler(domain.NoPendingProposalError)
    @app.exception_handler(domain.ProposalMismatchError)
    @app.exception_handler(domain.RailsFailedError)
    @app.exception_handler(domain.StaleProposalError)
    async def _conflict(_req: Request, exc: domain.FraudLensError):
        return JSONResponse(status_code=409, content={"detail": str(exc)})

    # -- health ------------------------------------------------------------
    @app.get("/healthz")
    async def healthz(rt: Runtime = RT, bc: Broadcaster = BC) -> dict[str, Any]:
        return {
            "ok": True,
            "mode": rt.settings.mode,
            "degraded": rt.tracker.degraded(window_s=300.0),
            "fallback_count": rt.tracker.count,
            "tracing": rt.tracing.status(),
            "sse": {"subscribers": bc.subscribers, "dropped": bc.dropped},
            "investigations": rt.store.count(),
            "policy_version": rt.policy.current.version,
        }

    # -- queue & investigation ----------------------------------------------
    @app.get("/api/queue")
    async def queue(rt: Runtime = RT) -> list[dict[str, Any]]:
        return [t.queue_dict() for t in rt.registry.queue()]  # never leaks expected_verdict

    @app.post("/api/investigate")
    async def api_investigate(body: InvestigateBody, rt: Runtime = RT,
                              bc: Broadcaster = BC) -> dict[str, Any]:
        rec = await rt.pipeline.investigate(body.txn_id)
        bc.publish(_trace_event(rt, rec, rt.registry.get(body.txn_id)))
        return rec

    @app.get("/api/investigation/{txn_id}")
    async def api_investigation_detail(txn_id: str, fresh: int = 0, rt: Runtime = RT) -> dict[str, Any]:
        return await investigation_detail(txn_id, rt.pipeline, rt.store, rt.tracing,
                                          fresh=bool(fresh))

    @app.get("/api/traces")
    async def traces(n: int = 30, rt: Runtime = RT) -> list[dict[str, Any]]:
        rt.mark_poll()  # polling counts as live-loop consumption
        n = max(1, min(n, rt.settings.traces_page_cap))
        return rt.store.recent(n)

    # -- policy --------------------------------------------------------------
    @app.get("/api/policy")
    async def policy(rt: Runtime = RT) -> dict[str, Any]:
        return rt.policy.current.as_dict()

    @app.get("/api/policy/history")
    async def policy_history(rt: Runtime = RT) -> list[dict[str, Any]]:
        return rt.policy.history()

    # -- self-improvement -------------------------------------------------
    @app.post("/api/improve/propose")
    async def improve_propose(rt: Runtime = RT, bc: Broadcaster = BC) -> dict[str, Any]:
        proposal = await rt.improver.propose_improvement()
        if proposal.get("awaiting_approval"):
            bc.publish({"type": "improvement", "id": proposal["id"], "status": "proposed",
                        "version": proposal["to_version"]})
        return proposal

    @app.post("/api/improve/approve")
    async def improve_approve(body: ApproveBody, rt: Runtime = RT,
                              bc: Broadcaster = BC) -> dict[str, Any]:
        result = await rt.improver.approve_and_apply(body.proposal_id)
        bc.publish({"type": "improvement", "id": result["proposal_id"], "status": "applied",
                    "version": result["applied_version"]})
        return result

    @app.get("/api/improve/history")
    async def improve_history(rt: Runtime = RT) -> list[dict[str, Any]]:
        return rt.policy.improve_history()

    # -- analyst decisions (persisted) -----------------------------------------
    @app.post("/api/decisions")
    async def post_decision(body: DecisionBody, rt: Runtime = RT) -> dict[str, Any]:
        rt.registry.get(body.txn_id)  # 404 on unknown txn
        return rt.decisions.add(body.txn_id, body.action, body.note, rt.policy.current.version)

    @app.get("/api/decisions")
    async def get_decisions(n: int = 50, rt: Runtime = RT) -> list[dict[str, Any]]:
        return rt.decisions.recent(max(1, min(n, 200)))

    # -- Phoenix self-query log ------------------------------------------------
    @app.get("/api/phoenix/queries")
    async def phoenix_queries(n: int = 20, rt: Runtime = RT) -> list[dict[str, Any]]:
        return rt.query_log.recent(max(1, min(n, 100)))

    # -- SSE -----------------------------------------------------------------
    @app.get("/api/stream")
    async def stream(request: Request, rt: Runtime = RT, bc: Broadcaster = BC):
        q = bc.subscribe()

        async def gen():
            try:
                yield {"event": "hello", "data": json.dumps({"mode": rt.settings.mode})}
                while True:
                    event = await q.get()
                    yield {"event": event.get("type", "trace"),
                           "data": json.dumps(event, ensure_ascii=False)}
            finally:
                bc.unsubscribe(q)

        return EventSourceResponse(gen())

    return app
