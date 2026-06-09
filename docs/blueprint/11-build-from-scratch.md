## 11. Build-From-Scratch Methodology & Recipe

This section is the reproduction recipe. Given an empty directory, a competent engineer should be able to rebuild **both** FraudLens deployables — the Python `google-adk` agent service (`agent/`, package `fraudlens_agent`) and the Next.js cockpit (repo root) — by following the ordered steps below. It is split into two parts: **(11.1) the methodology** — five disciplines, each *derived* (why this discipline, and why-not the obvious alternative) — and **(11.2/11.3) the concrete numbered recipe** for the backend and the cockpit. The recipe is not aspirational: it mirrors the actual build order, and each "verify" step corresponds to a real script that ships in the repo (`agent/slice_test.py`, `agent/phoenix_verify.py`, `agent/test_pipeline.py`, `agent/test_loop.py`).

Throughout, the load-bearing detail is the **seeded §9 weakness**: the baseline retrieval-filter config *omits* policy clause §9 (the customer-communications mandate). That single omission is what makes the self-improvement USP *demonstrable* rather than asserted — so every recipe phase is arranged to preserve and then exercise it. Build the weakness in early; it is a feature, not a bug.

---

### 11.1 Methodology — five disciplines, derived

The system touches three moving frameworks at once (`google-adk` 2.2, Arize Phoenix / OpenTelemetry / OpenInference, Next.js 16 App Router) plus an LLM whose availability is not guaranteed. Each is a place where "code from memory" silently produces something that *looks* right and *runs* but emits nothing, scores nothing, or drops the exporter. The five disciplines exist to convert those silent failures into loud, early ones.

#### Discipline 1 — Toolchain-green-first

**Statement.** Before writing *any* domain logic, prove the toolchain installs and that a single end-to-end "hello world" through each framework actually works. For the backend that means: `uv` resolves `google-adk>=2.2`, an `LlmAgent` runs under `InMemoryRunner`, an `output_schema` parses, and an OpenInference span is emitted. For the cockpit: `bun install` resolves `next@16`, `next/font` loads IBM Plex, and a page renders without a hydration mismatch.

**Derivation.** The cost of a toolchain fault scales with how much code sits on top of it when you discover it. If `phoenix.otel.register()` silently drops the exporter (the documented OTel set-global-once pitfall), discovering that after writing nine modules means re-auditing nine modules' worth of span emission. Discovering it in a 90-line slice means deleting 90 lines. The expected-cost argument is decisive: pay a fixed, small, up-front toolchain tax to make every later bug *local*.

**Why-not the alternative.** "Build the domain model first, wire the framework later" is the natural instinct — domain types feel like the stable foundation. But the domain model is the part you understand; the framework is the part you don't. Front-loading the thing you understand defers all the risk to the end, which is exactly backwards. We invert it: the framework is proven first, the domain (which we can reason about on paper) is added once the ground is known-solid.

#### Discipline 2 — Vertical-slice-before-fan-out

**Statement.** Build *one* thin path that touches every layer — one agent, one schema, one runner call, one span, read one value back out of session state — and make it pass, before building the *six* agents, the *three* judges, the panels, and the loop.

**Derivation.** A vertical slice answers the integration questions (Does `output_schema` actually populate `output_key` in session state? Does the `BaseLlm` subclass yield correctly? Does the span nest?) once, cheaply. Horizontal fan-out (write all six agents, then try to run any of them) multiplies an unknown integration risk by six before the first run. If the `BaseLlm` contract is subtly wrong, you find it once in the slice instead of six times in six agents. The real slice (`agent/slice_test.py`) is exactly this: a single `verdict_agent` with a `Verdict` pydantic schema, a per-instance `DeterministicLlm(BaseLlm)` responder, run through `InMemoryRunner`, asserting `sess.state.get("verdict")["verdict"] == "block"`.

**Why-not the alternative.** "Stub everything, then fill in" produces a skeleton that compiles but has never run a real value end-to-end, so the skeleton's shape is unverified. The slice is the opposite: narrow but *real* — a genuine value travels the whole pipe.

#### Discipline 3 — Introspect real APIs, do not code from memory

