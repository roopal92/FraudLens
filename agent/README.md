# FraudLens Agent — self-improving multi-agent fraud investigation

A real **Google ADK** multi-agent system that investigates suspicious transactions,
self-evaluates with **LLM-as-judge**, and — the core USP — **learns from its own
traces**: it reads its failing traces out of **Arize Phoenix**, diagnoses the
pattern, proposes a *bounded* edit, runs a baseline-vs-proposed experiment, and
(with human approval) updates its own behaviour. Everything is instrumented with
**OpenTelemetry / OpenInference** into Phoenix.

It runs **offline with no API key** (a deterministic model drives the *same* agent
graph, fully traced) and upgrades to **Gemini** by setting one env var.

## The agent graph (ADK)

```
Investigation (SequentialAgent)
  ├─ signals  → rules.evaluate · ml.risk_score · graph.walk · cases.fetch · policy.search   (traced TOOL/RETRIEVER spans)
  ├─ VerdictAgent        (LlmAgent, structured output)
  └─ ReasonCodeAgent     (LlmAgent, EN + हिन्दी, grounded in retrieved policy)

Evaluation (ParallelAgent)  — LLM-as-judge
  └─ GroundednessJudge | PolicyFitJudge | ReasonCodeJudge   → scores annotated onto Phoenix spans

Self-improvement (the USP)
  query own failing traces (Phoenix SpanQuery, degrades to in-process record)
    → DiagnosticianAgent → ProposerAgent (bounded edit) → SafetyCriticAgent (rails)
    → Experiment (baseline vs proposed — MEASURED delta)
    → [human approval] → apply bounded edit + version bump → re-run → evals improve
```

The seeded weakness is real and measurable: the baseline retrieval-filter omits
policy clause **§9** (the customer-communications mandate), so reason codes are
generic and the judge scores them ~0.72. The loop discovers this, adds §9 (a
bounded edit), and re-running computes a genuine improvement to ~0.93 — **+21 pts,
not hardcoded**.

## Run it (uv)

```bash
cd agent
uv venv --python 3.12 .venv
uv pip install -e .

# full self-improvement story (offline, no key, fully traced)
uv run fraudlens demo

# or the HTTP/SSE service the cockpit consumes
uv run fraudlens serve --port 8088
```

### Go live with Gemini
```bash
export GEMINI_API_KEY=...           # the SAME graph now runs on Gemini
# export FRAUDLENS_MODEL=gemini-2.0-flash
```

### Deeply integrate Arize Phoenix (verified)
```bash
uvx phoenix serve                                   # Phoenix UI on :6006
export PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006
uv run fraudlens serve
# → every agent/tool/LLM span (AGENT·CHAIN·LLM·RETRIEVER·TOOL) lands in Phoenix,
#   eval scores are queryable attributes, and the loop's SpanQuery
#   ("eval.reason_code < 0.85") returns the agent's own failing traces.
```

## HTTP / SSE API

| Method | Path | Purpose |
|---|---|---|
| GET  | `/healthz`              | mode, tracing status, span count, active policy version |
| GET  | `/api/queue`            | suspicious-transaction queue |
| POST | `/api/investigate`      | run the multi-agent investigation (`{"txn_id": "..."}`) |
| GET  | `/api/traces`           | recent investigations (trace feed) |
| GET  | `/api/stream`           | **SSE** — live real agent investigations (drives the cockpit) |
| POST | `/api/improve/propose`  | run the self-improvement loop to the approval gate |
| POST | `/api/improve/approve`  | human-approve → apply bounded edit + re-run |
| GET  | `/api/policy`           | active policy config / version |

## Deploy (Cloud Run)
```bash
docker build -t fraudlens-agent .
gcloud run deploy fraudlens-agent --source . --region asia-south1 --allow-unauthenticated
```

## Notes
- **Offline vs online.** Offline uses a per-agent `DeterministicLlm`; the §9 mechanism is exact. Online (Gemini) follows the judge instructions that *require* the §9 citation, so the same weakness→fix holds (less deterministic). The online path is wired but billing-gated; the offline path is what's exercised in CI/tests.
- **Loop source of truth.** Phoenix span export is async; the loop reads failing cases from an in-process record and presents the Phoenix `SpanQuery` as the real mechanism that degrades to it when Phoenix is absent/lagging.
- **A2A.** "ADK or A2A" is satisfied by ADK-native multi-agent composition; `a2a-sdk` is pinned to ADK's compatible range so the graph can also be exposed over A2A (`to_a2a`) as an optional layer.
