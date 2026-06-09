## 1. System Architecture Overview

FraudLens is a self-improving, multi-agent fraud-investigation system built for Indian banks. Its defining property is not "an LLM that scores transactions" — it is a closed loop in which the agent **reads its own failing traces out of an observability backend, diagnoses the failure pattern, proposes a bounded policy edit, measures the improvement by re-running, and applies it after human approval**. To make that loop credible, the system is organized into three planes that are deliberately decoupled: a presentation plane (the cockpit), a cognition plane (the agent service), and an observability plane (Phoenix). Each plane runs and degrades independently, and the coupling between them is gated by exactly one environment variable on the frontend side and a handful on the backend side.

This section establishes the macro picture: what the three planes are, how the two deployables are laid out on disk, why each technology was chosen (and what the alternatives were), how a single suspicious transaction flows end-to-end from queue to verdict to trace to cockpit to self-improvement, and how the whole thing keeps working when any one of Gemini, Phoenix, or the backend is missing.

### 1.1 The Three Planes

The system is a *triad*. Reading the planes in order — presentation, cognition, observability — also happens to be the order of decreasing visibility and increasing "this is where the real product lives."

| Plane | Deployable | Tech | Responsibility | Source of truth |
|-------|-----------|------|----------------|-----------------|
| Presentation (Cockpit) | Next.js app at repo root | Next.js 16 App Router + TypeScript + React 19, served as a standalone Node bundle | Render the investigation cockpit: queue, per-txn investigation, live trace feed, Phoenix view, Self-Improvement Lab, governance, policy. Drive human decisions (approve / rollback). | Mock/live engine in `lib/` by default; the agent backend when `NEXT_PUBLIC_AGENT_URL` is set |
| Cognition (Agent System) | Python `google-adk` service in `agent/` | `google-adk` 2.2 on Python 3.12, FastAPI + SSE, `uv`-managed | Run the multi-agent investigation graph (reasoning → evals), compute deterministic signals, run the self-improvement loop (diagnose → propose → critique → experiment → approve → apply). | `store.py` in-process deque (`_RECORDS`), `domain.ACTIVE` policy config |
| Observability (Phoenix) | Arize Phoenix (external process / container) | OpenTelemetry SDK + OpenInference + Phoenix OTLP collector | Ingest spans, host the trace UI under project `fraudlens-prod`, answer `SpanQuery` requests for failing traces. | Phoenix's own span store (async, batched, possibly lagging — hence the in-process fallback) |

**Derivation — why three planes rather than one app or two.** A naive build would merge cognition into the Next.js server (API routes calling an LLM) and skip a dedicated tracing backend. We rejected that for three reasons:

1. **Language fit for the agent runtime.** `google-adk` (the Agent Development Kit) and its OpenInference instrumentation are Python-first. Re-implementing the ADK multi-agent semantics (SequentialAgent, ParallelAgent, per-agent `output_schema`/`output_key`, the Runner/session-state contract) in TypeScript would be a from-scratch port with no upstream support. Keeping cognition in Python lets us consume ADK and `openinference-instrumentation-google-adk` directly.
2. **The USP requires a real observability substrate.** "Self-improvement via learning from tracing" is only honest if there is genuine tracing infrastructure: spans with `eval.*` attributes, a queryable store, and a `SpanQuery` for `eval.reason_code < 0.85`. Phoenix is that substrate. Folding evals into application state would make the "agent reads its own traces" story a fiction. (We *do* keep an in-process fallback — see §1.7 — but that is a degradation path, not the primary mechanism.)
3. **Independent failure and independent scaling.** The cockpit must render a useful demo with no API key, no Phoenix, and no backend. The agent must run head-less (CLI `fraudlens demo`) with no cockpit. Phoenix must be optional. Three planes give three independent on/off switches; a monolith gives one.

The cost of three planes is two deployables, two Dockerfiles, and a network hop. We accept that cost because both deployables target Cloud Run (each emits a single container binding `0.0.0.0:$PORT`), and the network hop is a single, optional, CORS-permitted REST+SSE boundary.

