"""Deep observability: OpenTelemetry + OpenInference -> Arize Phoenix.

We build the TracerProvider EXPLICITLY and route our manual spans + the ADK
instrumentor through it directly (not via the OTel global, which can only be set
once per process and silently drops the Phoenix exporter). Degrades gracefully:
Phoenix when PHOENIX_COLLECTOR_ENDPOINT is set, otherwise local in-process spans."""
from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any

from opentelemetry import trace as otel_trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import ReadableSpan, SpanProcessor, TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    ConsoleSpanExporter,
    SimpleSpanProcessor,
)

PROJECT = "fraudlens-prod"
_provider: TracerProvider | None = None
PHOENIX_ON = False
SPAN_COUNT = 0


class _Counter(SpanProcessor):
    def on_end(self, span: ReadableSpan) -> None:
        global SPAN_COUNT
        SPAN_COUNT += 1


def setup_tracing(project: str = PROJECT) -> dict[str, Any]:
    """Idempotent. Wires ADK -> OpenInference -> Phoenix (or local)."""
    global _provider, PHOENIX_ON
    if _provider is not None:
        return status()

    import logging
    logging.getLogger("openinference.instrumentation.google_adk._wrappers").setLevel(logging.ERROR)

    resource = Resource.create({
        "openinference.project.name": project,
        "service.name": "fraudlens-agent",
    })
    provider = TracerProvider(resource=resource)

    endpoint = os.getenv("PHOENIX_COLLECTOR_ENDPOINT")
    if endpoint:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        exporter = OTLPSpanExporter(endpoint=endpoint.rstrip("/") + "/v1/traces")
        batch = os.getenv("FRAUDLENS_BATCH", "1").lower() in ("1", "true", "yes")
        provider.add_span_processor(BatchSpanProcessor(exporter) if batch else SimpleSpanProcessor(exporter))
        PHOENIX_ON = True
    if os.getenv("FRAUDLENS_TRACE_CONSOLE", "").lower() in ("1", "true", "yes"):
        provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
    provider.add_span_processor(_Counter())

    # best-effort global (harmless if already set); we use _provider directly regardless
    try:
        otel_trace.set_tracer_provider(provider)
    except Exception:
        pass

    try:
        from openinference.instrumentation.google_adk import GoogleADKInstrumentor
        GoogleADKInstrumentor().instrument(tracer_provider=provider)
    except Exception as e:  # pragma: no cover
        print(f"[tracing] ADK instrumentation failed: {e}")

    _provider = provider
    return status()


def status() -> dict[str, Any]:
    return {"phoenix": PHOENIX_ON, "endpoint": os.getenv("PHOENIX_COLLECTOR_ENDPOINT"),
            "project": PROJECT, "spans": SPAN_COUNT}


def tracer():
    # use OUR provider directly so spans always reach the Phoenix exporter
    if _provider is not None:
        return _provider.get_tracer("fraudlens")
    return otel_trace.get_tracer("fraudlens")


def flush() -> None:
    if _provider is not None:
        _provider.force_flush()


@contextmanager
def tool_span(name: str, kind: str = "TOOL", inp: Any = None):
    """A manual OpenInference span (TOOL/RETRIEVER/CHAIN) so the Phoenix trace
    timeline matches the cockpit (rules.evaluate, graph.walk, policy.search…)."""
    with tracer().start_as_current_span(name) as sp:
        sp.set_attribute("openinference.span.kind", kind)
        if inp is not None:
            sp.set_attribute("input.value", str(inp)[:600])
        yield sp


def set_output(sp, value: Any) -> None:
    try:
        sp.set_attribute("output.value", str(value)[:800])
    except Exception:
        pass


def annotate_evals(scores: dict[str, float]) -> None:
    """Attach LLM-judge eval scores to the current span (queryable in Phoenix)."""
    sp = otel_trace.get_current_span()
    for k, v in scores.items():
        try:
            sp.set_attribute(f"eval.{k}", float(v))
        except Exception:
            pass
