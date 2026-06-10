## 3. The Investigation Runtime Flow

This section traces the single most important request path in the FraudLens backend: `investigate(txn)`. Everything else in the agent service — the cockpit SSE feed, the per-transaction detail view, the self-improvement loop's experiments — is built on top of, or is a variant of, this one function. By the end of this section a reader should be able to re-implement the entire investigation runtime from scratch: the per-investigation working record, the explicit span tree, the six deterministic signal tools, how session state is seeded, how the ADK `SequentialAgent`/`ParallelAgent` graph consumes that state, how structured agent outputs flow *back* into state, and how the evals are read, annotated onto the trace, and recorded.

The implementation lives in four files, all read verbatim for this section:

| File | Responsibility in the flow |
| --- | --- |
| `agent/fraudlens_agent/pipeline.py` | `investigate(txn_id, cfg, record)` — the orchestrator; builds spans, seeds state, runs the root agent, reads/annotates evals, records. |
| `agent/fraudlens_agent/tools.py` | The six deterministic signal computations + the policy retriever (the edit surface). |
| `agent/fraudlens_agent/agents.py` | The ADK agent graph: `reasoning_pipeline` (Sequential) and `eval_panel` (Parallel). |
| `agent/fraudlens_agent/context.py` | `Working` dataclass + the `ContextVar` that carries it to the offline responders. |

### 3.1 The shape of one investigation

At the top level, `investigate` does six things in order. Hold this skeleton in mind; the rest of the section drills into each step.

1. **Resolve config + transaction, create the `Working` record, bind it to the `ContextVar`.**
2. **Open the root `investigation` CHAIN span** and stamp it with `txn`, `trace_id`, `policy_version`.
3. **Compute six signals**, each inside its own TOOL/RETRIEVER span, mutating `Working`.
4. **Seed ADK session state** (`signals_json`, `clauses_json`, `similar_json`, `graph_path`, plus empty output slots) and **run the root `SequentialAgent`** via `InMemoryRunner`.
5. **Read structured outputs back out of session state**, extract the three eval scores, and **annotate them onto the span** as `eval.*` attributes.
6. **Assemble the record** (`trace_id`, `txn`, `verdict`, `reason_code`, `evals`, `signals`, …) and **append it to the in-process store**.

The function signature is:

```python
async def investigate(txn_id: str, cfg: domain.PolicyConfig | None = None, record: bool = True) -> dict[str, Any]:
```

`cfg` defaults to `domain.ACTIVE` (the live, mutable policy config). `record=False` is the escape hatch used by `run_experiment` in the self-improvement loop, which re-runs failing cases under a *proposed* config and must NOT pollute the source-of-truth store with experimental rows — more on that in §3.9.

### 3.2 Step 1 — `Working` record and the `ContextVar`

```python
cfg = cfg or domain.ACTIVE
t = domain.TXNS[txn_id]
w = Working(txn=t)
set_current(w)
trace_id = "TR-" + uuid.uuid4().hex[:8].upper()
```

`Working` (in `context.py`) is a per-investigation mutable scratchpad:

```python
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
```

`set_current(w)` stores `w` in a module-level `ContextVar`:

```python
_CURRENT: contextvars.ContextVar["Working | None"] = contextvars.ContextVar("fraudlens_working", default=None)
def set_current(w): _CURRENT.set(w)
def current():
    w = _CURRENT.get()
    if w is None:
        raise RuntimeError("no active FraudLens investigation context")
    return w
```

**Derivation — why a `ContextVar`, and why a `Working` record at all?** The crux of FraudLens's design is that the *same* ADK agent graph runs identically online (real Gemini) and offline (a `DeterministicLlm`). Online, each `LlmAgent` receives its inputs through prompt-template interpolation against session state (e.g. `{signals_json}`). Offline, there is no prompt — the `DeterministicLlm.generate_content_async` ignores the request body and calls a per-agent *responder* that must obtain the same inputs from somewhere. The `Working` record is that somewhere, and the `ContextVar` is the channel that gets it to the responders without threading it through every ADK call signature (which the framework owns). The responders call `current()` to read `w.signals`, `w.retrieved_clauses`, `w.verdict`, etc. — see `verdict_responder` / `reasoncode_responder` / `judge_responder` in `llm.py`.

