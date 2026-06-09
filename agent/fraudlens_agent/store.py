"""In-process record of investigations + their evals.

This is the self-improvement loop's SOURCE OF TRUTH (per design): Phoenix span
export is async/batched and Phoenix may not be running, so querying it right
after an investigation can return empty. The loop reads failing cases from here;
`improve.query_failing_traces` presents the Phoenix SpanQuery as the real
mechanism that degrades to this record when Phoenix is absent or lagging."""
from __future__ import annotations

import threading
from collections import deque
from typing import Any

_LOCK = threading.Lock()
_RECORDS: deque[dict[str, Any]] = deque(maxlen=500)


def add(rec: dict[str, Any]) -> None:
    with _LOCK:
        _RECORDS.appendleft(rec)


def recent(n: int = 50) -> list[dict[str, Any]]:
    with _LOCK:
        return list(_RECORDS)[:n]


def failing(reason_code_target: float = 0.85) -> list[dict[str, Any]]:
    """The agent's own failing traces (reason-code eval below target)."""
    with _LOCK:
        return [r for r in _RECORDS if r.get("evals", {}).get("reason_code", 1.0) < reason_code_target]


def count() -> int:
    with _LOCK:
        return len(_RECORDS)
