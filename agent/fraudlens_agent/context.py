"""Per-investigation working record.

The ADK agent graph passes structured data through session state (which online
Gemini reads via instruction interpolation). For the OFFLINE deterministic model
the per-agent responders read the same data from this working record, which the
deterministic signal agents populate. The server serializes investigations with
an async lock so a single CURRENT is unambiguous; online runs use session state.
"""
from __future__ import annotations

import contextvars
from dataclasses import dataclass, field
from typing import Any

from .domain import Txn

# Set per investigation; responders read it. A ContextVar keeps concurrent
# investigations isolated when they don't fan out across tasks; the server also
# guards with a lock for the parallel signal stage.
_CURRENT: contextvars.ContextVar["Working | None"] = contextvars.ContextVar("fraudlens_working", default=None)


@dataclass
class Working:
    txn: Txn
    signals: list[dict[str, Any]] = field(default_factory=list)
    retrieved_clauses: list[str] = field(default_factory=list)
    similar_cases: list[dict[str, Any]] = field(default_factory=list)
    verdict: dict[str, Any] | None = None
    reason_code: dict[str, Any] | None = None
    evals: dict[str, float] | None = None
    # self-improvement
    failing: list[dict[str, Any]] = field(default_factory=list)
    diagnosis: dict[str, Any] | None = None
    proposal: dict[str, Any] | None = None
    rails: list[dict[str, Any]] = field(default_factory=list)

    def signal_weight(self, *classes: str) -> float:
        return round(sum(s["weight"] for s in self.signals if s["cls"] in classes), 2)


def set_current(w: "Working") -> None:
    _CURRENT.set(w)


def current() -> "Working":
    w = _CURRENT.get()
    if w is None:
        raise RuntimeError("no active FraudLens investigation context")
    return w
