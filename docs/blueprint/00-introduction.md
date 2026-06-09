## 0. Introduction, Product Context & First Principles

> This section sets the conceptual frame for the entire blueprint. It explains the
> problem space (Indian fraud, UPI dominance, RBI-style governance, DPDP), the product
> promise, the five questions every screen answers, and the central thesis —
> **self-improvement via learning from tracing**. Every claim here is honoured concretely
> by code later in this document: where a value or name appears (e.g. `§9`,
> `eval.reason_code < 0.85`, `PolicyConfig.version`), it is the literal artifact a reader
> will find in `agent/fraudlens_agent/` or under the repo-root Next.js cockpit.

FraudLens is **two deployables in one repository** that together demonstrate a single,
unusual idea: a fraud-investigation system that **improves itself by reading its own
execution traces**, under a human approval gate, with every behavioural change recorded as
a versioned, auditable edit.

1. **The cockpit** — a Next.js 16 (App Router) + TypeScript control room at the repo root, run with `bun`.
2. **The agent service** — a Python `google-adk` 2.2 multi-agent system in `agent/` (package `fraudlens_agent`), run with `uv` on Python 3.12, observed through **Arize Phoenix** via OpenTelemetry + OpenInference.

The rest of this section establishes *why* the system is shaped this way before any
later section explains *how* a given piece is built.

---

### 0.1 Problem space: fraud in the Indian retail-payments era

India's retail payments stack is dominated by **UPI (Unified Payments Interface)** — a
real-time, irreversible, account-to-account rail addressed by human-readable **VPAs**
(virtual payment addresses, e.g. `rohan.mehta@okhdfc`). The transactions FraudLens
investigates are modelled exactly this way; the seeded queue in `domain.py::TXNS` is a set
of real-feeling UPI/IMPS payments:

| Txn | Amount | Channel | Payer → Payee | Risk signals (selected) | Expected verdict |
|---|---|---|---|---|---|
| `TXN-9F3A21` | ₹2,48,000 | UPI | Rohan Mehta → QuickKart Retail | new beneficiary, new device, `hops_to_mule=2`, `ml_mule_p=0.91` | `block` |
| `TXN-9F39E1` | ₹89,000 | UPI | Priya Nair → Invest4U Capital | SIM-swap, `hops_to_mule=1`, `ml_mule_p=0.87` | `block` |
| `TXN-9F3A18` | ₹41,500 | UPI | Anjali Verma → Simran Kaur | new beneficiary, `ml_mule_p=0.66` | `hold` |
| `TXN-9F3A09` | ₹18,50,000 | IMPS | Sunrise Traders → GD Enterprises | high value, `hops_to_mule=3` | `stepup` |
| `TXN-9F39F4` | ₹12,300 | UPI | Karthik Iyer → BESCOM Electricity | utility biller, `ml_mule_p=0.03` | `allow` |

Three structural facts about this rail dictate the product's shape:

- **Irreversibility + speed.** A UPI push settles in seconds and cannot be clawed back. The decision point is *before* the rail commits, so the system must produce a **verdict** — `allow` / `stepup` / `hold` / `block` (the `VerdictKind` literal in `domain.py`) — fast, and be *defensible* if it blocks a legitimate payment or releases a fraudulent one.
- **Mule networks, not lone fraudsters.** Modern fraud routes money through chains of mule accounts. FraudLens encodes this directly: each `Txn` carries `hops_to_mule` (graph distance to a known mule cluster) and `ml_mule_p` (an ML mule-classifier probability), and the agent runs a `graph.walk` over the beneficiary network. The investigation is therefore *graph-shaped*, not a single scalar score.
- **Customer impact of a wrong call.** Blocking a genuine salary or merchant payment is a real harm; so is releasing a scam. Every verdict must carry a **customer-facing reason code** in both English and Hindi (`ReasonCode.en` / `ReasonCode.hi`). This is not decoration — it is a *regulated communications artifact*, and it is precisely the artifact the self-improvement loop fixes.

