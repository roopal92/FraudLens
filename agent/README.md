# FraudLens Agent — self-improving multi-agent fraud investigation

A **Google ADK** multi-agent system that investigates suspicious transactions,
self-evaluates with an LLM-as-judge panel, and — the core mechanism — **learns
from its own traces**: it queries its failing traces (Arize **Phoenix**
`SpanQuery` when configured, in-process store otherwise), diagnoses the
pattern, proposes a *bounded, machine-applicable* config edit, runs a
baseline-vs-proposed experiment measured by a deterministic rubric, and applies
the edit only through an explicit approval gate. Everything is instrumented
with **OpenTelemetry / OpenInference** into Phoenix.

It runs **offline with no API key** (a deterministic model drives the *same*
agent graph, fully traced) and upgrades to **Gemini** by setting one env var.

## What is real vs. deterministic-demo

Honest inventory — this is a demo system with production-shaped internals:

**Real machinery (identical online and offline):**
- ADK agent graph (`SequentialAgent` reasoning → `ParallelAgent` judges;
  diagnose → propose → critic for improvement), run through `InMemoryRunner`
  with sessions deleted after every run.
- Policy retrieval: a clause corpus (§3–§9) with deterministic relevance
  scoring; `top_k` / `min_score` / `require_clause` are real filters. The
  baseline config genuinely fails to retrieve §9 (relevance ≈0.70 < min_score
  0.74); the proposed bounded edit genuinely retrieves it. Nothing in any
  prompt or evaluator special-cases §9.
- Account graph: `graph.walk` is a real BFS over a seeded graph; the cockpit's
  beneficiary graph is the actual path walked.
- Similar cases: nearest-neighbour search over feature vectors of a small
  historical case base. No tool ever reads ground-truth labels.
- Evals: a deterministic rubric (`evals.py`) over the **actual artifacts**
  (citation coverage, specificity, actionability, bilingual parity, length;
  groundedness vs the real signal set; verdict vs clause prescriptions). The
  improvement delta *emerges* from the text the agents produce.
- The improvement loop: failing cases are deduped + capped, the diagnostician
  gets a computed summary, the proposer emits machine-applicable
  `config_changes`, the critic validates the actual proposal, the experiment
  re-runs the affected cases under both configs, and `approve` applies the
  *stored* pending proposal via an atomic `PolicyStore.swap` (semver patch
  bump derived from the current version).
- Trace detail: rendered from real captured OTel spans (names, durations,
  hierarchy). Token counts/cost are `null` unless real `llm.token_count.*`
  attributes exist — nothing is fabricated.

**Deterministic-demo scaffolding:**
- The transaction universe: 6 seeded transactions (mirroring the cockpit
  queue) plus a seeded generator for the live feed (bounded LRU).
- Offline mode: each `LlmAgent` runs a `DeterministicLlm` whose responder
  computes a schema-valid answer from the shared investigation record; the
  judges call the same rubric the experiment uses.
- Online mode (Gemini) keeps a per-agent deterministic fallback: any model
  error is **counted** (`/healthz` `fallback_count`/`degraded`) and flags the
  affected record `degraded: true` — never silent.

## Modes

| | offline (default, no keys) | online |
|---|---|---|
| trigger | nothing set, or `FRAUDLENS_OFFLINE=1` | `GEMINI_API_KEY` / `GOOGLE_API_KEY`, or Vertex ADC (`GOOGLE_GENAI_USE_VERTEXAI=TRUE` + `GOOGLE_CLOUD_PROJECT`) |
| `/healthz` mode | `offline-deterministic` | `gemini:<model>` |
| judges | deterministic rubric | Gemini with prose rubric instructions (+ tracked deterministic fallback) |

## Run it (uv)

```bash
cd agent
uv sync --group dev

# full self-improvement story (offline, no key, fully traced; approval simulated with a printed note)
uv run fraudlens demo

# one investigation / the loop with a real approval gate
uv run fraudlens investigate TXN-9F3A21
uv run fraudlens improve            # stops at the approval gate
uv run fraudlens improve --approve  # explicit human action applies it

# the HTTP/SSE service the cockpit consumes
uv run fraudlens serve --port 8088
```

