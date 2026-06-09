## 12. Design Decisions, Trade-offs & Extension Roadmap

This section is the *why* behind FraudLens — and, just as importantly, the *why-not*. Every other section describes a mechanism; this one records the decision that produced it, the alternatives that were rejected, the rationale that broke the tie, and the consequence we deliberately accepted. It closes with an honest accounting of what is genuinely real in the system versus what is faithfully illustrated, and a roadmap that turns each illustrated seam into a real one.

The governing design philosophy is a single sentence from the cockpit README: every verdict must be **"explainable, traceable, evaluable, and safely improvable — and the agent can only change its own behaviour through bounded edits with human approval."** Read every decision below as a consequence of taking that sentence literally, plus a second constraint that shaped almost as many choices: **the system must run, demo, and pass CI with zero credentials, zero running infrastructure, and zero network** — and then upgrade to the real thing by setting environment variables, without a code change.

---

### 12.1 How to read the decision log

Each row is `Decision | Alternatives considered | Rationale (tie-breaker) | Consequence accepted`. The rationale column is a compressed derivation: the chain of reasoning that selected the choice. The consequence column is the price — what we knowingly gave up — because a decision log that only lists upsides is marketing, not engineering. Where a decision is grounded in a specific source symbol, the symbol is named so a re-implementer can find the authority in code rather than trusting prose.

---

### 12.2 The decision log