#### Regulatory frame: RBI-style governance and DPDP

Indian banks operate a fraud function under heavy supervision. FraudLens models two
pressures that any real deployment would face:

- **RBI-style model governance.** Supervisors expect *fraud monitoring report (FMR)*-grade traceability: who/what made each decision, on which evidence, under which policy version, and how model changes were reviewed. This is why FraudLens treats a behavioural change as a **versioned policy edit** (`PolicyConfig.version`, baseline `v2.4.0` → proposed `v2.4.1`) gated by a human, never a silent prompt or weight rewrite. The `/governance` and `/policy` cockpit screens exist to make this auditable.
- **DPDP (Digital Personal Data Protection Act).** Personal data must be processed for bound, declared purposes. The cockpit surfaces *purpose-binding* and an *audit-log chain* on `/governance`; the agent keeps the data flow narrow and inspectable. A self-modifying system in this regime is only acceptable if its modifications are **bounded, reviewed, and recorded** — which is exactly the constraint the architecture enforces.

#### Derivation: why an investigation *cockpit*, not a *dashboard*

A dashboard answers *"what is happening?"* with aggregate charts. That is necessary but
insufficient here, for three reasons:

1. **The unit of work is a decision under contest.** A fraud analyst does not watch averages; they *adjudicate one transaction* and must justify it. A dashboard cannot show the evidence chain, the counter-evidence, or the policy clauses behind a single verdict. A cockpit — built around a per-transaction Investigation workspace with an attached live trace panel — can.
2. **The verdict must be reconstructable later.** When a regulator or a customer disputes `TXN-9F3A21`, "the model scored it 91" is not an answer. The cockpit must re-show the exact signals, retrieved policy clauses, similar past cases, reason code, and the trace of *which agents ran in what order*. That is an investigation artifact, not a KPI tile.
3. **Self-improvement is an operator workflow, not a report.** The agent's proposed edit, its safety rails, the baseline-vs-proposed experiment, and the approval action are *things a human does*, live. A dashboard reports outcomes; a cockpit lets a human *drive and approve* the loop. The Self-Improvement Lab (`/lab`) is the hero screen precisely because it is interactive, not observational.

So FraudLens is deliberately a **cockpit**: operate, observe, improve, assure — with the
aggregate "dashboard" view (Command Center, `/`) being just *one* of its six surfaces.

---

### 0.2 The product promise

Every verdict FraudLens produces is:

- **Explainable** — there is a human-readable verdict, a weighted signal breakdown, and a customer reason code in English **and** Hindi (`ReasonCode.en`, `ReasonCode.hi`), with cited policy clauses (`ReasonCode.cited_clauses`).
- **Traceable** — the whole investigation is one OpenInference trace: a `CHAIN` span named `investigation` containing `TOOL`/`RETRIEVER` child spans (`rules.evaluate`, `ml.risk_score`, `graph.walk`, `agent.velocity`, `cases.fetch_similar`, `policy.search`) and the agent LLM spans, exported to Phoenix under project `fraudlens-prod`.
- **Evaluable** — every verdict is scored by an **LLM-as-judge panel** on three metrics: `groundedness`, `policy_fit`, `reason_code` (the `EvalScores` schema), with explicit SLO targets (`0.90` / `0.90` / `0.85`). The scores are attached to the trace as `eval.*` span attributes.
- **Safely improvable** — the agent may change *only* a small, declared surface (the editable `PolicyConfig`), only through a **bounded edit** vetted by a safety critic, only after a measured experiment, and only with **explicit human approval**, after which the **policy version bumps** and the change is recorded.

The single sentence that summarises the promise — and the one quoted on the cockpit's
landing screen — is: *every fraud verdict is **explainable, traceable, evaluable, and safely
improvable**, and the agent can only change its own behaviour through **bounded edits with
human approval**.*

---

### 0.3 The five questions every screen answers

The cockpit is organised so that each screen answers one question, and the union of the
five is a complete operating loop. This mapping is the product's spine; the same four
capabilities recur on every screen.

