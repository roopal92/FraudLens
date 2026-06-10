"""Runtime wiring: builds the object graph (settings → tracing → stores →
pipeline → improver) used by both the FastAPI lifespan and the CLI. No
module-level mutable state — everything hangs off the Runtime instance.
"""
from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field

from . import domain
from .config import Settings, load_settings
from .improve import Improver
from .llm import FallbackTracker
from .pipeline import Pipeline
from .store import DecisionStore, InvestigationStore, QueryLog
from .tracing import Tracing

logger = logging.getLogger("fraudlens.runtime")


@dataclass
class Runtime:
    settings: Settings
    tracing: Tracing
    tracker: FallbackTracker
    registry: domain.TxnRegistry
    policy: domain.PolicyStore
    store: InvestigationStore
    decisions: DecisionStore
    query_log: QueryLog
    pipeline: Pipeline
    improver: Improver
    last_poll: float = field(default_factory=time.monotonic)

    def mark_poll(self) -> None:
        self.last_poll = time.monotonic()


def build_runtime(settings: Settings | None = None) -> Runtime:
    settings = settings or load_settings()
    tracing = Tracing(settings)
    tracker = FallbackTracker()
    registry = domain.TxnRegistry(domain.build_account_graph(), capacity=settings.txn_capacity)
    policy = domain.PolicyStore()
    store = InvestigationStore(capacity=settings.store_capacity)
    decisions = DecisionStore(capacity=settings.store_capacity)
    query_log = QueryLog()
    pipeline = Pipeline(settings, policy, registry, store, tracker, tracing)
    improver = Improver(settings, pipeline, policy, registry, store, query_log, tracker, tracing)
    logger.info("runtime ready · mode=%s · phoenix=%s", settings.mode,
                bool(settings.phoenix_endpoint))
    return Runtime(settings=settings, tracing=tracing, tracker=tracker, registry=registry,
                   policy=policy, store=store, decisions=decisions, query_log=query_log,
                   pipeline=pipeline, improver=improver)