### Tests & lint

```bash
FRAUDLENS_OFFLINE=1 uv run pytest -q   # rubric, retrieval, pipeline, mixed-mode fallback, improve, server
uv run ruff check .
```

CI runs at the repo root — see `.github/workflows`.

## Arize Phoenix integration

```bash
uv sync --extra phoenix-ui            # the Phoenix server is an optional extra
uv run phoenix serve                  # UI on :6006
export PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006
uv run fraudlens serve
```

- **Spans**: every agent/tool/LLM span (AGENT·CHAIN·LLM·RETRIEVER·TOOL) is
  exported via OTLP. The exporter is wrapped to count export errors;
  `/healthz` reports `tracing.phoenix` from observed exports, never from
  env-var presence. `/v1/traces` is appended to the endpoint unless already
  present; `PHOENIX_API_KEY` (Bearer) and `PHOENIX_CLIENT_HEADERS` are
  supported for Phoenix Cloud.
- **Eval annotations**: after each recorded investigation the three rubric
  scores are logged as real **span annotations** on the investigation root
  span via `arize-phoenix-client` (background thread, timeout, failures
  counted).
- **Self-queries**: the improve loop's primary failing-trace source is
  `SpanQuery().where("annotations['reason_code'].score < target")` with an
  attribute-predicate fallback, then the in-process store. Every read the
  backend performs is appended to `GET /api/phoenix/queries`.
- **Experiments**: when Phoenix is reachable, `propose` also creates a Phoenix
  dataset of the failing cases and runs a real experiment (task = investigate
  under the proposed config, evaluators = the rubric); otherwise the
  comparison is computed locally (`experiment.source: "local"`).
- **End-to-end check**: `uv run python phoenix_verify.py` (needs
  `--extra phoenix-ui`).

## HTTP / SSE API

The contract shared with the cockpit frontend. Errors: 404 unknown resource,
409 invalid state, 422 validation — never 200 with an error body.

| Method | Path | Purpose |
|---|---|---|
| GET  | `/healthz`                 | mode, degraded/fallback counters, honest tracing status, SSE stats, policy version |
| GET  | `/api/queue`               | the seeded queue (no ground-truth labels) |
| POST | `/api/investigate`         | run an investigation (`{"txn_id": ...}`) → record |
| GET  | `/api/investigation/{id}`  | cockpit detail from the stored record + real spans (`?fresh=1` re-runs) |
| GET  | `/api/traces?n=30`         | recent records (n clamped to [1, 200]) |
| GET  | `/api/policy`              | active config (version, clauses, top_k, min_score, require_clause, rule_weights) |
| GET  | `/api/policy/history`      | applied versions with proposal ids |
| POST | `/api/improve/propose`     | the loop up to the approval gate; proposal persisted as pending |
| POST | `/api/improve/approve`     | `{"proposal_id"}` → applies the stored proposal (409 on no-pending/mismatch/rails-failed) |
| GET  | `/api/improve/history`     | proposals with status pending/applied/superseded |
| POST | `/api/decisions`           | persist an analyst decision (404 unknown txn) |
| GET  | `/api/decisions?n=50`      | recent decisions |
| GET  | `/api/phoenix/queries?n=20`| the backend's own Phoenix reads (source: phoenix\|store) |
| GET  | `/api/stream`              | SSE: `hello`, `trace` (real latency/span counts or null), `improvement`, `error` |

The live loop (`FRAUDLENS_LIVE=1`, default) investigates a mix of seeded and
generated transactions, and **suspends** when there are no SSE subscribers and
no recent `/api/traces` poll — it never burns model quota with zero consumers.

## Configuration

All env vars are read once into a frozen `Settings` (see `config.py`);
`.env.example` documents every knob. Nothing else in the codebase reads
`os.getenv`.

## Deploy (Cloud Run)

```bash
cd agent
docker build -t fraudlens-agent .     # uv.lock-pinned, non-root, /healthz HEALTHCHECK
gcloud run deploy fraudlens-agent --source . --region asia-south1 --allow-unauthenticated
```