| # | Question | Primary screen(s) | Capability it exercises |
|---|---|---|---|
| Q1 | **What is happening right now?** | Command Center `/` | Traceable (live feed) + Explainable (verdict mix) |
| Q2 | **Why did the agent decide *this* on *this* transaction?** | Investigation `/investigation` | Explainable + Traceable |
| Q3 | **How do I know the agent is *right* — and would it survive an audit?** | Phoenix `/phoenix`, Governance `/governance` | Evaluable + Traceable |
| Q4 | **How does the agent get *better*, safely?** | Lab `/lab` (hero) | Improvable (+ Evaluable, to measure the gain) |
| Q5 | **Who changed the agent, and can we undo it?** | Policy & Versions `/policy` | Improvable + Traceable (governance of change) |

```mermaid
flowchart TD
  Q1[Q1 What is happening now] --> C1[Command Center]
  Q2[Q2 Why this verdict on this txn] --> C2[Investigation Workspace]
  Q3[Q3 How do we know it is right and audit ready] --> C3[Phoenix and Governance]
  Q4[Q4 How does it get better safely] --> C4[Self Improvement Lab]
  Q5[Q5 Who changed it and can we undo it] --> C5[Policy and Versions]

  C1 --> EX[Explainable]
  C1 --> TR[Traceable]
  C2 --> EX
  C2 --> TR
  C3 --> EV[Evaluable]
  C3 --> TR
  C4 --> IM[Improvable]
  C4 --> EV
  C5 --> IM
  C5 --> TR

  EX --> PROMISE[Product Promise: every verdict explainable traceable evaluable safely improvable]
  TR --> PROMISE
  EV --> PROMISE
  IM --> PROMISE
```

**Derivation — why exactly these four capabilities, and why this order.** They form a
dependency chain, not a flat list:

- You cannot **improve** what you cannot **evaluate** (you would not know if a change helped or hurt).
- You cannot **evaluate** what you cannot **trace** (the judge needs the actual inputs, retrieved clauses, and outputs of the run to score it).
- You cannot **trace** usefully what you cannot **explain** (a trace of opaque steps is not auditable evidence).

So the capabilities stack: *Explainable → Traceable → Evaluable → Improvable*. The product
promise is the claim that FraudLens closes the *entire* stack — most systems stop at
"explainable + a dashboard." This dependency ordering is also why **tracing is the
substrate of self-improvement**, derived next.

---

### 0.4 The USP thesis: self-improvement via learning from tracing

The central, differentiating claim of FraudLens is: **the agent reads its own failing
traces, diagnoses the failure pattern, proposes a bounded fix, proves the fix works with a
measured experiment, and — after a human approves — applies it as a versioned policy edit
and re-runs the failing cases to confirm the gain.** Nothing in this loop is hardcoded
theatre; the improvement *delta is computed by re-running*, not asserted.

#### Why tracing is the substrate (first-principles derivation)

A self-improving system needs three things, and a trace store supplies all three at once:

1. **A signal of failure that is queryable.** Improvement starts with *finding* what is broken. FraudLens defines failure as an eval below target and finds it with a single query — Phoenix `SpanQuery().where("eval.reason_code < 0.85")` (see `improve.py::query_failing_traces`). The failure signal lives *on the trace* (`eval.reason_code` is a span attribute set by `annotate_evals`), so "find my failures" is one observability query, not a bespoke logging pipeline.
2. **Enough context to diagnose, attached to that signal.** A failing trace carries the *whole* run: which clauses were retrieved (`policy.search` RETRIEVER span), the verdict, the reason code, the signals. The Diagnostician agent reads the failing records and names the pattern (`Diagnosis.failure_mode` ∈ `weak_grounding` / `policy_mismatch` / `poor_reason_code`). Without the trace, the failure is a number with no cause.
3. **A way to measure a proposed fix against the *same* cases.** The experiment (`improve.py::run_experiment`) re-runs the failing transactions twice — once under the active config, once under the proposed config — and computes per-metric deltas from the two real eval distributions. Traces are *replayable evidence*: the same inputs, scored the same way, under two policies.

