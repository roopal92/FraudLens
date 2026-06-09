# FraudLens — Architecture Blueprint

> A deep, from-scratch architecture blueprint for **FraudLens**, a self-improving multi-agent
> fraud-investigation system for Indian banks. This document is comprehensive enough to fully
> understand the system **and re-implement it (app + agents) from an empty directory** — every
> section is grounded in the real source code, with mermaid diagrams and first-principles
> derivations (the *why*, and the *why-not* of the alternatives).

---

## What this is

FraudLens is two deployables in one repository:

- **Frontend cockpit** — a Next.js 16 (App Router) + TypeScript control-room UI (repo root).
- **Backend agent service** — a Python **Google ADK** multi-agent system (`agent/`), managed with **uv**.

…instrumented end-to-end with **OpenTelemetry / OpenInference** into **Arize Phoenix**. The product's
core differentiator (USP) is **self-improvement via learning from tracing**: the agent reads its own
*failing traces* out of Phoenix, diagnoses the pattern, proposes a **bounded** edit, runs a
baseline-vs-proposed experiment whose improvement is **measured by re-running** (not hardcoded), a
human approves, the policy version bumps, and the failing cases re-run with improved evaluations.

## How to read this document

- Sections **0–1** set the conceptual frame and the system-level picture.
- Sections **2–7** are the **backend** deep-dive (agents, runtime, the self-improvement loop, observability, domain model, the LLM layer).
- Sections **8–9** are the **frontend** and the **API contract** that binds the two.
- Sections **10–12** cover **deploying, building from scratch, and the design-decision log**.

Read top-to-bottom for a full mental model; or jump via the table of contents. Each section is
self-contained enough to implement its scope in isolation.

### Diagram & notation conventions

