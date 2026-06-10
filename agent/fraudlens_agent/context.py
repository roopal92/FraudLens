"""Per-investigation working record.

The ADK agent graph passes structured data through session state (online Gemini
reads it via instruction interpolation). The offline deterministic responders
read the same data from this Working record, which is populated by:

- the deterministic signal stage (signals, retrieved clauses, similar cases), and
- ADK ``after_agent_callback`` hooks that copy each agent's parsed output from
  session state into the Working record — for BOTH model paths. This is what
  makes mixed-mode (Gemini verdict + deterministic judge fallback) safe.

A ContextVar isolates concurrent investigations: each runs in its own asyncio
task, and child tasks (e.g. the parallel judge panel) inherit the context.
"""
from __future__ import annotations

import contextvars
from dataclasses import dataclass, field
from typing import Any

from .domain import PolicyConfig, Txn

_CURRENT: contextvars.ContextVar[Working | None] = contextvars.ContextVar(
    "fraudlens_working", default=None
)


@dataclass
class Working:
    txn: Txn
    signals: list[dict[str, Any]] = field(default_factory=list)
    retrieved_clauses: list[str] = field(default_factory=list)
    similar_cases: list[dict[str, Any]] = field(default_factory=list)
    graph_path: str = ""
    require_clause: str | None = None
    verdict: dict[str, Any] | None = None
    reason_code: dict[str, Any] | None = None
    degraded: bool = False  # any agent in this run used the deterministic fallback
    # self-improvement context
    policy: PolicyConfig | None = None
    failing_summary: dict[str, Any] | None = None
    failing_txns: list[Txn] = field(default_factory=list)
    diagnosis: dict[str, Any] | None = None
    proposal: dict[str, Any] | None = None

    def signal_weight(self, *classes: str) -> float:
        return round(sum(s["weight"] for s in self.signals if s["cls"] in classes), 2)


def set_current(w: Working) -> None:
    _CURRENT.set(w)


def current() -> Working:
    w = _CURRENT.get()
    if w is None:
        raise RuntimeError("no active FraudLens investigation context")
    return w


def maybe_current() -> Working | None:
    return _CURRENT.get()