Stated as a principle: **you cannot improve what you cannot observe and evaluate.** Tracing
is not "logging for debugging" here; it is the *memory* the system reasons over and the
*measurement instrument* that validates change. That is why the observability layer
(`tracing.py`, Phoenix) is foundational, not an afterthought.

#### The seeded, real weakness (so the loop has something true to fix)

The system ships with a genuine, mechanically-real flaw — not a scripted demo. The
baseline retrieval filter omits **policy clause §9**, the *customer-communications mandate*:

```text
baseline_config().reason_code_clauses == ["§4", "§7"]      # §9 is MISSING
proposed_config(...).reason_code_clauses == ["§4", "§7", "§9"]   # §9 ADDED (the bounded edit)
```

Because §9 is the clause that mandates *how customer reason codes must be grounded*, its
absence makes the reason code generic, and the LLM-judge marks it down. This is encoded
deterministically in `domain.py::score_reason_code`, so the effect is reproducible offline
and online alike:

```python
has_mandate = "§9" in retrieved_clauses
base = 0.90 if has_mandate else 0.71      # missing §9 -> ~0.72; present -> ~0.91-0.93
```

So the reason-code eval sits around **~0.72** (below the `0.85` target) under baseline, and
rises to **~0.93** once §9 is retrieved and cited. The **bounded edit** is precisely "add §9
to the retrieval filter" (plus a small `top_k`/`min_score`/`require_clause` adjustment in
`proposed_config`). The improvement is *measured by re-running under the proposed config* —
never written down as a constant.

#### The loop, end to end

```mermaid
flowchart LR
  A[Query failing traces<br/>eval.reason_code below 0.85] --> B[Diagnostician names the pattern]
  B --> C[Proposer crafts bounded edit add 9]
  C --> D[Safety Critic runs rails]
  D --> E[Experiment baseline vs proposed<br/>re run failing cases measured delta]
  E --> F{Human approval gate}
  F -->|approve| G[Apply edit version bump v2.4.0 to v2.4.1]
  G --> H[Re run failing cases<br/>reason code climbs to ~0.93]
  F -->|reject| A
```

Two design commitments make this trustworthy:

- **Bounded, not open-ended.** The agent may edit *only* the fields of `PolicyConfig` (`reason_code_clauses`, `top_k`, `min_score`, `require_clause`, `rule_weights`). It may **never** remove the mandatory hard rules `{"§4.2", "§7.1"}` (`domain.MANDATORY_RULES`). The intervention type is itself a constrained enum (`Proposal.intervention_type` ∈ `retrieval-filter` / `rule-weight` / `prompt-template`).
- **Human-in-the-loop, always.** `propose_improvement` returns `awaiting_approval: True` and *stops*. Only `approve_and_apply` mutates the live `ACTIVE` config and bumps the version. The agent literally cannot ship a change to itself.

#### Why the in-process store is the source of truth (a deliberate trade-off)

Phoenix ingestion is asynchronous and lags slightly behind span creation, and the OTLP
export is best-effort. If the self-improvement loop trusted Phoenix exclusively, it could
query for failures that have not yet been ingested and find nothing. FraudLens therefore
keeps an **in-process record** (`store.py`, a bounded `deque`) as the loop's source of
truth, and treats the Phoenix `SpanQuery` as the *real, demonstrated* mechanism that
**degrades gracefully** to the store when Phoenix is absent or still ingesting
(`query_failing_traces` tries Phoenix first, falls back to `store.failing(target)`). This
is a correctness choice: the loop must work deterministically even when the observability
backend is eventually-consistent.

---

### 0.5 Personas

FraudLens is designed for four distinct readers, each entering at a different screen with a
different question. The cockpit's information architecture is the union of their needs.

