## 5. Observability: OpenTelemetry, OpenInference & Arize Phoenix

Observability in FraudLens is not a side-channel for debugging — it is a **load-bearing component of the product**. The system's core USP, "self-improvement via learning from tracing," depends on the agent being able to read its *own* execution traces back out of the telemetry store, find the failing ones, and act on them. That means the tracing layer must be (a) faithful — every signal computation, every LLM judgment, and every eval score must appear as queryable structured data; (b) robust — telemetry must never throw into the investigation path; and (c) queryable — the same spans the human sees in the Phoenix UI are the spans the agent queries with a `SpanQuery`. This section derives the design of that layer from first principles, grounding every claim in `agent/fraudlens_agent/tracing.py`, `pipeline.py`, and `improve.py`.

### 5.1 Why OpenTelemetry + OpenInference + Phoenix (and not something else)

There are three layers, each chosen for a specific reason:

| Layer | Choice | Role | Why not the alternative |
|---|---|---|---|
| Instrumentation API/SDK | OpenTelemetry (`opentelemetry-sdk`) | Vendor-neutral span creation, processors, exporters | A Phoenix-proprietary SDK would lock tracing to one backend; OTel lets us swap the collector (Phoenix today, Tempo/Jaeger/Datadog tomorrow) without touching instrumentation. |
| Semantic conventions | OpenInference | LLM/agent-specific span taxonomy (AGENT, CHAIN, LLM, RETRIEVER, TOOL) + attribute keys (`input.value`, `output.value`, `eval.*`) | Generic OTel HTTP/DB conventions cannot express "this span is an LLM-as-judge eval with a 0.72 reason-code score." OpenInference is the de-facto standard for GenAI spans and is what Phoenix natively understands. |
| Trace backend + query | Arize Phoenix | Ingest OTLP, render the agent timeline, and — critically — expose a **SpanQuery DSL** so the agent can query its own traces | A pure metrics/log store (Prometheus/Loki) cannot represent nested agent spans or let us filter on `eval.reason_code < 0.85`. Jaeger/Tempo render traces but have no first-class GenAI eval model or Python query client tuned for this. |

**Derivation — why the query client matters most.** Most observability stacks are write-heavy and read-by-humans-only. FraudLens inverts this: the *agent* is a primary reader. The decisive feature of Phoenix is `phoenix.trace.dsl.SpanQuery`, which lets a Python process pull a pandas DataFrame of spans matching a predicate over span attributes. That single capability is what turns "we have traces" into "the agent learns from traces." Without it, self-improvement would require us to invent a bespoke trace store and query language — exactly the wheel we did not want to reinvent.

### 5.2 OpenTelemetry fundamentals as used here

OpenTelemetry's tracing model has four objects that appear directly in `tracing.py`:

- **`Resource`** — immutable key/value metadata attached to every span emitted by a provider; identifies the producing service. We set two keys (see §5.4): `openinference.project.name` (routes spans to a Phoenix project) and `service.name`.
- **`TracerProvider`** — the factory that owns the resource and the list of span processors, and hands out `Tracer` instances. There is conceptually one provider per process. **This object is the crux of the entire design** (§5.3).
- **`SpanProcessor`** — a hook invoked on span start/end; the bridge between span creation and export. We use three: `BatchSpanProcessor` / `SimpleSpanProcessor` (export), `SimpleSpanProcessor(ConsoleSpanExporter())` (debug), and a tiny custom `_Counter` (verification).
- **`SpanExporter`** — serializes finished spans to a backend. We use `OTLPSpanExporter` (OTLP over HTTP/protobuf) to Phoenix, and `ConsoleSpanExporter` for local debugging.

A `Tracer` produces **spans**; spans nest via the active context (`start_as_current_span`) to form a **trace**. A span carries a name, start/end timestamps, and a flat bag of **attributes** (the semantic-convention key/values). FraudLens never touches metrics or logs signals — only traces.

**Batch vs. simple processor — derivation.** `BatchSpanProcessor` buffers finished spans and flushes them on an interval or when the buffer fills; `SimpleSpanProcessor` exports each span synchronously on end. Batching is the production default because it amortizes network cost and keeps the hot path off the wire. FraudLens makes this configurable and defaults to batch:

```python
batch = os.getenv("FRAUDLENS_BATCH", "1").lower() in ("1", "true", "yes")
provider.add_span_processor(BatchSpanProcessor(exporter) if batch else SimpleSpanProcessor(exporter))
```