**Why a `ContextVar` rather than a plain global or a thread-local?**
- A plain module global would not survive concurrent investigations: two overlapping `investigate` calls would stomp each other's `Working`.
- A `threading.local` does not propagate correctly across `asyncio` tasks; ADK's runner is async. A `ContextVar` is the asyncio-native primitive — it is copied into each task's context, so as long as an investigation does not fan its responders out across *independent* tasks, isolation holds.
- The signal stage of `investigate` is sequential within one call, so the `ContextVar` is unambiguous for the duration. The `context.py` docstring *claims* the server additionally serializes investigations with an async lock for the parallel signal stage — **that lock is not implemented**; isolation actually rests on each request/loop iteration being a single asyncio task with its own `ContextVar` copy (online runs rely on session state, so the `ContextVar` is belt-and-suspenders for them). The honest caveat — and one a re-implementer should preserve — is that the offline path depends on the investigation not fanning its LLM calls across tasks while sharing one `Working`; the eval panel is a `ParallelAgent`, which is why the `ContextVar`'s per-context copy semantics matter (and why adding the documented lock would be a sound hardening step).

`trace_id` is a human-friendly id (`TR-XXXXXXXX`) distinct from the OpenTelemetry trace id; it is what the cockpit displays and what the store keys on.

### 3.3 Step 2 — the root CHAIN span

```python
with tool_span("investigation", "CHAIN", inp=txn_id) as root:
    root.set_attribute("fraudlens.txn", txn_id)
    root.set_attribute("fraudlens.trace_id", trace_id)
    root.set_attribute("fraudlens.policy_version", cfg.version)
    graph_path = _compute_signals(t, cfg, w)
    ...
```

`tool_span` (in `tracing.py`) is a context manager that opens a manual OpenInference span on FraudLens's *own* `TracerProvider`:

```python
@contextmanager
def tool_span(name: str, kind: str = "TOOL", inp: Any = None):
    with tracer().start_as_current_span(name) as sp:
        sp.set_attribute("openinference.span.kind", kind)
        if inp is not None:
            sp.set_attribute("input.value", str(inp)[:600])
        yield sp
```

Because this is a `start_as_current_span`, every span opened *inside* the `with` block — the six signal spans, and (via the ADK instrumentor) every `LlmAgent` invocation — becomes a child of `investigation`. The result is a single trace whose top node is a CHAIN, mirroring exactly what the cockpit's trace panel renders. The three custom `fraudlens.*` attributes are what make the trace queryable and identifiable in Phoenix and in the cockpit's per-transaction detail.

**Derivation — why a manual CHAIN span around an ADK run?** ADK + OpenInference auto-instrumentation produces spans for the LLM agents, but signal extraction is *not* an LLM job — it is deterministic tooling (rules/ML/graph/cases/policy). If we left those untraced, the Phoenix timeline would show only the reasoning/eval agents and the operator would lose the "why" (which signals fired, what clauses were retrieved). By emitting the signals as explicit TOOL/RETRIEVER spans under a parent CHAIN, the trace becomes a faithful, end-to-end story: tools → verdict → reason code → judges. The CHAIN also gives us one place to hang the eval annotations (§3.7) and the business identifiers.

**Derivation — why FraudLens's own `TracerProvider` and not `phoenix.otel.register`?** The `tracing.py` docstring records a hard-won lesson: the OTel *global* tracer provider can be set only once per process; a second registration is silently ignored. Mixing `phoenix.otel.register` with ADK's instrumentor risked one of them winning the global and the other's exporter being dropped — the symptom being "spans created but zero ingested." FraudLens sidesteps this by building an explicit `TracerProvider`, wiring the OTLP HTTP exporter and the `GoogleADKInstrumentor` *directly* to it (`GoogleADKInstrumentor().instrument(tracer_provider=provider)`), and having `tracer()` return that provider's tracer rather than the global. Setting the global is attempted but treated as best-effort (`try/except: pass`). This is what made the verified "105 spans created → 105 ingested" result reproducible.

### 3.4 Step 3 — the six signal computations (`_compute_signals`)