### 1.2 C4-Style System Context

At the context level there are two human-facing actors (a fraud analyst and a policy/governance approver — often the same person in a demo) and three external systems the planes depend on. The cockpit talks to exactly one upstream (the agent), the agent talks to two (Gemini/Vertex for cognition, Phoenix for tracing), and both LLM and Phoenix dependencies are optional.

```mermaid
flowchart TD
  Analyst[Fraud Analyst]
  Approver[Policy Approver]

  subgraph FraudLens
    Cockpit[Cockpit Next.js 16 cockpit UI]
    Agent[Agent System google-adk service]
  end

  Phoenix[Arize Phoenix tracing backend]
  Gemini[Gemini or Vertex AI LLM]

  Analyst -->|reviews investigations, runs improve| Cockpit
  Approver -->|approves bounded edit, rollback| Cockpit
  Cockpit -->|REST plus SSE, gated on NEXT_PUBLIC_AGENT_URL| Agent
  Agent -->|OTLP HTTP spans, optional| Phoenix
  Agent -->|SpanQuery failing traces, optional| Phoenix
  Agent -->|LLM calls, optional with deterministic fallback| Gemini
```

**Reading the diagram.** The two boxes inside the FraudLens boundary are the two deployables. Every edge leaving FraudLens is optional: the Cockpit→Agent edge is dead unless `NEXT_PUBLIC_AGENT_URL` is set (default: mock); the Agent→Phoenix edges are dead unless `PHOENIX_COLLECTOR_ENDPOINT` is set; the Agent→Gemini edge is dead unless an auth path is configured, and even when configured it degrades to a deterministic in-process responder on any error. There is no edge from the Cockpit straight to Phoenix or to Gemini — the agent is the only thing that holds keys and the only thing that writes traces. That single-funnel design keeps secrets out of the browser bundle and makes the cockpit safe to ship as a static-ish standalone Node app.

### 1.3 Container / Component View

Zooming in, each plane decomposes into the modules an implementer must build. On the cockpit side the load-bearing pieces are the screens, the `lib/` engine (mock + live + agent client), and the App Router shell. On the agent side the pipeline orchestrates ADK agents over deterministic tools, writes spans through an explicit OpenTelemetry `TracerProvider`, records to the in-process store, and exposes everything over FastAPI.

```mermaid
flowchart TB
  subgraph CockpitPlane[Cockpit plane Next.js standalone]
    Screens[screens CommandCenter Investigation Phoenix Lab Governance Versioning]
    Liblive[lib live.tsx LiveProvider seed plus client tick]
    Libdata[lib data.ts deterministic mock seeds]
    Libagent[lib agent.ts backend client gated on NEXT_PUBLIC_AGENT_URL]
    Shell[components AppShell NavRail ModalHost ToastHost ui.tsx]
    Screens --> Liblive
    Liblive --> Libdata
    Liblive --> Libagent
    Shell --> Screens
  end

  subgraph AgentPlane[Agent plane google-adk FastAPI service]
    Server[server.py FastAPI CORS SSE endpoints]
    Pipeline[pipeline.py investigate root SequentialAgent]
    Agents[agents.py reasoning_pipeline eval_panel diagnostician proposer critic]
    Tools[tools.py deterministic signals plus policy_search edit surface]
    LLM[llm.py model_for ResilientLlm DeterministicLlm]
    Domain[domain.py Txn PolicyConfig schemas deterministic eval scoring]
    Improve[improve.py query_failing run_experiment propose approve]
    Tracing[tracing.py explicit TracerProvider OTLP exporter]
    Store[store.py in-process deque source of truth]
    Server --> Pipeline
    Server --> Improve
    Pipeline --> Agents
    Pipeline --> Tools
    Pipeline --> Tracing
    Pipeline --> Store
    Agents --> LLM
    Agents --> Domain
    Tools --> Domain
    Improve --> Store
    Improve --> Pipeline
  end

  Phoenix[Arize Phoenix project fraudlens-prod]
  Gemini[Gemini or Vertex AI]

  Libagent -->|GET healthz api traces api stream POST improve| Server
  Tracing -->|OTLP HTTP v1 traces| Phoenix
  Improve -->|SpanQuery eval reason_code below 0.85| Phoenix
  LLM -->|generate_content_async| Gemini
```