**Statement.** When binding to `google-adk`, Phoenix, or OpenInference, dump the *actual* installed signatures (`import`, then `inspect.signature`, `dir()`, read the installed source) before writing call sites. Quote real names: `from google.adk.agents import LlmAgent`, `from google.adk.runners import InMemoryRunner`, `from google.adk.models import BaseLlm`, `from google.adk.models.llm_request import LlmRequest`, `from google.adk.models.llm_response import LlmResponse`, `from openinference.instrumentation.google_adk import GoogleADKInstrumentor`, `from phoenix.trace.dsl import SpanQuery`.

**Derivation.** `google-adk` 2.2 is recent and fast-moving; class names, constructor kwargs (`output_schema`, `output_key`, `instruction`), and the `generate_content_async(self, llm_request, stream=False) -> AsyncGenerator[LlmResponse, None]` contract are not memorizable with confidence. A wrong-from-memory import fails loudly (good) but a wrong-from-memory *kwarg* or *yield shape* fails subtly — the agent runs, emits something, and the schema quietly doesn't parse. Introspection converts the second class of error into the first. The slice file's import block *is* the introspection result, frozen.

**Why-not the alternative.** Trusting training-cutoff memory for a library version released after the cutoff is a category error: the model literally cannot have seen the API. The marginal cost of `python -c "import google.adk.agents; help(google.adk.agents.LlmAgent)"` is seconds; the marginal cost of a silently-wrong binding is an afternoon.

#### Discipline 4 — Verify-do-not-assume (every claim backed by a run)

**Statement.** No capability is "done" until a script proves it. Each milestone has a named verification artifact whose assertions encode the claim:

| Claim | Verification artifact | Key assertion(s) |
|---|---|---|
| Slice works offline | `agent/slice_test.py` | `out["verdict"]=="block" and out["score"]==92` |
| Pipeline runs; §9 weakness is real | `agent/test_pipeline.py` | `rc_base < 0.85`, `rc_prop >= 0.85`, `rc_prop > rc_base` |
| Self-improvement loop closes | `agent/test_loop.py` | `imp["rails"]["all_passed"]`, `rc["delta"] > 0`, `domain.ACTIVE.version == "v2.4.1"`, `reason_code_after >= 0.85` |
| Spans actually reach Phoenix; SpanQuery returns failing rows | `agent/phoenix_verify.py` | prints `TOTAL spans ingested`, runs `SpanQuery().where("eval.reason_code < 0.85")` |

**Derivation.** The system's central promise is "the delta is *measured* by re-running, not hardcoded." A methodology that *asserted* its own claims would be self-undermining: the whole point is that numbers come from runs. So the build process eats its own dog food — `test_pipeline.py` doesn't print "the delta is +21 pts," it computes `round((rc_prop - rc_base)*100)` from two real investigations and *asserts the sign and threshold*. The number 0.72→0.93 in the narrative is the observed output, not an input.

**Why-not the alternative.** "It compiles and looks right" is the failure mode this discipline targets specifically. Phoenix is the canonical trap: spans are produced, the console shows them, but the OTLP exporter was never attached to the active provider, so `get_spans_dataframe(project_name="fraudlens-prod")` returns zero rows. Only an *ingestion* check (count created vs. count ingested — verified: 105 created → 105 ingested) catches that. Looking at code cannot.

#### Discipline 5 — Adversarial review

**Statement.** Actively try to make each claim false before declaring it true. For the §9 weakness: does the baseline *really* score below target, or did we just configure it to? For tracing: does `register()` *really* drop the exporter, and does our explicit-`TracerProvider` workaround *really* fix it? For hydration: is the first client render *really* byte-identical to SSR?

**Derivation.** A self-improving system is only credible if its "before" state is genuinely broken. If §9-omission were cosmetic — if the baseline scored 0.84 and "improved" to 0.86 — the USP would be theater. Adversarial review forces the seeded weakness to be *real and load-bearing*: deterministic eval scoring in `domain.py` makes `score_reason_code` a function of "is §9 in `retrieved_clauses`," so the gap is structural (~0.72 vs ~0.93), not a tuned constant. The two-sided assertion in `test_pipeline.py` (`rc_base < 0.85` AND `rc_prop >= 0.85`) is the adversarial check encoded: it fails the build if either side is wrong.

**Why-not the alternative.** Confirmation-seeking ("run the happy path once, see green, ship") passes for the wrong reasons constantly. The discipline is to write the assertion that would *fail* if you fooled yourself.

