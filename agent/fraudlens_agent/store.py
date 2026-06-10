"""Bounded in-process stores: investigations, analyst decisions and the Phoenix
self-query log. All thread-safe, all capacity-capped, all instance-scoped (no
module-level mutable state).
"""
from __future__ import annotations

import threading
import uuid
from collections import deque
from typing import Any

from .domain import now_iso


class InvestigationStore:
    """Bounded record of investigations + their evals (newest first)."""

    def __init__(self, capacity: int = 500):
        self._lock = threading.Lock()
        self._records: deque[dict[str, Any]] = deque(maxlen=capacity)

    def add(self, rec: dict[str, Any]) -> None:
        with self._lock:
            self._records.appendleft(rec)

    def recent(self, n: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._records)[:n]

    def latest_for(self, txn_id: str) -> dict[str, Any] | None:
        with self._lock:
            for rec in self._records:
                if rec.get("txn") == txn_id:
                    return rec
        return None

    def failing(self, reason_code_target: float = 0.85) -> list[dict[str, Any]]:
        with self._lock:
            return [r for r in self._records
                    if r.get("evals", {}).get("reason_code", 1.0) < reason_code_target]

    def count(self) -> int:
        with self._lock:
            return len(self._records)


class DecisionStore:
    """Bounded record of analyst decisions (newest first)."""

    def __init__(self, capacity: int = 500):
        self._lock = threading.Lock()
        self._records: deque[dict[str, Any]] = deque(maxlen=capacity)

    def add(self, txn_id: str, action: str, note: str | None, policy_version: str) -> dict[str, Any]:
        rec = {
            "id": "DEC-" + uuid.uuid4().hex[:4].upper(),
            "txn_id": txn_id,
            "action": action,
            "note": note,
            "at": now_iso(),
            "policy_version": policy_version,
        }
        with self._lock:
            self._records.appendleft(rec)
        return rec

    def recent(self, n: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._records)[:n]


class QueryLog:
    """Bounded log of every Phoenix read the backend performs (and its store
    fallbacks) — exposed at GET /api/phoenix/queries."""

    def __init__(self, capacity: int = 100):
        self._lock = threading.Lock()
        self._entries: deque[dict[str, Any]] = deque(maxlen=capacity)

    def add(self, query: str, result: str, source: str) -> None:
        with self._lock:
            self._entries.appendleft({"at": now_iso(), "query": query, "result": result, "source": source})

    def recent(self, n: int = 20) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._entries)[:n]