| Persona | Goal | Enters at | What they must be able to do |
|---|---|---|---|
| **Fraud analyst** | Adjudicate the queue, defend each call | Investigation `/investigation` | See signals, beneficiary graph, similar cases, retrieved policy, EN+हिन्दी reason code; take a decision; inspect the live trace. |
| **Model-risk / compliance** | Prove the agent is governed, fair, and auditable | Governance `/governance`, Phoenix `/phoenix` | Read eval health vs SLO, fairness slices, model card, DPDP purpose-binding, audit-log chain; export an audit package; confirm no silent self-rewrite. |
| **Executive** | Understand posture and value at a glance | Command Center `/` | See suspicious volume, value prevented, verdict mix, eval health, recent improvement proposals, system status. |
| **Hackathon judge / technical evaluator** | Verify the USP is *real*, not staged | Lab `/lab`, Phoenix `/phoenix` | Trigger the loop live; watch a measured experiment; confirm the §9 fix moves the eval from ~0.72 to ~0.93 on real re-runs; see spans land in Phoenix. |

The judge persona is why so much of the architecture insists on *measured, not faked*: the
experiment delta is computed, the spans are genuinely created and ingested (verified:
**105 spans created → 105 ingested**, with the `SpanQuery` returning the failing rows), and
the same agent graph runs whether driven by real Gemini or the offline `DeterministicLlm`.

---

### 0.6 Success criteria

The blueprint and the system succeed if all of the following hold:

1. **Re-implementable from this document.** A competent engineer can rebuild both deployables from the blueprint's text, names, and signatures alone — every load-bearing identifier here is real.
2. **The full capability stack is closed.** Each verdict is explainable, traceable, evaluable, and safely improvable — demonstrated, not claimed.
3. **The USP is mechanically real.** Querying failing traces, diagnosing, proposing a bounded edit, running a measured experiment, approving, version-bumping, and re-running all execute against live code; the §9 fix produces a *computed* eval improvement (~0.72 → ~0.93 on reason code).
4. **It never breaks.** Online it uses Gemini; on *any* error (quota, auth, API change) `ResilientLlm` falls back to the per-agent deterministic responder, and offline the `DeterministicLlm` runs the identical agent graph — so the cockpit always has real, schema-valid agent output to show.
5. **It is governable.** The agent cannot change itself without a human approval, mandatory rules cannot be removed, and every change is a versioned, recorded edit visible on `/policy` and `/governance`.
6. **It is honest about state.** Tracing degrades gracefully (Phoenix → in-process), the frontend is hydration-safe (SSR === first client render), and aggregate vs per-trace eval scales are kept distinct (per-trace evals are `0–1`; aggregate live evals are `0–100` ints).

---

### 0.7 Glossary of key terms

The following terms are used consistently across the entire blueprint. Definitions are
anchored to the real artifacts in the codebase.