#### The disciplines as a single build order

```mermaid
flowchart TD
  A[Toolchain green first] --> B[Vertical slice one real path]
  B --> C[Introspect real APIs freeze signatures]
  C --> D[Build foundation layers]
  D --> E[Fan out remaining agents and screens]
  E --> F[Verify with a run not a look]
  F --> G[Integrate the two deployables]
  F -->|assertion fails| D
  G -->|adversarial review breaks a claim| D
  D -.preserve seeded §9 weakness.-> F
```

The dashed edge is the point of the whole exercise: the build keeps the §9 weakness intact through every phase so that the final verify step can *demonstrate* self-improvement on real, failing data.

---

### 11.2 Recipe A — the agent backend (`agent/`, package `fraudlens_agent`)

Target: Python 3.12, `uv`-managed, `google-adk` 2.2, Phoenix via OTLP. Work entirely inside `agent/`.

#### A0 — Toolchain green (Discipline 1)

```bash
mkdir -p agent/fraudlens_agent && cd agent
uv init --package           # or hand-write pyproject.toml
```

Write `pyproject.toml` with the *real* dependency floors (these are the shipped versions):

```toml
[project]
name = "fraudlens-agent"
requires-python = ">=3.10,<3.14"
dependencies = [
  "google-adk>=2.2,<3",
  "google-genai>=2.8",
  "arize-phoenix>=17",
  "arize-phoenix-otel>=0.16",
  "arize-phoenix-evals>=3",
  "openinference-instrumentation-google-adk>=0.1.15",
  "opentelemetry-sdk>=1.41",
  "opentelemetry-exporter-otlp>=1.41",
  "fastapi>=0.115", "uvicorn>=0.34", "sse-starlette>=2.1",
  "python-dotenv>=1.0", "httpx>=0.27",
]
[project.scripts]
fraudlens = "fraudlens_agent.cli:main"
[tool.uv]
package = true
```

Then `uv sync` (creates `.venv` + `uv.lock`). **Green check:** `uv run python -c "import google.adk, phoenix, openinference; print('ok')"`. Do not proceed until this prints `ok`.

> Derivation: pinning floors (not exact pins) on `google-adk>=2.2,<3` and `openinference-instrumentation-google-adk>=0.1.15` is deliberate — the OpenInference instrumentor must match the ADK major. The lockfile (`uv.lock`) gives reproducibility; the floor gives compatibility headroom.

#### A1 — Introspect ADK (Discipline 3)

Before writing a single agent, dump signatures:

```bash
uv run python - <<'PY'
import inspect
from google.adk.agents import LlmAgent
from google.adk.runners import InMemoryRunner
from google.adk.models import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
print(inspect.signature(LlmAgent.__init__))
print(inspect.signature(BaseLlm.generate_content_async))
print([m for m in dir(InMemoryRunner) if not m.startswith('_')])
PY
```

This is where you learn — empirically, not from memory — that an `LlmAgent` takes `name`, `model`, `instruction`, `output_schema`, `output_key`; that `BaseLlm.generate_content_async(self, llm_request, stream=False)` is an `async` generator yielding `LlmResponse`; and that `InMemoryRunner` exposes `session_service` with `create_session`/`get_session` and `run_async`. Freeze these into the slice's import block.

#### A2 — Vertical slice (Discipline 2 + 4) → `slice_test.py`

Build the single thinnest real path. This is the actual shipped `agent/slice_test.py`. Its job is to prove four things at once, offline (no Gemini key, no Phoenix server):

1. **(a)** `output_schema` parses a model's JSON into session state under `output_key`.
2. **(b)** a per-instance `DeterministicLlm(BaseLlm)` works — each agent holds its own `responder` callable (no fragile tag-parsing of one shared model).
3. **(c)** `phoenix.otel.register(...)` doesn't hang or throw with no server listening (so it's safe in offline dev).
4. an OpenInference span is emitted (console exporter proves the instrumentation fires without needing Phoenix).

