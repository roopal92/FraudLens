## 9. API Contract & Integration

> **Superseded by the implemented contract — see `agent/README.md` and `agent/fraudlens_agent/server.py`.** The endpoint table in §9.2 below has been updated to the implemented contract; the prose and payload examples in the rest of this chapter may lag it. Where they disagree, the implementation is authoritative.

This section is the wire-level reference for the boundary between the two deployables: the Next.js 16 cockpit (repo root) and the `google-adk` Python agent service (`agent/`, package `fraudlens_agent`, served by `server.py`). It specifies every HTTP endpoint, the Server-Sent-Events (SSE) protocol, the rich investigation-detail object, CORS, exactly how the cockpit consumes each endpoint, the error/timeout/fallback behaviour, and how the contract is versioned and extended.

The governing design principle — derived and defended throughout — is **the cockpit must render fully without the agent, and progressively upgrade to real data when the agent is reachable.** The contract is therefore *additive and optional*: the frontend treats the backend as an enrichment source, never a hard dependency. The single switch is the build-time env var `NEXT_PUBLIC_AGENT_URL`.

### 9.1 Transport and framework choices (derivation)

The service is a `FastAPI` app declared in `server.py`:

```python
app = FastAPI(title="FraudLens Agent", version="0.1.0")
```

**Why FastAPI, and why-not the alternatives.**

- *Why FastAPI over Flask/Django.* The agent is async end-to-end — `investigate(txn)` is `async`, the ADK `InMemoryRunner` yields events asynchronously, and the live loop is an `asyncio` task. FastAPI's native `async def` handlers let the request path, the background `_live_loop`, and the SSE generator share one event loop without thread pools. Pydantic request models (`InvestigateBody`) come for free and match the pydantic schemas already used in `domain.py`, so request validation reuses the same type machinery as the agent's internal contracts.
- *Why SSE over WebSockets for the live feed.* The live trace feed is strictly **server → client, append-only**. SSE is one-directional, rides plain HTTP/1.1, auto-reconnects in the browser's native `EventSource`, and survives proxies and Cloud Run's HTTP semantics without an upgrade handshake. WebSockets would add a bidirectional channel we do not need plus connection-state management. The only thing flowing the other way — "run the improvement loop" — is a discrete action better modelled as a `POST`, not a socket message. SSE is provided by `sse_starlette.sse.EventSourceResponse`.
- *Why JSON over a binary/Protobuf contract.* The consumer is a browser written in TypeScript; JSON is the zero-friction representation. The payloads are small (a trace frame is a few hundred bytes) so wire size is irrelevant. Crucially, JSON lets the contract be *loosely typed at the edge* — the cockpit tolerates missing/extra fields (see §9.9), which is the backbone of the graceful-degradation strategy.

### 9.2 Full endpoint reference

All paths are relative to `NEXT_PUBLIC_AGENT_URL` (e.g. `https://fraudlens-agent.run.app`). Request/response bodies are JSON unless noted. Source: `server.py`.