```python
def _compute_signals(t: domain.Txn, cfg: domain.PolicyConfig, w: Working) -> str:
    with tool_span("rules.evaluate", "TOOL", inp=t.id) as sp:
        s = tools.rules_evaluate(t, cfg); w.signals.append(s); set_output(sp, s)
    with tool_span("ml.risk_score", "TOOL", inp=t.id) as sp:
        s = tools.ml_risk_score(t); w.signals.append(s); set_output(sp, s)
    with tool_span("graph.walk", "TOOL", inp=t.payee_vpa) as sp:
        s, path = tools.graph_walk(t); w.signals.append(s); set_output(sp, path)
    with tool_span("agent.velocity", "TOOL", inp=t.id) as sp:
        s = tools.agent_signal(t); w.signals.append(s); set_output(sp, s)
    with tool_span("cases.fetch_similar", "RETRIEVER", inp=t.id) as sp:
        w.similar_cases = tools.fetch_similar_cases(t); set_output(sp, w.similar_cases)
    with tool_span("policy.search", "RETRIEVER", inp=cfg.reason_code_clauses) as sp:
        w.retrieved_clauses = tools.policy_search(t, cfg); set_output(sp, w.retrieved_clauses)
    return path
```

Each tool runs in its own span, its result is appended to `w.signals` (or assigned to `w.similar_cases` / `w.retrieved_clauses`), and `set_output(sp, value)` stamps the span's `output.value` attribute (truncated to 800 chars). Four signals are `TOOL` spans; the two *retrievals* (`cases.fetch_similar`, `policy.search`) are `RETRIEVER` spans — the OpenInference span-kind distinction Phoenix uses to render retrieval differently from tool calls.

The exact logic of each tool, quoted from `tools.py` and the `Txn` fields it reads:

**`rules_evaluate(t, cfg)`** — a priority cascade that also reads the editable rule weight `§4.2`:
- `sim_swap` → `"SIM-swap within 24h + new device"`, weight `0.33`, class `risk`.
- `new_beneficiary and amount > 100_000` → `"New beneficiary + amount > 30-day max"`, weight `round(cfg.rule_weights.get("§4.2", 0.31), 2)`, class `risk`.
- `new_beneficiary` (only) → `"First transfer to this payee"`, weight `0.28`, class `warn`.
- else → `"Recurring verified biller"`, weight `0.05`, class `ok`.

**`ml_risk_score(t)`** — buckets the mule probability `p = t.ml_mule_p`: `risk` if `p ≥ 0.85`, `warn` if `p ≥ 0.5`, else `ok`; weights `0.27 / 0.24 / 0.04`; detail string `f"p={p:.2f}"`.

**`graph_walk(t)`** — the only tool that returns a `(signal, path)` *tuple*; `path` is a human-readable string used both as the span output and threaded into session state:
- `hops_to_mule and ≤ 2` → `f"Payee {hops} hops from known mule cluster"`, weight `0.22`, class `risk`; path `f"{hops}-hop path to mule cluster C-1183 · 6 nodes"`.
- `hops_to_mule == 3` → `"Payee shares director with cluster C-0912"`, weight `0.30`, class `risk`; path `"shared-director link to C-0912"`.
- else → `"No adverse links found"`, weight `0.10`, class `ok`; path `"no adverse path within depth 3"`.

**`agent_signal(t)`** (span name `agent.velocity`) — `velocity_payees_9min ≥ 5` → velocity warn (`0.20`); `amount ≥ 1_000_000` → `"Beneficiary added same day"` (`0.22`, warn); else `"Consistent narration & KYC"` (`0.03`, ok).

**`fetch_similar_cases(t)`** — a RETRIEVER keyed off `expected_verdict`: `block` returns two confirmed-fraud matches (`FRD-7741` @0.93, `FRD-7689` @0.88); `hold`/`stepup` returns one (`FRD-7598` @0.74); otherwise empty.

**`policy_search(t, cfg)`** — *the edit surface of the entire system*:
```python
def policy_search(t: Txn, cfg: PolicyConfig) -> list[str]:
    return list(cfg.reason_code_clauses)
```
It simply returns the clauses the editable retrieval-filter is configured to pull. With the baseline config (`reason_code_clauses = ["§4", "§7"]`) the customer-communications mandate clause `§9` is *missing*. This single omission is what drives the seeded weakness analysed in §3.6 and fixed by the self-improvement loop. The span's input is `cfg.reason_code_clauses`, so the trace visibly shows which clauses were in play — exactly what the diagnostician later reads back.