**Component responsibilities (agent side), grounded in the source:**

- `server.py` — `FastAPI(title="FraudLens Agent", version="0.1.0")` with permissive CORS (`allow_origins=["*"]`). Endpoints: `GET /healthz`, `GET /api/queue`, `POST /api/investigate`, `GET /api/investigation/{txn_id}`, `GET /api/traces`, `GET /api/policy`, `POST /api/improve/propose`, `POST /api/improve/approve`, `GET /api/stream` (SSE). On startup it calls `setup_tracing()` and, if `FRAUDLENS_LIVE` is truthy, launches `_live_loop()` which investigates a real transaction every `FRAUDLENS_LIVE_INTERVAL` (default 2.5s) and `_broadcast`s a `type:"trace"` frame to all SSE subscribers.
- `pipeline.py` — `investigate(txn_id, cfg, record)` is the heart. It sets the `Working` context record, opens a CHAIN span named `"investigation"`, computes six signals as TOOL/RETRIEVER spans (`rules.evaluate`, `ml.risk_score`, `graph.walk`, `agent.velocity`, `cases.fetch_similar`, `policy.search`), creates an ADK session seeded with `signals_json/clauses_json/similar_json/...` state, runs the root `SequentialAgent("fraudlens_investigation", sub_agents=[reasoning_pipeline, eval_panel])` via `InMemoryRunner`, reads `verdict`/`reason_code`/`eval_*` out of session state, calls `annotate_evals(...)` on the span, and `store.add(rec)`.
- `tracing.py` — builds the `TracerProvider` **explicitly** (project `fraudlens-prod`, `service.name="fraudlens-agent"`), attaches an OTLP HTTP exporter to `PHOENIX_COLLECTOR_ENDPOINT + "/v1/traces"`, instruments ADK via `GoogleADKInstrumentor(tracer_provider=provider)`, and always adds a `_Counter` span processor so `SPAN_COUNT` is reported even with no Phoenix.
- `store.py` — a thread-safe `deque(maxlen=500)`; `failing(0.85)` returns records whose `evals["reason_code"] < 0.85`. This is the documented **source of truth** for the loop because Phoenix export is async/batched.
- `improve.py` — `query_failing_traces` (Phoenix `SpanQuery` → store fallback), `run_experiment` (baseline vs proposed, re-runs failing cases, computes per-metric deltas), `propose_improvement` (diagnostician → proposer → critic → experiment → `awaiting_approval`), `approve_and_apply` (mutate `domain.ACTIVE`, version bump, re-run).

**Component responsibilities (cockpit side):** `lib/agent.ts` is the only module that knows the backend exists. `agentEnabled()` returns `AGENT_URL.length > 0` where `AGENT_URL = (process.env.NEXT_PUBLIC_AGENT_URL || "").replace(/\/$/, "")`. Every fetch is `cache: "no-store"` and wrapped in try/catch that returns a null/empty sentinel — a backend that 500s or is unreachable can never crash a render. `lib/live.tsx` owns two module-level flags, `agentStreamActive` and `agentDataActive`; when the SSE stream or the `/healthz`+`/api/traces` poll succeeds, these flip on and the synthetic mock generators stop overwriting the corresponding slices of live state.

### 1.4 Repository Layout (annotated)