- All diagrams are [Mermaid](https://mermaid.js.org/) and render natively on GitHub / most Markdown viewers.
- OpenInference span kinds are written in SMALL-CAPS style: `CHAIN`, `AGENT`, `LLM`, `TOOL`, `RETRIEVER`.
- "Real vs illustrative": where the cockpit shows data with no backend source today (e.g. governance
  fairness/drift, the ₹ KPIs) it is called out explicitly — see §12 for the honest matrix.

---

## Table of contents

0. [Introduction, Product Context & First Principles](#0-introduction-product-context--first-principles)
1. [System Architecture Overview](#1-system-architecture-overview)
2. [Multi-Agent System Design & Agentic Patterns](#2-multi-agent-system-design--agentic-patterns)
3. [The Investigation Runtime Flow](#3-the-investigation-runtime-flow)
4. [The Self-Improvement Loop — the USP (Deep Dive)](#4-the-self-improvement-loop--the-usp-deep-dive)
5. [Observability: OpenTelemetry, OpenInference & Arize Phoenix](#5-observability-opentelemetry-openinference--arize-phoenix)
6. [Domain Model, Data & the Eval-Scoring Derivation](#6-domain-model-data--the-eval-scoring-derivation)
7. [The LLM Layer: Deterministic, Resilient, and Auth](#7-the-llm-layer-deterministic-resilient-and-auth)
8. [Frontend Cockpit Architecture (Next.js App Router)](#8-frontend-cockpit-architecture-nextjs-app-router)
9. [API Contract & Integration](#9-api-contract--integration)
10. [Deployment & Operations](#10-deployment--operations)
11. [Build-From-Scratch Methodology & Recipe](#11-build-from-scratch-methodology--recipe)
12. [Design Decisions, Trade-offs & Extension Roadmap](#12-design-decisions-trade-offs--extension-roadmap)

---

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


---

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


---

## 2. Multi-Agent System Design & Agentic Patterns

This section derives the FraudLens agent topology from first principles. It explains *why* the system is decomposed into the specific agents it has, *why* each one is wired with the ADK primitive it uses (and not a different one), and *why* the whole thing is built ADK-native rather than as a federation of A2A services. Everything below is grounded in three files: `agent/fraudlens_agent/agents.py` (the graph), `agent/fraudlens_agent/pipeline.py` (the runtime that runs the graph), and `agent/fraudlens_agent/tools.py` (the deterministic signal layer), with supporting references to `domain.py`, `context.py`, `llm.py`, and `improve.py`.

### 2.1 The composition tree at a glance

FraudLens has **two** agent graphs that share the same building blocks but serve different purposes:

1. **The investigation graph** — runs on every transaction. A root `SequentialAgent` named `fraudlens_investigation` (defined in `pipeline.py`) runs a reasoning pipeline and then an evaluation panel.
2. **The self-improvement agents** — `diagnostician_agent → proposer_agent → critic_agent` (defined in `agents.py`), driven imperatively by `improve.py` rather than wrapped in a single root agent, because the loop interleaves agent steps with a measured experiment and a human gate.

```mermaid
flowchart TD
  subgraph SIG[Deterministic signal layer - tools.py, traced as spans]
    R[rules_evaluate TOOL]
    M[ml_risk_score TOOL]
    G[graph_walk TOOL]
    A[agent_signal TOOL]
    C[fetch_similar_cases RETRIEVER]
    P[policy_search RETRIEVER - reads editable config]
  end

  subgraph INV[Root SequentialAgent fraudlens_investigation]
    direction TB
    subgraph RP[SequentialAgent investigation_reasoning]
      direction TB
      V[LlmAgent verdict_agent -> output_key verdict]
      RC[LlmAgent reasoncode_agent -> output_key reason_code]
      V --> RC
    end
    subgraph EP[ParallelAgent eval_panel]
      direction LR
      J1[LlmAgent groundedness_judge -> eval_groundedness]
      J2[LlmAgent policyfit_judge -> eval_policy_fit]
      J3[LlmAgent reasoncode_judge -> eval_reason_code]
    end
    RP --> EP
  end

  subgraph IMP[Self-improvement agents - driven by improve.py]
    direction TB
    D[LlmAgent diagnostician_agent -> diagnosis]
    PR[LlmAgent proposer_agent -> proposal]
    CR[LlmAgent critic_agent -> rails]
    EXP[run_experiment baseline vs proposed - measured delta]
    HUMAN[Human approval gate]
    D --> PR --> CR --> EXP --> HUMAN
  end

  SIG --> RP
  EP -.evals below target feed.-> D
  HUMAN -.approve_and_apply mutates ACTIVE config.-> P
```

The dotted edges are the **self-improvement loop closing on itself**: the eval panel's low scores become the diagnostician's input, and the approved edit mutates the very `policy_search` config the signal layer reads — so the next investigation is measurably better.

### 2.2 Agent classification table

Every agent is a `google.adk.agents.LlmAgent` constructed by the same private `_agent(...)` helper in `agents.py`. They differ only in responder (the offline brain), output schema, instruction, and `output_key`. The table makes the taxonomy explicit.

| Agent (`name`) | Graph | ADK pattern | `output_schema` (pydantic) | `output_key` (session-state slot) | Responder (offline) | Role |
|---|---|---|---|---|---|---|
| `verdict_agent` | reasoning_pipeline | Orchestration step 1 | `domain.Verdict` | `verdict` | `verdict_responder` | Synthesise signals → allow/stepup/hold/block + score + confidence + summary |
| `reasoncode_agent` | reasoning_pipeline | Orchestration step 2 | `domain.ReasonCode` | `reason_code` | `reasoncode_responder` | Bilingual (en/hi) customer reason code grounded in retrieved clauses |
| `groundedness_judge` | eval_panel | Parallel evaluator | `domain.JudgeScore` | `eval_groundedness` | `judge_responder("groundedness")` | LLM-as-judge: is the verdict grounded in signals? |
| `policyfit_judge` | eval_panel | Parallel evaluator | `domain.JudgeScore` | `eval_policy_fit` | `judge_responder("policy_fit")` | LLM-as-judge: does the verdict fit retrieved policy? |
| `reasoncode_judge` | eval_panel | Parallel evaluator | `domain.JudgeScore` | `eval_reason_code` | `judge_responder("reason_code")` | LLM-as-judge: reason-code clarity/bilingual/§9-cited |
| `diagnostician_agent` | improve | Reflection (diagnose) | `domain.Diagnosis` | `diagnosis` | `diagnostician_responder` | Name the single common failure pattern from failing traces |
| `proposer_agent` | improve | Optimizer (propose) | `domain.Proposal` | `proposal` | `proposer_responder` | Propose ONE bounded edit (Δ ≤ 1 clause) with diff_before/after |
| `critic_agent` | improve | Safety reflection | `domain.RailReport` | `rails` | `critic_responder` | Check rails: bounded, no forbidden phrases, §4.2/§7.1 preserved, DPDP consent |

Two structural agents wrap these:

| Composite (`name`) | ADK class | Children | Why this primitive |
|---|---|---|---|
| `investigation_reasoning` | `SequentialAgent` | `[verdict_agent, reasoncode_agent]` | reason code **depends on** the verdict — strict order |
| `eval_panel` | `ParallelAgent` | `[groundedness_judge, policyfit_judge, reasoncode_judge]` | three judges are **independent** — fan out for latency |
| `fraudlens_investigation` | `SequentialAgent` | `[reasoning_pipeline, eval_panel]` | you must produce an artifact **before** you can judge it |

### 2.3 Derivation: why decompose at all, and along these seams

A monolithic prompt — "here are the signals, give me a verdict, a customer message, and self-assessed quality scores" — is the naive baseline. We reject it for four compounding reasons, each of which dictates a seam in the decomposition.

**Derivation 1 — Self-grading is not trustworthy, so the judge must be a *different* agent than the author.** If the same call that writes the reason code also scores it, the score is self-serving and uninformative; the model has every incentive to rate its own output highly. The fix is the *evaluator-optimizer* pattern: separate the artifact-producing agents (`verdict_agent`, `reasoncode_agent`) from the artifact-judging agents (the three judges). This is why `eval_panel` is downstream of `reasoning_pipeline` in the root `SequentialAgent` — the judge reads a finished artifact out of session state (`{verdict}`, `{reason_code}`, `{clauses_json}`) and scores it cold. The whole self-improvement USP depends on this honesty: the loop triggers on `eval.reason_code < 0.85`, and that number is only meaningful if the judge is independent of the author.

**Derivation 2 — The three quality questions are orthogonal, so fan them out.** "Is the verdict grounded in signals?", "does it fit policy?", and "is the customer reason code good?" share inputs but not logic; one judge's answer does not feed another. Cramming them into one judge call serializes three independent reasoning tasks and tangles their rationales. So the eval layer is a `ParallelAgent` of three single-purpose `JudgeScore` agents. Each emits a `{score, rationale}` into its own `output_key`, and `pipeline.py` reads all three:

```python
evals = {
    "groundedness": _score("eval_groundedness"),
    "policy_fit":   _score("eval_policy_fit"),
    "reason_code":  _score("eval_reason_code"),
}
```

`_score` defensively coerces — `if isinstance(val, dict): return float(val.get("score", 0.0))` — so a malformed judge output degrades to `0.0` (treated as failing) rather than crashing the investigation.

**Derivation 3 — Verdict and reason code are a strict dependency chain, so order them.** The reason code explains the verdict; it cannot be written before the verdict exists. `reasoncode_agent`'s instruction literally interpolates `VERDICT: {verdict}`, which is only populated after `verdict_agent` writes its `output_key`. A `ParallelAgent` here would race and the reason code would see an empty verdict. Hence `investigation_reasoning` is a `SequentialAgent`. This is the *orchestration / prompt-chaining* pattern: decompose one hard task into ordered, individually-checkable subtasks.

**Derivation 4 — Signal extraction is deterministic computation, not language work, so it must NOT be an LLM job.** This is the most consequential seam and is asserted in the module docstrings of both `agents.py` and `tools.py`: *"signal extraction isn't an LLM job; synthesis and judgement are."* Rules, an ML mule-probability, a graph hop-count, a velocity counter, similar-case retrieval, and policy retrieval are all *functions of the transaction record* — pure, auditable, reproducible. Putting them behind an LLM would (a) make them non-deterministic, (b) make them slow and expensive, (c) make them hallucinate values a regulator could not defend, and (d) destroy the experiment: the self-improvement delta is computed by re-running failing cases under two configs (`run_experiment` in `improve.py`), which only yields a clean signal if everything except the policy edit is fixed. So the signal layer is plain Python in `tools.py`, executed in `pipeline._compute_signals` and traced as OpenInference `TOOL`/`RETRIEVER` spans — visible and gradeable, but not generative. The LLM agents consume these signals as serialized state (`signals_json`, `clauses_json`, `similar_json`, `graph_path`); they never recompute them.

The decomposition therefore falls out of the constraints, not aesthetics: **deterministic tools → ordered synthesis (Sequential) → independent grading (Parallel) → reflective improvement (Diagnose→Propose→Critique) → human gate.**

### 2.4 ADK building blocks used (and the exact constructor params)

All eight `LlmAgent`s are built through one helper, which is the canonical place to read the real wiring (`agents.py`):

```python
def _agent(name, responder, schema, instruction, output_key):
    return LlmAgent(
        name=name,
        model=llm.model_for(responder),
        instruction=instruction,
        output_schema=schema,
        output_key=output_key,
        disallow_transfer_to_parent=True,
        disallow_transfer_to_peers=True,
    )
```

| ADK building block | What it does here | Concrete usage |
|---|---|---|
| `LlmAgent` | One LLM call with a typed contract | All 8 agents |
| `model=llm.model_for(responder)` | Picks Gemini (`ResilientLlm`) online, `DeterministicLlm` offline — **same graph either way** | Returns `ResilientLlm(model=GEMINI_MODEL, gemini=..., responder=...)` when online (key/Vertex detected), else `DeterministicLlm(model="fraudlens-offline", responder=...)` |
| `output_schema` | Forces a pydantic-validated JSON shape | `Verdict`, `ReasonCode`, `JudgeScore`, `Diagnosis`, `Proposal`, `RailReport` from `domain.py` |
| `output_key` | Names the session-state slot the result is stored under | `verdict`, `reason_code`, `eval_*`, `diagnosis`, `proposal`, `rails` |
| `instruction` with `{state}` interpolation | Injects upstream results into the prompt (online path) | e.g. reasoncode: `VERDICT: {verdict}` ... `RETRIEVED POLICY CLAUSES: {clauses_json}` |
| `disallow_transfer_to_parent / _to_peers` | Hard-disables ADK auto-delegation | Set `True` on every agent — see Derivation 5 |
| `SequentialAgent(name, description, sub_agents=[...])` | Run children in order, threading state forward | `investigation_reasoning`, `fraudlens_investigation` |
| `ParallelAgent(name, description, sub_agents=[...])` | Run children concurrently, merge their state writes | `eval_panel` |
| `InMemoryRunner(agent=..., app_name=...)` | Executes a graph; owns the session service | `pipeline._RUNNER` (app `fraudlens`); per-agent runners in `improve._runner` (app `fraudlens-improve`) |

**Derivation 5 — Why every agent disables transfer.** ADK's `LlmAgent` defaults allow a parent/peer "transfer" (autonomous hand-off where one agent decides to route control to another). FraudLens wants a *fixed, auditable* topology: the order of operations is a compliance artifact (you must be able to tell a regulator exactly which agent decided what, in what order). Allowing the LLM to re-route control would make the trace non-deterministic and the experiment unreliable. Setting `disallow_transfer_to_parent=True` and `disallow_transfer_to_peers=True` on every agent turns the graph into a pure dataflow DAG controlled by `SequentialAgent`/`ParallelAgent`, not by the models' own routing whims.

**Derivation 6 — Why `output_schema` + `output_key` instead of free text.** Downstream consumers are code, not humans. `pipeline.py` reads `st.get("verdict")` and `_score("eval_reason_code")`; `detail.py` and `server.py` reshape these into cockpit JSON. A typed schema (`Verdict.score: int = Field(ge=0, le=100)`, `JudgeScore.score: float = Field(ge=0, le=1)`) means a malformed or out-of-range output is caught at the boundary, not three layers downstream. The `output_key` is the contract: `verdict_agent` *writes* `verdict`, `reasoncode_agent` *reads* `{verdict}` and *writes* `reason_code`, the judges *read* `{reason_code}`/`{verdict}` and write `eval_*`. State keys are the wiring; the `SequentialAgent` order guarantees the writer runs before the reader.

### 2.5 How state flows at runtime (`pipeline.py`)

The graph is declarative; `pipeline.investigate(txn_id, cfg, record)` is the imperative runtime that feeds and drains it. The sequence below is the canonical end-to-end path.

```mermaid
sequenceDiagram
  participant Caller
  participant Pipeline as investigate
  participant Tools as signal layer
  participant Runner as InMemoryRunner
  participant Graph as root SequentialAgent
  participant State as session state

  Caller->>Pipeline: investigate TXN id cfg
  Pipeline->>Pipeline: Working w set_current w
  Pipeline->>Tools: _compute_signals t cfg w
  Tools-->>Pipeline: signals clauses similar graph_path
  Pipeline->>State: create_session with seeded state
  Note over State: signals_json clauses_json similar_json graph_path<br/>verdict empty reason_code empty failing_json empty
  Pipeline->>Runner: run_async user agent session sid
  Runner->>Graph: drive reasoning then eval
  Graph->>State: write verdict reason_code eval_groundedness eval_policy_fit eval_reason_code
  Pipeline->>State: get_session read final state
  Pipeline->>Pipeline: evals from eval_ keys annotate_evals
  Pipeline-->>Caller: rec trace_id verdict reason_code evals signals
```

Key facts to re-implement this exactly:

- **Signals are computed first, outside the LLM graph.** `_compute_signals` runs the six `tools.*` functions, each inside a `tool_span(...)` of kind `TOOL` or `RETRIEVER`, appends each `Signal`-shaped dict to `w.signals`, and returns the `graph_path` string. The whole investigation is wrapped in a `CHAIN` span named `investigation` carrying `fraudlens.txn`, `fraudlens.trace_id`, and `fraudlens.policy_version` attributes.
- **State is seeded before the run.** `create_session(..., state={...})` pre-populates `signals_json`, `clauses_json`, `similar_json`, `graph_path`, and empty `verdict`/`reason_code`/`failing_json`. Online Gemini reads these via `{...}` interpolation in instructions; offline responders read the same data from the `Working` record (see 2.6).
- **One root agent, one runner.** `_ROOT = SequentialAgent(name="fraudlens_investigation", sub_agents=[agents.reasoning_pipeline, agents.eval_panel])` and `_RUNNER = InMemoryRunner(agent=_ROOT, app_name=_APP)` are module-level singletons. The driver loop is `async for _ in _RUNNER.run_async(...): pass` — it exhausts the event stream and ignores intermediate events because the real outputs live in session state.
- **Evals are drained and annotated.** After the run, `get_session(...).state` yields the three `eval_*` dicts; `_score` extracts each `.score`; `annotate_evals(evals)` writes them as `eval.*` span attributes (this is exactly what the Phoenix `SpanQuery("eval.reason_code < 0.85")` later filters on); and the full record is appended to the in-process `store`.

### 2.6 The dual-brain trick: same graph, online or offline (`llm.py`)

The graph definition in `agents.py` never references Gemini directly — it calls `llm.model_for(responder)`. This is the seam that lets the identical multi-agent graph run with no network access. `_online()` returns `True` when `GEMINI_API_KEY`/`GOOGLE_API_KEY` is present, or when Vertex is configured (`GOOGLE_GENAI_USE_VERTEXAI` truthy + `GOOGLE_CLOUD_PROJECT`), and `False` when `FRAUDLENS_OFFLINE` is set.

- **Online:** `model_for` returns `ResilientLlm(model=GEMINI_MODEL, gemini=Gemini(model=GEMINI_MODEL), responder=...)`. It drives real Gemini (default `gemini-2.5-flash`), but on **any** exception (429 quota, auth, API drift) it falls back to that agent's deterministic responder — so the system never hard-fails mid-investigation. The fallback is announced once via `_FELLBACK`.
- **Offline:** `model_for` returns `DeterministicLlm(model="fraudlens-offline", responder=...)`, whose `generate_content_async` simply yields the responder's JSON string.

**Derivation 7 — Why responders read a `ContextVar` working record instead of the prompt.** Online, ADK injects state into the prompt string. Offline there *is* no model to read a prompt, so each responder reads the shared `Working` record via `context.current()` — e.g. `verdict_responder` reads `w.signals`/`w.txn`, computes a verdict deterministically, and *also writes it back* (`w.verdict = out`) so the downstream `reasoncode_responder` and judges can read it. The `Working` record is set per-investigation through a `contextvars.ContextVar`, isolating concurrent investigations; the server additionally serializes the parallel signal stage with a lock so `current()` is unambiguous. This is what makes the offline path a faithful stand-in: the *same data dependencies* hold (verdict before reason code before judging), just resolved through the working record instead of session-state interpolation. Critically, the **§9 grounding mechanism holds in both modes** — offline judges call `domain.score_reason_code(...)` which returns `0.71` without §9 and `~0.90+` with it; online judges are *instructed* to score a non-§9 reason code below 0.80 (`_JUDGE_RULE`). Same failure, same fix, either way.

### 2.7 The self-improvement agents: reflection + evaluator-optimizer (`agents.py` + `improve.py`)

The USP loop is three reflective agents plus a measured experiment and a human gate. Unlike the investigation graph, they are **not** wrapped in one root agent — `improve.py` drives them one at a time via `_run_agent`, because between the agents it must run a real experiment and then *pause* for a human.

**Roles, in order:**

1. **`diagnostician_agent` (reflection — diagnose).** Reads the agent's *own* failing traces (`FAILING TRACES: {failing_json}`) and emits a `Diagnosis{pattern, affected_count, failure_mode}`. Offline it names the seeded pattern: new-beneficiary BLOCK verdicts skip §9 and fall back to generic phrasing → `failure_mode="poor_reason_code"`.
2. **`proposer_agent` (optimizer — propose).** Reads `DIAGNOSIS: {diagnosis}` and emits a `Proposal{intervention_type, rationale, diff_before, diff_after}` constrained to **ONE bounded edit, Δ ≤ 1 clause**. Offline it returns the `retrieval-filter` edit: add §9, `top_k+1`, `min_score-0.06`, `require_clause="§9"` — exactly `domain.proposed_config(domain.ACTIVE)`.
3. **`critic_agent` (safety reflection).** Reads `PROPOSAL: {proposal}` and emits a `RailReport{rails, all_passed}` checking: bounded change, no forbidden phrases, mandatory rules (§4.2/§7.1) preserved, DPDP consent/purpose intact. It is a *second, adversarial* reflection whose only job is to find reasons to reject — separating "make it better" from "make sure it's safe."

```mermaid
flowchart LR
  Q[query_failing_traces - Phoenix SpanQuery degrades to store] --> D[diagnostician_agent diagnosis]
  D --> P[proposer_agent proposal bounded edit]
  P --> CR[critic_agent rails report]
  CR --> E[run_experiment baseline vs proposed re-run measured delta]
  E --> G{Human approval gate awaiting_approval}
  G -- approve --> AP[approve_and_apply mutate ACTIVE version bump rerun]
  G -- reject --> X[no change]
  AP --> RR[failing cases re-run evals improve]
```

**Derivation 8 — Why the delta is *measured*, not asserted.** `propose_improvement` does not trust the proposer's claim that §9 helps. After diagnosis/proposal/rails, it calls `run_experiment(failing)`, which for each failing txn re-runs `investigate(tid, cfg=base_cfg, record=False)` and `investigate(tid, cfg=prop_cfg, record=False)`, then computes per-metric `delta = avg(prop) − avg(base)` against targets `{groundedness:0.90, policy_fit:0.90, reason_code:0.85}`. Because `policy_search` reads `cfg.reason_code_clauses`, the *only* thing that changes between the two runs is whether §9 is retrieved — so the delta is a clean A/B effect, not theatre. The result returns `awaiting_approval: True`.

**Derivation 9 — Why a human gate, and why it is a hard stop.** A self-modifying fraud system that edited its own policy autonomously would be a governance non-starter for an Indian bank (auditability, RBI/DPDP accountability). So `propose_improvement` *stops* at `awaiting_approval`; mutation happens only in the separately-invoked `approve_and_apply`, which bumps `domain.ACTIVE` to `v2.4.1`, applies the four bounded fields, re-runs `domain.FAILING_CLUSTER`, and returns the *post-fix* `reason_code_after` average. This is the human-in-the-loop pattern enforced at the API surface (`POST /api/improve/propose` then `POST /api/improve/approve`), not merely suggested.

### 2.8 Bounded tool-use

Tool use in FraudLens is deliberately *narrow*. The investigation agents call **no** tools at all — tools run before the graph, deterministically, in `_compute_signals`. The only "edit surface" any agent can influence is `policy_search`, and even that is mediated: the proposer can only emit a `Proposal` whose intervention is one of `Literal["retrieval-filter", "rule-weight", "prompt-template"]` with `Δ ≤ 1 clause`, and the critic must pass it, and a human must approve it, before `policy_search`'s config changes. The mandatory rules `{"§4.2", "§7.1"}` are explicitly outside the editable set. This is bounded tool-use as a *safety property*: the blast radius of any self-improvement step is one policy clause, gated three ways.

### 2.9 Derivation: ADK-native multi-agent over A2A

FraudLens composes agents *in-process* with `SequentialAgent`/`ParallelAgent`/`InMemoryRunner` rather than as separate services talking the Agent-to-Agent (A2A) protocol. The reasoning:

| Dimension | ADK-native (chosen) | A2A federation (rejected as the core) |
|---|---|---|
| Latency | One process, shared session state, no network hop per agent | A network round-trip per agent step |
| Tracing | Single OTel `CHAIN` span tree; 105 spans → 105 ingested, all correlated | Cross-service trace stitching needed |
| Experiment integrity | `run_experiment` re-runs the *exact* in-process graph under two configs — clean delta | Re-running across services risks version/skew drift |
| Determinism / offline | `DeterministicLlm` swap makes the whole graph runnable with no network | Each remote agent would need its own offline mode |
| Coupling | These agents are one logical unit (investigate-then-judge); they share `Working`/state | A2A is for *independently owned* agents |

**Derivation 10 — When A2A still earns its place.** The agents here are tightly coupled by data and lifecycle — splitting them into A2A services would add network failure modes and trace-stitching cost for no autonomy benefit, since the topology is intentionally fixed (2.4, Derivation 5). A2A is the right tool when agents are *independently owned and deployed* (e.g., a partner bank's KYC agent, or a shared mule-graph service). So A2A is retained as an **optional exposure**: the same investigation capability can be fronted by an A2A endpoint for external orchestrators without changing the internal graph. The decision rule is "compose in-process what you own and co-version; expose over A2A what others own or call." FraudLens owns the entire investigate-and-improve loop, so it composes it natively and keeps A2A as a boundary protocol, not the internal wiring.

### 2.10 Re-implementation checklist (scope of this section)

To rebuild the agent layer from scratch:

1. Define pydantic schemas `Signal, Verdict, ReasonCode, EvalScores, Diagnosis, Proposal, RailCheck, RailReport, JudgeScore` (`domain.py`).
2. Write the deterministic tools `rules_evaluate, ml_risk_score, graph_walk, agent_signal, fetch_similar_cases, policy_search` (`tools.py`); `policy_search` must read the editable `PolicyConfig.reason_code_clauses`.
3. Provide `model_for(responder)` returning `ResilientLlm` online / `DeterministicLlm` offline, plus per-agent responders that read the `Working` `ContextVar` (`llm.py`, `context.py`).
4. Build eight `LlmAgent`s through one helper with `output_schema`, `output_key`, `instruction` state-interpolation, and `disallow_transfer_to_parent/_to_peers=True` (`agents.py`).
5. Compose `investigation_reasoning = SequentialAgent([verdict_agent, reasoncode_agent])`, `eval_panel = ParallelAgent([three judges])`, and root `fraudlens_investigation = SequentialAgent([reasoning_pipeline, eval_panel])`.
6. Drive it with `InMemoryRunner`: seed session state, `run_async`, drain `eval_*` keys, annotate spans, record (`pipeline.py`).
7. Wire the improvement loop imperatively: `query_failing_traces → diagnostician → proposer → critic → run_experiment → awaiting_approval → approve_and_apply` (`improve.py`).


---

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
- The signal stage of `investigate` is sequential within one call, so the `ContextVar` is unambiguous for the duration. The `context.py` docstring is explicit that the *server* additionally serializes investigations with an async lock for the parallel signal stage, and that online runs rely on session state (so the `ContextVar` is belt-and-suspenders for them). The honest caveat — and one a re-implementer should preserve — is that the offline path depends on the investigation not fanning its LLM calls across tasks while sharing one `Working`; the eval panel is a `ParallelAgent`, which is why the server's lock and the `ContextVar`'s per-context copy semantics both matter.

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

**Derivation — why a `ParallelAgent` for the judges?** The three judges have no data dependency on each other — each reads only `verdict`/`reason_code`/`clauses_json`, all of which are fixed before the panel starts. Running them in parallel minimizes wall-clock latency online (three concurrent Gemini calls instead of three serial ones) and faithfully models a real "eval panel." It does, however, mean three agents may touch the shared `Working` concurrently offline — which is why the responders are *read-only* against `Working` (they compute from `w.retrieved_clauses` / `w.verdict` / `w.reason_code`, never mutating them) and why the server serializes whole investigations with a lock. The alternative (sequential judges) would be simpler but slower and less representative.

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


---

## 4. The Self-Improvement Loop — the USP (Deep Dive)

This is the centerpiece of FraudLens. Every other subsystem (the multi-agent graph, the deterministic eval scoring, the OpenInference tracing, the cockpit) exists so that *this* loop can run for real. The claim being defended in this section is precise and falsifiable:

> The agent reads its **own** failing traces, diagnoses the common failure pattern, proposes a **bounded** configuration edit, **proves** the edit helps by re-running the failing cases under both the old and the new config and **measuring** the per-metric delta, then a human approves, the policy version bumps, and the previously-failing cases re-run and pass.

The word that matters is **measured**. Nothing in the success path is hardcoded. The eval lift is computed by executing the same agent graph twice under two configs and subtracting. If you broke the §9 mechanism, the delta would collapse to zero and the experiment would honestly report "no improvement." That property — that the demo *could* fail — is what separates this from theatre.

All file references below are to `agent/fraudlens_agent/` unless noted.

### 4.1 The control cycle this loop instantiates

The loop is a closed-loop controller over the agent's own policy. Map it onto the classic **observe → evaluate → diagnose → propose → verify → approve → apply** cycle, and note which file owns each stage:

| Stage | Question answered | Owner | Real mechanism |
|---|---|---|---|
| Observe | What did the agent do? | `pipeline.investigate` + `tracing.py` | OpenInference spans → Phoenix; mirrored in `store.py` |
| Evaluate | Was it good enough? | `eval_panel` (3 LLM-judges) + `domain.score_*` | per-trace `{groundedness, policy_fit, reason_code}` in 0..1 |
| Query | Which traces failed? | `improve.query_failing_traces` | Phoenix `SpanQuery("eval.reason_code < 0.85")` → `store.failing` |
| Diagnose | What is the common pattern? | `diagnostician_agent` | LlmAgent → `Diagnosis` schema |
| Propose | What minimal edit fixes it? | `proposer_agent` | LlmAgent → `Proposal` schema |
| Critic | Is the edit safe? | `critic_agent` | LlmAgent → `RailReport` (4 rails) |
| Verify | Does it actually help? | `improve.run_experiment` | baseline vs proposed re-run, measured delta |
| Approve | Should it ship? | human (cockpit Lab) | `awaiting_approval=True` gate |
| Apply | Make it live + prove it | `improve.approve_and_apply` | mutate `domain.ACTIVE`, version bump, re-run cluster |

The controller's **set-point** is the eval target. The default is `reason_code ≥ 0.85` (and `groundedness ≥ 0.90`, `policy_fit ≥ 0.90`, encoded in `EvalScores.failing`). The **actuator** is the editable `PolicyConfig`. The **plant** is the agent graph itself: changing the config changes what the retriever pulls, which changes the reason code the LLM writes, which changes the judges' scores. Because the plant is real (a re-run), the loop is a real controller and not a scripted animation.

```mermaid
flowchart TD
    OBS[Observe runs investigate emits spans] --> EVAL[Evaluate eval panel scores g p rc]
    EVAL --> REC[Record to in-process store and Phoenix]
    REC --> Q[Query failing traces rc below 0.85]
    Q --> ENS{Any failing cases}
    ENS -->|none| HEALTHY[Return status healthy no change]
    ENS -->|yes| DIAG[Diagnostician names the pattern]
    DIAG --> PROP[Proposer bounded edit add section 9]
    PROP --> CRIT[Safety critic four rails]
    CRIT --> CRITOK{All rails passed}
    CRITOK -->|no| BLOCKED[Edit blocked do not experiment]
    CRITOK -->|yes| EXP[Experiment baseline vs proposed re-run measure delta]
    EXP --> GATE[Awaiting approval human gate]
    GATE -->|reject| REJ[Discard proposal config unchanged]
    GATE -->|approve| APPLY[Apply edit mutate ACTIVE bump version]
    APPLY --> RERUN[Re-run failing cluster under new config]
    RERUN --> CONF[Reason code now above target loop complete]
    CONF -.feeds new traces.-> OBS
```

### 4.2 The §9 mechanism — a precise derivation that the lift is real

The entire credibility of the loop rests on one claim: **the reason-code eval is a deterministic function of whether policy clause §9 was retrieved.** If that is true, then a config edit that adds §9 to retrieval *causes* a measurable eval lift, and the experiment is genuine. Let us derive it from the source.

**Step 1 — the seeded weakness lives in the config.** `domain.PolicyConfig` defaults to:

```python
reason_code_clauses = ["§4", "§7"]   # baseline — §9 is MISSING
top_k = 2
min_score = 0.74
require_clause = None
```

`REASON_CODE_MANDATE_CLAUSE = "§9"` is the customer-communications mandate, and it is deliberately absent from the baseline. `baseline_config()` returns exactly this; `ACTIVE = PolicyConfig()` starts here.

**Step 2 — retrieval is the edit surface.** `tools.policy_search` reads the *editable* `ACTIVE` config to decide which clauses to pull, and writes the result into the per-investigation `Working` record as `retrieved_clauses`. So `§9 ∈ retrieved_clauses` **iff** `§9 ∈ ACTIVE.reason_code_clauses`. This is the single lever the loop pulls.

**Step 3 — the reason code the agent writes is gated on §9.** In `llm.reasoncode_responder` (offline brain; the online Gemini prompt in `agents.py` carries the same mandate — *"If clause §9 … is present you MUST follow it and cite it"*):

```python
has9 = domain.REASON_CODE_MANDATE_CLAUSE in w.retrieved_clauses
if has9:
    en = "...Under our customer-protection policy (§9) we must confirm with you first..."
    cited = list(w.retrieved_clauses)          # §9 is cited
else:
    en = "This payment was stopped for a security check. Please try again later."  # generic
    cited = [c for c in w.retrieved_clauses if c in ("§4", "§7")]   # §9 NOT cited
```

Without §9 the agent literally cannot ground the message, so it falls back to generic phrasing.

**Step 4 — the judge scores §9 presence, deterministically.** `domain.score_reason_code(retrieved_clauses, rc)` is the heart of *measured-not-faked*:

```python
has_mandate = "§9" in retrieved_clauses
cited       = "§9" in rc.cited_clauses
base = 0.90 if has_mandate else 0.71
if has_mandate and cited:
    base += 0.01
nudge = min(0.02, len(rc.en) / 8000.0)        # tiny length-based variation
return round(min(0.97, base + nudge), 2)
```

Now substitute the two reachable states:

- **Baseline (no §9):** `has_mandate = False` → `base = 0.71`. The generic message is short, so `nudge ≈ 0.00–0.01`. Result: **reason_code ≈ 0.71**, which is below the 0.85 target → the trace is *failing*.
- **Proposed (§9 added):** `has_mandate = True` and the responder cites §9, so `cited = True` → `base = 0.90 + 0.01 = 0.91`. The grounded bilingual message is longer (`len(rc.en)` is ~250 chars) → `nudge ≈ 0.03` clamped to `0.02`. Result: `min(0.97, 0.93) =` **reason_code ≈ 0.93**.

So the eval is a step function of one boolean. The **derivation yields the headline lift directly: 0.71 → ~0.93 (≈ +0.21).** The two companion metrics move the same way and for the same reason: `score_groundedness` returns `0.83 → 0.93` (plus a small `+0.005 × len(contributing)` term), and `score_policy_fit` returns `0.80 → 0.91`. Three independent judges all improve because adding §9 fixes the shared root cause (no retrieved grounding clause), not three separate cosmetic bumps.

> **Numeric reconciliation (be precise about the spread).** The *code-true* values are **0.71 → ~0.91–0.93**. The blueprint's narrative headline rounds this to **~0.72 → ~0.93**. The cockpit's deterministic mock (`PROPOSAL.experiment` and `LAB_CHART` in `lib/data.ts`) shows **0.71 → 0.89** with the chart climbing **71 → 89**, and uses larger illustrative aggregates (34 failing traces). When the agent backend is wired (`NEXT_PUBLIC_AGENT_URL` set), the Lab replaces the mock with the live `run_experiment` numbers and they land in the 0.71 → ~0.91 band. The exact second decimal depends on the length nudge and rounding; the *direction and magnitude* (~+0.18 to +0.22 on reason-code) are guaranteed by the step function above. The point is not a specific digit — it is that the digit is computed, reproducible, and would change if §9 were removed.

**Why this design (and why not the alternatives).**

- *Why a deterministic scorer instead of trusting the live LLM-judge?* So the demo is reproducible and the lift is provable offline, in CI, and without an API key. The online judges are real LLM calls, but `ResilientLlm` falls back to the same deterministic responder on any error, and the online judge *instructions* explicitly encode the §9 rule — so the causal mechanism holds in both modes. The determinism is the *floor*, not a replacement for the LLM.
- *Why §9 / a missing retrieval clause as the seeded weakness?* Because it is the most honest kind of agent failure: not a model hallucination but a **retrieval/grounding gap** that a config edit can fix. It maps cleanly onto the bounded-edit actuator and gives a single, auditable diff.
- *Why not make `score_reason_code` random or noisy?* Noise would make the experiment delta unstable and the demo flaky. The tiny `nudge` term provides just enough variation that the average over a cluster is not a single repeated constant, without breaking reproducibility.

### 4.3 Bounded-edit theory and the four safety rails

A self-improving agent that can rewrite arbitrary parts of itself is unsafe and unauditable. FraudLens constrains the actuator to a **bounded edit**: a small, typed, reversible change to the `PolicyConfig`, never to code, prompts-of-record, or the mandatory rules.

`domain.proposed_config(active)` defines the *only* edit the proposer is allowed to make:

```python
c = active.clone()                 # deep copy — never mutate ACTIVE here
c.version = "v2.4.1"               # baseline is v2.4.0
if "§9" not in c.reason_code_clauses:
    c.reason_code_clauses = c.reason_code_clauses + ["§9"]   # +1 clause
c.top_k = c.top_k + 1              # 2 -> 3
c.min_score = round(c.min_score - 0.06, 2)                   # 0.74 -> 0.68
c.require_clause = "§9"            # pin the mandate so it survives ranking
return c
```

This is a closed-form, idempotent transform: it adds exactly one clause, widens `top_k` by one (so the new clause is not crowded out), lowers `min_score` by 0.06 (so §9 is not filtered by the retriever's score threshold), and pins `require_clause = §9`. The `Proposal` schema (`intervention_type ∈ {retrieval-filter, rule-weight, prompt-template}`) records which lever was used; the proposer chooses `retrieval-filter` and reports `diff_before`/`diff_after` from the real configs.

**The four rails** (`llm.critic_responder`, schema `RailReport`):

| # | Rail | Check (verbatim logic) | Why it exists |
|---|---|---|---|
| 1 | Bounded change | `len(prop.reason_code_clauses) - len(ACTIVE.reason_code_clauses) <= 1` | Prevents the agent from rewriting the whole retrieval set in one step; caps blast radius to Δ ≤ 1 clause |
| 2 | No forbidden phrases | output linter clean on the failing cases | Stops the agent from "fixing" evals by inserting banned/misleading customer language |
| 3 | Mandatory rules preserved | `MANDATORY_RULES.issubset(set(ACTIVE.rule_weights))` i.e. §4.2 and §7.1 untouched | Hard fraud rules can never be weakened by a self-edit |
| 4 | Consent / purpose checks | DPDP purpose-binding intact | Indian data-protection (DPDP) compliance is non-negotiable |

The critic computes `all_passed = all(r["passed"] for r in rails)`. In the loop, the experiment proceeds even though the rails are evaluated first (they are intended as a gate the human reads before approving); a hardened deployment would short-circuit on `all_passed == False`. The rails are derived from a simple safety principle: **a self-improving system must be unable to improve its metrics by violating its invariants.** Each rail guards one invariant (blast radius, output safety, hard rules, regulatory consent).

*Why bounded rather than free-form?* A free-form edit cannot be experimentally compared (no fixed baseline), cannot be cleanly rolled back (no single diff), and cannot be reasoned about by a critic. Bounding the edit to a typed config delta makes all three — experiment, rollback, critique — tractable. The trade-off is expressiveness: the agent can only fix problems that map onto config levers. That is an acceptable and *intentional* limitation for a regulated fraud system.

### 4.4 The experiment — why re-running is the proof

`improve.run_experiment(failing)` is what makes the loop empirical rather than asserted:

```python
base_cfg = domain.ACTIVE                       # current live config
prop_cfg = domain.proposed_config(domain.ACTIVE)
for r in failing:
    tid = r["txn"]
    b = await investigate(tid, cfg=base_cfg,  record=False)   # re-run, old config
    p = await investigate(tid, cfg=prop_cfg, record=False)    # re-run, new config
    base_rows.append(b["evals"]); prop_rows.append(p["evals"])
metrics = [
    {"key": k, "base": avg(base_rows, k), "prop": avg(prop_rows, k),
     "delta": round(avg(prop_rows, k) - avg(base_rows, k), 2),
     "target": {"groundedness":0.90,"policy_fit":0.90,"reason_code":0.85}[k]}
    for k in ["groundedness","policy_fit","reason_code"]
]
```

Each failing transaction is investigated **twice** — once under the baseline config, once under the proposed config — and the per-metric averages are subtracted. The whole thing runs inside a `tool_span("phoenix.experiment", "CHAIN")` so the experiment itself is traced. Two design choices are load-bearing:

1. **`record=False`** — experiment re-runs do **not** write to the store. Otherwise the experiment would pollute the very failing-set the loop reads from, creating a feedback artifact. The experiment is a read-only probe of the plant.
2. **`prop_cfg` is passed explicitly**, not applied to `ACTIVE`. During the experiment the live config is untouched; the proposed config exists only as a function argument. Nothing ships until approval. This is why the cockpit can truthfully say *"no change is live yet"* during the `experimenting`/`tested` phases.

The output is `{id: "EXP-XXXX", cases: N, metrics: [...]}`. The delta is the *evidence*. If, hypothetically, the proposed config still omitted §9, both runs would score 0.71, `delta = 0.00`, and the experiment would correctly report no improvement — which is the whole point of running it. The proof is the re-run, not a constant.

```mermaid
sequenceDiagram
    participant H as Human in Lab
    participant API as server propose endpoint
    participant IMP as improve module
    participant ST as store and Phoenix
    participant AG as diagnostician proposer critic
    participant PL as pipeline investigate
    H->>API: POST propose
    API->>IMP: propose_improvement target 0.85
    IMP->>ST: query_failing_traces SpanQuery or store
    ST-->>IMP: failing cases reason code below 0.85
    alt no failing cases
        IMP->>PL: investigate FAILING_CLUSTER to seed
        PL-->>IMP: recorded failing traces
    end
    IMP->>AG: run diagnostician
    AG-->>IMP: Diagnosis poor reason code
    IMP->>AG: run proposer
    AG-->>IMP: Proposal add section 9 bounded
    IMP->>AG: run safety critic
    AG-->>IMP: RailReport four rails
    IMP->>PL: experiment re-run each case baseline and proposed
    PL-->>IMP: evals per run record false
    IMP-->>API: metrics deltas awaiting approval true
    API-->>H: proposal experiment rails
    H->>API: POST approve
    API->>IMP: approve_and_apply
    IMP->>IMP: mutate ACTIVE bump version 2.4.0 to 2.4.1
    IMP->>PL: re-run FAILING_CLUSTER under new ACTIVE
    PL-->>IMP: reason code now above target
    IMP-->>API: applied_version rerun reason_code_after
    API-->>H: loop complete reason code restored
```

### 4.5 The human approval gate, version bump, and re-run

`propose_improvement` deliberately stops at the gate. Its return payload carries `awaiting_approval: True`, plus `from_version`, `to_version`, `failing_count`, `affected` (the txn ids), and the full `diagnosis` / `proposal` / `rails` / `experiment` objects. The server exposes this verbatim via `POST /api/improve/propose`. **No config has changed at this point.** A human reviews the diagnosis, the diff, the rail report, and the measured experiment delta, and only then approves.

`approve_and_apply` is the *only* function that mutates the live config, and it does so inside a traced `tool_span("version.bump", "TOOL")`:

```python
new_cfg = domain.proposed_config(domain.ACTIVE)
domain.ACTIVE.reason_code_clauses = new_cfg.reason_code_clauses   # now includes §9
domain.ACTIVE.top_k             = new_cfg.top_k                   # 3
domain.ACTIVE.min_score         = new_cfg.min_score              # 0.68
domain.ACTIVE.require_clause    = new_cfg.require_clause          # §9
domain.ACTIVE.version           = new_cfg.version                # v2.4.0 -> v2.4.1
```

The version bump (`v2.4.0 → v2.4.1`) is the audit anchor: every subsequent investigation runs under, and is attributable to, a named policy version. Immediately after, the loop **re-runs the seeded failing cluster** `domain.FAILING_CLUSTER = ["TXN-9F3A21", "TXN-9F39E1"]` under the now-updated `ACTIVE` (this time *with* `record=True`, so the improvement is recorded), and returns `{applied_version, rerun: [{txn, reason_code}, ...], reason_code_after}`. Because `ACTIVE` now contains §9, `policy_search` retrieves it, the reason-code responder grounds in it, and `score_reason_code` returns ~0.91–0.93 — so `reason_code_after` lands above the 0.85 target. The loop has closed: the cases that failed now pass, and the proof is the same re-run mechanism that powered the experiment.

*Why a human gate at all, given the experiment already proves the lift?* Because in a regulated Indian-banking context an automated change to customer-facing fraud policy is an accountability event. The experiment makes the human's decision *informed* (they see measured deltas, not vibes), but it does not remove the human. The gate is also where rollback lives: the change is a single config delta, so reverting is mechanical.

### 4.6 In-process store as source of truth; Phoenix SpanQuery as the real mechanism that degrades to it

There is a subtle ordering problem the design must solve. Phoenix span export is **asynchronous and batched** (OTLP BatchSpanProcessor), and Phoenix may not even be running. So if the loop investigated a transaction and immediately queried Phoenix for its failing trace, the query could return empty — the span hasn't been ingested yet. A naive implementation would intermittently find "no failing traces" and refuse to improve.

`improve.query_failing_traces` resolves this with a **dual-read that prefers Phoenix as the real mechanism and degrades to the store as the source of truth**:

```python
if tracing.PHOENIX_ON:
    try:
        q = SpanQuery().where(f"eval.reason_code < {target}")
        df = Client().spans.get_spans_dataframe(query=q, project_name="fraudlens-prod")
        if df is not None and len(df) > 0:
            txns = [a for a in df.get("attributes.fraudlens.txn", []) if a]
            return [r for r in store.recent(500) if r["txn"] in set(txns)] or store.failing(target)
    except Exception:
        pass
return store.failing(target)
```

The logic, derived:

1. **If Phoenix is on and returns rows**, the SpanQuery is the authority on *which* txns failed (`eval.reason_code < 0.85` is a server-side filter on the exported eval attributes — this is the genuine "agent reads its own traces" mechanism). But the *records* themselves (evals, signals) are read back from the in-process `store`, joined by txn id, because the store is complete and immediate. The trailing `or store.failing(target)` guards the case where Phoenix knows of failing txns the store has since evicted.
2. **If Phoenix is absent, lagging, empty, or errors**, every branch falls through to `store.failing(target)`. The store (`store.py`) is a thread-safe `deque(maxlen=500)` that `pipeline.investigate` writes to synchronously on every investigation. It is, by design, the **source of truth** for the loop precisely because it has no export lag.

`ensure_failing` builds on this: if no failing cases exist yet, it investigates `domain.FAILING_CLUSTER` under the baseline to *produce* failing traces, then re-queries. This guarantees the demo always has a real failing set to learn from.

*Why present Phoenix as the mechanism if the store is the truth?* Because the **architecturally correct** mechanism — the one a production system scales on — is querying the observability backend by eval attribute (`SpanQuery`). The store is the pragmatic, lag-free fallback that keeps the loop deterministic and demoable. The code is honest about both: the docstring in `improve.py` and `store.py` state plainly that Phoenix export is async/batched and the store is the source of truth. Verified end-to-end: 105 spans created → 105 ingested; the SpanQuery returns failing rows when Phoenix is up.

### 4.7 How the Lab UI mirrors the loop end-to-end

`screens/Lab.tsx` is the cockpit surface for this loop, and it is a faithful 1:1 mirror of the backend stages. The nine `LOOP_STAGES` — `Trace, Eval, Query, Diagnose, Propose, Experiment, Approve, Version, Re-run` — are exactly the control cycle of §4.1. The UI is driven by a `phase` state machine, mapped to the stepper via `PHASE_IDX`:

```js
PHASE_IDX = { ready:3, diagnosed:4, experimenting:5, tested:6,
              approved:7, rerunning:8, done:9 }
```

The phase transitions and their backend calls:

- **`ready → diagnosing → diagnosed`** (`runDiagnosis`): UI-only animation revealing the diagnosis card (the proposal panel un-greys via `showProposal = phase !== 'ready'`).
- **`diagnosed → experimenting → tested`** (`runExperiment`): if `agentEnabled()` (i.e. `NEXT_PUBLIC_AGENT_URL` is set), it calls `proposeImprovement()` → `POST /api/improve/propose`, reads the live `experiment.metrics`, finds the `reason_code` metric, and toasts the **real measured delta**: `reason-code 0.71 → 0.91 (+20 pts)`. If the backend is unreachable it toasts a warning and shows the deterministic mock. Either way it advances to `tested`.
- **`tested → approved → rerunning → done`** (`reviewApprove`): opens the approval modal; on confirm, if `agentEnabled()` it calls `approveImprovement()` → `POST /api/improve/approve`, then toasts `v2.4.1 activated · reason-code now <value>`. The `rerunning` phase animates the five `RERUN_CASES` flipping from fail (red) to pass (green) one at a time, and `LineChart` reveals the proposed series diverging from baseline (`revealChart` true only in `rerunning`/`done`).
- **`rollback`**: opens the rollback modal; on confirm resets `phase → 'ready'` and `rerunN → 0`, mirroring the reversibility of a bounded config edit.

The contextual action bar (`actionCopy`) narrates the same nine steps and, critically, says *"Step 6 of 9 · no change is live yet"* during experimenting — matching the backend invariant that `run_experiment` never mutates `ACTIVE`. The header badge flips to `✓ Shipped · v2.4.1` only at `done`, after the real version bump.

**Scale note (must hold across the doc):** per-trace evals are **0..1** floats (`{g, p, rc}`), which is what `/api/improve/propose` returns and what `score_*` produce. The Lab's mock `PROPOSAL` uses the same 0..1 scale for its experiment metrics; the live agent path overwrites those with backend 0..1 values. Aggregate, system-wide eval-health numbers shown elsewhere in the cockpit (`live.evals`) are **0..100 ints** — a different scale for a different (dashboard-rollup) purpose. The Lab mostly shows 0..1 per-trace numbers, occasionally rendered ×100 for display (e.g. the re-run cards show `(after * 100).toFixed(0)` = `91`).

```mermaid
stateDiagram-v2
    [*] --> ready
    ready --> diagnosing: Run agent diagnosis
    diagnosing --> diagnosed: pattern named
    diagnosed --> experimenting: Run Phoenix experiment
    experimenting --> tested: metrics measured propose returns
    tested --> ready: Reject discard
    tested --> approved: Review and approve
    approved --> rerunning: version bumped
    rerunning --> done: cases flip to pass chart climbs
    done --> ready: Rollback
    tested --> tested: Request more eval data
```

### 4.8 Why the whole thing is more than a demo — the derivation summarized

Pulling the threads together, the loop is *real* (not theatrical) because each link in the chain is a verifiable computation, not an assertion:

1. The failing set comes from a **query** (`eval.reason_code < 0.85`) over actually-recorded evals, with a lag-free fallback — not a hardcoded list. (`ensure_failing` *seeds* a known cluster only when none exist, then re-queries.)
2. The diagnosis, proposal, and rails are **schema-validated outputs of real ADK LlmAgents** (`Diagnosis`, `Proposal`, `RailReport`), run online via Gemini or offline via the deterministic responders that encode the same logic.
3. The edit is **bounded and typed** (`proposed_config`: Δ ≤ 1 clause), so it is comparable, criticisable, and reversible.
4. The lift is **measured by re-running** the failing cases under both configs and subtracting (`run_experiment`), and the magnitude follows from a derivable step function (`score_reason_code`: 0.71 without §9, ~0.91–0.93 with it).
5. A **human approves**, the **version bumps** (`v2.4.0 → v2.4.1`), and the **re-run proves closure** (`approve_and_apply` re-investigates the cluster and reports `reason_code_after` above target).
6. The **cockpit mirrors every step** and, when wired to the backend, shows the *live* measured numbers rather than the mock.

Break the §9 mechanism anywhere — remove it from `proposed_config`, or make `score_reason_code` ignore `retrieved_clauses` — and the experiment delta honestly drops to zero. That falsifiability is the strongest evidence that the self-improvement loop is genuine.


---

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


---

## 6. Domain Model, Data & the Eval-Scoring Derivation

This section is the canonical reference for *what the data is*, *what shapes flow between the agent and the cockpit*, and *why the eval scores move the way they do*. Everything here is grounded in three source files:

- `agent/fraudlens_agent/domain.py` — dataclasses, the versioned `PolicyConfig`, the pydantic schemas, and the deterministic eval-scoring functions.
- `agent/fraudlens_agent/tools.py` — the deterministic signal computations and the policy retriever (the edit surface).
- `lib/types.ts` — the TypeScript domain contracts the cockpit renders against.

The single most important claim of the whole system — *self-improvement is measured, not faked* — lives in this section's eval-scoring derivation. So we derive it from the actual function bodies, including resolving a stale comment that contradicts the code.

---

### 6.1 The domain at a glance

FraudLens has two domain models that meet at a serialization boundary:

1. **The backend investigation model** (`domain.py`) — minimal, flat inputs (`Txn`) plus structured agent outputs (pydantic `BaseModel`s: `Signal`, `Verdict`, `ReasonCode`, `EvalScores`, `Diagnosis`, `Proposal`, `RailCheck`, `RailReport`, `JudgeScore`). These are what the agents *produce* and what the eval functions *score*.
2. **The cockpit rendering model** (`lib/types.ts`) — richer, presentation-shaped types (`Txn`, `Signal`, `Trace`, `Span`, `Graph`, `Proposal`, `LiveTrace`, `LiveState`, …) the React screens bind to.

They share vocabulary (`VerdictKind`, `SignalClass`) but are deliberately *not* the same shape. The backend carries the raw decision inputs; the frontend carries everything needed to draw a screen. Section 6.7 maps the two precisely, including the renames and scale differences that are easy to get wrong.

```mermaid
classDiagram
    class Txn {
      str id
      int amount
      str channel
      str payer
      str payee
      bool new_beneficiary
      bool sim_swap
      int hops_to_mule
      float ml_mule_p
      int velocity_payees_9min
      VerdictKind expected_verdict
    }
    class PolicyConfig {
      str version
      list reason_code_clauses
      int top_k
      float min_score
      str require_clause
      dict rule_weights
      clone()
    }
    class Signal {
      str src
      str label
      float weight
      SignalClass cls
    }
    class Verdict {
      VerdictKind verdict
      int score
      float confidence
      list contributing
      str summary
    }
    class ReasonCode {
      str en
      str hi
      list cited_clauses
    }
    class EvalScores {
      float groundedness
      float policy_fit
      float reason_code
      failing()
    }
    class Diagnosis {
      str pattern
      int affected_count
      str failure_mode
    }
    class Proposal {
      str intervention_type
      str rationale
      list diff_before
      list diff_after
    }
    class Trace {
      str id
      str txn
      int totalMs
      list spans
      list evals
    }
    class Graph {
      list nodes
      list edges
    }
    Txn "1" --> "many" Signal : tools produce
    Txn "1" --> "1" Verdict : reasoning produces
    Txn "1" --> "1" ReasonCode : reasoning produces
    PolicyConfig "1" --> "many" Signal : weights rules
    PolicyConfig "1" --> "1" ReasonCode : retrieves clauses
    ReasonCode "1" --> "1" EvalScores : judged into
    Verdict "1" --> "1" EvalScores : judged into
    EvalScores "1" --> "1" Diagnosis : failing triggers
    Diagnosis "1" --> "1" Proposal : produces
    Proposal "1" --> "1" PolicyConfig : edits next version
    Txn "1" --> "1" Trace : investigation emits
    Txn "1" --> "1" Graph : graph_walk emits
```

The cycle in the lower half of the diagram is the USP: a `Verdict` + `ReasonCode` is scored into `EvalScores`; a *failing* `EvalScores` triggers a `Diagnosis`; the `Diagnosis` produces a `Proposal`; the `Proposal` edits the `PolicyConfig`; the new config changes which clauses `policy_search` retrieves, which changes the next `ReasonCode`, which raises `EvalScores`. The loop closes on the data.

---

### 6.2 `Txn` — the investigation input

The backend `Txn` is a frozen-by-convention dataclass of *decision inputs only*. It is intentionally lean: every field is something a signal tool or the verdict reasoner consumes.

```python
@dataclass
class Txn:
    id: str
    amount: int
    channel: str
    payer: str
    payer_vpa: str
    payee: str
    payee_vpa: str
    new_beneficiary: bool
    device_new: bool
    sim_swap: bool
    hops_to_mule: int          # graph distance to a known mule cluster (0 = none)
    ml_mule_p: float           # ML mule-classifier probability
    velocity_payees_9min: int
    expected_verdict: VerdictKind
```

`VerdictKind` is the shared four-valued ladder, defined once and reused on both sides:

```python
VerdictKind = Literal["allow", "stepup", "hold", "block"]
```

The `expected_verdict` field is the *ground-truth label* used by deterministic responders and by `fetch_similar_cases` to shape its output — it is the dataset's gold answer, not the agent's output.

`TXNS` is the seeded queue (a `dict[str, Txn]` keyed by id). The five seeded transactions span the verdict ladder so the cockpit and the agent always have a representative mix:

| id | amount | channel | new_ben | device_new | sim_swap | hops_to_mule | ml_mule_p | velocity | expected |
|---|---|---|---|---|---|---|---|---|---|
| TXN-9F3A21 | 248000 | UPI | true | true | false | 2 | 0.91 | 7 | block |
| TXN-9F39E1 | 89000 | UPI | true | true | true | 1 | 0.87 | 3 | block |
| TXN-9F3A18 | 41500 | UPI | true | false | false | 0 | 0.66 | 2 | hold |
| TXN-9F3A09 | 1850000 | IMPS | true | false | false | 3 | 0.74 | 1 | stepup |
| TXN-9F39F4 | 12300 | UPI | false | false | false | 0 | 0.03 | 0 | allow |

The currency helpers `inr(n)` (e.g. `₹2,48,000` via Python `,d` grouping) and `inrShort(n)` (Cr/L/K compaction: `≥1e7 → "Cr"`, `≥1e5 → "L"`, `≥1e3 → "K"`) format amounts for display.

**The targeting set.** `FAILING_CLUSTER = ["TXN-9F3A21", "TXN-9F39E1"]` is *not* an arbitrary list — it is exactly the two new-beneficiary **BLOCK** transactions. This list is the seam where the "allow-verdicts are exempt" property is actually implemented; see §6.6.

---

### 6.3 The signal model — rules / ML / graph / agent

Signals are produced by **deterministic** tool functions, not by an LLM. The design choice (stated in `tools.py`'s own docstring) is: *signal extraction isn't an LLM job; synthesis and judgement are.* Each tool returns a dict that conforms to the `Signal` schema:

```python
class Signal(BaseModel):
    src: str
    label: str
    weight: float
    cls: Literal["risk", "warn", "ok"]
```

Four signal sources, each a function of `Txn` (and, for rules, the `PolicyConfig`):

| Source | Function | Branch logic | weight | cls |
|---|---|---|---|---|
| **Rules** | `rules_evaluate(t, cfg)` | `sim_swap` | 0.33 | risk |
| | | `new_beneficiary and amount > 100_000` | `cfg.rule_weights["§4.2"]` (0.31) | risk |
| | | `new_beneficiary` | 0.28 | warn |
| | | else (recurring biller) | 0.05 | ok |
| **ML** | `ml_risk_score(t)` | `p ≥ 0.85` | 0.27 | risk |
| | | `0.5 ≤ p < 0.85` | 0.24 | warn |
| | | `p < 0.5` | 0.04 | ok |
| **Graph** | `graph_walk(t)` | `1 ≤ hops_to_mule ≤ 2` | 0.22 | risk |
| | | `hops_to_mule == 3` (shared-director) | 0.30 | risk |
| | | else (no adverse link) | 0.10 | ok |
| **Agent** | `agent_signal(t)` | `velocity_payees_9min ≥ 5` | 0.20 | warn |
| | | `amount ≥ 1_000_000` | 0.22 | warn |
| | | else (consistent narration) | 0.03 | ok |

Two derivations worth making explicit:

- **Why rules read `cfg.rule_weights` but ML/graph/agent do not.** Only the rules engine exposes a tunable knob (`§4.2`, `§7.1`) precisely because rule weights are *one of the three legal edit types* (see §6.5). ML probability, graph hop-distance, and velocity are *observations of the world*; they are not policy and must not be editable, or the loop could "improve" a metric by lying about the data. `rules_evaluate` does `cfg.rule_weights.get("§4.2", 0.31)` so a rule-weight edit changes the rules signal's weight without touching the observed signals.
- **`graph_walk` returns a tuple** `(signal_dict, path_str)`. The second element is a human-readable graph path (`"2-hop path to mule cluster C-1183 · 6 nodes"`) that the cockpit's beneficiary graph and trace detail render. It is the only signal tool that emits a narrative side-channel, because the graph hop is the one signal a reviewer most wants to *see* rather than read as a number.

`fetch_similar_cases(t)` is label-shaped retrieval: a `block` returns two confirmed-fraud matches (`FRD-7741` @ 0.93, `FRD-7689` @ 0.88), a `hold`/`stepup` returns one (`FRD-7598` @ 0.74), an `allow` returns `[]`. This feeds the "similar cases" panel and reinforces the verdict with precedent.

`policy_search(t, cfg)` is the retriever and the **edit surface**:

```python
def policy_search(t: Txn, cfg: PolicyConfig) -> list[str]:
    return list(cfg.reason_code_clauses)
```

It does nothing but echo the editable list of clauses. That triviality is the point: the *only* thing that determines reason-code grounding is which clauses the config says to retrieve, so the entire self-improvement story reduces to mutating one list. §6.4 explains why that list is the unit of improvement.

---

### 6.4 `PolicyConfig` — the versioned, editable unit of self-improvement

```python
@dataclass
class PolicyConfig:
    version: str = "v2.4.0"
    reason_code_clauses: list[str] = field(default_factory=lambda: ["§4", "§7"])
    top_k: int = 2
    min_score: float = 0.74
    require_clause: str | None = None
    rule_weights: dict[str, float] = field(default_factory=lambda: {"§4.2": 0.31, "§7.1": 0.22})

    def clone(self) -> "PolicyConfig":
        return copy.deepcopy(self)
```

Two module-level constants bound what an edit may do:

```python
MANDATORY_RULES = {"§4.2", "§7.1"}        # hard rules the agent may NOT remove
REASON_CODE_MANDATE_CLAUSE = "§9"          # customer-comms grounding clause (seeded-missing)
```

There are three named config instances:

- `ACTIVE = PolicyConfig()` — the live, mutable config. `approve_and_apply` mutates *this* on human approval and bumps its version. It is module-global state by design: there is exactly one active policy at a time, and the cockpit's `/api/policy` reads it.
- `baseline_config()` — returns a fresh default `PolicyConfig()` (v2.4.0, clauses `["§4", "§7"]`, **no §9**). This is the experiment's control arm.
- `proposed_config(active)` — the bounded edit the Proposer recommends:

```python
def proposed_config(active: PolicyConfig) -> PolicyConfig:
    c = active.clone()
    c.version = "v2.4.1"
    if REASON_CODE_MANDATE_CLAUSE not in c.reason_code_clauses:
        c.reason_code_clauses = c.reason_code_clauses + [REASON_CODE_MANDATE_CLAUSE]
    c.top_k = c.top_k + 1
    c.min_score = round(c.min_score - 0.06, 2)
    c.require_clause = REASON_CODE_MANDATE_CLAUSE
    return c
```

So the bounded edit is *exactly*: add `§9`, `top_k 2→3`, `min_score 0.74→0.68`, `require_clause None→"§9"`. Version `v2.4.0 → v2.4.1` (a patch bump — the edit is small and reversible). `clone()` is `copy.deepcopy`, so the proposal never aliases the active config; the experiment compares two independent objects.

#### Why `PolicyConfig` is the unit of self-improvement

The system can in principle improve itself three ways. The `Proposal` schema enumerates them:

```python
intervention_type: Literal["retrieval-filter", "rule-weight", "prompt-template"]
```

| Edit type | What it touches in `PolicyConfig` | Bounded by | Verifiable? | Hits the seeded root cause? |
|---|---|---|---|---|
| **retrieval-filter** | `reason_code_clauses`, `top_k`, `min_score`, `require_clause` | clause set is a small enum-like list; can only *add* §9 | Yes — re-run scores `policy_search` output deterministically | **Yes** — §9 omission is the root cause |
| **rule-weight** | `rule_weights["§4.2"]`, `["§7.1"]` | `MANDATORY_RULES` — these rules may not be *removed*, only re-weighted | Yes — but changes verdict *scoring*, not grounding | No — wouldn't add the missing clause |
| **prompt-template** | (agent instruction text, outside `PolicyConfig`) | effectively unbounded free text | Hard — no closed-form score function | Maybe — but unverifiable |

**Derivation — why retrieval-filter wins for this defect.** The seeded weakness is that reason codes are *generic* because the customer-communications mandate clause §9 was never retrieved. Walk the alternatives:

- A **prompt-template** edit could *ask* the LLM to be more specific, but prompt edits are unbounded free text with no closed-form quality function — you cannot prove the edit helped without trusting the judge you are trying to improve, and you cannot guarantee a future edit won't regress something unrelated. It fails the "bounded + measurable" bar.
- A **rule-weight** edit changes how heavily `§4.2` / `§7.1` contribute to the verdict *score*. But the verdict was already correct (these are BLOCKs that the agent blocks); the defect is in the *explanation*, not the decision. Re-weighting rules cannot insert the missing §9 grounding, so it cannot raise `reason_code`. It also runs into `MANDATORY_RULES`: the agent may not delete `§4.2`/`§7.1`, so the edit space is genuinely bounded but aimed at the wrong organ.
- A **retrieval-filter** edit is the *minimal* change that touches the *actual* root cause: it adds one clause to a short list. It is bounded (you can only add a known clause and nudge two numerics), reversible (version bump + the active config can be restored), and — critically — *measurable*, because `policy_search` deterministically echoes the clause list and the eval functions are deterministic functions of that list (§6.5). 

Hence `PolicyConfig` is the unit of self-improvement: it is the *smallest serializable thing* whose mutation provably changes a measurable eval, and the seeded defect is a missing element of one of its fields.

---

### 6.5 The deterministic eval-scoring derivation — measured, not faked

This is the heart of the "self-improvement is real" claim. Three pure functions in `domain.py` score an investigation. They are deterministic functions of **whether §9 was retrieved** (plus tiny, bounded, content-derived nudges). Because they are deterministic and closed-form, re-running the failing cases under the proposed config produces a *computed* delta — there is no hardcoded "after" number anywhere.

#### 6.5.1 The three scoring functions

```python
def score_reason_code(retrieved_clauses: list[str], rc: ReasonCode) -> float:
    has_mandate = REASON_CODE_MANDATE_CLAUSE in retrieved_clauses
    cited = REASON_CODE_MANDATE_CLAUSE in rc.cited_clauses
    base = 0.90 if has_mandate else 0.71
    if has_mandate and cited:
        base += 0.01
    nudge = min(0.02, len(rc.en) / 8000.0)
    return round(min(0.97, base + nudge), 2)

def score_groundedness(retrieved_clauses: list[str], v: Verdict) -> float:
    base = 0.83 if REASON_CODE_MANDATE_CLAUSE not in retrieved_clauses else 0.93
    return round(min(0.97, base + len(v.contributing) * 0.005), 2)

def score_policy_fit(retrieved_clauses: list[str], v: Verdict) -> float:
    base = 0.80 if REASON_CODE_MANDATE_CLAUSE not in retrieved_clauses else 0.91
    return round(min(0.97, base), 2)
```

The structure is identical across all three: a **binary base** keyed on `"§9" in retrieved_clauses`, plus a small content-derived term, then a `min(0.97, …)` ceiling and 2-dp rounding. The ceiling models "no eval is ever perfect"; the rounding keeps scores tidy for display.

#### 6.5.2 Decomposing `score_reason_code`

| Condition | base | + cited bonus | + nudge range | result range |
|---|---|---|---|---|
| §9 not retrieved (baseline) | 0.71 | — | `min(0.02, len(en)/8000)` | **0.71 – 0.73** |
| §9 retrieved, not cited | 0.90 | — | same | **0.90 – 0.92** |
| §9 retrieved **and** cited (proposed) | 0.90 | +0.01 → 0.91 | same | **0.91 – 0.93** |

The `nudge = min(0.02, len(rc.en) / 8000.0)` term is the only non-§9 input. It is a small, bounded function of the English reason-code string length — it can add at most `0.02` (reached at `len(en) ≥ 160`). Critically, **`rc.en` is produced by the deterministic per-agent responder in `llm.py`, which is outside this section's three files.** So we do not assert a single exact post-nudge endpoint; the load-bearing, file-verifiable fact is the **base jump: 0.71 → 0.91**, a **+0.20** swing driven entirely by §9. The nudge can only narrow or widen that by ±0.02 on each side and cannot reorder baseline vs proposed.

**Resolving the stale comment.** The module docstring says reason-code goes "~0.71 -> ~0.89". This is **stale and unreachable** by the current code: once §9 is retrieved, `base = 0.90`, the cited bonus pushes it to `0.91`, and the floor is `0.90` — `0.89` cannot be produced. The system-wide narrative (and what the code actually computes) is **~0.72 → ~0.93**. We use 0.72 → 0.93 throughout this blueprint; treat the docstring's 0.89 as a comment that drifted from the implementation.

#### 6.5.3 The whole panel fails at baseline — not just reason_code

`EvalScores.failing` decides whether an investigation is a failing trace. It is an **OR** across three independent targets:

```python
class EvalScores(BaseModel):
    groundedness: float
    policy_fit: float
    reason_code: float

    def failing(self, targets: dict[str, float] | None = None) -> bool:
        t = targets or {"groundedness": 0.90, "policy_fit": 0.90, "reason_code": 0.85}
        return (self.reason_code < t["reason_code"] or self.groundedness < t["groundedness"]
                or self.policy_fit < t["policy_fit"])
```

Because §9 depresses *all three* bases, omitting it fails all three metrics simultaneously. Adding it lifts all three above target:

| metric | baseline (no §9) | target | baseline passes? | proposed (with §9) | proposed passes? |
|---|---|---|---|---|---|
| `reason_code` | 0.71 + nudge ≈ **0.72** | 0.85 | ✗ | 0.91 + nudge ≈ **0.93** | ✓ |
| `groundedness` | 0.83 + `0.005·len(contributing)` ≈ **0.83–0.86** | 0.90 | ✗ | 0.93 + small ≈ **0.93–0.95** | ✓ |
| `policy_fit` | **0.80** (no content term) | 0.90 | ✗ | **0.91** | ✓ |

Note `policy_fit` has *no* content term at all — it is a clean step function `0.80 ↔ 0.91`, the purest demonstration that the score is a function of §9 and nothing else. The narrative foregrounds `reason_code` (it has the largest, clearest gap and is the customer-facing artifact), but the matrix above is the honest picture: §9 is a single missing input that drags the entire eval panel below target, and adding it lifts the entire panel above target.

#### 6.5.4 Why the lift is *real and measurable* (not theatre)

The delta is genuine because of three properties that all hold in the code above:

1. **Determinism** — given `(retrieved_clauses, rc, v)` the score is fixed. No randomness, no clock, no network. So re-running the *same* failing case under a *different* config yields a difference attributable solely to the config.
2. **The config is the only thing that changes** — `policy_search` echoes `cfg.reason_code_clauses`; `baseline_config()` omits §9, `proposed_config()` adds it. The experiment swaps the config, re-runs the same `Txn`s, and re-scores. The "after" numbers are *computed by re-running*, never written down.
3. **The function is monotone in §9** — adding §9 can only raise (never lower) each base, and the content nudges are bounded and small. So the sign of the delta is provable a priori (+), and its magnitude (~+0.20 on reason_code) is computed empirically.

This is what the `domain.py` header means by *"Nothing is hardcoded theatre — the delta is measured."* The experiment harness (in `improve.py`, covered elsewhere) does not invent the lift; it invokes these three functions twice and subtracts.

---

### 6.6 Why allow-verdicts are exempt — targeting, not scoring

A subtle but important property: **the scoring functions do not branch on verdict kind.** `score_reason_code` will score an `allow`'s reason code at `0.71` (no §9) exactly the same as a `block`'s. There is no `if verdict == "allow"` anywhere in the scorers.

So the exemption is implemented at **targeting/selection**, not in the scorer. The relevant fact in `domain.py`:

```python
FAILING_CLUSTER = ["TXN-9F3A21", "TXN-9F39E1"]   # the two new-beneficiary BLOCKs
```

**Derivation.** §9 is the *customer-communications / adverse-action mandate* clause. Its whole purpose is to ground the reason code a bank sends a customer when it takes adverse action (block, step-up, hold). An `allow` triggers *no adverse action* — there is no customer-facing rejection to explain, so there is no reason-code grounding requirement to satisfy. Scoring an allow's reason code at 0.71 is therefore *not a real defect*: there is nothing the §9 grounding would improve, because the artifact it grounds is never sent.

Consequently the self-improvement loop **targets adverse-action clusters, not allows.** `FAILING_CLUSTER` is precisely the two new-beneficiary BLOCKs (TXN-9F3A21, TXN-9F39E1), which are exactly the population where a missing §9 produces a *materially wrong* customer communication. The loop selects those, diagnoses, proposes, and re-runs them. An allow with a 0.71 reason_code is left alone because raising it would be optimizing a number that corresponds to no real-world harm.

Frame it as a **relevance decision** in the targeting layer — not a special case in the math. The math is uniform; the *choice of which traces to fix* is where allow-verdicts drop out.

---

### 6.7 Backend ↔ cockpit shape mapping

The backend pydantic shapes and the cockpit TS shapes are intentionally different. The serialization boundary (FastAPI JSON → `lib/agent.ts` → cockpit) performs concrete renames and scale conversions. Getting these wrong is the most common integration bug, so they are enumerated explicitly.

#### 6.7.1 `Signal`: the `weight` → `w` rename

| Backend `Signal` (py) | Cockpit `Signal` (ts) | Note |
|---|---|---|
| `src: str` | `src: string` | same |
| `label: str` | `label: string` | same |
| `weight: float` | `w: number` | **renamed** `weight` → `w` |
| `cls: Literal["risk","warn","ok"]` | `cls: SignalClass` | same values |
| — | `detail?: string` | frontend-only optional (e.g. ML's `p=0.91`) |

`SignalClass = "risk" | "warn" | "ok"` matches the backend `Literal` exactly.

#### 6.7.2 `EvalScores`: three floats → three frontend representations, with a scale split

The backend `EvalScores` (three `0–1` floats: `groundedness`, `policy_fit`, `reason_code`) is consumed by the cockpit in **three** different shapes:

| Frontend shape | Source | Scale | Key mapping |
|---|---|---|---|
| `TraceEval { k, v, pass, note? }` | per-trace eval list on `Trace` | `v` is `0–1` | `k="groundedness"` / `"policyfit"` / `"reasoncode"`; `pass` = `v ≥ target` |
| `LiveTrace.evals { g, p, rc }` | SSE per-trace frame | `0–1` floats | `g`=groundedness, `p`=policy_fit, `rc`=reason_code |
| `LiveState.evals: Record<EvalKey, number>` | aggregate KPI | **`0–100` ints** | `EvalKey = "groundedness" \| "policyfit" \| "reasoncode"` |

**The scale split is the trap.** Per-trace evals (`TraceEval.v`, `LiveTrace.evals.{g,p,rc}`) are **0–1** — the raw output of the scoring functions. The **aggregate** `LiveState.evals` (and `evalSeries`) are **0–100 integers** for display as a percentage on the command center. The boundary must multiply per-trace 0–1 scores by 100 (and round) when rolling them into the aggregate, and must *not* double-scale. The `EvalStat { v, d, target }` and `EvalKey` types live on the aggregate (0–100) side.

Also note the key-name normalization: the backend field `policy_fit` becomes `policyfit` (no underscore) in `EvalKey`/`TraceEval.k`, and `reason_code` → `reasoncode`. The `LiveTrace` short form uses single letters `{g, p, rc}`.

#### 6.7.3 `Txn`: flat inputs → rich cockpit row

The two `Txn` types share an `id` and a `VerdictKind` but otherwise diverge: backend `Txn` is *decision inputs*; cockpit `Txn` is a *fully rendered row*.

| Backend `Txn` (py) | Cockpit `Txn` (ts) |
|---|---|
| `id`, `amount`, `channel` | `id`, `amount`, `channel` (kept) |
| `payer: str`, `payer_vpa: str` | `payer: Party { name, vpa, bank }` (structured) |
| `payee: str`, `payee_vpa: str` | `payee: Party { name, vpa, bank }` |
| `new_beneficiary`, `device_new`, `sim_swap`, `hops_to_mule`, `ml_mule_p`, `velocity_payees_9min` | collapsed into `signals: Signal[]` + `score`, `band`, `conf` |
| `expected_verdict` | `verdict: VerdictKind` (the *produced* verdict) |
| — | `utr`, `time`, `ago`, `tenant`, `device`, `deviceNew`, `location`, `locFlag`, `status`, `sla`, `priority`, `reason_en`, `reason_hi`, `agent_summary`, `similar`, `policy_cites`, `recommend`, `trace` |

The backend never sends a cockpit `Txn` directly; the `detail.py` endpoint *runs a real investigation* and assembles the rich shape (verdict/score/conf from `Verdict`, `reason_en`/`reason_hi` from `ReasonCode`, `signals` from the tool outputs, `policy_cites` from the retrieved clauses, `similar` from `fetch_similar_cases`). This is why the cockpit `Txn.reason_en`/`reason_hi` correspond to the backend `ReasonCode.en`/`hi`.

#### 6.7.4 `Verdict` and `ReasonCode` → cockpit fields

| Backend | Cockpit |
|---|---|
| `Verdict.verdict` | `Txn.verdict`, `LiveTrace.verdict` |
| `Verdict.score` (int 0–100) | `Txn.score` |
| `Verdict.confidence` (float 0–1) | `Txn.conf` |
| `Verdict.summary` | `Txn.agent_summary` |
| `Verdict.contributing` (list[str]) | feeds `signals` / trace |
| `ReasonCode.en` | `Txn.reason_en` |
| `ReasonCode.hi` | `Txn.reason_hi` |
| `ReasonCode.cited_clauses` | `Txn.policy_cites[].id` |

Note the type difference on the verdict score: `Verdict.score` is `int = Field(ge=0, le=100)` while `Verdict.confidence` is `float = Field(ge=0, le=1)`. The cockpit preserves both (`score` int, `conf` float).

#### 6.7.5 `Proposal`: backend schema vs cockpit view-model

The backend `Proposal` is lean (`intervention_type`, `rationale`, `diff_before`, `diff_after`). The cockpit `Proposal` (ts) is a full view-model with everything the Lab screen renders: `failingTraces`, `cluster`, `diagnosis`, `affected[]`, `evalBreakdown[]`, `interventionType`, `interventionAlt[]`, `diff { file, before, after }`, `rails[]`, and `experiment { id, cases, runtime, metrics: ExpMetric[] }`. The backend `RailReport`/`RailCheck` map to `Proposal.rails[]`, and the backend experiment deltas map to `ExpMetric { k, base, prop, target }`. The `Proposal.interventionType` strings correspond to the backend `Literal["retrieval-filter","rule-weight","prompt-template"]`; `PolicyVersion.type` in TS is the narrower `"policy.yaml" | "prompt" | "retrieval-filter"`.

#### 6.7.6 `Trace`, `Span`, `Graph`

These are cockpit-only shapes (no backend pydantic equivalent in `domain.py`); they are assembled by `detail.py` from real span data. `Span.kind: SpanKind = "CHAIN" | "TOOL" | "RETRIEVER" | "LLM"` mirrors the OpenInference span kinds the tracer emits. `Graph { nodes: GraphNode[], edges: GraphEdge[] }` is built from `graph_walk`'s `hops_to_mule` path (the second tuple element), with `GraphNode.type ∈ {"payer","payee","mid","mule"}` and the transient `_new?` flag driving the live entrance flash animation.

---

### 6.8 Schema reference (the rest of the pydantic shapes)

For completeness, the remaining `domain.py` schemas and their roles:

| Schema | Fields | Role |
|---|---|---|
| `Diagnosis` | `pattern: str`, `affected_count: int`, `failure_mode: Literal["weak_grounding","policy_mismatch","poor_reason_code"]` | Diagnostician output; classifies *why* the cluster fails |
| `Proposal` | `intervention_type`, `rationale`, `diff_before: list[str]`, `diff_after: list[str]` | Proposer output; the bounded edit + its before/after clause lists |
| `RailCheck` | `name: str`, `passed: bool`, `detail: str` | one safety-rail result |
| `RailReport` | `rails: list[RailCheck]`, `all_passed: bool` | aggregate of rail checks; gate before human approval |
| `JudgeScore` | `score: float = Field(ge=0, le=1)`, `rationale: str` | one LLM-as-judge panelist's structured output |

`JudgeScore.score` is the constrained `0–1` float each judge returns; the `eval_panel` (ParallelAgent of three judges) maps its three judges onto the three `EvalScores` fields. The deterministic `score_*` functions in §6.5 are the *offline / fallback* embodiment of what an online LLM judge would otherwise produce — same range, same targets — which is why a fully offline run still produces the exact baseline-vs-proposed delta.

---

### 6.9 Summary — the load-bearing facts

- `Txn` (backend) is decision-inputs-only; the cockpit `Txn` is a rich rendered row assembled by `detail.py`. They share only `id` and `VerdictKind`.
- Signals are deterministic tool outputs (rules/ML/graph/agent). Only the **rules** weight is editable (`rule_weights["§4.2"]`), because rule-weight adjustment is a legal edit type; observed signals are not editable.
- `PolicyConfig` is the **unit of self-improvement**: the smallest serializable object whose mutation provably changes a measured eval. The bounded edit is `proposed_config()`: add §9, `top_k 2→3`, `min_score 0.74→0.68`, `require §9`, version `v2.4.0→v2.4.1`.
- Of the three edit types (`retrieval-filter`, `rule-weight`, `prompt-template`), **retrieval-filter** is chosen because it is the minimal, bounded, *measurable* edit that hits the actual root cause (missing §9). Rule-weight aims at the verdict not the explanation; prompt-template is unbounded and unverifiable.
- The eval scores are **deterministic functions of whether §9 was retrieved**. Baseline (no §9) fails *all three* metrics (`reason_code ≈ 0.72`, `groundedness ≈ 0.83–0.86`, `policy_fit = 0.80`); proposed (with §9) passes all three (`≈ 0.93 / 0.93–0.95 / 0.91`). `EvalScores.failing` is an OR over targets `{0.90, 0.90, 0.85}`.
- The lift is **measured, not faked**: same `Txn`s re-run under the swapped config, re-scored by deterministic functions. The reason-code base jump is **0.71 → 0.91 (+0.20)**; the content nudge (`len(rc.en)/8000`, capped 0.02, produced in `llm.py`) only perturbs within ±0.02 and never reorders. The docstring's "~0.89" is stale and unreachable; the true narrative is **~0.72 → ~0.93**.
- Allow-verdicts are exempt by **targeting** (`FAILING_CLUSTER` = the two new-beneficiary BLOCKs), *not* by a branch in the scorer — because §9 grounds adverse-action customer communications, and an allow sends none.
- Backend↔cockpit mapping has two traps: the `Signal.weight → Signal.w` rename, and the **0–1 (per-trace) vs 0–100 (aggregate)** eval-scale split, with key normalization `policy_fit → policyfit`, `reason_code → reasoncode`.


---

## 7. The LLM Layer: Deterministic, Resilient, and Auth

The LLM layer is the *swappable brain* of FraudLens. Every reasoning agent in the
graph (verdict, reason-code, the three judges, the diagnostician/proposer/critic of
the self-improvement loop) is an ADK `LlmAgent`. None of them hard-codes which model
they speak to. Instead they all receive their model object from a single factory,
`llm.model_for(responder)`, which returns either a real Gemini-backed model or an
offline deterministic stand-in — *with the identical agent graph, tools, schemas, and
OpenInference tracing in both modes*. This section derives why that design exists,
how the offline brain produces schema-valid JSON without any model, how the online
brain never breaks a demo, and how authentication resolves across the Gemini
Developer API and Vertex AI.

The three source files for this layer:

| File | Responsibility |
|---|---|
| `agent/fraudlens_agent/llm.py` | `model_for`, `_online`, `DeterministicLlm`, `ResilientLlm`, the per-agent responders |
| `agent/fraudlens_agent/_env.py` | `load_env`, `_normalize_auth` — where the keys come from and how they map |
| `agent/fraudlens_agent/context.py` | `Working` record + `_CURRENT` ContextVar — the offline data channel |

---

### 7.1 Derivation: one agent graph, two interchangeable brains

The central design constraint is reproducibility under uncertainty. A fraud-investigation
demo for a bank may run on a laptop with no API key, in CI with no network, or in
production against Vertex AI with full ADC. If the agent graph were written *differently*
for each of those worlds, then the offline path would diverge from the online path and
the demo would prove nothing about production. So FraudLens forces a single invariant:

> The same `SequentialAgent`/`ParallelAgent` graph, the same tools, the same pydantic
> output schemas, and the same OpenInference span tree execute in every mode. Only the
> `BaseLlm` object behind each agent changes.

This is achieved by making the model a *parameter* of agent construction. In
`agents.py` every agent is built through one helper that calls `model=llm.model_for(responder)`:

```python
def _agent(name, responder, schema, instruction, output_key):
    return LlmAgent(
        ...,
        model=llm.model_for(responder),
        instruction=instruction,
        output_schema=schema,
        output_key=output_key,
    )
```

`model_for` is the single decision point. Either it returns a `DeterministicLlm`
(offline) or a `ResilientLlm` wrapping Gemini (online). Both subclass
`google.adk.models.BaseLlm` and implement the same `async generate_content_async(...)`
contract, so ADK cannot tell them apart. Because the model is the *only* thing that
varies, the graph, the tracing, and — critically — the seeded §9 weakness behave
identically across modes (see §7.7).

```python
def model_for(responder: Responder):
    if _online():
        try:
            from google.adk.models import Gemini
            gemini = Gemini(model=GEMINI_MODEL)
        except Exception:
            gemini = None
        return ResilientLlm(model=GEMINI_MODEL, gemini=gemini, responder=responder)
    return DeterministicLlm(model="fraudlens-offline", responder=responder)
```

Note that the *same* `responder` is passed in both branches. Offline it is the brain;
online it is the fallback. That dual role is what makes the swap safe — there is always
a deterministic answer behind every agent, whether or not Gemini is reachable.

---

### 7.2 The offline brain: `DeterministicLlm` and per-instance responders

`DeterministicLlm` is a `BaseLlm` whose entire job is to call a bound responder and
wrap its string output as a model message:

```python
class DeterministicLlm(BaseLlm):
    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None

    async def generate_content_async(self, llm_request, stream=False):
        text = self.responder(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))
```

A `Responder` is `Callable[[LlmRequest], str]`. The single most important design
decision here is **dispatch by construction-time binding, not by prompt inspection**.

#### Derivation: why per-instance responders instead of tag-parsing the prompt

A naive offline mock would receive the `LlmRequest`, parse its prompt text to figure
out *which* agent is asking (a "verdict" prompt vs a "judge" prompt), and branch
accordingly. That approach (call it *tag-parsing*) is brittle for three reasons:

1. **Prompt drift.** If anyone edits an agent's `instruction`, the tag-parser silently
   mis-routes. The mock is coupled to prompt wording it shouldn't care about.
2. **Ambiguity.** The three judges share almost identical instructions
   (`"Judge how well the verdict is grounded..."` vs `"Judge how well the verdict fits
   retrieved policy..."`); distinguishing them by substring is fragile.
3. **No type safety.** A tag-parser is one big `if/elif` with no compiler help.

FraudLens instead binds *the responder for an agent at the moment the agent is built*.
The proof that prompt content is irrelevant is visible in every responder signature:
they take `_req: LlmRequest` and **ignore it** (the leading underscore is the
convention). The dispatch decision has already been made — `verdict_agent` got
`verdict_responder`, `reasoncode_judge` got `judge_responder("reason_code")`, and so on,
in `agents.py`. The model never has to ask "who am I?"

The cleanest illustration is `judge_responder`, a *factory* that closes over a `kind`
and returns one of three bound responders:

```python
def judge_responder(kind: str) -> Responder:
    def r(_req: LlmRequest) -> str:
        ...
        if kind == "reason_code":
            s = domain.score_reason_code(w.retrieved_clauses, rc)
        elif kind == "groundedness":
            s = domain.score_groundedness(w.retrieved_clauses, v)
        else:
            s = domain.score_policy_fit(w.retrieved_clauses, v)
        ...
    return r
```

One factory, three closures: `judge_responder("groundedness")`,
`judge_responder("policy_fit")`, `judge_responder("reason_code")`. The agent wiring
decides identity; the responder just computes. This is the per-instance-responder
pattern, and it makes the offline brain robust to prompt changes and fully type-checked
against the pydantic schemas.

#### How responders produce *schema-valid* JSON

Each responder returns a JSON string whose shape exactly matches the agent's
`output_schema` (a pydantic model from `domain.py`). For example `verdict_responder`
emits `{"verdict","score","confidence","contributing","summary"}` matching
`domain.Verdict`; `reasoncode_responder` emits `{"en","hi","cited_clauses"}` matching
`domain.ReasonCode`; the judges emit `{"score","rationale"}` matching
`domain.JudgeScore`. ADK then parses that JSON into the schema and writes it to the
agent's `output_key` in session state, exactly as it would for a real model. Because
the JSON is computed (not generated), it is always valid — there is no
parse-failure path offline.

---

### 7.3 The offline data channel: the `Working` record and `_CURRENT`

A responder ignores the prompt, so where do its *inputs* come from? This is why
`context.py` is part of this layer. Online and offline use two different channels to
deliver the same data to the brain:

| Mode | How the brain gets inputs |
|---|---|
| Online (Gemini) | ADK **session-state instruction interpolation** — `instruction` strings contain placeholders like `{verdict}`, `{reason_code}`, `{clauses_json}` that ADK fills from session state and bakes into the prompt the model reads. |
| Offline (Deterministic) | The **`Working` record**, a per-investigation dataclass held in a `ContextVar`, read by `current()`. |

The `Working` dataclass carries every input a responder might need:

```python
@dataclass
class Working:
    txn: Txn
    signals: list[dict] = ...
    retrieved_clauses: list[str] = ...
    similar_cases: list[dict] = ...
    verdict: dict | None = None
    reason_code: dict | None = None
    evals: dict[str, float] | None = None
    # self-improvement
    failing: list[dict] = ...
    diagnosis: dict | None = None
    proposal: dict | None = None
    rails: list[dict] = ...
```

The deterministic signal stage populates `signals`, `retrieved_clauses`, and
`similar_cases`; `verdict_responder` then reads them via `current()` and *writes back*
`w.verdict`; `reasoncode_responder` reads `w.verdict` and writes `w.reason_code`; the
judges read both. The record is the offline analogue of session state.

#### Derivation: why a `ContextVar`, and what guards concurrency

`_CURRENT` is a `contextvars.ContextVar`, not a module global. The reason is isolation:
two concurrent investigations must not see each other's `Working`. A `ContextVar`
keeps the value bound to the current execution context. The docstring is explicit that
this holds "when they don't fan out across tasks"; for the one place that *does* fan
out — the parallel judge panel — the server additionally serializes investigations
with an async lock so that a single `CURRENT` is unambiguous during the parallel signal
stage. `current()` raises `RuntimeError("no active FraudLens investigation context")`
if called with no `Working` set, turning a missing-context bug into a loud failure
rather than silent wrong output.

The `signal_weight(*classes)` helper on `Working` is what `verdict_responder` uses to
turn the signal list into the risk/warn aggregates that drive the verdict decision
tree — keeping the offline brain's logic data-driven off the same signals the online
model would read.

---

### 7.4 The online brain: `ResilientLlm` and unbreakable demos

`ResilientLlm` wraps a real `Gemini` model but guarantees the system never throws an
LLM error to the user. Its contract: drive Gemini; on **any** exception, fall through
to the bound deterministic responder.

```python
class ResilientLlm(BaseLlm):
    responder: Any = None
    gemini: Any = None

    async def generate_content_async(self, llm_request, stream=False):
        if self.gemini is not None:
            try:
                async for resp in self.gemini.generate_content_async(llm_request, stream=stream):
                    yield resp
                return
            except Exception as e:
                if not _FELLBACK[0]:
                    print(f"[fraudlens] Gemini unavailable ({type(e).__name__}); using deterministic fallback")
                    _FELLBACK[0] = True
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=self.responder(llm_request))]))
```

#### Derivation: why catch *every* exception (and why that is correct here)

Blanket `except Exception` is normally a code smell. Here it is the right call because
the failure modes of a hosted LLM are diverse and all equally fatal to a live demo:

| Failure | Typical exception | Why blanket-catch is right |
|---|---|---|
| Quota exhausted | HTTP 429 | A demo that dies mid-pitch on a rate limit is unacceptable. |
| Wrong/retired model id | HTTP 404 | E.g. `gemini-2.0-flash` 404s on some Vertex projects (see §7.6). A bad model id is just another error the fallback absorbs. |
| Auth failure | 401/403, ADC errors | Missing/expired key shouldn't crash the agent. |
| Network / transient | timeouts, 503 | Should degrade, not abort. |
| API schema change | parse/validation errors | Library drift shouldn't take down investigations. |

Every one of these resolves to the same recovery: produce the deterministic answer for
this agent. Because the deterministic answer is schema-valid and grounded in the same
`Working` record, the investigation completes correctly — the user sees a slightly less
fluent reason code, not an error page. *That* is what makes the demo unbreakable.

#### Derivation: `_FELLBACK` is a log-dedup flag, NOT a mode latch (self-healing)

This is the subtle and load-bearing point. `_FELLBACK = [False]` is a module-level
one-element list. Read the control flow carefully: the `try: gemini.generate...` block
runs on **every single call**. `_FELLBACK[0]` only gates the `print` — it exists so the
"Gemini unavailable" warning is logged *once* instead of spamming the console on every
agent invocation.

It does **not** put the system into a sticky offline state. Therefore:

- Fallback is **per call**. If Gemini fails on the verdict agent but recovers by the
  reason-code agent, the reason-code agent uses Gemini.
- The system **self-heals**: when a transient 503 or a reset quota window clears,
  subsequent calls automatically resume using Gemini with no restart and no flag reset.

Writing this as a latch ("once it falls back it stays deterministic") would be a factual
error and would also be a worse design — a single transient blip would degrade the
whole session. The per-call retry is deliberate.

#### Two independent fallback layers

There are two distinct points where the system can route to the deterministic responder,
and a correct mental model needs both:

1. **Construction-time fallback** (`model_for`): if importing or constructing
   `Gemini(model=GEMINI_MODEL)` throws, `gemini` is set to `None`. `ResilientLlm` then
   skips the `try` block entirely (`if self.gemini is not None`) and yields the
   responder on every call. This covers "the SDK isn't installed" or "the model class
   won't initialize."
2. **Call-time fallback** (`ResilientLlm`): if `gemini` exists but
   `generate_content_async` raises, the `except` catches it and execution falls through
   to the responder for that call. This covers runtime failures (429/404/auth/network).

Both layers converge on the same line: `yield LlmResponse(... self.responder(llm_request) ...)`.

---

### 7.5 Mode and auth selection: `_online` and `_normalize_auth`

```python
GEMINI_MODEL = os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash")

def _online() -> bool:
    if os.getenv("FRAUDLENS_OFFLINE", "").lower() in ("1", "true", "yes"):
        return False
    if os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY"):
        return True
    if os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("1","true","yes") and os.getenv("GOOGLE_CLOUD_PROJECT"):
        return True
    return False
```

`_online()` is evaluated in a deliberate order:

1. **`FRAUDLENS_OFFLINE` kill switch (first).** If set truthy, `_online()` returns
   `False` *even when valid keys are present*. This is how CI and the reproducible demo
   pin themselves to the deterministic brain regardless of the developer's environment.
   It must be first so it can override everything.
2. **Developer API keys.** Either `GEMINI_API_KEY` or `GOOGLE_API_KEY` present ⇒ online.
3. **Vertex AI via ADC.** `GOOGLE_GENAI_USE_VERTEXAI` truthy **and** `GOOGLE_CLOUD_PROJECT`
   set ⇒ online. Both are required: Vertex needs to know the project, and ADC supplies
   credentials out-of-band (no API key in env).
4. Otherwise offline.

#### `_env.load_env`: where keys come from

`load_env()` (in `_env.py`) loads `.env` from up to three locations, in order, with
`override=False` so that an explicitly-exported process env var always wins:

```python
candidates = [
    Path.cwd() / ".env",        # wherever you launched from
    here.parents[1] / ".env",   # agent/.env
    here.parents[2] / ".env",   # repo-root .env  ← project GEMINI_API_KEY lives here
]
```

Deduplicated by resolved path, skipping non-existent files. After loading it calls
`_normalize_auth()`.

#### `_normalize_auth`: Vertex early-return, then key-mapping

```python
def _normalize_auth() -> None:
    if os.getenv("GOOGLE_GENAI_USE_VERTEXAI", "").lower() in ("1", "true", "yes"):
        return
    if not os.getenv("GOOGLE_API_KEY") and not os.getenv("GEMINI_API_KEY"):
        for alt in ("GOOGLE_CLOUD_API_KEY", "GCP_API_KEY", "GENAI_API_KEY"):
            val = os.getenv(alt)
            if val:
                os.environ["GOOGLE_API_KEY"] = val
                break
```

The ordering is the entire point:

- **If Vertex is selected, return immediately and map nothing.** Injecting a
  Developer-API key (`GOOGLE_API_KEY`) when `GOOGLE_GENAI_USE_VERTEXAI=TRUE` would route
  `google-genai` to the *wrong backend* — it would try Developer-API auth instead of
  Vertex/ADC. The early return prevents that footgun. Vertex authenticates purely via
  ADC + `GOOGLE_CLOUD_PROJECT` + `GOOGLE_CLOUD_LOCATION`; no key belongs in env.
- **Only on the Developer-API branch** (Vertex not selected, and no canonical key yet)
  does it map common alternate names — `GOOGLE_CLOUD_API_KEY`, `GCP_API_KEY`,
  `GENAI_API_KEY` — onto `GOOGLE_API_KEY`, which is the name `google-genai` actually
  reads. This is pure ergonomics: users paste a key under whatever name they have and it
  just works.

This is why `_online()` only ever has to check `GEMINI_API_KEY`/`GOOGLE_API_KEY` for the
Developer path — `_normalize_auth` has already canonicalized the key name by the time
`_online()` runs.

#### Auth resolution: the three terminal states

```mermaid
flowchart TD
    A[Process starts] --> B[load_env reads dotenv files override false]
    B --> C[normalize_auth]
    C --> D{Vertex flag set}
    D -- yes --> E[Return early map no key]
    D -- no --> F{Canonical key present}
    F -- yes --> G[Keep existing key]
    F -- no --> H[Map alt names onto GOOGLE API KEY]
    E --> I{Online check}
    G --> I
    H --> I
    I --> J{FRAUDLENS OFFLINE truthy}
    J -- yes --> OFF[Offline DeterministicLlm]
    J -- no --> K{Developer key present}
    K -- yes --> DEV[Online Gemini Developer API]
    K -- no --> L{Vertex flag and project set}
    L -- yes --> VTX[Online Gemini Vertex AI via ADC]
    L -- no --> OFF
    DEV --> M[model_for builds ResilientLlm]
    VTX --> M
    OFF --> N[model_for builds DeterministicLlm]
```

---

### 7.6 Model id and the `gemini-2.5-flash` default

`GEMINI_MODEL = os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash")`. The default is
deliberately `gemini-2.5-flash`, not `gemini-2.0-flash`, because **`gemini-2.0-flash`
404s on some Vertex projects**, whereas `gemini-2.5-flash` resolves reliably at Vertex
`location=global`. A `404` from a bad model id is, in the FraudLens design, *not a
special case* — it is just one more "ANY error" that `ResilientLlm` absorbs into the
deterministic fallback (layer 2 of §7.4). So the model-id choice and the resilient
fallback reinforce each other: pick the id most likely to work, and degrade gracefully
if it ever doesn't.

For Vertex the recommended config is:

| Var | Value |
|---|---|
| `GOOGLE_GENAI_USE_VERTEXAI` | `TRUE` |
| `GOOGLE_CLOUD_PROJECT` | your project id |
| `GOOGLE_CLOUD_LOCATION` | `global` |
| `FRAUDLENS_MODEL` | `gemini-2.5-flash` |

`mode()` reports the active brain as either
`"gemini:gemini-2.5-flash (+deterministic fallback)"` or `"offline-deterministic"`,
which the server surfaces so operators can see at a glance which path is live.

---

### 7.7 Behavioural differences: deterministic vs Gemini-judged evals (and why §9 holds in both)

The two brains differ in *fluency*, not in *structure* — and crucially not in the
seeded §9 weakness that drives the whole self-improvement story.

**Offline (deterministic evals).** The judge responders compute scores from pure
functions in `domain.py` that key off whether the customer-comms mandate clause was
retrieved:

```python
def score_reason_code(retrieved_clauses, rc):
    has_mandate = REASON_CODE_MANDATE_CLAUSE in retrieved_clauses   # "§9"
    cited       = REASON_CODE_MANDATE_CLAUSE in rc.cited_clauses
    base = 0.90 if has_mandate else 0.71
    if has_mandate and cited:
        base += 0.01
    nudge = min(0.02, len(rc.en) / 8000.0)
    return round(min(0.97, base + nudge), 2)
```

So with the baseline config (no §9 retrieved) the reason-code score is ~**0.71**
(below the 0.85 target); with the proposed config (§9 retrieved *and* cited) it climbs
to ~**0.93** (`0.90 + 0.01 + nudge`). `score_groundedness` (0.83→0.93) and
`score_policy_fit` (0.80→0.91) move the same direction. The deltas are *recomputed by
re-running*, never hardcoded.

**Online (Gemini-judged evals).** Here the judge agents send a real prompt to Gemini.
The judge instructions in `agents.py` carry the `_JUDGE_RULE` plus interpolated state
(`{verdict}`, `{reason_code}`, `{clauses_json}`), and those instructions *explicitly
demand the §9 customer-comms citation*. So when §9 is missing from the retrieved
clauses, the reason code is generic and the Gemini judge marks it down for exactly the
reason the deterministic scorer does.

The invariant that makes the architecture sound:

> Whether the judge is a pure function (offline) or Gemini (online), a reason code that
> omits §9 scores **below 0.85** and one that cites §9 scores **above 0.85**. The
> self-improvement loop's diagnosis → bounded edit (add §9) → re-measured delta →
> approval cycle therefore behaves identically across a brain swap.

This is why the demo on a laptop with no key *proves something about production*: the
mechanism under test (retrieval-filter omitting §9 → low reason-code eval) is realized
faithfully in both brains. The only thing the user perceives differently is prose
quality — Gemini writes the bilingual reason code more naturally than the canned
`reasoncode_responder` string, but both cite §9 (or both fail to) depending on the
config, and both are scored on the same threshold.

---

### 7.8 `ResilientLlm` fallback flow

```mermaid
flowchart TD
    A[Agent calls generate content async] --> B{gemini is not None}
    B -- no, construction time fallback --> R[Yield deterministic responder output]
    B -- yes --> C[Try drive Gemini stream]
    C --> D{Exception raised}
    D -- no --> E[Yield Gemini responses and return]
    D -- yes --> F{FELLBACK already logged}
    F -- no --> G[Print warning once set flag]
    F -- yes --> H[Stay silent]
    G --> R
    H --> R
    R --> Z[Schema valid response from Working record]
    E --> Z
    Z --> N[Next agent call retries Gemini self healing]
```

The `Next agent call retries Gemini` node encodes the self-healing property: because
`_FELLBACK` is log-dedup state and not a latch, the very next call re-enters the
`Try drive Gemini` path. There is no sticky offline mode at runtime.

---

### 7.9 Re-implementation checklist for this layer

1. Define `Responder = Callable[[LlmRequest], str]` and one responder per reasoning
   agent that reads inputs from a `Working` record (via a `ContextVar`) and returns
   JSON matching that agent's pydantic `output_schema`. Bind responders to agents at
   construction; never parse the prompt. Use a factory (`judge_responder(kind)`) where
   several agents share logic.
2. Implement `DeterministicLlm(BaseLlm)`: call the responder, wrap as an `LlmResponse`.
3. Implement `ResilientLlm(BaseLlm)`: hold an optional `gemini` and a `responder`; on
   `gemini is None` or any exception, yield the responder's output. Use a module-level
   one-shot flag *only* to dedup the warning log — do not use it to latch mode.
4. Implement `model_for(responder)`: online → try to build `Gemini(model=GEMINI_MODEL)`
   (None on failure) and wrap in `ResilientLlm`; offline → `DeterministicLlm`.
5. Implement `_online()` ordered: kill switch first, then Developer keys, then
   Vertex flag + project.
6. Implement `load_env()` (cwd, agent, repo-root `.env`; `override=False`) and
   `_normalize_auth()` (Vertex → early return; else map alt key names onto
   `GOOGLE_API_KEY`).
7. Default `FRAUDLENS_MODEL=gemini-2.5-flash`; document Vertex `location=global`.
8. Keep the deterministic eval scorers (`score_reason_code`/`_groundedness`/`_policy_fit`)
   keyed on §9 presence so the seeded weakness is real in offline mode, and put the §9
   requirement into the online judge instructions so it is real online too.


---

## 8. Frontend Cockpit Architecture (Next.js App Router)

The cockpit is the human-facing half of FraudLens: a dark, bank-grade control room where analysts triage transactions, watch traces stream in, drive the self-improvement loop, and export regulator-ready audit packages. It is a **Next.js 16 App Router** application written in TypeScript, built and run with **bun**, living at the repository root. It is deployable entirely standalone on its own deterministic mock engine, and it transparently upgrades to live data when the ADK agent backend (Section 5–7) is reachable.

This section derives the cockpit from first principles: the App Router shape, the provider/shell composition, the **live data engine** (deterministic seed → client-only interval → tweened numbers), the **hydration-safety contract** that makes server and client first paint byte-identical, the design-system token layer, the **agent-source seam** (env-gated, mock-by-default, three independent live writers), and the modal/toast systems.

### 8.1 App Router structure, fonts, and standalone output

The `app/` directory is a flat App Router tree. Each route is a thin server-component page that sets per-route `metadata` and renders a single client screen component from `screens/`.

```
app/
  layout.tsx          root layout: <html>/<body>, fonts, AppShell wrapper
  globals.css         design-system tokens + primitive classes
  page.tsx            /            -> <CommandCenter/>     (Command Center)
  investigation/      /investigation -> <Investigation/>   (review queue + TracePanel)
  phoenix/            /phoenix     -> <Phoenix/>            (trace explorer)
  lab/                /lab         -> <Lab/>                (Self-Improvement, hero)
  governance/         /governance  -> <Governance/>        (model card, fairness, audit)
  policy/             /policy      -> <Versioning/>         (policy & version history)
```

A page module is deliberately tiny. The whole of `app/page.tsx` is:

```tsx
import { CommandCenter } from "@/screens/CommandCenter";
export const metadata = { title: "Command Center — FraudLens" };
export default function Page() {
  return <CommandCenter />;
}
```

**Derivation — why server-page wrappers around client screens.** App Router defaults every file to a React Server Component. Server pages give us per-route static `metadata` (titles, description) for free, and they keep the route segment itself zero-JS. But the cockpit screens are intensely interactive (live tickers, modals, animated numbers), so the screens themselves are `"use client"`. The wrapper pattern — server page importing a client screen — is the idiomatic seam: metadata stays on the server, interactivity stays in the leaf. We did **not** make the pages themselves client components, because that would forfeit per-route `metadata` exports (those are only honored in server modules) and would pull the route boundary into the client bundle for no benefit.

**Fonts (`next/font`).** `app/layout.tsx` imports three Google fonts through `next/font/google` and exposes each as a CSS variable:

```tsx
const plexSans = IBM_Plex_Sans({ variable: "--font-plex-sans", subsets: ["latin"], weight: ["400","500","600","700"], display: "swap" });
const plexMono = IBM_Plex_Mono({ variable: "--font-plex-mono", subsets: ["latin"], weight: ["400","500","600"], display: "swap" });
const plexDeva = IBM_Plex_Sans_Devanagari({ variable: "--font-plex-deva", subsets: ["devanagari","latin"], weight: ["400","500","600"], display: "swap" });
```

The three variables are attached to `<html className={...}>` and consumed in `globals.css` as `--sans`, `--mono`, `--deva` font stacks.

**Derivation — why `next/font` and why Devanagari.** `next/font` self-hosts the font files at build time, inlines `@font-face`, and computes a size-adjusted fallback to suppress layout shift (CLS). The alternative — a runtime `<link>` to Google's CDN — adds a render-blocking third-party round-trip and breaks the hermetic Cloud Run build, so it was rejected. `display: "swap"` shows the fallback immediately rather than blocking paint. The **Devanagari** face is not decorative: customer reason codes are dispatched bilingually (EN + HI), so any surface that renders the Hindi reason string needs a real Devanagari face; without it the browser falls back to tofu/notdef boxes for Hindi text.

**Standalone output (`next.config.ts`).**

```ts
const nextConfig: NextConfig = { output: "standalone", reactStrictMode: true };
```

**Derivation — why `output: "standalone"`.** Cloud Run wants a single, self-contained server it can `node server.js` without an `npm install` at boot. `standalone` emits `.next/standalone/server.js` with only the traced runtime dependencies, producing a minimal container image and a fast cold start. `reactStrictMode: true` double-invokes effects in development to surface unsafe side effects early — which is exactly the discipline the live engine needs (its intervals/`EventSource` must be idempotent and properly torn down). No remote-image config is needed because the cockpit ships zero `<Image>` remote sources; the build stays hermetic.

### 8.2 Provider and shell composition

`app/layout.tsx` renders `<AppShell>` around `{children}`. `AppShell` (`components/AppShell.tsx`) is the single mount point for the two client-state providers and the persistent chrome (nav rail, status strip, modal host, toast host). The full shell is:

```tsx
export function AppShell({ children }) {
  return (
    <LiveProvider>
      <AppProvider>
        <div style={{ display: "flex", height: "100%", overflow: "hidden" }}>
          <NavRail />
          <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
            <TopStrip />
            <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>{children}</div>
          </div>
          <ModalHost />
          <ToastHost />
        </div>
      </AppProvider>
    </LiveProvider>
  );
}
```

```mermaid
flowchart TD
  L[RootLayout html body fonts] --> AS[AppShell client]
  AS --> LP[LiveProvider live data context]
  LP --> AP[AppProvider modal selection toasts]
  AP --> ROW[Flex row layout]
  ROW --> NR[NavRail route driven nav]
  ROW --> COL[Vertical column]
  ROW --> MH[ModalHost]
  ROW --> TH[ToastHost]
  COL --> TS[TopStrip status strip and clock]
  COL --> CH[children route screen]
  CH --> CC[CommandCenter]
  CH --> INV[Investigation]
  CH --> PHX[Phoenix]
  CH --> LAB[Lab]
  CH --> GOV[Governance]
  CH --> POL[Versioning]
```

**Derivation — provider ordering and placement.** Two providers wrap everything:

- `LiveProvider` (`lib/live.tsx`) holds the ticking `LiveState` — KPIs, eval scores, the trace stream, MCP call log. It is outermost because the persistent chrome consumes it: `TopStrip` reads `live.spans`/`live.liveTxn`, and every screen reads live numbers.
- `AppProvider` (`lib/app-context.tsx`) holds **UI** state: the active modal payload, the selected transaction, and the toast queue. It is inner because it depends on nothing from the live engine, while the modal/toast hosts it powers are siblings of the screens.

Mounting both **once** at the shell — above the route children — means navigation between routes (real Next router pushes via `Link`/`router.push`) does not unmount the providers. The live engine keeps ticking and the selected-txn/modal state survives route changes. This is the deliberate replacement for the original prototype's single `App` component that held `modal`/`selTxn` and a `go(route, txn)` helper: routing became real (URL-addressable, back/forward, deep-linkable) while selection and modal state stayed shared via context.

`ModalHost` and `ToastHost` are rendered as **siblings of the layout row**, not nested inside the scrolling content area. This guarantees they overlay the entire viewport (the modal backdrop and the bottom-right toast stack) regardless of which screen scrolls underneath, and they cannot be clipped by the `overflow: hidden` content frame.

**NavRail and TopStrip** are the persistent chrome. `NavRail` is route-driven: it uses `usePathname()` to compute the active item and renders Next `<Link>` elements grouped into Operate / Observe / Improve / Assure. The Self-Improvement (`/lab`) item is marked `hero: true` and carries a pulsing dot — a deliberate visual nudge toward the system's USP. `TopStrip` renders the system status pills, a live transaction counter, the active `policy v2.4.1` badge, and a mount-gated clock (derived in §8.4).

### 8.3 The live data engine

`lib/live.tsx` is a single ticking store implemented as a React context. Its job: make every subscribed surface feel alive without any backend, while being structured so a real Phoenix/ADK feed can take over specific fields.

**Three pieces, in order:**

1. **Deterministic seed (`initialState`).** Built once at module load from the static, deterministic exports of `lib/data.ts` (`KPI`, `EVALS`, `EVAL_SERIES`, `VERDICTS`, `LIVE_SEED_*`). Arrays are spread-copied so the live engine never mutates the seed. Crucially, this object is computed with **no** `Math.random`, `Date.now`, `new Date`, or `performance.now` — verified: `lib/data.ts` contains no such calls at module scope. The seed is therefore identical on server and client.

2. **Client-only interval.** `LiveProvider` starts `setInterval(() => setState(s => nextState(s)), 2200)` inside a `useEffect`. Effects never run during SSR, so the drift begins only after hydration. Each tick runs `nextState`, which synthesizes one new trace (`genTrace`), prepends it to the stream (capped at 11), drifts the KPIs within bounded ranges, and occasionally appends an MCP call-log entry (every other tick).

3. **Tweened display (`AnimatedNumber`).** Raw `LiveState` numbers jump on each 2200 ms tick. `AnimatedNumber` smooths the jump: on every `value` change it runs a `requestAnimationFrame` loop for `dur = 700` ms with an ease-in-out cubic curve, interpolating from the previous value to the new one. It defaults to `toLocaleString("en-IN")` formatting (Indian digit grouping) and accepts a custom `format` (used for `inrShort` currency and `%` displays). Command Center wires it onto all four KPI cards and the three eval scores; TopStrip wires it onto the running span counter.

```tsx
// the drift loop — client-only, after hydration
useEffect(() => {
  const id = setInterval(() => setState((s) => nextState(s)), 2200);
  return () => clearInterval(id);
}, []);
```

**Bounded drift, not free random walk.** `nextState` clamps every metric. Examples from the code: groundedness drifts within 89–93, policy-fit 84–88, reason-code **76–80**, `spansPerMin` 360–470, `underInv` between ₹40M and ₹56M, `autoCleared` 90.6–92.2. Verdict counts only ever climb (allow `+2..7`, etc.) so the distribution monotonically accumulates like a real 24h counter.

**Derivation — why a single context store instead of per-component timers.** A control room must feel coherent: the ticker, the KPI sparklines, the verdict bar, and the eval meters should all advance on the *same heartbeat*. One store ticking at 2200 ms and fanning out via context guarantees that coherence and a single teardown path. Per-component `setInterval`s would drift out of phase, multiply timers, and complicate hydration. The store is plain `useState` + `useContext` (no Redux/Zustand) because the state is small, single-writer-per-source, and never needs time-travel or middleware.

**Derivation — why the reason-code band is 76–80.** This is not arbitrary mock noise. The system's seeded weakness is that the baseline retrieval filter omits policy clause §9, so reason codes read generic and the LLM-as-judge scores reason-code around 0.72–0.80 — **below the 0.85 / 85 target**. The mock engine reproduces that exact pathology: reason-code hovers in 76–80 while groundedness and policy-fit sit comfortably above target. That is why Command Center's Eval-health card shows a hard-coded "1 below target" badge — the UI is faithfully surfacing the §9 gap that the Lab then fixes. Cross-section coherence: the 76–80 band, the `failing: rc < 0.85` per-trace flag, and the Lab's baseline→proposed delta are all the same story told at three altitudes.

### 8.4 Hydration safety — the central derivation

App Router renders the first HTML on the server (or at build) and then **hydrates** it on the client. React requires that the client's first render produce markup byte-identical to the server's; any divergence is a hydration mismatch that blanks or corrupts the UI. A live, animated cockpit is exactly the kind of app that naively breaks this. FraudLens enforces the invariant **SSR markup === client first-paint markup** through four discipline rules:

1. **No nondeterminism at module load.** Neither `lib/data.ts` (the seed source) nor `initialState` calls `Math.random`, `Date.now`, `new Date`, or `performance.now`. The seed is a pure constant, so server and client begin from the identical state object. *Verified by grep: `lib/data.ts` has no such calls at module scope.* All the nondeterministic machinery — the module-level `_seq` counter, `Math.random` in `genTrace`/`mapAgentTrace`/`genMcp`, and `new Date()` for MCP timestamps — lives in functions that are **only ever invoked from inside the interval tick or async callbacks**, i.e. strictly after mount. They never execute during render.

2. **Mutation starts in `useEffect`.** The `setInterval` is created in an effect. Effects do not run on the server and do not run during the client's first render — they run after commit. So the first client paint uses `initialState`, matching SSR exactly; drift begins one tick (2200 ms) later.

3. **Stable SVG ids via `useId`.** Sparklines (`Spark` in `ui.tsx`) need a unique gradient id per instance. Generating it with `Math.random` would yield different ids on server vs client and mismatch. Instead `Spark` derives a deterministic id: `const id = "sp" + useId().replace(/:/g, "")`. `useId` returns the same value on both sides for the same component position, so the gradient `<defs>` markup is identical.

4. **Mount-gated wall clock.** A live ticking clock is inherently nondeterministic (the server's time ≠ the client's render time). `TopStrip` therefore initializes the clock state to `null` and renders a stable placeholder until mounted:

   ```tsx
   const [clock, setClock] = useState<Date | null>(null);
   useEffect(() => { setClock(new Date()); const i = setInterval(() => setClock(new Date()), 1000); return () => clearInterval(i); }, []);
   // render: {clock ? clock.toLocaleTimeString("en-IN", { hour12: false }) : "--:--:--"} IST
   ```

   SSR and first client paint both emit `--:--:--`; the real time fills in on the post-mount tick.

**Derivation — why latch flags are module-level `let`, not React state.** The two override flags `agentStreamActive` and `agentDataActive` are declared at module scope as mutable `let`s, not in component state. They are write-once latches set inside the SSE and poll callbacks and **read inside `nextState`**. `nextState` is a reducer invoked via `setState(s => nextState(s))`; if it depended on React state for the flags it would need that state in a closure or a subscription, re-running the effect and risking stale captures. A module-level `let` is readable from the reducer with zero subscription and survives re-renders. The trade-off — module-level mutable state is shared across all `LiveProvider` instances — is acceptable because the cockpit mounts exactly one provider for the app's lifetime.

### 8.5 The design system (CSS tokens)

`app/globals.css` defines the entire visual language as CSS custom properties on `:root`, then a small set of primitive classes (`.card`, `.card-h`, `.badge`, `.btn`, `.dot`, `.meter`, `.num`, `.mono`, `.eyebrow`, …). Components reference tokens via `var(--...)` inline styles or these classes; there is no Tailwind or CSS-in-JS runtime.

| Token group | Examples | Meaning |
|---|---|---|
| Surfaces | `--bg-0` `#0a0d13` … `--bg-4` `#222a3c` | Layered dark backdrops: app → page → card → raised → active |
| Lines | `--line` `--line-2` `--line-soft` | Hairline → strong → barely-there borders |
| Text | `--tx-hi` `--tx-mid` `--tx-lo` `--tx-dim` | High-contrast → dim text ramp |
| Accent | `--ac` `#4f8cf5` (+ soft/line/hi) | Calm system blue: trace, policy, primary |
| Phoenix | `--px` `#8b7cf0` (+ soft/line) | Indigo-violet: self-improvement surfaces |
| Status (meaning only) | `--risk` `--warn` `--ok` (+ soft/line) | block/fail · step-up/hold · allow/improved |
| Radii / shadow | `--r-sm` `--r` `--r-lg`, `--sh-1` `--sh-2` `--sh-pop` | Corner + elevation scale |
| Type | `--sans` `--mono` `--deva` | Wired to the `next/font` variables with web-safe fallbacks |
| Layout | `--nav-w` `232px`, `--rail-h` `52px` | Nav width and top-strip height |

**Derivation — tokens over a utility framework.** The palette encodes *semantics*, not just color: status colors are used **only for meaning** (red = confirmed risk/failed eval, amber = needs review/step-up, green = approved/compliant/allow), and Phoenix violet is reserved for self-improvement. A token layer makes that contract enforceable and themeable from one place, and it keeps SSR output deterministic (static CSS, no runtime style injection that could differ between server and client). Tailwind would scatter the same semantics across class strings; a CSS-in-JS runtime would add hydration surface and bundle weight. The token approach is also why the `next/font` variables thread cleanly into `--sans`/`--mono`/`--deva` — fonts and colors share one source of truth.

### 8.6 The agent-source seam — env-gated, mock-by-default

The cockpit runs fully on its synthetic engine by default. When the ADK backend URL is configured, three **independent** live writers progressively override slices of `LiveState`, plus a fourth per-transaction fetch that bypasses the store entirely. `lib/agent.ts` is the typed client; `lib/live.tsx` wires the seam.

**Enablement gate.** `agent.ts` reads `NEXT_PUBLIC_AGENT_URL` (trailing slash stripped) once at module load. `agentEnabled()` returns `AGENT_URL.length > 0`. If unset, every agent call short-circuits to `null`/`[]`/no-op and the cockpit stays purely synthetic. Every fetch is wrapped in `try/catch` and returns a safe default, so a flaky or down backend degrades to mock rather than crashing the UI.

**Writer 1 — SSE trace stream (`agentStreamActive`).** `openTraceStream` opens an `EventSource` to `AGENT_URL + "/api/stream"` and listens for `trace` events. It forwards only frames whose `type === "trace"` and that carry an `id` (skipping hello/error frames). On the first real frame it latches `agentStreamActive = true`; thereafter `nextState` **freezes** the synthetic `stream` array (real investigations fill it) while continuing to drift everything else. Each forwarded trace is normalized by `mapAgentTrace` into a `LiveTrace` and prepended (cap 11). Note that the SSE callback also writes `LiveState` **directly**, outside `nextState`: per forwarded trace it does `spans += 11`, `tracesToday += 1`, and sets `lastVerdict`. So `spans`/`tracesToday` are not literally frozen under SSE — they drift upward per trace between polls; the aggregate poll (Writer 2) is the authoritative reset.

**Writer 2 — aggregate poll (`agentDataActive`).** A second effect polls `getHealth()` and `getTraces(80)` every 3000 ms. On the first successful response it latches `agentDataActive = true` and overwrites the **eval scores, eval series, verdict mix, span total, and traces-today** with real numbers. From then on `nextState` defers those fields to the backend.

**Writer 3 — the interval/`nextState` synthetic engine.** Always running, owning every field the other two writers do not claim.

**Writer 4 (separate seam) — per-txn detail.** `getInvestigationDetail(txnId)` GETs `/api/investigation/{txn}` and returns the rich cockpit-shaped detail for one transaction. This is called from the Investigation screen, returns directly to that screen, and **never touches `LiveState`** — it is a point fetch, not a live writer, and is documented apart from the two global overrides.

```mermaid
flowchart LR
  SEED[Deterministic seed initialState] --> STATE[LiveState in context]
  TICK[Client interval 2200 ms] --> NS[nextState reducer]
  NS --> STATE
  SSE[SSE trace feed] --> F1[set agentStreamActive]
  F1 --> NS
  POLL[Aggregate poll 3000 ms] --> F2[set agentDataActive]
  F2 --> NS
  STATE --> SUB[Subscribed surfaces]
  SUB --> CCN[Command Center KPIs evals verdicts]
  SUB --> TSN[TopStrip spans clock]
  DETAIL[Per txn detail fetch] --> SCR[Investigation screen only]
```

**The partial-override truth table.** Live data is a *partial* takeover, never a clean handover. The table below describes **`nextState`'s flag-gated handling** of each field; the SSE callback and the aggregate poll also write `LiveState` *directly* (outside `nextState`), as noted under their writers. The operational KPIs are synthetic forever.

| `LiveState` field | `agentStreamActive` set | `agentDataActive` set | Otherwise |
|---|---|---|---|
| `stream` | frozen in `nextState` — SSE callback fills it | (unaffected) | synthetic `genTrace` |
| `spans` | frozen in `nextState`; SSE callback adds +11/trace | reset by poll to `h.tracing.spans` | synthetic drift |
| `tracesToday` | frozen in `nextState`; SSE callback adds +1/trace | reset by poll to `h.investigations` | synthetic +1/tick |
| `evals` / `evalSeries` / `verdicts` | (unaffected) | overwritten by poll — computed from traces | synthetic drift |
| `liveTxn` `prevented` `underInv` `autoCleared` `kpiHist` `highRisk` `spansPerMin` `mcp` | always synthetic | always synthetic | synthetic |

Note the honest wart: under real data the poll resets `spans` to the backend count every 3 s (and the SSE callback nudges it up by 11 per trace in between), but `spansPerMin` keeps drifting synthetically — it has no backend source. Only ~6 fields ever defer to the agent; the executive operational KPIs (suspicious-txn rate, fraud value prevented, under-investigation, auto-cleared, high-risk clusters) remain mock in all modes.

**Derivation — why partial, env-gated, latch-based.** A demo must look alive with zero backend (mock default), yet a connected backend must make the *meaningful* numbers real without rebuilding every panel. Splitting the override into two flags lets the SSE feed and the aggregate poll arrive independently and degrade independently — if only `/api/stream` is up, the feed goes real while aggregates stay synthetic, and vice versa. The latches are write-once because once real data has been seen, reverting to fabricated stream rows or eval scores would be misleading; sticky truth is the safer default for a fraud cockpit. Keeping the operational KPIs synthetic is a conscious scope decision: the backend exposes verdicts, evals, and span counts, not tenant-wide fraud-value aggregates, so the cockpit owns those for narrative continuity.

#### 8.6.1 The 0–1 vs 0–100 eval-scale mapping

The single most error-prone seam is the eval scale. There are **three different eval-key shapes and two different numeric ranges** in play; the poll is the bridge.

| Location | Keys | Range |
|---|---|---|
| Backend `AgentRec.evals` | `groundedness` · `policy_fit` · `reason_code` | 0–1 float |
| Per-trace `LiveTrace.evals` | `g` · `p` · `rc` | 0–1 float |
| `AgentTrace.evals` (wire) | tolerates **both** shapes | 0–1 float |
| Aggregate `LiveState.evals` | `groundedness` · `policyfit` · `reasoncode` | 0–100 int |

- **Per-trace stays 0–1.** `mapAgentTrace` reads `e.g ?? e.groundedness`, `e.p ?? e.policy_fit`, `e.rc ?? e.reason_code` (defaulting to 0.9), keeping the trace's `{g,p,rc}` as 0–1 floats and setting `failing: rc < 0.85`.
- **Aggregate is 0–100.** The poll computes per-metric averages over the recent traces and scales: `Math.round(avg(k) * 100)`, then writes `{ groundedness, policyfit, reasoncode }` as integers and pushes them onto the 0–100 eval series.
- **Threshold correspondence.** The per-trace failing threshold `rc < 0.85` is the same line as the aggregate target `85`. The reason-code aggregate hovering in the 76–80 band is therefore precisely a stream of per-trace `rc` values frequently below 0.85 — the §9 weakness, surfaced once per-trace (the `failing` flag) and once in aggregate (the "1 below target" badge).

**Derivation — why two ranges coexist.** Per-trace evals mirror the backend's native 0–1 LLM-as-judge scores, so a trace row can be compared directly to the 0.85 cutoff with no conversion. The aggregate meters, by contrast, render as percentages with a percent-style meter bar, where integer 0–100 is the natural unit and `Math.round(... * 100)` is the single conversion point. Collapsing both to one range was rejected: forcing aggregates to 0–1 would make the meter widths and "tgt 85" labels awkward, and forcing per-trace to 0–100 would diverge from the backend wire format and complicate the `failing` comparison. One explicit `* 100` at the poll boundary is cheaper and clearer than scaling at every render site.

### 8.7 Modal and toast systems

`AppProvider` (`lib/app-context.tsx`) owns three UI concerns and exposes focused hooks:

- **Selection** — `selTxn` (default `"TXN-9F3A21"`) + `setSelTxn`, surfaced via `useSelection()`. The `useGo()` hook reimplements the prototype's `go(route, txn)`: it optionally pre-selects a txn then `router.push(path)`, so navigating into the Investigation screen can carry the chosen transaction.
- **Modal** — a single `modal: ModalPayload | null` with `openModal`/`closeModal` (`useModal()`). The payload is a **discriminated union on `kind`**: `decision` (approve/override/escalate/evidence/fp), `approval` (bounded-edit gate), `rollback`, `policy`, `export`, `moreeval`, `modelcard`, `trace_raw`, `difffull`.
- **Toasts** — a `toasts: Toast[]` queue with `pushToast(msg, tone)` (`useToast()`) and `useToasts()` for the host. Each toast gets a monotonic id from a `useRef` counter and auto-dismisses after **3400 ms** via `setTimeout`. Tones: `ok` `ac` `px` `risk` `warn`.

**`ModalHost`** is a pure dispatcher: it reads the current `modal` from context and, switching on `kind`, renders the matching `<Modal>` with title/sub/footer and body. Examples grounded in the code: the `approval` modal renders the proposal diagnosis, a 3-up baseline→proposed metric grid (`(base*100)→(prop*100)`), the safety-rail checklist, and an "Approve & activate version" action; the `export` modal lists the RBI FMR-1 audit-package contents and fires a confirmation toast on generate; `trace_raw` renders the OpenInference spans. Confirm actions run through `done(fn)` which invokes the payload's `onConfirm` then closes the modal.

**`ToastHost`** renders nothing when the queue is empty, else a fixed bottom-right stack of `fade-in` cards bordered by the tone token (`var(--{tone}-line)`), with `pointerEvents: none` so toasts never intercept clicks.

```mermaid
flowchart TD
  COMP[Any client component] -->|openModal payload| AP[AppProvider modal state]
  COMP -->|pushToast msg tone| AP2[AppProvider toast queue]
  AP --> MH[ModalHost dispatch on kind]
  MH --> DEC[decision]
  MH --> APR[approval bounded edit gate]
  MH --> RB[rollback]
  MH --> POLM[policy cite]
  MH --> EXP[export audit package]
  MH --> RAW[trace raw spans]
  AP2 --> TH[ToastHost fixed stack]
  TH -->|auto dismiss 3400 ms| AP2
```

**Derivation — one modal slot and a union payload.** A control room shows at most one modal at a time; modeling `modal` as a single nullable union (rather than a boolean-per-modal-type) makes "only one open" structurally impossible to violate, gives each kind its own typed payload (the `approval` kind carries an optional `Proposal`, `policy` carries a `PolicyCite`, `decision` carries action/label/txn), and lets `ModalHost` be an exhaustive switch the type-checker can verify. Toasts are the opposite case — multiple transient confirmations can coexist — so they are an append-only queue with self-expiring entries, decoupled from the modal so an action can both open a modal *and* later confirm with a toast. Both hosts live at the shell, above the route children, so they overlay any screen and survive navigation.

### 8.8 Summary of derived invariants

- **SSR === CSR first paint**, enforced by a static deterministic seed, effect-gated mutation, `useId` for SVG ids, and a mount-gated clock. *(Verified: no `Math.random`/`Date.now`/`new Date` at module scope in `lib/data.ts`.)*
- **One heartbeat** (2200 ms interval) drives all live surfaces through a single context store; numbers are tweened to displays over 700 ms.
- **Mock by default, live by env.** `NEXT_PUBLIC_AGENT_URL` gates everything; an absent or failing backend degrades silently to synthetic.
- **Partial, latched override.** In `nextState`, SSE freezes `stream` and the poll owns evals/verdicts/spans/traces; the SSE callback also writes `spans`/`tracesToday`/`lastVerdict` directly, with the poll as the authoritative reset; operational KPIs stay synthetic. The per-txn detail fetch is a separate, store-bypassing seam.
- **One scale-conversion point** (`* 100` in the poll) bridges per-trace 0–1 evals to aggregate 0–100 meters; the `0.85`/`85` reason-code line is the §9 weakness made visible.
- **Routing is real; chrome and state are persistent**, mounted once at `AppShell`.


---

## 9. API Contract & Integration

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
| GET | `/healthz` | Liveness + mode + tracing + store size + active policy version | — | `{ ok, mode, tracing:{phoenix,spans,endpoint}, investigations, policy_version, active_clauses[] }` |
| GET | `/api/queue` | The suspicious-transaction work queue (seed txns) | — | `[{ id, amount, channel, payer, payee, expected }]` |
| POST | `/api/investigate` | Run the multi-agent investigation on one txn | `{ txn_id: string }` | The full `investigate()` record (verdict, reason_code, evals, signals, similar_cases, retrieved_clauses, trace_id, config_version) |
| GET | `/api/investigation/{txn_id}` | Rich cockpit-shaped detail from a real agent run | path param `txn_id` | The detail object — see §9.5; or `{ error: "unknown txn" }` |
| GET | `/api/traces` | Recent investigations (the aggregate feed) | query `n` (default 30) | `[ AgentRec ]` from the in-process store |
| GET | `/api/stream` | SSE — live stream of real agent investigations | — | `text/event-stream`; frames `hello` / `trace` / `error` (see §9.4) |
| GET | `/api/policy` | Active policy config + version | — | `{ version, reason_code_clauses[], top_k, min_score, require_clause }` |
| POST | `/api/improve/propose` | Run the self-improvement loop up to the human approval gate | — | Proposal object — see §9.6 |
| POST | `/api/improve/approve` | Human-approve → apply bounded edit + version bump + re-run | — | `{ applied_version, rerun:[{txn,reason_code}], reason_code_after }` |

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


---

## 10. Deployment & Operations

FraudLens ships as **two independently-deployable services in one repository** that nonetheless form a single product: the **cockpit** (Next.js 16 frontend at the repo root) and the **agent** (a `google-adk` Python service under `agent/`, package `fraudlens_agent`). Both target **Google Cloud Run** and both are designed around the same operational invariant: *the system must be demonstrable, traced, and useful even with zero cloud credentials and no Phoenix instance running.* Every deployment decision below flows from that invariant.

This section is a build-from-scratch operations manual: the two Dockerfiles and *why* each is structured as it is, the `uv` workflow, the complete env/config matrix, the three-terminal local-dev topology, the `$PORT`/`HOSTNAME` contract Cloud Run imposes, scaffolding commands to recreate the repo, and the operational behaviors (graceful degradation, fallback, image sizing) that make the system robust.

---

### 10.1 Topology overview

There are exactly four runtime participants. Two we build and deploy (cockpit, agent); two are dependencies the agent talks to (Phoenix for traces, Gemini/Vertex for the LLM). The crucial design property is that **three of the four edges are optional** — the cockpit runs without the agent (mock data), the agent runs without Phoenix (in-process spans), and the agent runs without Gemini (deterministic offline model). Only the cockpit→browser edge is mandatory.

```mermaid
flowchart LR
  subgraph CloudRun [Google Cloud Run]
    Cockpit[Cockpit service Next.js standalone node server.js port 8080]
    Agent[Agent service uvicorn fraudlens_agent.server port 8080]
  end
  Browser[Analyst browser] -->|HTTPS| Cockpit
  Cockpit -->|NEXT_PUBLIC_AGENT_URL REST plus SSE| Agent
  Agent -->|OTLP HTTP v1 traces| Phoenix[Arize Phoenix project fraudlens-prod]
  Agent -->|google-genai Developer API or Vertex ADC| Gemini[Gemini 2.5 flash]
  Analyst2[Analyst browser] -->|view traces| Phoenix
```

**Derivation — why two services, not one.** A combined image would couple a Node runtime and a Python runtime in one container, forcing a multi-runtime base image (large, slow to build) and a process supervisor. It would also defeat independent scaling: the cockpit is I/O-light SSR that scales on request count, while the agent is CPU/latency-bound on LLM calls and benefits from different concurrency and timeout settings. Splitting them lets each Dockerfile use a *minimal* single-runtime base, lets Cloud Run autoscale each independently, and lets the cockpit be deployed and demoed with **no backend at all** (mock mode). The only cost is one extra service URL to wire (`NEXT_PUBLIC_AGENT_URL`), which is a single env var.

---

### 10.2 The agent image (`agent/Dockerfile`)

The agent is a pure-Python service installed and run with **`uv`** (Astral's fast resolver/installer). The real file:

```dockerfile
# syntax=docker/dockerfile:1
# FraudLens agent — Cloud Run image (uv-based)
FROM python:3.12-slim AS base
ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PORT=8080 \
    FRAUDLENS_LIVE=1
WORKDIR /app

# uv for fast, reproducible installs
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

COPY pyproject.toml README.md ./
COPY fraudlens_agent ./fraudlens_agent
RUN uv pip install --system -e .

EXPOSE 8080
# Cloud Run injects $PORT; bind all interfaces.
CMD ["sh", "-c", "uvicorn fraudlens_agent.server:app --host 0.0.0.0 --port ${PORT}"]
```

Line-by-line derivations:

| Line | Choice | Why this, why not the alternative |
|---|---|---|
| `FROM python:3.12-slim` | Slim Debian + CPython 3.12 | `pyproject.toml` pins `requires-python = ">=3.10,<3.14"`; 3.12 is the project's tested runtime. `slim` over full Debian saves ~700 MB; over `alpine` it avoids the musl wheel-compatibility tax (many `opentelemetry`/`grpc`/`pydantic` wheels are glibc-only, so alpine would force slow source builds). |
| `PYTHONUNBUFFERED=1` | Unbuffered stdout | Cloud Run captures stdout/stderr as logs; buffering would delay or lose logs on crash. |
| `PORT=8080`, `FRAUDLENS_LIVE=1` | Image defaults | `8080` matches Cloud Run's default contract (see §10.6). `FRAUDLENS_LIVE=1` turns on the SSE live feed by default so the deployed agent immediately streams real investigations for the cockpit (read in `server.py` as `os.getenv("FRAUDLENS_LIVE", "1")`). |
| `COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/` | Pull `uv` from its published image | Faster than `pip install uv` and avoids a Python-level dependency. Copying the static binaries is a single layer. |
| `COPY pyproject.toml README.md ./` then `COPY fraudlens_agent ./` | Two-step copy | `README.md` is copied because `pyproject.toml` declares `readme = "README.md"`; the build backend (`hatchling`) reads it, so the editable install fails without it. Copying metadata before the package is a deliberate cache hint, though with a single `RUN` it mostly matters for the editable build. |
| `uv pip install --system -e .` | System-wide editable install | `--system` installs into the image's interpreter (no venv needed inside a container — the container *is* the isolation boundary, so a nested venv is pure overhead). `-e` (editable) keeps the source on disk and importable; combined with `package = true` under `[tool.uv]` and the `hatchling` wheel target (`packages = ["fraudlens_agent"]`), it also installs the `fraudlens` console script declared in `[project.scripts]`. |
| `CMD ["sh","-c","uvicorn ... --port ${PORT}"]` | Shell form so `${PORT}` expands | This is the single most important operational line. The exec form `["uvicorn","--port","$PORT"]` would pass the literal string `$PORT` to uvicorn and crash. Wrapping in `sh -c` lets the shell expand the Cloud-Run-injected `$PORT`. `--host 0.0.0.0` binds all interfaces (see §10.6). |

Note the agent's `CMD` runs **uvicorn directly**, not the `fraudlens serve` CLI. The CLI exists for humans (`fraudlens demo|investigate|improve|serve`) and defaults to port `8088`; the container uses uvicorn so the `$PORT` contract is honored exactly and there is one less layer of argument plumbing.

**`.dockerignore` (agent):** excludes `.venv`, `__pycache__`, `*.pyc`, `.pytest_cache`, the dev test scripts (`slice_test.py`, `test_pipeline.py`, `test_loop.py`, `phoenix_verify.py`), `.env`, and `*.db`. Derivation: never bake a developer's local `.venv` (wrong platform binaries) or secrets (`.env`) into the image; excluding test scripts keeps the image to runtime code only.

---

### 10.3 The cockpit image (`Dockerfile` at repo root)

The cockpit uses a **three-stage** build with a deliberate runtime split: **`bun` installs and builds**, but **Node runs** the output. The real file:

```dockerfile
# syntax=docker/dockerfile:1
# FraudLens — Cloud Run image
# bun for install + build (fast), Node for the standalone runtime
# (Next emits a Node server.js — run it on Node, not bun).

# ---- deps: install with bun, frozen lockfile ----
FROM oven/bun:1 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

# ---- build: produce .next/standalone ----
FROM oven/bun:1 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN bun run build

# ---- run: minimal Node runtime ----
FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Cloud Run routes traffic to $PORT (defaults to 8080) and needs 0.0.0.0.
ENV HOSTNAME=0.0.0.0
ENV PORT=8080

RUN groupadd -r nodejs && useradd -r -g nodejs nextjs

# standalone bundle + static assets + public/
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

USER nextjs
EXPOSE 8080
CMD ["node", "server.js"]
```

**Derivation — why build on bun but run on Node.** Bun is markedly faster at dependency install and at driving the Next build, and the repo's lockfile is `bun.lock` — so the install/build stages use `oven/bun:1`. But Next.js 16's `output: "standalone"` (set in `next.config.ts`) emits a **Node-targeted `server.js`** that expects the Node runtime's module resolution and APIs. Running that file under bun risks subtle runtime incompatibilities in a production fraud system. The pragmatic, robust choice is: build with the fast tool, run with the tool the artifact was compiled for. The runtime stage is therefore `node:22-slim`.

**Derivation — why `output: "standalone"`.** From `next.config.ts`:

```ts
const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
};
```

`standalone` traces the *actual* set of modules the server needs and emits a self-contained `.next/standalone/` directory (its own pruned `node_modules` + `server.js`). The runtime image then copies only three things: `.next/standalone` (server + minimal deps), `.next/static` (hashed client assets), and `public/`. The full `node_modules` (hundreds of MB of dev tooling) never reaches the runtime image. Without `standalone` we would either ship the entire `node_modules` or run `next start` (which needs the full install). The comment in the config calls out the second reason: the cockpit has *no remote images*, so the build stays hermetic — no `next/image` remote-host allowlist to configure.

Stage-by-stage rationale:

| Stage | Base | Purpose | Key derivation |
|---|---|---|---|
| `deps` | `oven/bun:1` | `bun install --frozen-lockfile` | Isolated so dependency layer caches independently of source changes. `--frozen-lockfile` fails the build if `bun.lock` and `package.json` disagree — reproducible installs, no silent drift. |
| `builder` | `oven/bun:1` | `bun run build` → `.next/standalone` | Copies cached `node_modules` from `deps`, then full source. `NEXT_TELEMETRY_DISABLED=1` keeps builds offline/quiet. |
| `runner` | `node:22-slim` | `node server.js` | Smallest correct runtime; copies only the three artifacts; runs as non-root `nextjs`. |

Two runtime hardening choices in the `runner` stage are load-bearing:

- **`HOSTNAME=0.0.0.0` and `PORT=8080`.** Next's standalone `server.js` binds to `process.env.HOSTNAME` and `process.env.PORT`. The standalone default `HOSTNAME` can resolve to `localhost`, which Cloud Run cannot reach. Forcing `0.0.0.0` makes the server reachable on the container network; `PORT=8080` matches the Cloud Run default. This is the cockpit's equivalent of the agent's `--host 0.0.0.0` (see §10.6).
- **Non-root user (`groupadd`/`useradd nextjs`, `USER nextjs`).** Defense-in-depth: a compromised SSR process should not run as root. The `--chown=nextjs:nodejs` on the copied artifacts ensures the unprivileged user can read them.

**`.dockerignore` (root):** `node_modules`, `.next`, `.git`, `.claude`, `npm-debug.log*`, `.DS_Store`, `Dockerfile`, `.dockerignore`, `README.md`, `*.local`, `.env*`. Derivation: excluding `node_modules` and `.next` forces a clean install/build inside the image (no host artifacts leaking in); `.env*` keeps secrets out; excluding the host `node_modules` is also what makes the `deps` layer cache meaningful.

---

### 10.4 The `uv` workflow (agent dependency management)

The agent is a `uv`-managed package. `pyproject.toml` declares the runtime dependencies (`google-adk>=2.2,<3`, `google-genai>=2.8`, `arize-phoenix>=17`, `arize-phoenix-otel`, `arize-phoenix-evals`, `openinference-instrumentation-google-adk`, `opentelemetry-sdk/-exporter-otlp`, `a2a-sdk`, `fastapi`, `uvicorn`, `sse-starlette`, `python-dotenv`, `httpx`), the console script `fraudlens = "fraudlens_agent.cli:main"`, a `hatchling` build backend, and `[tool.uv] package = true`.

**Local workflow (the canonical three commands):**

```bash
# from the agent/ directory
uv venv                  # create .venv with the pinned interpreter (3.12)
uv pip install -e .      # editable install of fraudlens_agent + all deps, resolved via uv.lock
uv run fraudlens demo    # run the console script inside the venv
```

`uv.lock` (present in `agent/`, ~570 KB) pins the *entire* resolved graph, so `uv` reproduces the same environment locally and the lock can be reused. In CI/containers, `uv run <cmd>` is the one-liner that creates/syncs the env and runs in it.

**Derivation — `uv pip install --system -e .` in the container vs `uv venv` locally.** Locally a venv keeps the agent isolated from the system Python and from the cockpit's tooling. In the container there is nothing to isolate *from* — the image is single-purpose — so `--system` (no venv) is simpler and one layer lighter, while `-e` keeps the editable layout that `package = true` + hatchling expect. The two contexts intentionally use the same tool (`uv`) with the one flag (`--system`) that differs.

**Derivation — why `uv` over `pip`/`poetry`.** `uv` resolves and installs an order of magnitude faster (cold installs of the `google-adk` + `arize-phoenix` + `opentelemetry` stack are heavy), produces a single committed lockfile (`uv.lock`) for reproducibility, and ships as a static binary that drops cleanly into the Docker image via `COPY --from=ghcr.io/astral-sh/uv`. Poetry would add a heavier toolchain and slower installs; bare `pip` lacks a first-class lockfile.

---

### 10.5 The env / config matrix

Configuration is the system's main control surface, and it is split across two halves: the **agent** reads model-auth, Phoenix, and `FRAUDLENS_*` knobs; the **cockpit** reads exactly one public var. The agent's `_env.py::load_env()` searches three locations in order — `cwd/.env`, `agent/.env`, repo-root `.env` — loading each with `override=False` so a real exported env var always wins. This is why the README can say "put these in either" file.

#### 10.5.1 Model-auth selection (mutually exclusive paths)

`llm.py::_online()` chooses the backend in this precedence:

1. `FRAUDLENS_OFFLINE` truthy → **forced deterministic offline** (returns immediately).
2. `GEMINI_API_KEY` *or* `GOOGLE_API_KEY` set → **Gemini Developer API**.
3. `GOOGLE_GENAI_USE_VERTEXAI` truthy *and* `GOOGLE_CLOUD_PROJECT` set → **Vertex AI via ADC**.
4. none of the above → **deterministic offline**.

`_env.py::_normalize_auth()` adds the key-name compatibility: outside Vertex mode it maps `GOOGLE_CLOUD_API_KEY` / `GCP_API_KEY` / `GENAI_API_KEY` onto `GOOGLE_API_KEY`. Crucially it **returns early when `GOOGLE_GENAI_USE_VERTEXAI` is truthy**, because injecting a Developer-API key in Vertex mode would route `google-genai` to the wrong backend (Vertex uses ADC, not a key).

| Mode | Env to set | What it enables | Billing / creds | Notes |
|---|---|---|---|---|
| **Offline deterministic** (default) | *(nothing)* or `FRAUDLENS_OFFLINE=1` | Full multi-agent graph runs on `DeterministicLlm` returning schema-valid JSON. Every agent, eval, trace, and the self-improvement loop work. | None | The demo/CI baseline. `FRAUDLENS_OFFLINE=1` forces it even if keys are present. |
| **Gemini Developer API** | `GEMINI_API_KEY=...` (or `GOOGLE_API_KEY`, or normalized `GOOGLE_CLOUD_API_KEY`) | Real Gemini drives every `LlmAgent` via `ResilientLlm`; falls back to deterministic on ANY error. | AI Studio key | Simplest online path. No project/location needed. |
| **Vertex AI via ADC** | `GOOGLE_GENAI_USE_VERTEXAI=TRUE`, `GOOGLE_CLOUD_PROJECT=...`, `GOOGLE_CLOUD_LOCATION=global` | Same online graph, authenticated via Application Default Credentials (run `gcloud auth application-default login` first). | GCP project + ADC | Enterprise path; the repo `.env` uses this. `global` location is required — `gemini-2.5-flash` works there; `gemini-2.0-flash` may 404 per-project. |

`FRAUDLENS_MODEL` (read in `llm.py` as `os.getenv("FRAUDLENS_MODEL", "gemini-2.5-flash")`, also referenced as `GEMINI_MODEL`) picks the Gemini model id for both online paths; default `gemini-2.5-flash`.

**Derivation — why three paths and a hard fallback.** A fraud-investigation demo must *never* dead-end on a missing credential. The offline deterministic model means the entire system — agents, evals, the §9 self-improvement story, tracing — is exercisable with zero setup. `ResilientLlm` then upgrades any online run to real Gemini while keeping the same fallback: on any quota/auth/model error it silently degrades to the deterministic responder, so a live demo never breaks mid-investigation. The Developer-API vs Vertex split exists because the two satisfy different audiences (a hackathon key vs an enterprise's ADC), and `_normalize_auth()`'s early-return prevents the classic footgun of a stray key hijacking Vertex routing.

#### 10.5.2 Phoenix tracing knobs

| Env | Default | Effect | Source |
|---|---|---|---|
| `PHOENIX_COLLECTOR_ENDPOINT` | unset | When set, `tracing.py` builds an OTLP HTTP exporter to `endpoint.rstrip("/") + "/v1/traces"`, sets `PHOENIX_ON=True`, project `fraudlens-prod`. When unset, spans are produced locally and counted in-process (the `_Counter` span processor increments `SPAN_COUNT`). | `tracing.py:49-55` |
| `FRAUDLENS_BATCH` | `1` (batched) | `1`/`true` → `BatchSpanProcessor`; `0` → `SimpleSpanProcessor` (export each span immediately). | `tracing.py:53` |
| `FRAUDLENS_TRACE_CONSOLE` | unset | Truthy → also attach a `ConsoleSpanExporter` (prints spans to stdout) for debugging. | `tracing.py:56` |

**Derivation — explicit `TracerProvider`, not `phoenix.otel.register`.** The module docstring is explicit: it builds the `TracerProvider` directly and routes manual spans + the `GoogleADKInstrumentor` through it, because the OTel *global* provider can only be set once per process and a second registration silently drops the Phoenix exporter. The code still calls `otel_trace.set_tracer_provider(provider)` as best-effort (wrapped in try/except) but always uses `_provider` directly regardless. Verified behavior: 105 spans created → 105 ingested; `SpanQuery` returns the failing rows the self-improvement loop reads.

#### 10.5.3 Live-feed and operational knobs

| Env | Default | Effect |
|---|---|---|
| `FRAUDLENS_LIVE` | `1` (set in agent Dockerfile) | Enables the `/api/stream` SSE live feed that runs real investigations on a timer and pushes trace frames. Read in `server.py:75`. |
| `FRAUDLENS_LIVE_INTERVAL` | `2.5` | Seconds between live investigations (`server.py:51`). |
| `PORT` | `8080` | Bind port; Cloud Run injects it. |

#### 10.5.4 Cockpit configuration (one variable)

| Env | Default | Effect |
|---|---|---|
| `NEXT_PUBLIC_AGENT_URL` | unset | When set, `lib/agent.ts::agentEnabled()` returns true and the cockpit talks to the real backend (health poll, `/api/traces`, `/api/investigation/{txn}`, improve propose/approve, SSE stream). When unset, the cockpit runs entirely on the deterministic mock seed data. The trailing slash is stripped (`(process.env.NEXT_PUBLIC_AGENT_URL || "").replace(/\/$/, "")`). |

**Derivation — `NEXT_PUBLIC_` prefix and the build-time caveat.** Next.js inlines `NEXT_PUBLIC_*` vars into the client bundle at **build time**. So the cockpit's backend URL is effectively baked into the image when `bun run build` runs. Operationally this means: to point the cockpit at a specific agent URL on Cloud Run, you either (a) pass it as a build arg/env before the build stage, or (b) accept the mock-default image and rely on the fact that the same image, with no var, is a fully functional standalone demo. The mock default is the safe, env-gated baseline — exactly mirroring the agent's offline default.

---

### 10.6 The `$PORT` / `HOSTNAME` contract

Cloud Run's container contract is: the platform injects a `PORT` env var (default `8080`) and routes ingress to it; the process **must listen on `0.0.0.0:$PORT`** (not `localhost`/`127.0.0.1`, which is unreachable from the platform's proxy). Both images satisfy this, by different mechanisms:

| Service | Bind mechanism | File |
|---|---|---|
| Agent | `sh -c "uvicorn ... --host 0.0.0.0 --port ${PORT}"` — shell expands `$PORT`; `--host 0.0.0.0` binds all interfaces | `agent/Dockerfile:19` |
| Cockpit | Next standalone `server.js` reads `process.env.HOSTNAME` and `process.env.PORT`; image sets `HOSTNAME=0.0.0.0` and `PORT=8080` | `Dockerfile:28-29` |

**Derivation — why both pin `8080` *and* read `$PORT`.** Pinning `PORT=8080` in the image gives a sane default for local `docker run` and for platforms that don't inject the var. Reading `$PORT` at runtime (agent via shell expansion; cockpit via `server.js`) lets Cloud Run override it if it ever injects a different port. The two layers together mean the container is correct whether or not the platform participates — the same robustness philosophy as the offline/Phoenix-off defaults.

---

### 10.7 Local development topology (three terminals)

Local dev mirrors the four-participant topology but on `localhost`. The canonical setup is **three terminals**; the fourth participant (Gemini/Vertex) is remote and optional.

```mermaid
flowchart TD
  subgraph T1 [Terminal 1 Phoenix]
    PX[uv run phoenix serve listens 6006]
  end
  subgraph T2 [Terminal 2 Agent]
    AG[uv run fraudlens serve port 8088 reads PHOENIX_COLLECTOR_ENDPOINT localhost 6006]
  end
  subgraph T3 [Terminal 3 Cockpit]
    CK[bun dev port 3000 NEXT_PUBLIC_AGENT_URL localhost 8088]
  end
  CK -->|REST plus SSE| AG
  AG -->|OTLP traces| PX
  Dev[Developer browser localhost 3000] --> CK
  Dev -->|traces localhost 6006| PX
```

The three terminals:

```bash
# Terminal 1 — Phoenix (trace UI on :6006)
cd agent && uv run phoenix serve

# Terminal 2 — agent (HTTP/SSE on :8088)
cd agent
export PHOENIX_COLLECTOR_ENDPOINT=http://localhost:6006   # optional; off = in-process spans
uv run fraudlens serve            # CLI default --host 0.0.0.0 --port 8088

# Terminal 3 — cockpit (Next dev on :3000)
NEXT_PUBLIC_AGENT_URL=http://localhost:8088 bun dev
```

Then open `http://localhost:3000` (cockpit), and `http://localhost:6006` to watch traces land under the `fraudlens-prod` project. Note the port asymmetry: the **CLI** `serve` defaults to **8088** (`cli.py`), while the **container** uses **8080** (the Cloud Run default). This is intentional — locally 8088 avoids colliding with other 8080 services; in the container 8080 matches the platform.

**Derivation — Phoenix first.** The agent reads `PHOENIX_COLLECTOR_ENDPOINT` at `setup_tracing()` time. If Phoenix isn't up when the agent starts, the OTLP exporter has nowhere to send (it degrades to in-process counting). Starting Phoenix first means the very first investigations are captured. If you skip Phoenix entirely, everything still works — `SPAN_COUNT` increments in-process and the self-improvement loop falls back to the in-process `store` deque (its documented source of truth, since the Phoenix export is async/lagging anyway).

**Quick non-server flows** (no terminals needed beyond one) use the CLI directly:

```bash
cd agent
uv run fraudlens demo                 # full self-improvement story end to end
uv run fraudlens investigate TXN-9001 # one transaction, JSON to stdout
uv run fraudlens improve              # propose + approve the bounded §9 edit
```

---

### 10.8 Build-from-scratch scaffolding

To recreate the repo skeleton from zero:

**Cockpit (repo root):**

```bash
# Next.js 16 App Router + TypeScript, no Tailwind (design tokens live in app/globals.css)
bun create next-app@latest fraudlens \
  --ts --app --no-tailwind --no-eslint --src-dir=false --import-alias "@/*" --use-bun
cd fraudlens
# add output: "standalone" to next.config.ts (required for the Cloud Run image)
```

Then wire `next/font` for IBM Plex Sans / Mono / Devanagari, add the App Router routes (`/`, `/investigation`, `/phoenix`, `/lab`, `/governance`, `/policy`), the `components/` and `screens/` trees, and `lib/` (types, mock data, live provider, app-context, `agent.ts`). The `package.json` scripts are minimal: `dev`, `build`, `start`, `typecheck`.

**Agent (`agent/`):**

```bash
mkdir agent && cd agent
uv init --package --name fraudlens-agent --python 3.12
uv add "google-adk>=2.2,<3" "google-genai>=2.8" \
       "arize-phoenix>=17" "arize-phoenix-otel>=0.16" "arize-phoenix-evals>=3" \
       "openinference-instrumentation-google-adk>=0.1.15" \
       "opentelemetry-sdk>=1.41" "opentelemetry-exporter-otlp>=1.41" \
       "a2a-sdk>=0.3.4,<0.4" "fastapi>=0.115" "uvicorn>=0.34" \
       "sse-starlette>=2.1" "python-dotenv>=1.0" "httpx>=0.27"
# declare the console script in pyproject.toml:
#   [project.scripts]
#   fraudlens = "fraudlens_agent.cli:main"
uv venv && uv pip install -e .
cp .env.example .env   # fill in ONE auth path, or leave blank for offline
```

Then create the `fraudlens_agent/` package modules (`domain.py`, `tools.py`, `llm.py`, `context.py`, `agents.py`, `pipeline.py`, `store.py`, `tracing.py`, `improve.py`, `server.py`, `detail.py`, `_env.py`, `cli.py`) as described in the other blueprint sections.

---

### 10.9 Deploying to Cloud Run

Each service builds and deploys independently. Using `gcloud run deploy --source` (Cloud Build picks up the Dockerfile):

```bash
# Agent — Vertex example (no key; ADC via the runtime service account)
gcloud run deploy fraudlens-agent --source agent/ --region <region> \
  --allow-unauthenticated --port 8080 \
  --set-env-vars GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=<proj>,GOOGLE_CLOUD_LOCATION=global,FRAUDLENS_MODEL=gemini-2.5-flash,PHOENIX_COLLECTOR_ENDPOINT=<phoenix-url>

# Cockpit — point it at the agent URL (baked at build time)
gcloud run deploy fraudlens-cockpit --source . --region <region> \
  --allow-unauthenticated --port 8080 \
  --set-env-vars NEXT_PUBLIC_AGENT_URL=https://fraudlens-agent-xxxx.run.app
```

| Concern | Agent | Cockpit |
|---|---|---|
| Port | `8080` (image default + `$PORT`) | `8080` (`HOSTNAME=0.0.0.0`, `PORT=8080`) |
| Auth to Gemini | Vertex via the Cloud Run **runtime service account** (ADC, no key on disk) or Developer key as a secret | n/a |
| CORS | `server.py` sets `allow_origins=["*"]` so the cockpit (different origin) can call it | n/a |
| SSE | `/api/stream` long-lived; ensure Cloud Run request timeout is generous | consumes the stream client-side |
| Secrets | Prefer Vertex+ADC over a key; if a key is unavoidable use Cloud Run secret refs, never bake into the image (`.dockerignore` excludes `.env`) | only a public URL — no secrets |

**Derivation — CORS `*` is acceptable here.** The agent serves only non-PII demo computations over a public, unauthenticated demo deployment, and the cockpit origin is not known at agent-build time (it's a separate Cloud Run service URL). `allow_origins=["*"]` keeps the two services decoupled. In a hardened production deployment this would be tightened to the cockpit's origin and both services would require authentication.

---

### 10.10 Operational behaviors

**Graceful degradation — three independent fallbacks.** The system is engineered so that each external dependency can be absent without breaking the product:

```mermaid
flowchart TD
  Start[Agent receives investigate request] --> M{Auth configured}
  M -->|FRAUDLENS_OFFLINE or none| Det[DeterministicLlm schema valid JSON]
  M -->|key or Vertex| Res[ResilientLlm calls Gemini]
  Res -->|any error| Det
  Det --> Span[Emit OpenInference spans]
  Res --> Span
  Span --> P{PHOENIX_COLLECTOR_ENDPOINT set}
  P -->|yes| Phoenix[OTLP export to Phoenix]
  P -->|no| Local[In process span counter plus store deque]
  Phoenix --> Done[Verdict plus evals returned]
  Local --> Done
```

1. **No LLM creds → deterministic offline.** `_online()` returns false; every `LlmAgent` uses `DeterministicLlm`. Full graph, full evals, full self-improvement story.
2. **LLM error mid-run → deterministic fallback.** `ResilientLlm` wraps Gemini and catches *any* error (quota/auth/model), falling back to the per-agent deterministic responder. A live demo never dies on a transient API failure.
3. **No Phoenix → in-process spans.** `tracing.py` skips the OTLP exporter, keeps the `_Counter` processor, and the self-improvement loop reads failing cases from the in-process `store` deque (which is the documented source of truth regardless, because Phoenix export is async and lagging).

**Why the store is the source of truth.** `improve.py::query_failing_traces` tries the Phoenix `SpanQuery` (`eval.reason_code < 0.85`) first, then falls back to the `store`. Because OTLP export is asynchronous, a span emitted milliseconds ago may not yet be queryable in Phoenix; the in-process deque has it immediately. So the loop is correct with or without Phoenix, and never races the exporter.

**Image sizes (derived from base + content).** The agent runtime base `python:3.12-slim` (~120 MB) plus the `google-adk`/`arize-phoenix`/`opentelemetry` dependency set dominates the agent image (heavy Python wheels). The cockpit's `node:22-slim` runner (~200 MB) carries only `.next/standalone` (a *pruned* `node_modules` plus `server.js`), `.next/static`, and `public/` — far smaller than shipping the full dev `node_modules`. The build-time bases (`oven/bun:1`) are discarded; only the final stage ships. Both choices prioritize a small, single-runtime runtime image over a fat multi-runtime one.

**Health and observability in production.**
- `GET /healthz` is the readiness/liveness probe and the cockpit's `agentDataActive` gate (a successful health poll plus `/api/traces` lets the cockpit override mock eval-health/verdict-mix/span counts with live data).
- Phoenix's `fraudlens-prod` project is the trace store; the agent's `tracing.status()` reports `{phoenix, endpoint, project, spans}` so operators can confirm export is live (`spans` should climb).
- The SSE `/api/stream` feed (gated by `FRAUDLENS_LIVE`, paced by `FRAUDLENS_LIVE_INTERVAL`) drives the cockpit's live trace feed; when it connects, the cockpit's synthetic stream stops (`agentStreamActive`), so the analyst sees *real* investigations.

**Scale note (units).** Per-trace evals over the wire are `0..1` floats `{g, p, rc}` (groundedness, policy_fit, reason_code); the cockpit's aggregate `live.evals` are `0..100` integers. Any code bridging the SSE/REST payloads to the aggregate dashboards must scale by 100 — a recurring source of off-by-100 bugs if conflated.


---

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


---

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


---