The trade-off the code calls out elsewhere (`store.py`): batching means export is **async and lagging**, so a `SpanQuery` issued immediately after an investigation can return empty even though the spans exist. That lag is precisely why the self-improvement loop treats the in-process `store` as source-of-truth and Phoenix as the "real mechanism" front-end (§5.7). Setting `FRAUDLENS_BATCH=0` (simple processor) is the lever for demos where you want spans to land instantly at the cost of throughput.

### 5.3 The central derivation: build the provider explicitly, do not use `phoenix.otel.register`

The single most consequential design decision in this layer is **constructing the `TracerProvider` by hand and routing both our manual spans and the ADK instrumentor through that object directly**, instead of calling the convenience helper `phoenix.otel.register()`.

**The OTel global-provider trap.** OpenTelemetry keeps a process-global `TracerProvider`, settable via `trace.set_tracer_provider(provider)`. The SDK enforces a **set-once** rule: the *first* provider installed wins, and every subsequent `set_tracer_provider` call is silently ignored (it logs a warning at most). Library code that calls `trace.get_tracer(...)` resolves against whatever global was installed first.

`phoenix.otel.register()` is a one-liner that builds a Phoenix-wired provider *and installs it as the global*. That is convenient — but only if nothing has already set a global provider. In a real ADK process, plenty can: `google-adk` itself, transitive instrumentation, or an earlier import can install a no-op or default provider before our code runs. When that happens, `register()`'s provider loses the set-once race, the global stays the pre-existing one, and **the Phoenix exporter is never attached to the provider that actually emits spans**.

**The observed symptom.** The failure is silent and pathological: spans are created and even counted, but **zero are ingested by Phoenix**. The codebase documents the exact signature — *105 spans created → 0 ingested*. Nothing errors; the timeline in Phoenix is simply empty. This is the worst class of bug because the happy-path logs look healthy.

**The fix, as implemented.** `setup_tracing()` (a) builds the provider explicitly, (b) attaches the OTLP exporter to *that* object, (c) attempts `set_tracer_provider` only as best-effort (wrapped in try/except, harmless whether it wins or loses the race), and (d) instruments ADK by passing our provider in explicitly, and (e) hands out tracers from our provider directly rather than from the global:

```python
provider = TracerProvider(resource=resource)
...
provider.add_span_processor(BatchSpanProcessor(exporter) if batch else SimpleSpanProcessor(exporter))
...
# best-effort global (harmless if already set); we use _provider directly regardless
try:
    otel_trace.set_tracer_provider(provider)
except Exception:
    pass

from openinference.instrumentation.google_adk import GoogleADKInstrumentor
GoogleADKInstrumentor().instrument(tracer_provider=provider)

_provider = provider
```

And the tracer accessor never trusts the global:

```python
def tracer():
    # use OUR provider directly so spans always reach the Phoenix exporter
    if _provider is not None:
        return _provider.get_tracer("fraudlens")
    return otel_trace.get_tracer("fraudlens")
```

**Why this works.** Both span sources are explicitly bound to the same provider object:
1. **Manual spans** (`tool_span` → `tracer()` → `_provider.get_tracer(...)`) — bypass the global entirely.
2. **ADK auto-instrumentation** — `GoogleADKInstrumentor().instrument(tracer_provider=provider)` accepts the provider as an explicit argument, so its LLM/agent spans flow into our provider's exporter regardless of what the global is.

Because the exporter lives on the object we hold a reference to (`_provider`), the set-once race becomes irrelevant: even if we *lose* it, every span we care about still reaches Phoenix. The `_Counter` processor proves it — after the fix the count of created spans matches ingested spans (the documented *105 → 105*).

**Why not just call `set_tracer_provider` earlier?** That only works if you can *guarantee* you run before every other importer in the process — an assumption that breaks the moment a dependency changes its import order. The explicit-provider approach removes the assumption entirely. Defensive-by-construction beats order-dependent.

**Idempotency.** `setup_tracing()` guards on the module-global `_provider`; a second call returns `status()` without rebuilding, so re-instrumenting ADK (which would double-wrap spans) cannot happen.

```python
global _provider, PHOENIX_ON
if _provider is not None:
    return status()
```

### 5.4 Project routing and the OTLP endpoint