Both deployables live in one repo. The Next.js app is at the root; the agent is a self-contained Python package under `agent/`. They share only the optional REST/SSE contract and a `.env` (the agent's `_env.py` deliberately searches the repo-root `.env` so a single project key file serves both).

```
FraudLens/                         # repo root = the COCKPIT deployable (Next.js)
├── app/                           # Next.js 16 App Router
│   ├── layout.tsx                 # root layout; next/font (IBM Plex Sans/Mono/Devanagari)
│   ├── globals.css                # design-system tokens
│   ├── page.tsx                   # / Command Center
│   ├── investigation/             # /investigation
│   ├── phoenix/                   # /phoenix (trace view)
│   ├── lab/                       # /lab Self-Improvement (hero screen)
│   ├── governance/                # /governance
│   └── policy/                    # /policy
├── components/
│   ├── AppShell.tsx               # providers + nav + status strip + modal/toast hosts
│   ├── NavRail.tsx                # left nav
│   ├── TopStrip.tsx               # mount-gated clock (hydration-safe)
│   ├── ModalHost.tsx              # decision/approval/rollback/policy/export/modelcard/trace_raw/difffull
│   ├── ToastHost.tsx
│   └── ui.tsx                     # Verdict, GraphMini, Spark, Stat, SegBar, SignalRow, Modal, DiffView, ...
├── screens/
│   ├── CommandCenter.tsx
│   ├── Investigation.tsx          # + TracePanel
│   ├── Phoenix.tsx
│   ├── Lab.tsx
│   ├── Governance.tsx
│   └── Versioning.tsx
├── lib/
│   ├── types.ts                   # domain types
│   ├── data.ts                    # typed deterministic mock + LIVE seeds
│   ├── live.tsx                   # LiveProvider + useLive + AnimatedNumber; agentStream/DataActive flags
│   ├── app-context.tsx            # modal/selection/useGo + toasts
│   └── agent.ts                   # backend client (the ONLY agent-aware module)
├── next.config.ts                 # output:"standalone", reactStrictMode:true
├── package.json                   # next 16.2.7, react 19.2.4 (deps minimal by design)
├── bun.lock                       # bun lockfile (install/build)
├── Dockerfile                     # bun build -> Node 22 standalone runtime
├── tsconfig.json
└── agent/                         # the AGENT deployable (Python google-adk service)
    ├── fraudlens_agent/           # package
    │   ├── __init__.py
    │   ├── _env.py                # load_env() (cwd/agent/repo-root) + _normalize_auth()
    │   ├── domain.py              # Txn+TXNS; PolicyConfig; schemas; deterministic eval scoring
    │   ├── tools.py               # rules_evaluate/ml_risk_score/graph_walk/.../policy_search (edit surface)
    │   ├── llm.py                 # model_for / ResilientLlm / DeterministicLlm / mode / _online
    │   ├── context.py             # Working record (ContextVar) for offline responders
    │   ├── agents.py              # LlmAgent helper; reasoning_pipeline; eval_panel; diag/proposer/critic
    │   ├── pipeline.py            # investigate(): signals as spans + ADK Runner + store.add
    │   ├── store.py               # in-process deque = self-improvement source of truth
    │   ├── tracing.py             # explicit TracerProvider -> OTLP -> Phoenix (graceful fallback)
    │   ├── improve.py             # query_failing / run_experiment / propose / approve_and_apply
    │   ├── detail.py              # investigation_detail(): rich cockpit-shaped per-txn payload
    │   ├── server.py              # FastAPI + CORS + SSE endpoints
    │   └── cli.py                 # fraudlens demo | investigate | improve | serve
    ├── pyproject.toml             # uv project; google-adk>=2.2; arize-phoenix; fastapi; ...
    ├── uv.lock                    # uv lockfile (reproducible install)
    ├── Dockerfile                 # python:3.12-slim + uv; uvicorn 0.0.0.0:$PORT
    ├── .env.example               # auth + Phoenix + live-feed config (documented)
    ├── phoenix_verify.py          # 105 spans created -> 105 ingested; SpanQuery returns rows
    └── test_pipeline.py / test_loop.py / slice_test.py
```

**Derivation — why one repo, two deployables.** Co-locating keeps the REST/SSE contract types honest (the TypeScript `AgentTrace`/`AgentHealth`/`AgentRec` interfaces in `lib/agent.ts` mirror the JSON the FastAPI endpoints emit), lets a single repo-root `.env` configure both (the agent's `_env.py` walks up to the repo root), and makes the demo one-clone. We avoid a monorepo tool (Nx/Turborepo) because the two stacks share no build graph — bun builds one, uv builds the other — so a tool would add ceremony without removing work.

### 1.5 Technology Stack and Rationale

Every choice below is load-bearing for either the USP or the "must work offline" constraint. The table records the choice, the rejected alternative, and the deciding factor.

| Layer | Choice (pinned) | Rejected alternative | Deciding factor |
|-------|-----------------|----------------------|-----------------|
| Frontend framework | Next.js 16.2.7 App Router, React 19.2.4, `output:"standalone"` | Vite SPA; plain CRA | App Router gives SSR + a single `server.js` standalone bundle that drops straight onto Cloud Run; `next/font` self-hosts IBM Plex Sans/Mono/**Devanagari** (Hindi reason codes) with zero layout shift. |
| Frontend package mgr / build | bun (`bun install --frozen-lockfile`, `bun run build`) | npm / pnpm | bun installs and builds fastest; the Dockerfile uses `oven/bun:1` for deps+build, then runs the emitted Node `server.js` on `node:22-slim` (Next emits a Node server, so we run it on Node, not bun). |
| Frontend runtime deps | Only `next`/`react`/`react-dom` | A chart/UI library (recharts, MUI) | Keeping deps minimal makes the bundle hermetic and the hydration story controllable; all visuals (Spark, GraphMini, LineChart) are hand-rolled SVG in `ui.tsx`. |
| Agent framework | `google-adk>=2.2,<3` | LangChain / LlamaIndex / hand-rolled orchestration | ADK gives first-class `SequentialAgent`/`ParallelAgent`, per-agent `output_schema`+`output_key`, and a Runner/session-state contract — and it has an **OpenInference instrumentor** (`openinference-instrumentation-google-adk`) so agent steps become spans for free, which the USP depends on. |
| LLM | Gemini (`google-genai>=2.8`), default `gemini-2.5-flash` | OpenAI / Anthropic via ADK adapters | Native to ADK + Vertex; `gemini-2.5-flash` is fast/cheap for high-volume investigation; works at Vertex location `global`. Wrapped in `ResilientLlm` so any error falls back to a deterministic responder. |
| Agent web server | FastAPI `>=0.115` + `uvicorn` + `sse-starlette` | Flask; Django; raw ASGI | Async-native (the live loop and SSE need `asyncio`), Pydantic request/response (`InvestigateBody`), trivial CORS middleware, and `sse_starlette.EventSourceResponse` gives the live trace feed without a websocket. |
| Python packaging | `uv` (`[tool.uv] package=true`, `uv.lock`, `uv pip install --system -e .`) | pip + venv; Poetry | `uv` is fast and reproducible; the Dockerfile pulls the `ghcr.io/astral-sh/uv` binary and installs from the lockfile, keeping the slim image small and the build deterministic. |
| Observability backend | Arize Phoenix (`arize-phoenix>=17`, `-otel>=0.16`, `-evals>=3`) | Jaeger/Tempo + Grafana; Langfuse | Phoenix is purpose-built for LLM/agent traces, hosts the trace UI, supports `eval.*` span attributes and `SpanQuery` — exactly the primitives the self-improvement loop reads (`eval.reason_code < 0.85`). |
| Tracing protocol | OpenTelemetry SDK (`>=1.41`) + OTLP HTTP exporter + OpenInference semantic conventions | Vendor SDK; OTLP gRPC | OTel is the neutral standard; OpenInference adds the LLM/agent span semantics (span kinds CHAIN/TOOL/RETRIEVER, `input.value`/`output.value`/`eval.*`) Phoenix understands. HTTP (`/v1/traces`) avoids gRPC port/proxy friction on Cloud Run. |
| Agent↔agent protocol | `a2a-sdk>=0.3.4,<0.4` present | none | Available for agent-to-agent messaging; the core graph uses ADK sub-agents directly. |

**Derivation — the one subtle build decision.** The frontend Dockerfile is a three-stage build: bun for `deps`, bun for `build`, then `node:22-slim` for `runner`. The comment in the Dockerfile states the reason directly — *Next emits a Node `server.js`, so run it on Node, not bun*. Using bun to run the standalone server would risk runtime incompatibilities; using Node to *build* would be slower. Splitting the stages gets bun's install/build speed and Node's runtime fidelity, and the final image copies only `.next/standalone`, `.next/static`, and `public/` under a non-root `nextjs` user.

**Derivation — why an explicit `TracerProvider` instead of `phoenix.otel.register()`.** The convenience helper sets the OTel *global* provider, which can only be set once per process. If something else (or a re-import) had already set a global, `register()` would silently no-op and the Phoenix exporter would be dropped — traces would vanish with no error. `tracing.py` therefore builds its own `TracerProvider`, attaches the exporter and a `_Counter` processor to it, and `tracer()` returns `_provider.get_tracer(...)` **directly**, bypassing the global. It still best-effort calls `set_tracer_provider` (harmless if it no-ops) but never depends on it. This is verified in `phoenix_verify.py`: 105 spans created → 105 ingested, and `SpanQuery` returns the failing rows.

### 1.6 End-to-End Data Flow

The canonical journey is a single suspicious transaction traveling from the queue to a verdict, to spans in Phoenix, to the cockpit, and then through one turn of the self-improvement loop. The sequence below shows it with the agent enabled (`NEXT_PUBLIC_AGENT_URL` set) and Phoenix present; the degraded variants are in §1.7.

```mermaid
sequenceDiagram
  participant U as Analyst
  participant C as Cockpit lib agent.ts
  participant S as FastAPI server.py
  participant P as pipeline.investigate
  participant A as ADK agents reasoning plus eval
  participant T as tracing.py
  participant PH as Phoenix
  participant ST as store.py
  participant IM as improve.py

  U->>C: open Investigation for a txn
  C->>S: GET api investigation txn
  S->>P: investigate txn
  P->>T: CHAIN investigation span plus 6 TOOL RETRIEVER signal spans
  P->>A: run root SequentialAgent reasoning then eval panel
  A-->>P: verdict reason_code eval scores in session state
  P->>T: annotate_evals on the span
  T->>PH: OTLP HTTP v1 traces export
  P->>ST: store.add rec
  P-->>S: rich detail payload
  S-->>C: JSON verdict signals reason_en hi evals cites graph
  C-->>U: render investigation plus trace panel

  Note over U,IM: Self improvement turn
  U->>C: click Propose in the Lab
  C->>S: POST api improve propose
  S->>IM: propose_improvement
  IM->>PH: SpanQuery eval reason_code below 0.85
  PH-->>IM: failing rows or fallback to store
  IM->>A: diagnostician then proposer then critic
  IM->>P: run_experiment baseline vs proposed re-run failing cases
  P-->>IM: per metric deltas measured not hardcoded
  IM-->>C: awaiting_approval diagnosis proposal rails experiment
  U->>C: click Approve
  C->>S: POST api improve approve
  S->>IM: approve_and_apply mutate ACTIVE version bump re-run
  IM-->>C: reason_code_after about 0.93
```

**Walkthrough of the load-bearing steps:**

1. **Signals as spans.** `_compute_signals` runs six deterministic computations, each inside a `tool_span(...)` with the correct OpenInference kind: `rules.evaluate`, `ml.risk_score`, `graph.walk`, `agent.velocity` (all TOOL), `cases.fetch_similar` and `policy.search` (RETRIEVER). `policy.search` reads the **editable** `cfg.reason_code_clauses` — this is the single surface the self-improvement loop edits.
2. **Reasoning then evals.** The root agent is `SequentialAgent([reasoning_pipeline, eval_panel])`. `reasoning_pipeline` is itself a `SequentialAgent(verdict_agent → reasoncode_agent)`; `eval_panel` is a `ParallelAgent` of three LLM-as-judge agents (groundedness, policy_fit, reason_code). Each writes to its `output_key` in session state.
3. **The seeded weakness.** With the **baseline** config, `policy.search` omits clause §9 (the customer-communications mandate). The reason-code judge — deterministically in offline mode via `score_reason_code`, and via an explicit §9-requiring instruction online — scores the reason code at roughly **0.72**, below the 0.85 target, because the message is generic ("stopped for a security check"). With §9 present, the message becomes specific and bilingual and scores roughly **0.93**.
4. **Trace + record.** `annotate_evals(evals)` writes `eval.groundedness/eval.policy_fit/eval.reason_code` onto the CHAIN span; `tracing.py` exports it via OTLP HTTP to Phoenix; `pipeline` also calls `store.add(rec)`. Both the failing and passing variants therefore exist as queryable evidence.
5. **Self-improvement.** `improve.query_failing_traces` issues the Phoenix `SpanQuery` for `eval.reason_code < 0.85`, falling back to `store.failing(0.85)` if Phoenix is empty/absent. The diagnostician names the pattern ("skips retrieving §9, falls back to generic phrasing"), the proposer emits a **bounded** retrieval-filter edit (add §9, `top_k+1`, lower `min_score` by 0.06), the critic runs rails (Δ ≤ 1 clause, mandatory rules preserved, DPDP purpose-binding intact), and `run_experiment` **re-runs the failing cases under the proposed config** to *measure* the delta rather than asserting it. Only after the human approves does `approve_and_apply` mutate `domain.ACTIVE`, bump the version, and re-run.

The cockpit consumes this two ways. The **live feed** is fed by the SSE stream: the backend's `_live_loop` investigates a real txn every ~2.5s and broadcasts a `type:"trace"` frame (`evals` as 0–1 `{g,p,rc}`), which `openTraceStream` forwards into `lib/live.tsx`. The **aggregates** (eval health, verdict mix, span counts) are overridden by a poll of `/healthz` + `/api/traces` — note the scale convention: per-trace evals are 0–1, but the aggregate `live.evals` are 0–100 integers, so the poll handler rescales.

### 1.7 Env-Gated Coupling and the Mock-Default Principle

The defining architectural rule is **mock-by-default, real-when-pointed**. The cockpit ships as a fully working product with deterministic mock + live-seed data and *no* backend. It only reaches for the agent when explicitly told where it lives.

- **The gate.** `lib/agent.ts`: `const AGENT_URL = (process.env.NEXT_PUBLIC_AGENT_URL || "").replace(/\/$/, "")`. `agentEnabled()` is just `AGENT_URL.length > 0`. Because the var is `NEXT_PUBLIC_*`, it is inlined at build time and available in the browser; an empty value (the default) means every client function (`getHealth`, `getTraces`, `getInvestigationDetail`, `openTraceStream`) early-returns its empty/null sentinel and the cockpit runs purely on `lib/data.ts` + `lib/live.tsx`.
- **Override, don't replace.** When enabled, the agent does not take over rendering; it *overrides specific slices*. `agentStreamActive` flips true on the first real SSE frame and stops the synthetic feed generator (`newStream = agentStreamActive ? state.stream : [...]`). `agentDataActive` flips true on a successful `/healthz`+`/api/traces` poll and freezes the synthetic `spans`/`tracesToday`/`evals`/`verdicts` so real numbers win. This means a *partially* reachable backend (stream up, poll down, or vice-versa) degrades slice-by-slice rather than all-or-nothing.
- **Fail closed to mock.** Every backend call is `cache:"no-store"` inside try/catch returning a sentinel; the SSE listener ignores malformed/`hello`/`error` frames and only forwards `d.type === "trace" && d.id`. A backend that is slow, 500ing, or gone can never throw into a React render.

**The mock-default principle is the reason the demo is robust.** A judge or stakeholder can clone the repo, run `bun dev`, and see a complete, animated, hydration-safe cockpit with zero infrastructure. Pointing `NEXT_PUBLIC_AGENT_URL` at a running agent upgrades the same screens to real agent runs without touching component code.

### 1.8 Independent Degradation

Each plane has its own missing-dependency story, and the three are orthogonal. The matrix below is the system's resilience contract.

| Missing dependency | What happens | Mechanism |
|--------------------|--------------|-----------|
| No Gemini key / Vertex ADC | Agent runs the **same** multi-agent graph on `DeterministicLlm`; each agent's responder computes a schema-valid JSON from the `Working` record. The §9 grounding mechanism still holds. | `llm._online()` returns false → `model_for` returns `DeterministicLlm`; `mode()` reports `offline-deterministic`. |
| Gemini configured but erroring (429/auth/model 404) | First call falls to deterministic per-agent responder, logs once, system never breaks. | `ResilientLlm.generate_content_async` try/except around `gemini.generate_content_async`, then yields `self.responder(...)`. |
| No `PHOENIX_COLLECTOR_ENDPOINT` | No OTLP export; spans are still created and counted in-process; the loop reads failing cases from `store.py`. | `tracing.setup_tracing` skips the exporter, keeps the `_Counter`; `improve.query_failing_traces` falls back to `store.failing`. |
| No agent backend (or `NEXT_PUBLIC_AGENT_URL` unset) | Cockpit runs entirely on mock + live seeds; identical UX, deterministic data. | `agentEnabled()` false → client functions early-return; `agentStream/DataActive` stay false → synthetic generators keep running. |
| Backend reachable but partly failing | Cockpit overrides only the slices that succeed; the rest stay synthetic. | Per-slice flags `agentStreamActive` / `agentDataActive`; per-call try/catch sentinels. |
| Vertex vs Developer API auth | `_normalize_auth` maps `GOOGLE_CLOUD_API_KEY`→`GOOGLE_API_KEY` for the Developer API, but **not** when `GOOGLE_GENAI_USE_VERTEXAI` is set (Vertex uses ADC + project + `location=global`). | `_env._normalize_auth()` early-returns under Vertex so it never injects a key that would mis-route google-genai. |

```mermaid
stateDiagram-v2
  [*] --> CockpitOnly
  CockpitOnly --> AgentAttached: NEXT_PUBLIC_AGENT_URL set and reachable
  AgentAttached --> CockpitOnly: backend unreachable, fail to mock
  AgentAttached --> AgentOffline: no Gemini key, deterministic graph
  AgentAttached --> AgentOnline: Gemini or Vertex configured
  AgentOnline --> AgentOffline: Gemini error, ResilientLlm fallback
  AgentOffline --> TraceLocal: no Phoenix, in-process spans plus store
  AgentOnline --> TracePhoenix: PHOENIX_COLLECTOR_ENDPOINT set
  TracePhoenix --> TraceLocal: Phoenix down, store fallback
```

**Derivation — why "degrade, never crash" beats "fail loud."** This is a demo/decision system for fraud analysts, not a batch job. A blank screen because Phoenix is down, or a stack trace because a Gemini quota tripped mid-presentation, destroys trust in a system whose whole pitch is reliability. So every external edge is optional and every failure resolves to a still-coherent state: deterministic cognition, in-process tracing, mock presentation. The deterministic responders are not throwaway stubs — they encode the *same* §9 grounding logic, so the self-improvement story (0.72 → 0.93 after adding §9) is reproducible with zero external dependencies. That is what makes the loop demonstrable on a laptop on a plane, and it is the architectural backbone that the rest of this blueprint builds on.