**Derivation — why are the signals deterministic, not LLM-driven?** Two reasons. (1) *Realism*: in a real bank, rule engines, ML scorers, and graph walks are deterministic services; only the *synthesis* of those signals into a verdict and the *judgement* of that verdict are LLM-appropriate. (2) *Testability of the USP*: if signals were stochastic, the measured baseline-vs-proposed delta (the heart of the self-improvement story) would be confounded by signal noise. Making signals deterministic means the *only* thing that changes between baseline and proposed runs is the retrieval-filter config, so the eval delta is attributable and reproducible. The alternative — LLM "tool agents" — was rejected as both unrealistic and a measurement hazard.

**Derivation — why mutate `Working` *and* later seed session state with the same data?** This is the online/offline symmetry tax. The signals must reach the agents twice: into `Working` for the offline responders, and into session state for online Gemini's prompt interpolation. Computing once and writing to both keeps the two modes byte-identical in their inputs, which is the property that lets us trust an offline-measured delta as a proxy for the online one.

### 3.5 Step 4a — seeding ADK session state

```python
state = {
    "signals_json": json.dumps(w.signals, ensure_ascii=False),
    "clauses_json": json.dumps(w.retrieved_clauses, ensure_ascii=False),
    "similar_json": json.dumps(w.similar_cases, ensure_ascii=False),
    "graph_path": graph_path,
    "verdict": "", "reason_code": "", "failing_json": "[]",
}
sid = "sess-" + uuid.uuid4().hex[:8]
await _RUNNER.session_service.create_session(app_name=_APP, user_id="agent", session_id=sid, state=state)
msg = types.Content(role="user", parts=[types.Part(text=f"Investigate {txn_id}")])
async for _ in _RUNNER.run_async(user_id="agent", session_id=sid, new_message=msg):
    pass
```

The state dict is the *input contract* for the agent graph. Note the keys: the three `*_json` blobs are the signal/clauses/similar arrays serialized with `ensure_ascii=False` (so the Hindi reason-code text and `₹` survive), `graph_path` is the raw string from `graph_walk`, and `verdict`/`reason_code`/`failing_json` are pre-seeded as empty placeholders. `ensure_ascii=False` matters: the reason-code agent emits bilingual (en/hi) text, and corrupting the Devanagari at the serialization boundary would silently degrade grounding.

How the keys map to agent instructions (online interpolation), from `agents.py`:

| State key seeded here | Consumed by (instruction placeholder) |
| --- | --- |
| `signals_json` | `verdict_agent` → `SIGNALS: {signals_json}` |
| `graph_path` | `verdict_agent` → `GRAPH PATH: {graph_path}` |
| `similar_json` | `verdict_agent` → `SIMILAR CASES: {similar_json}` |
| `clauses_json` | `reasoncode_agent`, all three judges → `{clauses_json}` |
| `verdict` (written by agent) | `reasoncode_agent`, `groundedness_judge`, `policyfit_judge` → `{verdict}` |
| `reason_code` (written by agent) | `reasoncode_judge` → `{reason_code}` |

The runner is a process-level singleton built once at import:

```python
_ROOT = SequentialAgent(name="fraudlens_investigation",
    sub_agents=[agents.reasoning_pipeline, agents.eval_panel])
_RUNNER = InMemoryRunner(agent=_ROOT, app_name=_APP)
```

`async for _ in _RUNNER.run_async(...)` drains the event stream; `investigate` does not consume the events directly — it reads the *final session state* afterward. This is deliberate: the contract between the orchestrator and the agents is the session state, not the event stream.