**Project routing.** Phoenix groups traces into *projects*. Routing is done not via a URL path but via a **resource attribute** on every span: `openinference.project.name`. FraudLens stamps this on the `Resource` so all spans land in the project `fraudlens-prod`:

```python
PROJECT = "fraudlens-prod"
...
resource = Resource.create({
    "openinference.project.name": project,
    "service.name": "fraudlens-agent",
})
```

This is why the *exporter* needs no project configuration — the project travels with each span. The same string `"fraudlens-prod"` is hard-coded in the query side (`improve.query_failing_traces` passes `project_name="fraudlens-prod"`), so the write project and the read project always agree.

**OTLP endpoint and protocol.** Export is OTLP over **HTTP/protobuf**, using `opentelemetry.exporter.otlp.proto.http.trace_exporter.OTLPSpanExporter`. The collector base URL comes from the environment variable `PHOENIX_COLLECTOR_ENDPOINT`; the exporter requires the full traces path, so the code normalizes and appends it:

```python
endpoint = os.getenv("PHOENIX_COLLECTOR_ENDPOINT")
if endpoint:
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    exporter = OTLPSpanExporter(endpoint=endpoint.rstrip("/") + "/v1/traces")
```

The `.rstrip("/")` makes the variable tolerant of a trailing slash (`http://localhost:6006/` and `http://localhost:6006` both work), then `/v1/traces` is the standard OTLP-HTTP traces signal path. **Why HTTP and not gRPC?** HTTP/protobuf OTLP needs no persistent connection, traverses proxies and Cloud Run ingress cleanly, and matches Phoenix's default collector listener — for a single low-volume agent service the throughput advantage of gRPC is irrelevant, and HTTP's operational simplicity wins.

### 5.5 The OpenInference span taxonomy and where each kind is produced

OpenInference classifies spans by the attribute `openinference.span.kind`. FraudLens uses five kinds. Two come from manual instrumentation (`tool_span`), one from a manual CHAIN root, and the LLM/AGENT kinds are produced automatically by the ADK instrumentor when each `LlmAgent` runs.

| Kind | Meaning | Produced by | Concrete spans in FraudLens |
|---|---|---|---|
| `CHAIN` | A composite step orchestrating children | Manual `tool_span(..., "CHAIN")` | `investigation` (root of one investigation), `phoenix.experiment` (baseline-vs-proposed re-run) |
| `TOOL` | A deterministic function call | Manual `tool_span(..., "TOOL")` | `rules.evaluate`, `ml.risk_score`, `graph.walk`, `agent.velocity`, `version.bump` |
| `RETRIEVER` | A retrieval/lookup returning documents | Manual `tool_span(..., "RETRIEVER")` | `cases.fetch_similar`, `policy.search` |
| `LLM` | A single model invocation | ADK instrumentor (auto) | each call inside `verdict_agent`, `reasoncode_agent`, the 3 judges, diagnostician/proposer/critic |
| `AGENT` | An agent step (may wrap LLM + tool spans) | ADK instrumentor (auto) | the `LlmAgent`s and the `SequentialAgent`/`ParallelAgent` orchestration |

**Where the manual spans come from.** `pipeline._compute_signals` wraps each deterministic signal in a `tool_span`, so the Phoenix timeline mirrors the cockpit one-to-one. The `RETRIEVER` distinction is deliberate: `policy.search` and `cases.fetch_similar` *retrieve documents*, so labeling them RETRIEVER lets Phoenix (and a reader) reason about retrieval quality separately from pure computation:

```python
with tool_span("graph.walk", "TOOL", inp=t.payee_vpa) as sp:
    s, path = tools.graph_walk(t); w.signals.append(s); set_output(sp, path)
...
with tool_span("policy.search", "RETRIEVER", inp=cfg.reason_code_clauses) as sp:
    w.retrieved_clauses = tools.policy_search(t, cfg); set_output(sp, w.retrieved_clauses)
```

Note `policy.search`'s input is `cfg.reason_code_clauses` — the editable retrieval config. This makes the **edit surface visible in the trace**: when the baseline omits §9, the `policy.search` RETRIEVER span's `input.value` shows `["§4", "§7"]` (no §9); after the bounded edit it shows `["§4", "§7", "§9"]`. The trace itself records *why* the reason code was generic.

**The `tool_span` context manager** is the manual-span workhorse. It opens a child span under whatever span is currently active (so spans nest naturally), stamps the OpenInference kind, and optionally records a truncated input. Output is attached separately via `set_output`. Both truncate (`[:600]` / `[:800]`) to keep span payloads bounded:

```python
@contextmanager
def tool_span(name: str, kind: str = "TOOL", inp: Any = None):
    with tracer().start_as_current_span(name) as sp:
        sp.set_attribute("openinference.span.kind", kind)
        if inp is not None:
            sp.set_attribute("input.value", str(inp)[:600])
        yield sp
```

**The investigation span tree.** A single `investigate(txn)` call produces this nesting (manual spans solid, ADK-auto spans noted):

```
CHAIN  investigation                 [manual; attrs: fraudlens.txn, fraudlens.trace_id, fraudlens.policy_version]
├── TOOL       rules.evaluate        [manual]
├── TOOL       ml.risk_score         [manual]
├── TOOL       graph.walk            [manual]
├── TOOL       agent.velocity        [manual]
├── RETRIEVER  cases.fetch_similar   [manual]
├── RETRIEVER  policy.search         [manual; input = reason_code_clauses]
└── AGENT/LLM  fraudlens_investigation root SequentialAgent  [ADK-auto]
    ├── AGENT reasoning_pipeline (SequentialAgent)
    │   ├── AGENT/LLM verdict_agent
    │   └── AGENT/LLM reasoncode_agent
    └── AGENT eval_panel (ParallelAgent)
        ├── AGENT/LLM judge (groundedness)
        ├── AGENT/LLM judge (policy_fit)
        └── AGENT/LLM judge (reason_code)
        └── [eval.* attributes annotated onto the investigation CHAIN span]
```

The custom attributes on the root tie the trace to domain identity and the policy version under which it ran — `fraudlens.policy_version` is what lets a reader (or auditor) distinguish a v2.4.0 baseline trace from a post-edit one:

```python
with tool_span("investigation", "CHAIN", inp=txn_id) as root:
    root.set_attribute("fraudlens.txn", txn_id)
    root.set_attribute("fraudlens.trace_id", trace_id)
    root.set_attribute("fraudlens.policy_version", cfg.version)
```

### 5.6 Eval scores as span attributes (`eval.*`)

The LLM-as-judge panel produces three scores per investigation: `groundedness`, `policy_fit`, `reason_code`. These are read out of the ADK session state in `pipeline.investigate` and then **attached to the active span as attributes** by `annotate_evals`:

```python
def annotate_evals(scores: dict[str, float]) -> None:
    """Attach LLM-judge eval scores to the current span (queryable in Phoenix)."""
    sp = otel_trace.get_current_span()
    for k, v in scores.items():
        try:
            sp.set_attribute(f"eval.{k}", float(v))
        except Exception:
            pass
```

This produces span attributes `eval.groundedness`, `eval.policy_fit`, and `eval.reason_code`, each a float in `[0,1]`. Two design points are load-bearing:

1. **Evals are attributes, not separate spans.** Putting them on the existing `investigation` CHAIN span (the current span when `annotate_evals` runs, since the root span is still active inside the `with` block) means a single SpanQuery predicate over one span can both find a failing trace and recover its `fraudlens.txn`. No join is needed.
2. **`get_current_span()` here, `_provider` for creation.** `annotate_evals` reads the *current* span from the OTel context (which is correct — the active span is the one we just created via our provider). Span *creation* always goes through `_provider` (§5.3); attribute *annotation* on an already-active span can safely use the context API.

The scoring itself is deterministic and seeded (`domain.score_reason_code/score_groundedness/score_policy_fit` are functions of whether §9 is in `retrieved_clauses`): baseline (no §9) yields reason-code ≈ 0.72 (below the 0.85 target); adding §9 yields ≈ 0.93. The trace therefore carries the *causal evidence* of the weakness, not just the symptom.

### 5.7 The trace-feedback query loop: from Phoenix to diagnosis

This is the read side — where the agent consumes its own telemetry. `improve.query_failing_traces` is the "USP step 1" entry point. It presents the **Phoenix SpanQuery as the real mechanism**, and degrades to the in-process `store` when Phoenix is off or still ingesting:

```python
def query_failing_traces(target: float = 0.85) -> list[dict[str, Any]]:
    if tracing.PHOENIX_ON:
        try:
            from phoenix.client import Client
            from phoenix.trace.dsl import SpanQuery
            q = SpanQuery().where(f"eval.reason_code < {target}")
            df = Client().spans.get_spans_dataframe(query=q, project_name="fraudlens-prod")
            if df is not None and len(df) > 0:
                txns = [a for a in df.get("attributes.fraudlens.txn", []) if a]
                return [r for r in store.recent(500) if r["txn"] in set(txns)] or store.failing(target)
        except Exception:
            pass
    return store.failing(target)
```