The load-bearing shapes (quote, don't paraphrase):

```python
class DeterministicLlm(BaseLlm):
    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None
    async def generate_content_async(self, llm_request, stream=False):
        text = self.responder(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))

verdict_agent = LlmAgent(name="verdict_agent",
    model=DeterministicLlm(model="deterministic", responder=_verdict_response),
    instruction="Decide the fraud verdict for the transaction.",
    output_schema=Verdict, output_key="verdict")
```

Tracing in the slice uses an explicit provider + `ConsoleSpanExporter` and `GoogleADKInstrumentor().instrument(tracer_provider=_provider)` — **not** `phoenix.otel.register`. This is the first appearance of the set-global-once workaround that becomes `tracing.py`. **Green check:** `uv run python slice_test.py` prints `SLICE OK`.

> Derivation (per-instance responder vs. one shared LLM that parses a routing tag): a single shared `DeterministicLlm` would have to inspect the prompt to decide *which* agent is calling it — brittle string-matching that breaks the moment an instruction changes. Giving each `LlmAgent` its own `responder` callable makes the mapping explicit and total. This decision, made in the slice, is what `llm.py`'s `model_for(responder)` and the per-agent responders (`verdict`/`reasoncode`/`judge`/`diagnostician`/`proposer`/`critic`) generalize.

#### A3 — Foundation modules (Discipline 1 ordering: stable-down)

Build in dependency order so each module's imports already exist:

1. **`_env.py`** — `load_env()` (searches cwd `.env`, `agent/.env`, repo-root `.env`, `override=False` so real env wins) and `_normalize_auth()` (maps `GOOGLE_CLOUD_API_KEY`→`GOOGLE_API_KEY` for the Developer API, but returns early when `GOOGLE_GENAI_USE_VERTEXAI` is set, so Vertex/ADC is not corrupted by an injected key). `__init__.py` calls `load_env()` at import so every later module sees auth before reading `GEMINI_API_KEY`.
2. **`domain.py`** — `Txn` dataclass + `TXNS`; `PolicyConfig` (versioned + editable: `reason_code_clauses`, `top_k`, `min_score`, `require_clause`, `rule_weights`); `baseline_config()` / `proposed_config()`; pydantic schemas (`Signal`, `Verdict`, `ReasonCode`, `EvalScores`, `Diagnosis`, `Proposal`, `RailCheck`, `RailReport`, `JudgeScore`); the **deterministic eval scoring** (`score_reason_code`/`score_groundedness`/`score_policy_fit` as pure functions of whether §9 is in `retrieved_clauses`); `inr`/`inrShort`. **This is where the §9 weakness is seeded** — `baseline_config()` omits §9 from `reason_code_clauses`; `proposed_config()` adds it.
3. **`tools.py`** — deterministic signal computations: `rules_evaluate`, `ml_risk_score`, `graph_walk`, `agent_signal`, `fetch_similar_cases`, `policy_search`. `policy_search` reads the *editable* config — it is **the edit surface** the loop later mutates.
4. **`context.py`** — the `Working` record (per-investigation inputs) held in a `ContextVar` so offline responders can read the case under investigation without threading it through ADK.
5. **`llm.py`** — `DeterministicLlm(BaseLlm)` (offline responders returning schema-valid JSON, generalized from the slice); `ResilientLlm(BaseLlm)` (online Gemini that falls back to the deterministic responder on **any** error); `model_for(responder)` picks Gemini-id vs `DeterministicLlm`; `_online()` detection (`GEMINI_API_KEY`/`GOOGLE_API_KEY`, or Vertex via `GOOGLE_GENAI_USE_VERTEXAI`+`GOOGLE_CLOUD_PROJECT`); `GEMINI_MODEL` default `gemini-2.5-flash`; `mode()`/`status()` reporters used by the CLI.

> Derivation (deterministic eval scoring as a *pure function of §9*): if eval scores were produced only by the live LLM-as-judge, the §9 gap would be noisy and the build could never *assert* it. Making `score_reason_code` deterministic and §9-dependent gives a stable, reproducible "before/after" that the online judge then *corroborates*. The narrative numbers (~0.72 → ~0.93) are the deterministic floor; Gemini, when present, lands near them.

#### A4 — Agents, pipeline, store, tracing (fan-out, Discipline 2)

6. **`agents.py`** — an `LlmAgent` helper; `verdict_agent` + `reasoncode_agent` composed into `reasoning_pipeline = SequentialAgent(...)`; three judge agents composed into `eval_panel = ParallelAgent(...)` (the LLM-as-judge panel); plus `diagnostician_agent` / `proposer_agent` / `critic_agent`. Each agent = `model_for(responder)` + `output_schema` + `output_key` + `instruction` (with state interpolation for the online path).
7. **`pipeline.py`** — `investigate(txn, cfg=..., record=...)`: sets `Working`; computes signals as OpenInference **TOOL**/**RETRIEVER** spans nested inside a **CHAIN** span named `investigation`; runs the root `SequentialAgent([reasoning_pipeline, eval_panel])` via `InMemoryRunner`; reads `verdict`/`reason_code`/`eval_*` from session state; annotates evals onto the span; records to the store.
8. **`store.py`** — an in-process `deque` `record(...)` that is **the self-improvement loop's source of truth** (Phoenix export is async/lagging, so the loop cannot depend on it being current); `failing(target)` returns records below the reason-code target.
9. **`tracing.py`** — builds an **explicit** `TracerProvider` (deliberately *not* `phoenix.otel.register` — to avoid the OTel set-global-once pitfall that silently dropped the exporter); OTLP HTTP exporter to `PHOENIX_COLLECTOR_ENDPOINT + "/v1/traces"`; project `fraudlens-prod`; `GoogleADKInstrumentor(tracer_provider=provider)`; `tool_span(name, kind)` for CHAIN/TOOL/RETRIEVER; `annotate_evals(...)` setting `eval.*` span attributes; graceful degradation to an in-process span counter when no Phoenix endpoint is set.

**Green check (Discipline 4):** `uv run python test_pipeline.py`. It investigates `TXN-9F3A21` under `baseline_config()` (expects `block`, weak reason-code), under `proposed_config(domain.ACTIVE)` (expects improved reason-code), and `TXN-9F39F4` under baseline (expects `allow`), then asserts `rc_base < 0.85`, `rc_prop >= 0.85`, `rc_prop > rc_base`, and prints the **measured** delta `0.72 -> 0.93 (+21 pts)`.

#### A5 — The self-improvement loop → `improve.py` (verify with `test_loop.py`)

10. **`improve.py`** — `query_failing_traces()` (Phoenix `SpanQuery().where("eval.reason_code < 0.85")` → store fallback); `ensure_failing()`; `run_experiment(...)` (baseline vs proposed, **re-runs** the failing cases and computes per-metric deltas — never hardcoded); `propose_improvement()` (diagnostician → proposer → critic → experiment, returns `awaiting_approval`); `approve_and_apply()` (mutate the **ACTIVE** config, version bump `v2.4.0 → v2.4.1`, re-run the failing cases).

**Green check:** `uv run python test_loop.py`. It runs three investigations (≥2 fail under baseline), calls `propose_improvement()`, asserts `rails.all_passed`, asserts the experiment's `reason_code` `delta > 0`, then `approve_and_apply()` and asserts `domain.ACTIVE.version == "v2.4.1"` and `reason_code_after >= 0.85`. This is the USP, proven by a run.

#### A6 — Real Phoenix ingestion → `phoenix_verify.py` (Discipline 4 + 5, adversarial)

11. Launch Phoenix in-process, point the exporter at it, run five investigations, force-flush, sleep for the batch exporter, then **count ingested spans** and run the `SpanQuery`:

```python
session = px.launch_app(port=6006, run_in_thread=True)
os.environ["PHOENIX_COLLECTOR_ENDPOINT"] = "http://localhost:6006"
# ... setup_tracing(); run 5 investigations; force_flush; sleep(5)
df = Client().spans.get_spans_dataframe(project_name="fraudlens-prod", limit=3000)
print("TOTAL spans ingested:", len(df))     # verified: 105 created -> 105 ingested
SpanQuery().where("eval.reason_code < 0.85")  # -> failing rows
```

This is the adversarial check that the explicit-provider tracing actually *exports* (not just *creates*) spans — the difference `register()` would have silently hidden.

#### A7 — Service surface and packaging

12. **`server.py`** — FastAPI + CORS + SSE. Endpoints: `GET /healthz`, `GET /api/queue`, `POST /api/investigate`, `GET /api/investigation/{txn}`, `GET /api/traces`, `GET /api/stream` (SSE, live real investigations every ~2.5s), `POST /api/improve/propose`, `POST /api/improve/approve`, `GET /api/policy`. SSE frames carry `event=type` (`trace`/`error`); per-trace evals are 0–1 `{g, p, rc}`.
13. **`detail.py`** — `investigation_detail(txn)` runs a real investigation and shapes the rich cockpit detail (verdict/score/conf/signals/`reason_en`+`reason_hi`/evals/policy_cites/similar/recommend + `traceDetail` spans reflecting the real §9-missing and reason-code-below-target flags + a beneficiary graph reflecting real `hops_to_mule`).
14. **`cli.py`** — `fraudlens demo|investigate|improve|serve` (`serve` defaults `--host 0.0.0.0 --port 8088`).
15. **`Dockerfile`** — `python:3.12-slim` + `uv pip install --system -e .`, binds `uvicorn fraudlens_agent.server:app --host 0.0.0.0 --port ${PORT}` (Cloud Run injects `$PORT`).

**Final backend green check:** `uv run fraudlens demo` prints the full story end to end — queue investigated, evals flag the weak verdicts, agent reads its own traces, bounded edit proposed, rails pass, experiment shows measured deltas, human approves, version bumps, re-run clears target ("was 0.72").

---

### 11.3 Recipe B — the cockpit (repo root)

Target: Next.js 16 App Router, TypeScript, `bun`, `output: "standalone"`. Same five disciplines, frontend-shaped.

#### B0 — Toolchain green (Discipline 1)

```bash
bun create next-app   # or hand-write package.json + tsconfig
bun install
bun run dev           # must render a page with no hydration warning in console
```

Pin the real versions: `next 16.2.7`, `react`/`react-dom` `19.2.4`. **Green check:** the default page renders and `bun run typecheck` (`tsc --noEmit`) is clean. Do not proceed past a hydration warning — it will only get harder to find later.

#### B1 — Design-system + fonts slice (Discipline 2)

The cockpit's "vertical slice" is: fonts load + tokens apply + one styled element renders identically on server and client.

1. `app/globals.css` — the control-room design tokens (`--bg-0..4`, `--line`, `--tx-hi/mid/lo`, accent `--ac`, Phoenix `--px`, status colors used **only** for meaning). Ported verbatim from the design prototype.
2. `app/layout.tsx` — wire `next/font/google` `IBM_Plex_Sans` / `IBM_Plex_Mono` / `IBM_Plex_Sans_Devanagari` to CSS variables (`--font-plex-sans`, `--font-plex-mono`, `--font-plex-deva`) on `<html>`. Self-hosted at build time → no runtime CDN dependency (Cloud Run friendly; Devanagari subset is required for the Hindi reason codes).

> Derivation (fonts in the slice, not later): `next/font` participates in SSR by inlining `@font-face` and class names. If a font is added after screens exist, every screen's class strings shift and you re-verify hydration everywhere. Proving the font wiring in the slice fixes the SSR output shape once.

#### B2 — Foundation (`lib/`) before any screen (Discipline 2)

Build the data and state spine so screens are pure consumers:

3. `lib/types.ts` — domain types (mirror the backend's cockpit-shaped detail: verdict, evals, signals, policy cites, similar, graph).
4. `lib/data.ts` — typed **deterministic** mock + LIVE seeds. **No random-number or wall-clock calls at module load** (Discipline 5 / hydration safety).
5. `lib/live.tsx` — `LiveProvider` + `useLive` + `AnimatedNumber`: a deterministic seed, then a **client-only** interval tick started in `useEffect`; `agentStreamActive` / `agentDataActive` flags gate whether real backend data overrides the synthetic feed.
6. `lib/app-context.tsx` — modal/selection state, `useGo` navigation, toasts.
7. `lib/agent.ts` — backend client: `agentEnabled` (gated on `NEXT_PUBLIC_AGENT_URL`, mock by default); `getHealth` / `getTraces` / `getInvestigationDetail` / `proposeImprovement` / `approveImprovement` / `openTraceStream`.
8. `components/ui.tsx` — the primitive library: `Verdict`, `GraphMini` (live self-evolving SVG), `Spark` (gradient ids via `useId`), `Stat`, `SegBar`, `SignalRow`, `Modal`, `RailCheck`, `DiffView`, `ExpCompare`, `LineChart`.

**The hydration contract (derive it, Discipline 5).** SSR output must byte-match the first client render. Three rules make this total:
- deterministic seed data — no `Math.random()`/`Date.now()` at module load;
- all time-based motion (the live interval, the mount-gated clock) starts in `useEffect`, which never runs on the server;
- every generated id is stable — `Spark` uses React `useId()`, never random strings.

**Green check:** `bun run dev`, open the console, hard-reload. Zero hydration warnings. This is the frontend's "verify-do-not-assume."

#### B3 — Shell, then screens, then routes (fan-out)

9. `components/`: `AppShell` (providers + nav + status strip + modal host + toast host), `NavRail`, `TopStrip` (mount-gated clock), `ModalHost` (decision/approval/rollback/policy/export/modelcard/trace_raw/difffull), `ToastHost`.
10. `screens/`: `CommandCenter`, `Investigation` (+ `TracePanel`), `Phoenix`, `Lab` (the Self-Improvement hero), `Governance`, `Versioning`.
11. `app/` routes: `/` (Command Center), `/investigation`, `/phoenix`, `/lab`, `/governance`, `/policy`.

#### B4 — Infra

12. `next.config.ts` — `output: "standalone"` (emits `.next/standalone/server.js` for Cloud Run), `reactStrictMode: true`.
13. `Dockerfile` — three stages: `bun install --frozen-lockfile` (deps) → `bun run build` (builder) → `node:22-slim` runtime running `node server.js` on `0.0.0.0:$PORT`. (Bun installs/builds fast; the Next standalone output is a *Node* server, so it runs on Node, not bun.)

#### B5 — Wire the agent (Discipline 4, last)

The cockpit ships fully functional on mock data; the backend is an *enhancement*, gated on `NEXT_PUBLIC_AGENT_URL`. When set:
- the SSE stream (`openTraceStream` → `/api/stream`) feeds the live trace feed and the synthetic stream stops (`agentStreamActive`);
- a poll of `/healthz` + `/api/traces` overrides eval-health / verdict-mix / span counts (`agentDataActive`);
- the Investigation screen fetches `/api/investigation/{txn}` for real per-txn detail;
- the Lab buttons call `/api/improve/propose` then `/api/improve/approve`.

**Scale note (a real seam to get right):** per-trace evals from the backend are 0–1 `{g, p, rc}`; aggregate `live.evals` in the cockpit are 0–100 integers. The wiring layer multiplies by 100 — verify a single trace's `rc` of `0.72` shows as `72` in the aggregate panel.

**Final cockpit green check:** with `NEXT_PUBLIC_AGENT_URL` pointed at a running `fraudlens serve`, open `/lab`, click *Propose*, and watch the experiment compare (`ExpCompare`) populate from the backend's *measured* `0.72 → 0.93` delta — then *Approve* and watch the policy version bump to `v2.4.1`. The §9 weakness, seeded all the way back in `domain.py` step A3, is now visibly fixed by the agent itself, end to end across both deployables.

---

### 11.4 The combined build order (both projects)

```mermaid
flowchart TD
  subgraph Backend [Agent backend agent]
    BA[A0 uv sync toolchain green] --> BB[A1 introspect ADK signatures]
    BB --> BC[A2 vertical slice slice_test.py]
    BC --> BD[A3 foundation env domain tools context llm seed §9]
    BD --> BE[A4 agents pipeline store tracing]
    BE --> BF[A5 improve.py loop]
    BF --> BG[A6 phoenix_verify count ingested]
    BG --> BH[A7 server detail cli docker]
  end
  subgraph Frontend [Cockpit repo root]
    FA[B0 bun install toolchain green] --> FB[B1 fonts and tokens slice]
    FB --> FC[B2 foundation lib data live context ui hydration safe]
    FC --> FD[B3 shell screens routes]
    FD --> FE[B4 next config standalone docker]
  end
  BH --> WIRE[B5 wire cockpit to backend env gated]
  FE --> WIRE
  WIRE --> DONE[Demo end to end §9 fixed by the agent]
```

Each project independently obeys *green → slice → introspect/foundation → fan-out → verify*; the two converge only at the final env-gated wiring step, which is why each can be built, run, and demoed on its own first. The single thread that runs through both — and the reason the build order is arranged the way it is — is the seeded §9 weakness: introduced early in the backend's domain layer, preserved through every verify gate, and finally exercised live across the wire so the self-improvement USP is *shown*, not claimed.