**Derivation — why `InMemoryRunner` and why seed state up front rather than pass a fat prompt?** ADK agents communicate via session state and `output_key`. Seeding the inputs as state and reading the outputs as state gives a clean, inspectable boundary: the orchestrator never has to parse model text. `InMemoryRunner` keeps everything in-process — appropriate for a single-node agent service where Phoenix (not a session DB) is the system of record for traces, and the in-process `store` (not the runner's session) is the system of record for the self-improvement loop. A persistent session service would add operational weight with no benefit, since sessions are throwaway (one per investigation, fresh `sid`).

### 3.6 Step 4b — the agent graph runs (reasoning → eval)

The root is a `SequentialAgent[ reasoning_pipeline, eval_panel ]`. Each leaf agent is built by the `_agent` helper in `agents.py`:

```python
def _agent(name, responder, schema, instruction, output_key):
    return LlmAgent(name=name, model=llm.model_for(responder), instruction=instruction,
        output_schema=schema, output_key=output_key,
        disallow_transfer_to_parent=True, disallow_transfer_to_peers=True)
```

`output_schema` is a pydantic model (so ADK validates and coerces the JSON the model emits), `output_key` is the session-state key the validated output is written under, and the two `disallow_transfer_*` flags pin each agent to its job — no auto-delegation, no peer hand-off. `model_for(responder)` returns a `ResilientLlm` (online, Gemini + deterministic fallback) or a `DeterministicLlm` (offline), but the agent definition is otherwise model-agnostic.

**Reasoning pipeline (`SequentialAgent`):**
1. **`verdict_agent`** (`output_schema=Verdict`, `output_key="verdict"`) — reads `signals_json` / `graph_path` / `similar_json`, decides `verdict ∈ {allow,stepup,hold,block}`, a 0–100 `score`, a 0–1 `confidence`, the `contributing` signal labels, and a one-paragraph `summary`. Its output overwrites the empty `verdict` slot in state.
2. **`reasoncode_agent`** (`output_schema=ReasonCode`, `output_key="reason_code"`) — reads `{verdict}` (now populated by step 1) and `{clauses_json}`, and must produce a bilingual (`en`/`hi`) customer reason code grounded *only* in the retrieved clauses, plus `cited_clauses`. Its instruction is explicit: *"If clause §9 (the customer-communications mandate) is present you MUST follow it and cite it."*

Because it is a `SequentialAgent`, `reasoncode_agent` runs strictly after `verdict_agent`, so the `{verdict}` placeholder is already filled when the reason-code agent interpolates it. This ordering is load-bearing (a reason code cannot be written before the verdict exists).

**Eval panel (`ParallelAgent`)** — three LLM-as-judge agents, all `output_schema=JudgeScore`, run concurrently:

| Judge | `output_key` | Judges |
| --- | --- | --- |
| `groundedness_judge` | `eval_groundedness` | verdict vs. signals |
| `policyfit_judge` | `eval_policy_fit` | verdict vs. retrieved policy |
| `reasoncode_judge` | `eval_reason_code` | reason-code clarity, bilingual, policy-cited |

All three share `_JUDGE_RULE`, which hard-codes the grounding contract into the judge prompt:

> *"CRITICAL: a customer reason code that does not cite the §9 customer-communications mandate clause is poorly grounded — score it below 0.80."*

**Derivation — why a `ParallelAgent` for the judges?** The three judges have no data dependency on each other — each reads only `verdict`/`reason_code`/`clauses_json`, all of which are fixed before the panel starts. Running them in parallel minimizes wall-clock latency online (three concurrent Gemini calls instead of three serial ones) and faithfully models a real "eval panel." It does, however, mean three agents may touch the shared `Working` concurrently offline — which is why the responders are *read-only* against `Working` (they compute from `w.retrieved_clauses` / `w.verdict` / `w.reason_code`, never mutating them). (Accuracy note: the server does not actually serialize investigations with a lock, despite `context.py`'s docstring — the read-only discipline is what carries the load here.) The alternative (sequential judges) would be simpler but slower and less representative.

**Online vs offline symmetry (the key invariant).** Offline, each judge's responder (`judge_responder(kind)` in `llm.py`) computes its score *deterministically* from whether `§9` is in `w.retrieved_clauses`, via the scoring functions in `domain.py`:

```python
def score_reason_code(retrieved_clauses, rc):
    has_mandate = "§9" in retrieved_clauses
    base = 0.90 if has_mandate else 0.71
    if has_mandate and "§9" in rc.cited_clauses: base += 0.01
    nudge = min(0.02, len(rc.en) / 8000.0)
    return round(min(0.97, base + nudge), 2)
def score_groundedness(retrieved_clauses, v):
    base = 0.83 if "§9" not in retrieved_clauses else 0.93
    return round(min(0.97, base + len(v.contributing) * 0.005), 2)
def score_policy_fit(retrieved_clauses, v):
    return round(min(0.97, 0.80 if "§9" not in retrieved_clauses else 0.91), 2)
```

So under the **baseline** config (no `§9`), `reason_code ≈ 0.71–0.72` — below the `0.85` target → the case is *failing*. Under the **proposed** config (`§9` added), `reason_code ≈ 0.90–0.93` → passing. Online, the *same* outcome is enforced by prompt: the judge instruction tells Gemini to score a §9-less reason code below 0.80. This is the symmetry that lets the offline-measured delta stand in for the online one: the §9 mechanism is encoded twice — once in deterministic arithmetic, once in the judge prompt — and both produce the same pass/fail boundary.

The `allow`-verdict fast path is symmetric too: `verdict_responder` short-circuits clean transactions to `allow`, `reasoncode_responder` emits a recognised-activity message, and `judge_responder` returns ~0.92–0.93 with the rationale *"Auto-allow: clean profile across layers"* — no §9 mandate needed, because there is no adverse customer action to justify.

### 3.7 Step 5 — reading and annotating evals

```python
sess = await _RUNNER.session_service.get_session(app_name=_APP, user_id="agent", session_id=sid)
st = sess.state
def _score(key):
    val = st.get(key)
    return float(val.get("score", 0.0)) if isinstance(val, dict) else 0.0
evals = {
    "groundedness": _score("eval_groundedness"),
    "policy_fit":   _score("eval_policy_fit"),
    "reason_code":  _score("eval_reason_code"),
}
annotate_evals(evals)
verdict = st.get("verdict") or w.verdict
reason_code = st.get("reason_code") or w.reason_code
```

After the run, the orchestrator re-fetches the session and reads the three `eval_*` keys. Each judge wrote a `JudgeScore` (`{score, rationale}`) under its `output_key`; `_score` defensively pulls the float `score` out of that dict (defaulting to `0.0` if the slot is malformed or empty). The `verdict`/`reason_code` reads use `st.get(...) or w.verdict` — preferring session state but falling back to the `Working` record, which the offline responders also populate. This `or` is the seam that makes both modes work through one code path: online fills state, offline fills both, and the read tolerates either.

`annotate_evals(evals)` stamps the scores onto the *current* span (the `investigation` CHAIN, still open inside the `with`):

```python
def annotate_evals(scores):
    sp = otel_trace.get_current_span()
    for k, v in scores.items():
        sp.set_attribute(f"eval.{k}", float(v))
```

This produces span attributes `eval.groundedness`, `eval.policy_fit`, `eval.reason_code`. These are exactly what the self-improvement loop's Phoenix `SpanQuery` filters on (`eval.reason_code < 0.85`) to find failing traces — closing the loop from "run an investigation" to "the agent can later read its own failure off the trace." Note the scale: per-trace evals here are **0–1 floats**; the cockpit's aggregate `live.evals` are 0–100 ints — the frontend rescales.

### 3.8 Step 6 — assembling and storing the record

```python
rec = {
    "trace_id": trace_id, "txn": txn_id, "config_version": cfg.version,
    "verdict": verdict, "reason_code": reason_code, "evals": evals,
    "signals": w.signals, "retrieved_clauses": w.retrieved_clauses,
    "similar_cases": w.similar_cases, "graph_path": graph_path,
}
if record:
    store.add(rec)
return rec
```

The record is a flat, self-describing dict: the human trace id, the transaction, the config version it ran under, the verdict + reason code, the three evals, and all the raw signal/clause/case/graph data. `store.add` prepends it to a bounded `deque(maxlen=500)` guarded by a lock.

**Derivation — why is the in-process `store` the source of truth, not Phoenix?** Phoenix span export is async and batched (`BatchSpanProcessor`), and Phoenix may not even be running. Querying Phoenix immediately after an investigation can therefore return *empty* — the spans are still in the batch queue. If the self-improvement loop read failing cases straight from Phoenix it would intermittently see nothing. So the design (per `store.py` and `improve.py`) is: present the Phoenix `SpanQuery` as the *real* mechanism, but **degrade to the in-process `store`** when Phoenix is absent or lagging. `store.failing(target)` returns exactly the rows whose `evals.reason_code < target` — the same predicate the `SpanQuery` encodes — so the two paths are interchangeable. The `record=False` flag (set by experiment re-runs) keeps experimental rows out of this source of truth.

### 3.9 The same flow, three callers

`investigate` is reused, not reimplemented, by the rest of the service:

| Caller | How it uses `investigate` |
| --- | --- |
| `server.py` `/api/investigate`, SSE `/api/stream` | Runs `investigate(txn)` with default `cfg=ACTIVE`, `record=True`; streams the resulting trace frames to the cockpit. |
| `detail.py` `investigation_detail(txn)` | Runs a real `investigate`, then reshapes the record into the rich cockpit detail (en/hi reason, policy cites, beneficiary graph from `hops_to_mule`, plus the §9-missing / reason-code-below-target flags). |
| `improve.py` `run_experiment` | Re-runs the *failing* cases under `cfg=baseline_config()` then `cfg=proposed_config(ACTIVE)` with `record=False`, and computes the per-metric delta by diffing the two eval sets — **measured by re-running, not hardcoded**. |

That last row is the whole point of the architecture: because `investigate(txn, cfg, record=False)` takes the config as a parameter and the evals are a deterministic (offline) / prompt-enforced (online) function of that config, the self-improvement loop can prove a proposed edit helps by literally running the same investigation twice and subtracting.

### 3.10 Sequence diagram — `investigate(txn)`

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Caller server or improve
    participant Inv as investigate txn
    participant Ctx as Working ContextVar
    participant Span as TracerProvider
    participant Tools as signal tools
    participant State as ADK session state
    participant Runner as InMemoryRunner root
    participant Verdict as verdict_agent
    participant RC as reasoncode_agent
    participant Panel as eval_panel parallel
    participant Store as in process store

    Caller->>Inv: investigate txn_id cfg record
    Inv->>Ctx: Working txn then set_current
    Inv->>Span: open CHAIN investigation
    Note over Span: attrs txn trace_id policy_version

    Inv->>Span: open TOOL rules.evaluate
    Inv->>Tools: rules_evaluate t cfg
    Tools-->>Inv: signal then append to Working
    Inv->>Span: open TOOL ml.risk_score graph.walk agent.velocity
    Inv->>Tools: ml graph agent
    Tools-->>Inv: signals plus graph_path
    Inv->>Span: open RETRIEVER cases.fetch_similar
    Inv->>Tools: fetch_similar_cases t
    Tools-->>Inv: similar_cases
    Inv->>Span: open RETRIEVER policy.search
    Inv->>Tools: policy_search t cfg reads editable clauses
    Tools-->>Inv: retrieved_clauses baseline omits 9

    Inv->>State: seed signals_json clauses_json similar_json graph_path empty verdict reason_code
    Inv->>Runner: run_async new_message Investigate txn

    Runner->>Verdict: interpolate signals_json graph_path similar_json
    Verdict-->>State: write verdict via output_key
    Runner->>RC: interpolate verdict clauses_json
    RC-->>State: write reason_code via output_key must cite 9 if present

    Runner->>Panel: run three judges concurrently
    Panel-->>State: write eval_groundedness eval_policy_fit eval_reason_code

    Runner-->>Inv: event stream drained
    Inv->>State: get_session read eval_ keys verdict reason_code
    Inv->>Span: annotate_evals sets eval.groundedness policy_fit reason_code
    Inv->>Span: close CHAIN investigation
    Inv->>Store: add record if record true
    Inv-->>Caller: rec trace_id verdict reason_code evals signals
```

### 3.11 Re-implementation checklist

A faithful re-implementation of this runtime must preserve these invariants:

1. **One `Working` per investigation, bound to a `ContextVar` before any responder can run.** Offline correctness depends on it.
2. **A parent CHAIN span opened on an explicit `TracerProvider`** (not the OTel global), with the six tool spans and all agent spans nested inside it.
3. **Span-kind fidelity**: rules/ml/graph/agent are `TOOL`; cases/policy are `RETRIEVER`.
4. **`policy_search` must read the editable config** so it is a genuine edit surface; the baseline must omit `§9`.
5. **Session state seeded with the exact keys** the agent instructions interpolate, JSON-serialized with `ensure_ascii=False`.
6. **`SequentialAgent` ordering** (verdict before reason code) and **`ParallelAgent`** judges, each with `output_schema` + `output_key` and `disallow_transfer_*`.
7. **Read outputs from session state with a `Working` fallback** (`st.get(...) or w.*`) so one path serves both modes.
8. **Annotate `eval.*` onto the CHAIN span** so the trace is queryable by the self-improvement loop.
9. **Record to the in-process store** as the source of truth; honor `record=False` for experiments.
10. **The §9 mechanism encoded twice** — deterministic scoring (offline) and judge prompt (online) — so the baseline-vs-proposed delta is the same in both modes and is *measured by re-running*.