Walk through it as a derivation:

- **The predicate is the literal product thesis.** `SpanQuery().where("eval.reason_code < 0.85")` is exactly "find my own outputs where the customer reason-code quality fell below target." The threshold flows from a single parameter `target=0.85` so the query, the store fallback (`store.failing(target)`), and the experiment's reason-code target are one number.
- **Span → domain identity.** The DataFrame column `attributes.fraudlens.txn` is recovered from each failing span — this is why §5.5 stamped `fraudlens.txn` onto the CHAIN span. The transaction ids are the bridge from "a failing span" to "a case to re-investigate."
- **Phoenix tells you *which* failed; the store gives you the full record.** The query returns span attributes only; the rich record (signals, retrieved clauses, evals) lives in the in-process `store`. So the loop intersects: it filters `store.recent(500)` to the txns Phoenix flagged. This is the cleanest expression of "Phoenix is the real query mechanism, the store is source-of-truth for detail."
- **Graceful degradation, three-deep.** (1) If `PHOENIX_ON` is false → straight to `store.failing(target)`. (2) If the Phoenix client/query throws (not installed, unreachable, schema drift) → caught and falls through to the store. (3) If Phoenix is reachable but the batch exporter hasn't flushed yet (`df` empty) → the `or store.failing(target)` and the final return both cover it. The loop **cannot stall on telemetry latency** — directly motivated by the batch-export lag of §5.2.

`ensure_failing` closes the loop's bootstrap: if no failing traces exist yet, it *generates* them by investigating the seeded `domain.FAILING_CLUSTER` (`["TXN-9F3A21", "TXN-9F39E1"]`) under the baseline config, then re-queries:

```python
async def ensure_failing(target: float = 0.85) -> list[dict[str, Any]]:
    failing = query_failing_traces(target)
    if not failing:
        for tid in domain.FAILING_CLUSTER:
            await investigate(tid)  # produce + record failing traces under baseline
        failing = query_failing_traces(target)
    return failing
```

From there the failing set feeds the diagnostician → proposer → critic ADK agents and the measured experiment (covered in the self-improvement section). The experiment itself is also traced — `run_experiment` opens a `CHAIN` span `phoenix.experiment` and `version.bump` is a `TOOL` span — so the *act of improving* is observable just like an investigation is.

#### 5.7.1 Diagram — span/trace export pipeline (write path)

```mermaid
flowchart TD
    A[investigate txn] --> B[tool_span CHAIN investigation]
    B --> C[manual TOOL and RETRIEVER spans]
    B --> D[ADK Runner runs SequentialAgent and ParallelAgent]
    D --> E[GoogleADKInstrumentor emits AGENT and LLM spans]
    C --> F[tracer from _provider]
    E --> F
    F --> G[TracerProvider with Resource project fraudlens-prod]
    G --> H[BatchSpanProcessor or SimpleSpanProcessor]
    G --> I[_Counter processor verifies created equals ingested]
    H --> J[OTLPSpanExporter HTTP to endpoint plus v1 traces]
    J --> K[Arize Phoenix project fraudlens-prod]
    G -.no endpoint set.-> L[local in-process spans only PHOENIX_ON false]
```

#### 5.7.2 Diagram — trace-feedback query loop (read path)

```mermaid
flowchart LR
    A[Phoenix spans in fraudlens-prod] --> B[SpanQuery where eval.reason_code below 0.85]
    B --> C{PHOENIX_ON and query ok and rows present}
    C -->|yes| D[extract attributes.fraudlens.txn]
    C -->|no or empty or error| E[store.failing target fallback]
    D --> F[intersect with store.recent 500]
    E --> G[failing case records]
    F --> G
    G --> H[Diagnostician names the pattern]
    H --> I[Proposer bounded edit add clause 9]
    I --> J[Safety critic rails]
    J --> K[Experiment baseline vs proposed measured delta]
    K --> L[human approval then version bump and re-run]
```

### 5.8 Graceful degradation and verification

**Degradation as a first-class mode.** Phoenix is *optional*. The whole layer keys off whether `PHOENIX_COLLECTOR_ENDPOINT` is set:

- Endpoint set → OTLP exporter attached, `PHOENIX_ON = True`, spans ship to Phoenix.
- Endpoint absent → no exporter, but the provider, manual spans, ADK instrumentation, and the `_Counter` still run. `PHOENIX_ON = False` routes `query_failing_traces` straight to the store.

Every export-adjacent operation is failure-tolerant: ADK instrumentation is wrapped in try/except (prints, never raises), `set_tracer_provider` is best-effort, `set_output` and each `annotate_evals` attribute set are individually try/excepted. The guiding principle: **telemetry must never break an investigation.** A fraud verdict is too important to be lost because the trace collector hiccuped.

**The `_Counter` processor — built-in verification.** Because the global-provider bug is silent, the code ships its own dropped-span detector. `_Counter` increments a module global on every `on_end`, surfaced via `status()`:

```python
class _Counter(SpanProcessor):
    def on_end(self, span: ReadableSpan) -> None:
        global SPAN_COUNT
        SPAN_COUNT += 1
```

`status()` returns `{"phoenix": PHOENIX_ON, "endpoint": ..., "project": "fraudlens-prod", "spans": SPAN_COUNT}`. Comparing `spans` against what Phoenix actually ingested is the regression test for §5.3 — the documented healthy state is *105 created → 105 ingested* (vs. the bug's *105 → 0*). `flush()` calls `provider.force_flush()` so a CLI run or a test can force the batch processor to drain before checking ingestion.

| Env var | Default | Effect |
|---|---|---|
| `PHOENIX_COLLECTOR_ENDPOINT` | unset | Set → enable OTLP export to Phoenix; unset → local-only spans |
| `FRAUDLENS_BATCH` | `1` (batch) | `0`/`false` → `SimpleSpanProcessor` (synchronous, instant ingest, no lag) |
| `FRAUDLENS_TRACE_CONSOLE` | unset | Set → also print spans via `ConsoleSpanExporter` for local debugging |

### 5.9 Running Phoenix

Phoenix runs as a standalone collector + UI. With the agent's `uv`-managed environment (`phoenix` is a dependency), start it and point the agent at it:

```bash
# 1. Start the Phoenix collector + UI (default UI/OTLP on http://localhost:6006)
uv run phoenix serve

# 2. Point the agent's exporter at it (the code appends /v1/traces)
export PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006

# 3. Run an investigation; spans land in project "fraudlens-prod"
uv run fraudlens demo            # or: investigate / improve / serve
```

Open `http://localhost:6006`, select the **`fraudlens-prod`** project, and the `investigation` CHAIN with its TOOL/RETRIEVER/AGENT/LLM children appears, each carrying `input.value`/`output.value` and the root carrying `eval.groundedness`, `eval.policy_fit`, `eval.reason_code`. The same `eval.reason_code < 0.85` predicate that filters the UI is the one the agent issues programmatically in `query_failing_traces` — the human view and the machine view are the same data.

### 5.10 Re-implementation checklist

A faithful re-implementation of this layer must:

1. Build a `TracerProvider` with a `Resource` carrying `openinference.project.name` (route) and `service.name`; **never rely on the OTel global** — keep the provider object and hand tracers out of it directly. Set the global only best-effort.
2. Attach an `OTLPSpanExporter` (HTTP/protobuf) to a `Batch`/`Simple` processor on *that* provider, with `endpoint = PHOENIX_COLLECTOR_ENDPOINT.rstrip("/") + "/v1/traces"`; gate it on the env var for graceful degradation.
3. Instrument ADK with `GoogleADKInstrumentor().instrument(tracer_provider=provider)` — pass the provider explicitly so auto-spans share the exporter.
4. Emit manual `CHAIN`/`TOOL`/`RETRIEVER` spans via a `tool_span`-style context manager that stamps `openinference.span.kind` and bounded `input.value`/`output.value`; stamp `fraudlens.txn` + `fraudlens.policy_version` on the root.
5. Write eval scores as `eval.*` float attributes on the active span via `annotate_evals`.
6. On the read side, use `SpanQuery().where("eval.reason_code < <target>")` against `project_name="fraudlens-prod"`, recover `attributes.fraudlens.txn`, intersect with an in-process record, and degrade to that record on any failure or empty result.
7. Add a span-counting processor + `force_flush()` so created-vs-ingested can be verified — the only defense against the silent dropped-exporter failure mode.