| Method | Path | Purpose | Request | Response shape |
|---|---|---|---|---|
| GET | `/healthz` | Liveness + mode + degradation + tracing + store size + active policy version | — | `{ ok, mode, degraded, fallback_count, tracing:{phoenix,endpoint,project,spans,export_errors}, investigations, policy_version }` |
| GET | `/api/queue` | The suspicious-transaction work queue (seed txns; **no `expected_verdict`** — labels are never leaked) | — | `[{ id, amount, channel, payer, payer_vpa, payee, payee_vpa, new_beneficiary, device_new, sim_swap }]` |
| POST | `/api/investigate` | Run the multi-agent investigation on one txn | `{ txn_id: string }` | `InvestigationRecord` (verdict, reason_code, evals, signals, similar_cases, retrieved_clauses, trace_id, config_version, degraded); unknown txn → **404** `{ detail }` |
| GET | `/api/investigation/{txn_id}` | Rich cockpit-shaped detail from a real agent run | path param `txn_id` | The detail object — see §9.5; unknown txn → **404** `{ detail }` |
| GET | `/api/traces` | Recent investigations (the aggregate feed) | query `n` (default 30, **clamped to [1, 200]**) | `[ InvestigationRecord ]` from the in-process store |
| GET | `/api/stream` | SSE — live stream of real agent investigations | — | `text/event-stream`; events `hello` / `trace` / `improvement` / `error` (see §9.4) |
| GET | `/api/policy` | Active policy config + version | — | `{ version, reason_code_clauses[], top_k, min_score, require_clause, rule_weights }` |
| GET | `/api/policy/history` | Applied policy versions over time | — | `[{ version, applied_at, summary, proposal_id }]` |
| POST | `/api/improve/propose` | Run the self-improvement loop up to the human approval gate | — | Proposal object (id `IMP-XXXX`, diagnosis, bounded edit, rails, experiment, `awaiting_approval`) — see §9.6; healthy store → `{ id:"IMP-NONE", status:"healthy", … }` |
| POST | `/api/improve/approve` | Human-approve → apply bounded edit + version bump + re-run | `{ proposal_id: string }` | `{ applied_version, proposal_id, rerun:[{txn,reason_code}], reason_code_after }`; **409** `{ detail }` on no pending proposal / id mismatch / failed safety rails |
| GET | `/api/improve/history` | Proposal audit log | — | `[{ id, proposed_at, from_version, to_version, status: pending\|applied\|superseded, failing_count, experiment, applied_at }]` |
| POST | `/api/decisions` | Persist an analyst decision on a txn | `{ txn_id, action: approve\|block\|stepup\|escalate, note? }` | `{ id:"DEC-XXXX", txn_id, action, note, at, policy_version }`; unknown txn → **404** |
| GET | `/api/decisions` | Recent analyst decisions | query `n` (default 50) | `[ DecisionRecord ]` |
| GET | `/api/phoenix/queries` | Log of the Phoenix `SpanQuery` / annotation reads the backend actually performed (feeds the cockpit's self-query panel) | query `n` (default 20) | `[{ at, query, result, source: phoenix\|store }]` |

**Error conventions.** Unknown resources return **404** with FastAPI's `{ "detail": str }`; invalid state returns **409**; validation errors return **422**. The server never returns `200` with an `{ error: … }` body. (The SSE event set is `hello`, `trace`, `improvement`, `error`.)

**Derivation — REST verbs and resource shapes.** Reads are `GET`, side-effecting actions are `POST`. `/api/investigate` and the two `/api/improve/*` actions mutate or generate state (an investigation record; a proposal computed by re-running; the active config), so they are `POST` even though `/api/improve/propose` takes no body — it is an *action* ("run the loop now"), not a resource fetch, and modelling it as `GET` would invite proxy/browser caching of a non-idempotent, expensive computation. `/api/investigation/{txn_id}` is a `GET` because from the client's standpoint it is "fetch the detail for this txn"; that the server runs a real investigation to produce it is an implementation detail hidden behind read semantics, and it is safe to repeat.

**Derivation — `n` as a query param with a default.** `/api/traces?n=30` (server default) vs the cockpit's call of `?n=80`. A bare default keeps the endpoint usable from a browser address bar / curl during ops; the explicit `n=80` from the cockpit is tuned to give the live aggregates a stable denominator (see §9.7) without paging. There is no cursor/pagination because the store is a bounded in-process `deque` — the whole point is "recent N", not a historical archive (that role belongs to Phoenix).

### 9.3 `/healthz` — the capability probe

```json
{
  "ok": true,
  "mode": "online | offline",
  "tracing": { "phoenix": true, "spans": 105, "endpoint": "http://localhost:6006" },
  "investigations": 42,
  "policy_version": "policy-v3",
  "active_clauses": ["§3", "§4", "§5", "§6", "§7"]
}
```

`mode` comes from `llm.mode()` (online Gemini vs offline `DeterministicLlm`); `tracing` from `tracing.status()` (whether Phoenix export is live, the running span counter, the collector endpoint); `investigations` from `store.count()`; `policy_version` and `active_clauses` from the live `domain.ACTIVE` config. This endpoint doubles as the cockpit's **capability probe**: a successful, `ok:true` response with a non-trivial `tracing.spans` or `investigations` is the signal that flips the cockpit from synthetic to real data (`agentDataActive`).

**Derivation — one endpoint, three jobs.** `/healthz` is simultaneously (a) a Cloud Run liveness probe, (b) the mode/tracing introspection the Phoenix and Governance screens want, and (c) the "is real data available?" gate. Collapsing these avoids a chatty probe protocol; the cockpit already polls it every 3 s (§9.7), so liveness comes for free.

### 9.4 The SSE protocol (`/api/stream`)

The stream is the live nervous system of the Command Center. Source: the `stream()` handler and `_live_loop()` in `server.py`.

#### 9.4.1 Frame envelope

`EventSourceResponse` emits frames of the form `{ "event": <name>, "data": <json-string> }`. Three event **names** exist:

| `event` | When | `data` payload |
|---|---|---|
| `hello` | Once, immediately on connect | `{ "mode": "online" \| "offline" }` |
| `trace` | Every ~2.5 s, one per real investigation | The trace frame (below) |
| `error` | If an investigation in the live loop throws | `{ "type": "error", "message": string }` |

The critical subtlety: **the SSE event name equals the frame's own `type` field.** In `stream()`:

```python
yield {"event": event.get("type", "trace"), "data": json.dumps(event, ensure_ascii=False)}
```

So a frame whose body is `{"type":"trace",...}` is delivered under the SSE event name `trace`, and an error frame `{"type":"error",...}` under `error`. This is deliberate (see derivation) and is why the browser listener `es.addEventListener("trace", ...)` *never receives* error/hello frames — they arrive under different event names and are ignored unless explicitly subscribed.

Note `ensure_ascii=False`: reason codes and labels contain Devanagari (हिन्दी); the stream must emit UTF-8, not escaped `\uXXXX`.

#### 9.4.2 The `trace` frame shape

Produced by `_live_loop()` from a real `investigate(tid)` record:

```json
{
  "type": "trace",
  "id": "tr_9f3c…",                 // rec.trace_id
  "txn": "TXN-4471",
  "payer": "Asha Menon",
  "payee": "Sunrise Traders",
  "channel": "UPI",
  "amount": 248000,
  "op": "investigate · UPI",
  "verdict": "block",                // rec.verdict.verdict
  "score": 86,                       // rec.verdict.score
  "evals": { "g": 0.94, "p": 0.92, "rc": 0.72 },   // PER-TRACE 0–1
  "version": "policy-v3"             // rec.config_version
}
```

**Derivation — per-trace evals are 0–1; aggregate evals are 0–100.** The frame deliberately ships eval scores as `{g, p, rc}` floats in `[0,1]` — the raw judge outputs (`groundedness`, `policy_fit`, `reason_code`). The cockpit's *aggregate* gauges (`live.evals`) are 0–100 integers. This dual scale is a real seam in the contract: the frame is the atomic measurement (natural unit 0–1), the dashboard is a rolled-up percentage (natural unit %). The cockpit owns the conversion (`Math.round(avg * 100)`), and the short keys `g/p/rc` keep the frame compact for a feed pushed every 2.5 s. The TypeScript `AgentTrace.evals` type tolerates *both* short (`g/p/rc`) and long (`groundedness/policy_fit/reason_code`) keys so the same interface survives a future widening of the frame.

**Derivation — why the event-name = type trick.** A naive design emits everything under a single `message` event and the client switches on `data.type`. But `EventSource` gives a dedicated `addEventListener(name, …)` channel per event name. By naming the SSE event after the frame's `type`, the cockpit subscribes *only* to `trace` and gets natural, zero-cost filtering: malformed/error/hello frames cannot leak into the trace feed even before the client's defensive `d.type === "trace"` re-check. It also leaves room to add an `improvement` or `policy` event later (§9.10) without disturbing the trace listener.

**Derivation — server-pushed real runs, not synthetic.** `_live_loop()` round-robins through `domain.TXNS` (`_LIVE_TXNS[_tick % len]`) and calls the actual `investigate()` pipeline, then broadcasts the result. The feed is therefore a stream of genuine multi-agent investigations with genuine eval scores — including the seeded weakness (reason-code ~0.72 on §9-missing cases). The interval is env-tunable (`FRAUDLENS_LIVE_INTERVAL`, default `2.5`s) and the whole loop is gated by `FRAUDLENS_LIVE` (default on), so a deployment can disable the auto-feed and drive purely via `/api/investigate`. The loop is started in the FastAPI `startup` hook and cancelled cleanly on `shutdown`.

#### 9.4.3 Subscriber fan-out and back-pressure

Each connected client adds an `asyncio.Queue(maxsize=100)` to the module-level `_subscribers` set; `_broadcast()` does `put_nowait` to each, wrapped in `contextlib.suppress(Exception)`. **Derivation — bounded queue + suppress = back-pressure safety.** A slow or dead client whose queue fills (100 frames ≈ 4 minutes of backlog) silently drops new frames rather than blocking the producer or unbounded-growing memory; the producer never awaits a consumer. On disconnect the generator's `finally` does `_subscribers.discard(q)`, so dead subscribers are reaped.

### 9.5 The investigation-detail object (`/api/investigation/{txn_id}`)

This is the richest payload in the contract and the one the Investigation screen renders against. It is built by `detail.investigation_detail(txn_id)`, which runs a **real** `investigate()` and decorates the agent's actual output with presentation scaffolding (trace timings, graph coordinates). Source: `detail.py`. Unknown ids short-circuit to `{ "error": "unknown txn" }` before any agent run.

Top-level shape:

```json
{
  "id": "TXN-4471",
  "utr": "UPI/482910374651",
  "amount": 248000,
  "channel": "UPI",
  "time": "live", "ago": "now",
  "tenant": "HDFC Bank",
  "payer": { "name": "...", "vpa": "...@okhdfc", "bank": "HDFC Bank" },
  "payee": { "name": "...", "vpa": "...@okybl", "bank": "Yes Bank" },
  "device": "Android · new device", "deviceNew": true,
  "location": "—", "locFlag": "SIM-swap flag (24h)",
  "score": 86, "band": "High", "conf": 0.91,
  "verdict": "block", "status": "queue", "sla": "Breaching", "priority": 1,
  "signals": [ { "src": "...", "label": "...", "w": 0.3, "cls": "...", "detail": "..." } ],
  "reason_en": "...", "reason_hi": "...",
  "agent_summary": "...",
  "similar": [ { "id": "C-...", "match": 0.88, "outcome": "...", "amt": 0 } ],
  "policy_cites": [ { "id": "policy.yaml §9", "t": "Customer-communications mandate", "ver": "policy-v3" } ],
  "recommend": "Block & raise step-up re-verification",
  "trace": "tr_…",
  "evals": { "groundedness": 0.94, "policy_fit": 0.92, "reason_code": 0.72 },
  "graph": { "nodes": [...], "edges": [...] },
  "traceDetail": { "id": "tr_…", "txn": "...", "totalMs": 2840, "tokens": 9420, "cost": 0.041, "spans": [...], "evals": [...] },
  "config_version": "policy-v3"
}
```

#### 9.5.1 What is *real* vs scaffolding

| Real (from the agent run `rec`) | Scaffolding (presentation only) |
|---|---|
| `verdict`, `score`, `conf` (`rec.verdict.*`) | `time:"live"`, `ago:"now"`, `utr` (hash of id), `priority:1` |
| `signals` (`rec.signals`: src/label/weight/cls/detail) | span `ms`/`t0` timings; `totalMs/tokens/cost` in `traceDetail` |
| `reason_en`/`reason_hi` (`rec.reason_code.en/hi`) | node `x`/`y` coordinates; the mid/mule node labels |
| `evals` (`rec.evals` groundedness/policy_fit/reason_code) | bank-name lookup `_BANK`, clause titles `_CLAUSE_TITLE`, recommend text `_RECOMMEND` |
| `policy_cites` ids = `rec.retrieved_clauses` | — |
| `similar` (`rec.similar_cases`) | — |
| `config_version`, `trace` id | — |

The §9-missing weakness surfaces *truthfully* in two scaffolded-but-data-driven places inside `traceDetail`:

- The `policy.search` span (`s6`) sets `status:"warn"` and a `warn:"Reason-code clause §9 not retrieved — generic fallback used"` **iff `domain.REASON_CODE_MANDATE_CLAUSE` (§9) is not in `rec.retrieved_clauses`.**
- The `reasoncode.generate` span (`s8`) sets `status:"warn"` and `warn:"Eval: reason-code 0.72 (below 0.85 target)"` **iff `ev.reason_code < 0.85`.**

And `traceDetail.evals` is a 3-row array with explicit pass flags:

```json
[ { "k": "Groundedness", "v": 0.94, "pass": true },
  { "k": "Policy-fit",   "v": 0.92, "pass": true },
  { "k": "Reason-code",  "v": 0.72, "pass": false, "note": "Generic phrasing, weak policy citation" } ]
```

Pass thresholds are baked from the same constants as the agent: groundedness/policy-fit `≥ 0.90`, reason-code `≥ 0.85`. The `note` flips to `"Grounded, policy-cited"` once §9 is added and the score crosses 0.85.

#### 9.5.2 The beneficiary graph

`_graph(t)` returns `{nodes, edges}` reflecting the **real** `hops_to_mule`. A payee is `risk:true` when the expected verdict is block/hold or `hops_to_mule ≤ 2`. When `hops_to_mule ≤ 2` it appends two risk nodes (`m1` "acc·4471", `mule` "Mule C-1183") and risky edges; otherwise a single benign mid node `m2`. Node `meta` carries acct/bank/age/inbound/risk strings; positions (`x,y` in a 0–100 viewbox) are layout scaffolding consumed by the cockpit `GraphMini` SVG.

**Derivation — why run a real investigation per detail fetch.** The detail endpoint *could* serve cached mock JSON. It runs the real pipeline so that (a) the verdict, reason codes (EN/HI), eval scores and retrieved clauses are the agent's actual output for that txn under the *current* policy version, and (b) after a self-improvement approval bumps the config, re-opening the same txn shows the improved reason-code score and the §9 citation — the loop's effect is visible end-to-end. The cost is one full multi-agent run per detail open; acceptable because detail opens are user-initiated and infrequent versus the 2.5 s live feed.

### 9.6 The improvement endpoints

`POST /api/improve/propose` → `improve.propose_improvement(target=0.85)`. If there are no failing traces it returns a *healthy* envelope; otherwise it runs Diagnostician → Proposer → Critic → Experiment and returns the awaiting-approval object:

```json
{
  "id": "IMP-A1B2",
  "from_version": "policy-v3",
  "to_version": "policy-v4",
  "failing_count": 3,
  "affected": ["TXN-4471", "TXN-...", "TXN-..."],
  "diagnosis": { ... },          // Diagnostician agent output
  "proposal": { ... },           // Proposer agent — the bounded edit (add §9)
  "rails": { ... },              // Safety-critic RailReport
  "experiment": {                // run_experiment — MEASURED delta, not hardcoded
    "id": "EXP-7F2C",
    "cases": 3,
    "metrics": [
      { "key": "groundedness", "base": 0.94, "prop": 0.95, "delta": 0.01, "target": 0.90 },
      { "key": "policy_fit",   "base": 0.91, "prop": 0.93, "delta": 0.02, "target": 0.90 },
      { "key": "reason_code",  "base": 0.72, "prop": 0.93, "delta": 0.21, "target": 0.85 }
    ]
  },
  "awaiting_approval": true
}
```

The healthy short-circuit: `{ id:"IMP-NONE", awaiting_approval:false, status:"healthy", message, from_version, failing_count:0, affected:[] }`.

`POST /api/improve/approve` → `improve.approve_and_apply()` mutates `domain.ACTIVE` to the proposed config (adds §9, bumps `version`), re-runs `domain.FAILING_CLUSTER`, and returns:

```json
{ "applied_version": "policy-v4",
  "rerun": [ { "txn": "TXN-4471", "reason_code": 0.93 }, ... ],
  "reason_code_after": 0.93 }
```

**Derivation — propose is non-destructive, approve is the only mutation.** `propose` computes the experiment by *re-running the failing cases under the proposed config in a sandbox* (`run_experiment`) — the delta in `metrics[].delta` is `avg(prop) - avg(base)`, measured, never asserted. It does not touch `domain.ACTIVE`. Only `approve` mutates the active config and bumps the version. This two-call split is the human-in-the-loop gate: the contract makes "show me the measured improvement" and "apply it" two distinct, separately authorizable actions. `propose`/`approve` take no request body because the loop's target (0.85) and the failing cluster are server-side facts; the cockpit's job is purely to trigger and display.

### 9.7 How the cockpit consumes each endpoint

Integration lives in `lib/agent.ts` (the typed client) and `lib/live.tsx` (the `LiveProvider`), with screen-level use in `screens/Investigation.tsx` and `screens/Lab.tsx`. Everything is gated on `agentEnabled()` — i.e. `NEXT_PUBLIC_AGENT_URL` is non-empty. `AGENT_URL` is trailing-slash-stripped at module load.

| Endpoint | Client fn (`agent.ts`) | Consumer | Effect on the cockpit |
|---|---|---|---|
| `/healthz` | `getHealth()` | `LiveProvider` poll (3 s) | sets `agentDataActive`; overrides `live.spans` (`tracing.spans`) and `live.tracesToday` (`investigations`) |
| `/api/traces?n=80` | `getTraces(80)` | `LiveProvider` poll (3 s) | sets `agentDataActive`; recomputes eval gauges, eval series, verdict mix |
| `/api/stream` | `openTraceStream(cb)` | `LiveProvider` mount effect | sets `agentStreamActive`; prepends real frames to `live.stream`, bumps `tracesToday`/`spans`, sets `lastVerdict` |
| `/api/investigation/{id}` | `getInvestigationDetail(id)` | `Investigation` screen (per `selTxn`) | replaces mock txn with real detail, real `graph`, real `traceDetail`, real reason-code eval |
| `/api/improve/propose` | `proposeImprovement()` | `Lab` "run experiment" | toast with measured `reason_code` base→prop delta |
| `/api/improve/approve` | `approveImprovement()` | `Lab` approval modal confirm | toast with `applied_version` + `reason_code_after` |

#### 9.7.1 The two `agent*Active` flags (derivation)

`live.tsx` has two module-level latches:

- `agentStreamActive` — set true on the **first** SSE `trace` frame. While true, `nextState()` stops synthesizing fake stream rows (`agentStreamActive ? state.stream : [synthetic, ...]`). The real feed *replaces* the demo feed once it starts.
- `agentDataActive` — set true when `getHealth()` or `getTraces()` returns usable data. While true, `nextState()` stops drifting the aggregate numbers (spans, tracesToday, evals, evalSeries, verdicts) — they are owned by the poll instead.

**Why two flags, not one.** Stream and poll are independent capabilities. A deployment might have the live loop disabled (`FRAUDLENS_LIVE=0`) but still serve `/api/traces` — then `agentDataActive` is true (aggregates are real) while `agentStreamActive` stays false (the synthetic feed keeps animating so the UI isn't dead). Conversely, the SSE feed alone can animate the stream while aggregates are still warming up. Decoupling the latches lets each real source take over its own slice of the UI the moment it produces data, and never before — so the dashboard never shows a frozen panel waiting on a source that isn't coming.

#### 9.7.2 The eval-scale conversion at the consumer

The poll converts per-record 0–1 evals into 0–100 dashboard ints, averaging over up to 80 records:

```ts
const avg = (k) => traces.reduce((a,t)=>a+(t.evals?.[k] ?? 0),0)/traces.length;
n.evals = { groundedness: Math.round(avg("groundedness")*100), ... };
```

This is where the dual scale of §9.4.2 is reconciled. The `?? 0` guards a record that omits a metric. The verdict mix is tallied with a guarded `if (v && v in vc)` so an unexpected verdict string cannot crash the reducer.

#### 9.7.3 Investigation screen detail wiring

`screens/Investigation.tsx` fetches detail on `selTxn` change and falls back to the mock if it is null:

```ts
const t = (detail as Txn) ?? mockT;
const realGraph  = detail?.graph as Graph | undefined;
const realTrace  = detail?.traceDetail as Trace | undefined;
const realRcEval = (detail?.evals)?.reason_code;
```

The whole detail object is structurally compatible with the cockpit's mock `Txn` type (that is the contract: `detail.py` emits cockpit-shaped fields), so the screen consumes real and mock through one code path. The graph and trace panel light up only when their sub-objects are present.

### 9.8 CORS

```python
app.add_middleware(CORSMiddleware,
    allow_origins=["*"], allow_methods=["*"], allow_headers=["*"])
```

**Derivation — wildcard CORS, and the production tightening.** The cockpit and agent are *separate origins* (different host/port: the cockpit on Vercel/Cloud Run, the agent on its own Cloud Run URL). Browser `fetch` and `EventSource` cross-origin calls require CORS. The blueprint ships `allow_origins=["*"]` for demo/dev friction-free setup. The derivation for production: replace `*` with the cockpit's exact origin(s) and, because we send no cookies (the contract is stateless and unauthenticated in this build — see §9.10), `allow_credentials` stays false, which is the only configuration compatible with a non-wildcard origin list when credentials are involved. SSE is a same-mechanism `GET` so the same CORS policy covers `/api/stream`.

### 9.9 Error handling, timeouts, and graceful fallback to mock

This is the load-bearing reliability property. Source: `agent.ts`.

| Failure | Where caught | Cockpit behaviour |
|---|---|---|
| `NEXT_PUBLIC_AGENT_URL` unset | `agentEnabled()` returns false | Pure mock; no network calls ever issued |
| `getHealth()` network error / non-2xx | `try/catch` → `null`; `r.ok` check | `agentDataActive` not set; aggregates keep drifting on mock |
| `getTraces()` error / non-2xx | `try/catch` → `[]` | Empty array → poll leaves aggregates on mock |
| `getInvestigationDetail()` error / `{error}` / non-2xx | `try/catch` → `null` | `detail` is null → screen renders the mock txn |
| SSE constructor throws / unavailable | `try/catch` in `openTraceStream` | Returns a no-op unsubscribe; synthetic feed continues |
| Malformed SSE frame | `try/catch` around `JSON.parse`; `d.type==="trace" && d.id` guard | Frame ignored |
| `proposeImprovement()` non-2xx | throws → screen `.catch` | Lab toast: "Agent backend unreachable — showing demo data" |
| `approveImprovement()` non-2xx | throws → screen `.catch` | Silent; local approval animation still plays |
| Agent LLM error (Gemini) | server-side `ResilientLlm` falls back to `DeterministicLlm` | Endpoint still returns a valid record; cockpit unaffected |

**Derivation — fail-soft everywhere, fail-hard only on user actions.** The read paths (`getHealth`, `getTraces`, `getInvestigationDetail`, the SSE listener) **never throw** — they return `null`/`[]`/no-op so a backend hiccup degrades silently to mock data and the dashboard keeps animating. The two *action* paths (`proposeImprovement`, `approveImprovement`) **do throw** on non-2xx, because they are explicit user clicks where a silent no-op would be misleading — the Lab screen catches and surfaces a toast. This asymmetry is intentional: ambient enrichment must never break the UI, but a user-initiated command should report when it fails.

`cache: "no-store"` is set on all read fetches so the browser never serves a stale health/traces/detail response — the cockpit always sees the latest agent state (essential after a policy version bump). There is no explicit client timeout; the layered `try/catch` plus the never-blocking promise model mean a hung request simply never resolves and the *previous* state remains rendered — acceptable because the next 3 s poll supersedes it.

**Server-side fail-soft.** The agent itself is engineered to always return a valid contract: `ResilientLlm` falls back to deterministic responses on any Gemini error, tracing degrades to an in-process span counter when Phoenix is absent (`tracing.status()` reports `phoenix:false`), and the improvement loop reads failing traces from the in-process `store` when the Phoenix `SpanQuery` is unavailable. So even a fully offline, no-API-key, no-Phoenix agent serves the same endpoint shapes — `mode:"offline"` is the only difference the cockpit sees.

### 9.10 Versioning and extensibility of the contract

- *App version.* `FastAPI(title="FraudLens Agent", version="0.1.0")` — surfaced at `/docs` and `/openapi.json` (FastAPI auto-generates an OpenAPI 3 schema from the handlers and `InvestigateBody`, giving a machine-readable contract for free).
- *Policy version* (distinct from app version). `policy_version` / `config_version` / `applied_version` thread through `/healthz`, every trace frame, the detail object and the approve response. This is the *content* version that the self-improvement loop bumps (`policy-v3 → policy-v4`); the cockpit displays it so an operator can see which policy produced any given verdict.
- *Additive evolution.* The contract is forward-compatible by construction: `AgentTrace` declares optional fields (`type?`, `payer?`, dual eval keys) and the cockpit uses `??` defaults and `as ... | undefined` casts. New frame fields, a new SSE event name (e.g. `improvement` or `policy`), or new detail keys can be added **without breaking existing consumers** — old clients ignore unknown event names (they only `addEventListener` what they know) and unknown JSON keys. This is precisely why JSON + name-keyed SSE events were chosen (§9.1, §9.4.2).
- *Not yet in the contract (deliberate, with derivation).* There is no auth, no tenant scoping, and no pagination. Auth/tenant headers are the obvious v2 addition (the cockpit already carries a `tenant` field in the detail object); when added, CORS tightens to a non-wildcard origin and credentialed requests as noted in §9.8. Pagination is intentionally absent because `/api/traces` is a *recent-N* view backed by a bounded deque — long-horizon history is Phoenix's job, queried separately, not this contract's.

### 9.11 Three-way integration sequence

The cockpit, the agent service, and Phoenix form a three-way system. The cockpit talks only to the agent over HTTP/SSE; the agent talks to Phoenix over OTLP (trace export) and SpanQuery (reading its own failing traces). The diagram below shows page load (poll + SSE + a detail fetch) followed by the Lab propose/approve flow.

```mermaid
sequenceDiagram
    participant C as Cockpit Next.js
    participant A as Agent FastAPI
    participant P as Phoenix OTel
    participant L as Live loop

    Note over C,A: Page load - agentEnabled true
    C->>A: GET /healthz
    A-->>C: mode tracing spans investigations policy_version
    C->>A: GET /api/traces n=80
    A-->>C: recent AgentRec list
    Note over C: agentDataActive true - gauges go real

    C->>A: GET /api/stream open EventSource
    A-->>C: event hello mode
    loop every 2.5s
        L->>A: investigate next txn
        A->>P: export OTLP spans
        L-->>C: event trace frame g p rc
        Note over C: agentStreamActive true - real feed
    end

    Note over C,A: User opens an investigation
    C->>A: GET /api/investigation/TXN-4471
    A->>A: real investigate run
    A->>P: export spans
    A-->>C: detail verdict signals evals graph traceDetail

    Note over C,A: Lab self-improvement
    C->>A: POST /api/improve/propose
    A->>P: SpanQuery reason_code below 0.85
    P-->>A: failing rows or store fallback
    A->>A: diagnose propose critic experiment re-run
    A-->>C: proposal experiment measured delta awaiting_approval
    Note over C: toast reason-code base to prop

    C->>A: POST /api/improve/approve
    A->>A: mutate ACTIVE add clause 9 bump version re-run
    A-->>C: applied_version reason_code_after
    Note over C: next poll shows improved evals
```

### 9.12 Summary of derived invariants

1. **The cockpit renders without the agent.** All read paths fail-soft to mock; `agentEnabled()` gates every call.
2. **Real data takes over per-slice.** `agentStreamActive` governs the feed, `agentDataActive` governs the aggregates, independently.
3. **Per-trace evals are 0–1; aggregates are 0–100.** The conversion is owned by the cockpit poll.
4. **SSE event name = frame `type`**, giving free filtering and additive extensibility.
5. **Propose is sandboxed and measured; approve is the only mutation** — the human-in-the-loop gate is two distinct endpoints.
6. **Detail and trace frames carry the real §9-missing / below-target weakness**, so the self-improvement story is visible end-to-end and updates after a version bump.