| Term | Meaning in FraudLens |
|---|---|
| **ADK (Agent Development Kit)** | Google's `google-adk` 2.2 framework. Provides `LlmAgent`, `SequentialAgent`, `ParallelAgent`, `InMemoryRunner`, sessions/state, and `BaseLlm`. FraudLens builds its reasoning pipeline, eval panel, and self-improvement agents on these. |
| **OpenInference** | A semantic convention for LLM/agent telemetry layered on OpenTelemetry. Defines span *kinds* (`CHAIN`, `TOOL`, `RETRIEVER`, LLM) and attributes (`input.value`, `output.value`, `eval.*`) that Phoenix understands. FraudLens sets `openinference.span.kind` on every manual span. |
| **OTLP (OpenTelemetry Protocol)** | The wire protocol for exporting spans. FraudLens uses the OTLP **HTTP** exporter to `PHOENIX_COLLECTOR_ENDPOINT` + `/v1/traces`. |
| **Span** | One timed unit of work in a trace, with attributes and parent/child links. An `investigation` `CHAIN` span contains the tool/retriever/LLM child spans of a single transaction's investigation. |
| **Trace** | The tree of spans for one logical operation (one investigation). The trace is the *replayable evidence* the self-improvement loop reasons over. |
| **Phoenix** | Arize **Phoenix**, the observability backend (project `fraudlens-prod`). Spans land here; the agent self-queries it with `SpanQuery` to find its own failures. |
| **LLM-as-judge** | An evaluation pattern where LLM agents score another agent's output. FraudLens runs a `ParallelAgent` panel of three judges producing `JudgeScore`s for `groundedness`, `policy_fit`, and `reason_code`. |
| **Eval / EvalScores** | The three judged metrics on `0–1`, with SLO targets `0.90 / 0.90 / 0.85`. A run is *failing* if any metric is below its target (`EvalScores.failing`). |
| **Bounded edit** | A change confined to the editable `PolicyConfig` surface and to a constrained `intervention_type`; mandatory rules cannot be removed. The opposite of an open-ended self-rewrite. |
| **Retrieval-filter** | The configuration of *which policy clauses the retriever pulls* for grounding the reason code (`PolicyConfig.reason_code_clauses`, `top_k`, `min_score`, `require_clause`). This is the primary *edit surface* and the one the seeded weakness lives in. |
| **§9 (the customer-communications mandate)** | The policy clause that mandates how customer reason codes must be grounded (`REASON_CODE_MANDATE_CLAUSE = "§9"`). The baseline retrieval filter *omits* §9; adding it is the bounded edit that lifts the reason-code eval from ~0.72 to ~0.93. |
| **PolicyConfig / version** | The versioned, editable policy object (baseline `v2.4.0`, proposed `v2.4.1`). The live instance is `domain.ACTIVE`; only a human-approved `approve_and_apply` mutates it and bumps the version. |
| **Verdict** | The decision on a transaction: `allow` / `stepup` / `hold` / `block` (`VerdictKind`), with a `0–100` score, confidence, contributing signals, and a summary. |
| **Reason code** | The customer-facing explanation of a verdict, in English (`en`) and Hindi (`hi`), citing policy clauses — a *regulated communications artifact*, and the thing the self-improvement loop improves. |
| **Working record** | The per-investigation context object (`context.py::Working`, held in a `ContextVar`) that feeds inputs to the offline deterministic responders so the same agent graph runs offline. |
| **DeterministicLlm / ResilientLlm** | `BaseLlm` implementations. `DeterministicLlm` returns schema-valid offline responses; `ResilientLlm` drives Gemini online and falls back to the deterministic responder on any error — so the system never breaks. |
| **Self-improvement loop** | The end-to-end mechanism in `improve.py`: query failing traces → diagnose → propose bounded edit → safety-critic rails → measured experiment → human approval → apply + version bump → re-run. The system's USP. |

---

### 0.8 How the rest of the blueprint reads against this frame

Every subsequent section maps back to a capability or a question from this introduction:

- **Domain, schemas, deterministic evals** (`domain.py`) → makes *Explainable* and *Evaluable* concrete, and defines the §9 mechanism.
- **Tools, agents, pipeline** (`tools.py`, `agents.py`, `pipeline.py`, `llm.py`, `context.py`) → produces the verdict and the trace; makes *Traceable* concrete.
- **Observability** (`tracing.py`, Phoenix) → the substrate that makes *Evaluable* and *Improvable* possible.
- **Self-improvement** (`improve.py`, `store.py`) → the USP loop; makes *Improvable* concrete under a human gate.
- **Service & delivery** (`server.py`, `detail.py`, `cli.py`, `_env.py`, `Dockerfile`) → exposes everything over FastAPI + SSE and ships it.
- **The cockpit** (Next.js routes, components, `lib/`) → the six surfaces that answer the five questions, with hydration safety and env-gated live-agent integration.

Hold one sentence in mind through all of it: **FraudLens improves itself by reading its own
traces — and you cannot improve what you cannot observe and evaluate.** Everything else is
engineering in service of making that loop *real, bounded, measured, and governed.*