| # | Decision | Alternatives considered | Rationale (the tie-breaker) | Consequence accepted |
|---|----------|------------------------|-----------------------------|----------------------|
| D1 | **ADK-native multi-agent composition** (`SequentialAgent`/`ParallelAgent` in `agents.py`, `pipeline.py`) as the primary topology; A2A is a *forward-looking optional layer*. | (a) Build agents as independent A2A services from day one; (b) a hand-rolled orchestration loop; (c) a single mega-prompt with tool calls. | ADK gives us composition, structured output schemas, and an instrumentor (`GoogleADKInstrumentor`) for free, in one process — so the whole graph traces coherently and runs without a network. A2A's value (cross-org/process federation) is unused at a single-bank single-process scope, and it adds a transport + serialization surface that complicates tracing. The brief's "ADK **or** A2A" requirement is satisfied by ADK; A2A is kept *reachable* by pinning `a2a-sdk` to ADK's compatible range so the graph can later be exposed via `to_a2a` (agent README, Notes §A2A). | Federation/`to_a2a` is **not wired today** — it is compatibility-pinned, not implemented. Cross-process scaling requires the roadmap item, not a flag. |
| D2 | **Deterministic offline model + resilient online fallback** (`DeterministicLlm`, `ResilientLlm`, `model_for` in `llm.py`). The *same* agent graph runs with no key. | (a) Key-required (real Gemini only); (b) record/replay fixtures; (c) a mocked test double only in tests, key-required in prod. | The "runs offline, upgrades with one env var" constraint is non-negotiable for a demoable, CI-testable system. `DeterministicLlm(BaseLlm)` returns schema-valid JSON computed from the shared `Working` record, so the graph, the spans, and the eval scoring are all *exercised* without a credential. `ResilientLlm` wraps Gemini and on **any** exception (`type(e).__name__` — quota 429 / auth / API change) falls back to the same deterministic responder, so a billing outage never breaks an investigation. `_online()` auto-selects based on `GEMINI_API_KEY`/`GOOGLE_API_KEY` or Vertex (`GOOGLE_GENAI_USE_VERTEXAI` + `GOOGLE_CLOUD_PROJECT`). | In the offline/CI path the **LLM token text is deterministic**, not model-generated. The graph, spans, and the *measured* eval delta are real; the natural-language wording is a stand-in. This is an explicit, documented caveat — see §12.3. |
| D3 | **In-process `deque` store is the self-improvement loop's source of truth** (`store.py`, `_RECORDS = deque(maxlen=500)`); Phoenix `SpanQuery` is presented as the real mechanism that *degrades* to the store. | (a) Phoenix-only (loop reads exclusively from Phoenix); (b) a local database (SQLite/Postgres); (c) read from the live OTel exporter buffer. | Phoenix span export is **async/batched** (`BatchSpanProcessor`), so a `SpanQuery` issued immediately after an investigation can return empty — a loop that depends on it would be racy and flaky in exactly the moment it matters (the demo). `improve.query_failing_traces` tries the Phoenix `SpanQuery "eval.reason_code < 0.85"` first and falls back to `store.failing(0.85)` (see `failing(reason_code_target=0.85)`), so the mechanism is honest about Phoenix while being robust without it. | The "source of truth" is process-local and ephemeral (`maxlen=500`, lost on restart, not shared across replicas). Persistence and multi-replica correctness are roadmap items (R3, R4). |
| D4 | **Explicit `TracerProvider`** built and used directly (`tracing.py`: `_provider = TracerProvider(...)`, `provider.get_tracer("fraudlens")`), **not** `phoenix.otel.register`. | (a) `phoenix.otel.register()` (the documented one-liner); (b) rely on the OTel global provider via `set_tracer_provider`. | The OTel global provider can be set **only once per process**; a second `set_tracer_provider` is silently ignored. If ADK, OpenInference, or any import sets it first, `phoenix.otel.register`'s exporter is dropped and spans vanish with no error — the worst kind of failure. We build our own provider, attach the OTLP exporter + a `_Counter` span processor, route both our manual `tool_span`s and `GoogleADKInstrumentor(tracer_provider=provider)` through it, and call `set_tracer_provider` only "best-effort global (harmless if already set); we use `_provider` directly regardless." Verified end-to-end: 105 spans created → 105 ingested. | Slightly more code than the one-liner, and we own provider lifecycle (`flush()`/`force_flush`). Worth it: span loss is undebuggable; explicit wiring is verifiable. |
| D5 | **Mock-default cockpit + env-gated real backend** (frontend gates on `NEXT_PUBLIC_AGENT_URL`; mock `lib/data.ts` is the default). | (a) Always-real (cockpit requires the agent service up); (b) two separate builds (demo vs prod). | The cockpit must demo with **zero backend** (prototype parity) yet light up against the real agent with one env var. Without `NEXT_PUBLIC_AGENT_URL`, `lib/live.tsx` drives a deterministic synthetic feed; with it set, `agent.ts` enables SSE + polling that *override* the mock (`agentStreamActive`/`agentDataActive` flags stop the synthetic stream and swap in real data). One build, two modes, switched by env — same philosophy as D2 on the frontend. | The mock and the real backend must keep the `LiveState`/`lib/types.ts` contract in lockstep by discipline, not by a compiler. Drift between them is possible and must be guarded in review. |
| D6 | **Faithful design-mock first, then wire the real backend behind the same seams.** | (a) Build real-first (backend before any UI); (b) UI-only (never build the agent). | The cockpit was recreated pixel-for-pixel from a Claude Design handoff (cockpit README, Provenance), so the *contract* (`lib/types.ts`, the screen shapes) was known before any service existed. Building the mock first froze that contract; the real agent (`agent/`) was then implemented to satisfy the same shapes (`detail.py` returns a "rich cockpit-shaped detail"). This de-risks integration: the seam is defined by the consumer, not negotiated late. | Some cockpit surfaces are richer than any backend endpoint yet supplies (governance, rupee KPIs) — see §12.3. The mock sets an aspiration the backend has not fully met. |
| D7 | **Single-window cockpit on Next.js 16 App Router** (server components → client screens; `output: "standalone"`). | (a) A client-only SPA (CRA/Vite); (b) multi-page server-rendered app; (c) micro-frontends per screen. | App Router gives route-segment code-splitting, server components for shell/layout, self-hosted fonts at build time (offline), and a `standalone` artifact that is exactly what Cloud Run runs — one artifact, faithful prod parity. A control-room cockpit is one operator, one window, many panels: App Router's nested layouts (`AppShell` = providers + nav + status strip + modal host) model that better than a flat SPA. | Hydration safety becomes a hard requirement (SSR === first client render): deterministic seed data, intervals started only in `useEffect`, `Spark` ids via `useId()` not `Math.random()`, mount-gated clock. Violating any one re-introduces hydration mismatches. |
| D8 | **Signals as deterministic tools, not signal-agents** (`tools.py`: `rules_evaluate`, `ml_risk_score`, `graph_walk`, `fetch_similar_cases`, `policy_search`), emitted as OpenInference TOOL/RETRIEVER spans. | (a) One LlmAgent per signal source; (b) a single tool returning all signals; (c) hard-coded signal values. | Rules/ML/graph/retrieval are **deterministic computations**, not reasoning tasks — wrapping each in an LlmAgent would add latency, nondeterminism, and cost for no gain, and would make the "measured, not hallucinated" eval story impossible. As tools they produce stable inputs the reasoning agents consume, and as separate spans they give the cockpit trace timeline its rich, named steps. Critically, `policy_search` reads the **editable** `PolicyConfig` — making it the precise *edit surface* the self-improvement loop bounded-edits. | LlmAgents remain only where judgement is genuinely required (verdict, bilingual reason code, the judge panel, diagnose/propose/critique). Signal logic lives in Python and must be maintained as code, not prompts. |
| D9 | **`gemini-2.5-flash` as default, runnable at Vertex `global`** (`GEMINI_MODEL = os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash")`). | (a) A larger/pro model; (b) a non-Google model; (c) pin a dated snapshot. | The workload is structured extraction + short judgement against schemas, not long-form reasoning — `flash` is the cost/latency-right tier and is what the loop re-runs many times during an experiment. Google ADK + OpenInference are first-class for Gemini, keeping the trace story clean. Two auth paths are supported: Developer API key, or Vertex AI via ADC (`GOOGLE_GENAI_USE_VERTEXAI=TRUE`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION=global`). | Model id is env-overridable (`FRAUDLENS_MODEL`) but the default tracks a moving alias; a regulated bank may need a pinned snapshot and a re-validation gate. The eval *quality floor* is enforced by the judge panel, not by the model tier. |
| D10 | **Bounded edits + human approval gate as first-class, not an afterthought** (`improve.py` returns `awaiting_approval`; `proposed_config` adds exactly §9 + `require_clause`; `MANDATORY_RULES = {"§4.2","§7.1"}` are immutable). | (a) Auto-apply improvements above a delta threshold; (b) unbounded edits (free prompt/policy rewrites); (c) human review with no machine-enforced bounds. | "Safely improvable" with "the agent cannot silently rewrite itself" is the product's safety thesis. The `SafetyCriticAgent` enforces "Bounded: Δ ≤ 1 clause" and "Mandatory rules preserved" *before* a human ever sees the proposal, and `approve_and_apply` is the only path that mutates `ACTIVE` and bumps the version. The delta is **measured** by re-running, never asserted. | Throughput cost: every improvement waits on a human and on a re-run experiment. This is intentional — in fraud/regulatory contexts a slow correct loop beats a fast silent one. |

---

### 12.3 What is real vs. illustrative (honest matrix)

The headline — "a self-improving multi-agent fraud system" — is **real** in the sense that matters: the agent graph runs end-to-end, every step emits a span, eval scores are a deterministic *function of retrieved clauses* (not constants), and the improvement delta is computed by re-running the failing cluster under the proposed config. What is *not* fully real is split out below so no one over-claims.

| Capability | Status | What is genuinely real | What is illustrative / has no backend source |
|------------|--------|------------------------|----------------------------------------------|
| **Investigation detail** (`/api/investigation/{txn}`, `detail.py`) | **Real** | A real agent run produces verdict/score/conf, signals, bilingual reason codes, evals, policy cites, similar cases, trace spans (with the real §9-missing + reason-code-below-target flags), and a beneficiary graph reflecting real `hops_to_mule`. | LLM *wording* is `DeterministicLlm` in the offline/CI path (D2); online it is Gemini. |
| **Self-improvement loop** (`improve.py`) | **Real (with caveat)** | `query_failing_traces` → diagnose → propose `retrieval-filter` edit → `run_experiment` (baseline vs proposed) → `awaiting_approval` → `approve_and_apply` (mutate `ACTIVE`, version bump, re-run). The per-metric **delta is re-run-measured**. | The diagnose/propose/critique *narration* is deterministic offline; the bounded edit itself (adding §9) is the real edit surface. |
| **Eval scoring** | **Real** | `score_reason_code`/`score_groundedness`/`score_policy_fit` compute from whether §9 ∈ `retrieved_clauses`. The 0.72 → 0.93 lift is produced by code (see §12.4), not hardcoded. | Targets (reason_code 0.85, groundedness/policy_fit 0.90) are policy constants. |
| **Per-trace eval health** | **Real** | SSE/`/api/traces` carry `{g, p, rc}` on a **0–1** scale, straight from `EvalScores`. | The Command Center's **0–100 integer** aggregate is a cockpit-side transform/rollup, not a backend number. |
| **Verdict mix** | **Real** | Derived from real per-txn verdicts over the live feed. | Pretty/animated presentation is cockpit-side. |
| **Trace stream** | **Real** | `/api/stream` SSE emits a frame per **real** `investigate()` run (~every 2.5s, `FRAUDLENS_LIVE_INTERVAL`); `event=type` (`trace`/`error`). | Mock synthetic stream (`lib/live.tsx`) is the no-backend default. |
| **Span counts** | **Real** | `_Counter` span processor increments `SPAN_COUNT`, surfaced via `/healthz`. Verified 105→105. | — |
| **Per-txn rupee amounts** | **Real** | `Txn.amount` in `TXNS`, returned by `/api/queue` and on every SSE frame; formatted by `inr`/`inrShort`. | — |
| **Aggregate rupee KPIs** (value under investigation / prevented, ₹-Cr headline tiles) | **Illustrative** | The underlying per-txn amounts are real. | **No backend endpoint aggregates them** — confirmed by the `server.py` endpoint set. The headline KPIs are cockpit-computed/mock. |
| **Governance** (fairness slices, drift, DPDP purpose-binding, audit-log chain, RBI FMR-1 readiness, model card) | **Illustrative** | The DPDP/consent *rail check* exists as a `SafetyCriticAgent` line; the audit *concept* (version history, approver, linked experiment) is enforced by the approval gate. | The fairness/drift/audit-chain **figures have no backend compute source**; they are typed mock in `lib/data.ts`. This is the largest real-vs-illustrative gap (roadmap R2). |

**The honesty rule of thumb:** if a number can be traced to `domain.py`, `tools.py`, `improve.py`, or a span attribute, it is real; if it appears only in `lib/data.ts` with no `/api/*` source, it is illustrative.

#### Real-vs-illustrative data flow

```mermaid
flowchart LR
  subgraph Backend [Agent backend real source]
    INV[investigate run]
    EVAL[deterministic eval scoring]
    LOOP[self improvement loop measured delta]
    SPANS[span counter and tracing]
  end
  subgraph Seam [Env gated seam NEXT_PUBLIC_AGENT_URL]
    API[api endpoints and SSE]
  end
  subgraph Cockpit [Cockpit]
    REAL[Investigation detail and trace stream and eval health and verdict mix]
    MOCK[Governance figures and aggregate rupee KPIs]
  end
  INV --> API
  EVAL --> API
  LOOP --> API
  SPANS --> API
  API --> REAL
  MOCK -.no backend source.-> REAL
```

The dotted edge is the point: the governance figures and the aggregate ₹ KPIs sit *beside* the real data in the same UI, but they originate in the mock layer, not the agent. Closing that dotted edge is the roadmap.

---

### 12.4 Derivation: why "0.72 → 0.93" is measured, not theatre

This is the single most important honesty claim, so it is shown from code rather than asserted. The authority is `score_reason_code(retrieved_clauses, rc)` in `domain.py`:

- `base = 0.90 if has_mandate else 0.71`, where `has_mandate = "§9" in retrieved_clauses`.
- `+0.01` only when §9 is also cited (`has_mandate and cited`).
- `nudge = min(0.02, len(rc.en) / 8000.0)`, then the whole thing is `round(min(0.97, base + nudge), 2)`.

For the **failing cluster** (new-beneficiary BLOCK, `FAILING_CLUSTER = ["TXN-9F3A21","TXN-9F39E1"]`):

- **Baseline** (`baseline_config()` → `reason_code_clauses = ["§4","§7"]`, no §9): `has_mandate = False` → `base = 0.71`. The generic EN fallback is short, `nudge ≈ 0.008` → `round(0.718, 2) = ` **0.72**.
- **Proposed** (`proposed_config(ACTIVE)` → appends §9, sets `require_clause = "§9"`, `top_k+1`, `min_score-0.06`): `has_mandate = True`, §9 cited → `base = 0.90 + 0.01 = 0.91`; the §9 EN text is long enough that `nudge` saturates at `0.02` → `round(0.93, 2) = ` **0.93**.

So the code produces *exactly* the 0.72 → 0.93 (+21 pts) the READMEs advertise, and it does so by re-running the cluster under the proposed config — `run_experiment` computes the per-metric delta, nothing is hardcoded.

> Re-implementer note: `domain.py`'s module docstring still reads "~0.71 → ~0.89." That comment is **stale**; `score_reason_code` is the authority and yields 0.72 → 0.93. Trust the function, not the comment.

---

### 12.5 Extension roadmap

Each roadmap item is framed as *illustrative-seam → real implementation*, mapping directly to a row in the §12.3 matrix or a consequence accepted in §12.2.

| ID | Item | From (today) | To (real) | Unblocks / closes |
|----|------|--------------|-----------|-------------------|
| R1 | **Real Phoenix MCP self-query** | The loop reads `store.failing(0.85)`; Phoenix `SpanQuery` is the presented mechanism that degrades to the store (D3). | Point the loop's `query_failing_traces` at a live Phoenix **MCP** server (`phoenix.query_spans`, `get_evaluations`, `list_experiments`) with the store kept only as a lag/outage fallback. Solve export latency with a read-after-write barrier or `force_flush` + poll. | Makes Phoenix the primary truth, not the fallback. |
| R2 | **Governance compute** | Fairness slices, drift, DPDP purpose-binding figures, audit-log chain, FMR-1 readiness are typed mock in `lib/data.ts` (the largest gap). | Real endpoints computing slice metrics over investigation records, drift from eval-score time series, a cryptographically chained audit log keyed off `approve_and_apply` events, and an exportable audit package. | Closes the dotted edge in the §12.3 diagram. |
| R3 | **Persistent store** | `deque(maxlen=500)`, process-local, lost on restart (D3 consequence). | A durable store (Postgres/Firestore) for investigation records + eval scores + version history, with retention aligned to RBI/DPDP. | Survivable history; precondition for R2 and R4. |
| R4 | **Multi-tenant** | Single bank, single process, one `ACTIVE` `PolicyConfig`. | Per-tenant policy versions, per-tenant stores and traces, tenant-scoped approval gates and dashboards. | Productization across banks. |
| R5 | **A2A federation** | `a2a-sdk` pinned to ADK's range; `to_a2a` reachable but **not wired** (D1 consequence). | Expose the investigation graph over A2A so specialist agents (sanctions, KYC, cross-bank mule graph) federate across processes/orgs; keep tracing coherent across the boundary. | Cross-org collaboration; horizontal scale. |
| R6 | **Real graph store** | `graph_walk` is a deterministic tool over seeded `hops_to_mule`. | Back it with a real graph DB (Neo4j/Spanner Graph) over live beneficiary/mule data; keep the RETRIEVER span shape so the cockpit graph is unchanged. | Real network-fraud detection at scale. |
| R7 | **Online-eval calibration** | LLM-as-judge offline reduces to deterministic `score_*`; online follows judge instructions that *require* the §9 citation but is less deterministic (D2 consequence). | Calibrate the online judge against human-labelled gold sets, track judge-vs-human agreement as its own eval, and gate version bumps on calibrated (not raw) scores. | Trustworthy online evals; defensible auto-experiments. |

#### Roadmap dependency order

```mermaid
flowchart TD
  R3[R3 persistent store] --> R2[R2 governance compute]
  R3 --> R4[R4 multi tenant]
  R1[R1 real Phoenix MCP] --> R7[R7 online eval calibration]
  R6[R6 real graph store] --> R4
  R2 --> R4
  R5[R5 A2A federation] --> R4
```

The critical path to a productizable system runs **R3 → R2 → R4**: durable history must exist before governance can be computed over it, and both before multi-tenant isolation is meaningful. R1 and R7 harden the self-improvement core in parallel; R5 and R6 broaden scope once the foundation is durable.

---

### 12.6 Summary

FraudLens's design is the disciplined intersection of two constraints: *bounded, human-approved, auditable self-improvement* and *zero-dependency runnability that upgrades by env var*. Almost every row in the decision log is one of those two constraints made concrete — ADK-in-process over A2A, deterministic-with-fallback over key-required, in-process truth over racy Phoenix-only, explicit provider over the silent one-liner, mock-default over always-real. The honest matrix draws a hard line: the investigation, the evals, the spans, and the *measured* improvement delta are real (with a stated deterministic-LLM caveat); the governance figures and the aggregate rupee KPIs are illustrative seams with no backend source today. The roadmap is simply the ordered list of turning those seams real — and it is short precisely because the spine of the system was built real from the start.
