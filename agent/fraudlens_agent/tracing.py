"""OpenTelemetry + OpenInference -> Arize Phoenix, with honest health reporting.

- The TracerProvider is built explicitly and the ADK instrumentor is routed
  through it (the OTel global can only be set once per process).
- The OTLP exporter is wrapped to COUNT export successes/failures; ``status()``
  reports connectivity from observed exports, never from env-var presence.
- A :class:`SpanCollector` SpanProcessor keeps a bounded ring buffer of ended
  spans keyed by trace id — this is what detail.py reads to render REAL trace
  timelines (names, durations, hierarchy, token counts).
- Eval scores are logged to Phoenix as REAL span annotations on the root span
  via arize-phoenix-client (in a thread, with timeout; failures counted).
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections import OrderedDict
from collections.abc import Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any

from opentelemetry import trace as otel_trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    ConsoleSpanExporter,
    SimpleSpanProcessor,
    SpanExporter,
    SpanExportResult,
)
from opentelemetry.trace import StatusCode

from .config import Settings

logger = logging.getLogger("fraudlens.tracing")

_CAPTURED_ATTR_PREFIXES = ("openinference.", "llm.token_count", "input.value", "output.value",
                           "fraudlens.", "llm.model_name")


def phoenix_client(settings: Settings):
    """A ``phoenix.client.Client`` for the configured endpoint, honouring BOTH
    PHOENIX_API_KEY (Authorization bearer) and PHOENIX_CLIENT_HEADERS (k=v,k2=v2).
    Shared by annotations, span queries and experiments."""
    from phoenix.client import Client

    return Client(base_url=settings.phoenix_base_url,
                  api_key=settings.phoenix_api_key,
                  headers=dict(settings.phoenix_headers) or None)


class CountingExporter(SpanExporter):
    """Wraps the OTLP exporter and counts export outcomes (thread-safe)."""

    def __init__(self, inner: SpanExporter):
        self._inner = inner
        self._lock = threading.Lock()
        self.successes = 0
        self.errors = 0

    def export(self, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        try:
            result = self._inner.export(spans)
        except Exception as e:
            with self._lock:
                self.errors += 1
            logger.warning("span export raised: %s", e)
            return SpanExportResult.FAILURE
        with self._lock:
            if result == SpanExportResult.SUCCESS:
                self.successes += 1
            else:
                self.errors += 1
        return result

    def shutdown(self) -> None:
        self._inner.shutdown()

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return self._inner.force_flush(timeout_millis)


class _SpanCounter(SpanProcessor):
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.count = 0

    def on_end(self, span: ReadableSpan) -> None:
        with self._lock:
            self.count += 1


@dataclass
class CapturedSpan:
    span_id: str
    parent_id: str | None
    name: str
    start_ns: int
    end_ns: int
    status: str                       # "ok" | "error" | "unset"
    attributes: dict[str, Any] = field(default_factory=dict)

    @property
    def kind(self) -> str:
        return str(self.attributes.get("openinference.span.kind", "INTERNAL"))


class SpanCollector(SpanProcessor):
    """Ring buffer of ended spans keyed by trace id (default ~200 traces)."""

    def __init__(self, capacity_traces: int = 200, max_spans_per_trace: int = 100):
        self._lock = threading.Lock()
        self._traces: OrderedDict[str, list[CapturedSpan]] = OrderedDict()
        self._capacity = capacity_traces
        self._max_spans = max_spans_per_trace

    def on_end(self, span: ReadableSpan) -> None:
        ctx = span.get_span_context()
        trace_id = f"{ctx.trace_id:032x}"
        attrs = {k: v for k, v in (span.attributes or {}).items()
                 if any(k.startswith(p) for p in _CAPTURED_ATTR_PREFIXES)}
        status = "unset"
        if span.status is not None:
            if span.status.status_code == StatusCode.ERROR:
                status = "error"
            elif span.status.status_code == StatusCode.OK:
                status = "ok"
        captured = CapturedSpan(
            span_id=f"{ctx.span_id:016x}",
            parent_id=f"{span.parent.span_id:016x}" if span.parent else None,
            name=span.name,
            start_ns=span.start_time or 0,
            end_ns=span.end_time or 0,
            status=status,
            attributes=attrs,
        )
        with self._lock:
            bucket = self._traces.setdefault(trace_id, [])
            if len(bucket) < self._max_spans:
                bucket.append(captured)
            self._traces.move_to_end(trace_id)
            while len(self._traces) > self._capacity:
                self._traces.popitem(last=False)

    def spans_for(self, trace_id: str) -> list[CapturedSpan]:
        with self._lock:
            return list(self._traces.get(trace_id, []))


class Tracing:
    """Owns the provider, exporter counters, span collector and Phoenix annotation path."""

    def __init__(self, settings: Settings):
        self.settings = settings
        self.collector = SpanCollector()
        self._counter = _SpanCounter()
        self._exporter: CountingExporter | None = None
        self._annotation_lock = threading.Lock()
        self._annotation_errors = 0

        logging.getLogger("openinference.instrumentation.google_adk._wrappers").setLevel(logging.ERROR)
        # the offline DeterministicLlm has no token-usage metadata; silence ADK's per-call warning
        logging.getLogger("google_adk.google.adk.telemetry._metrics").setLevel(logging.ERROR)

        resource = Resource.create({
            "openinference.project.name": settings.phoenix_project,
            "service.name": "fraudlens-agent",
        })
        provider = TracerProvider(resource=resource)

        otlp_endpoint = settings.phoenix_otlp_endpoint
        if otlp_endpoint:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
            headers = dict(settings.phoenix_headers)
            if settings.phoenix_api_key:
                headers.setdefault("Authorization", f"Bearer {settings.phoenix_api_key}")
            inner = OTLPSpanExporter(endpoint=otlp_endpoint, headers=headers or None)
            self._exporter = CountingExporter(inner)
            processor = (BatchSpanProcessor(self._exporter) if settings.batch_export
                         else SimpleSpanProcessor(self._exporter))
            provider.add_span_processor(processor)
        if settings.trace_console:
            provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
        provider.add_span_processor(self._counter)
        provider.add_span_processor(self.collector)

        try:  # best-effort global; we use our provider directly regardless
            otel_trace.set_tracer_provider(provider)
        except Exception:  # pragma: no cover
            pass
        try:
            from openinference.instrumentation.google_adk import GoogleADKInstrumentor
            instrumentor = GoogleADKInstrumentor()
            if instrumentor.is_instrumented_by_opentelemetry:
                instrumentor.uninstrument()
            instrumentor.instrument(tracer_provider=provider)
        except Exception as e:  # pragma: no cover
            logger.warning("ADK instrumentation failed: %s", e)

        self._provider = provider

    # -- status / lifecycle ------------------------------------------------
    def status(self) -> dict[str, Any]:
        """Honest tracing status: `phoenix` is true only when an exporter is
        configured AND exports are not persistently failing."""
        export_errors = self._exporter.errors if self._exporter else 0
        successes = self._exporter.successes if self._exporter else 0
        configured = self._exporter is not None
        healthy = configured and (export_errors == 0 or successes > export_errors)
        return {
            "phoenix": healthy,
            "endpoint": self.settings.phoenix_endpoint,
            "project": self.settings.phoenix_project,
            "spans": self._counter.count,
            "export_errors": export_errors,
        }

    def tracer(self):
        return self._provider.get_tracer("fraudlens")

    def flush(self) -> None:
        try:
            self._provider.force_flush()
        except Exception:  # pragma: no cover
            logger.debug("force_flush failed", exc_info=True)

    def shutdown(self) -> None:
        """Flush + shut the provider down (server lifespan shutdown / CLI exit)."""
        try:
            self._provider.shutdown()  # includes a final flush of batch processors
        except Exception:  # pragma: no cover
            logger.debug("provider shutdown failed", exc_info=True)

    # -- spans ---------------------------------------------------------------
    @contextmanager
    def tool_span(self, name: str, kind: str = "TOOL", inp: Any = None):
        """A manual OpenInference span (TOOL/RETRIEVER/CHAIN)."""
        with self.tracer().start_as_current_span(name) as sp:
            sp.set_attribute("openinference.span.kind", kind)
            if inp is not None:
                sp.set_attribute("input.value", str(inp)[:600])
            yield sp

    @staticmethod
    def set_output(sp, value: Any) -> None:
        try:
            sp.set_attribute("output.value", str(value)[:800])
        except Exception:  # pragma: no cover
            pass

    @staticmethod
    def annotate_eval_attributes(sp, scores: dict[str, float]) -> None:
        """eval.* span attributes (queryable in Phoenix as attribute predicates)."""
        for k, v in scores.items():
            try:
                sp.set_attribute(f"eval.{k}", float(v))
            except Exception:  # pragma: no cover
                pass

    # -- Phoenix annotations ---------------------------------------------------
    @property
    def annotation_errors(self) -> int:
        with self._annotation_lock:
            return self._annotation_errors

    async def annotate_phoenix(self, root_span_id: str, scores: dict[str, float],
                               delay_s: float = 5.0, timeout_s: float = 15.0) -> bool:
        """Log eval scores as REAL Phoenix span annotations on the root span.
        Runs in a thread with a timeout; failures are logged + counted, never raised."""
        if not self.settings.phoenix_endpoint:
            return False
        annotator_kind = "CODE" if self.settings.offline else "LLM"

        def _send() -> None:
            time.sleep(delay_s)  # allow the batch exporter to ship the span first
            client = phoenix_client(self.settings)
            for name, score in scores.items():
                client.spans.add_span_annotation(
                    span_id=root_span_id,
                    annotation_name=name,
                    annotator_kind=annotator_kind,
                    score=float(score),
                )

        try:
            await asyncio.wait_for(asyncio.to_thread(_send), timeout=delay_s + timeout_s)
            return True
        except Exception as e:
            with self._annotation_lock:
                self._annotation_errors += 1
            logger.warning("phoenix span annotation failed for %s: %s", root_span_id, e)
            return False
