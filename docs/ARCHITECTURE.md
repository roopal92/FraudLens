# FraudLens — Architecture Index

FraudLens is a self-improving, fully-traced fraud-investigation system in two deployables:
a **Next.js 16 cockpit** (repo root, bun) and a **Google ADK multi-agent Python service**
(`agent/`, uv). The agent investigates transactions (verdict + bilingual reason codes over
deterministic signal tools), self-evaluates with an LLM-as-judge panel, traces everything to
Arize Phoenix via OpenTelemetry/OpenInference, and — the core USP — reads its own failing
traces back out of Phoenix, diagnoses the pattern, proposes a *bounded* policy edit, measures
it in a baseline-vs-proposed experiment, and applies it only after human approval. The cockpit
runs standalone on a deterministic demo engine and upgrades to the live backend when
`NEXT_PUBLIC_AGENT_URL` is set at build time.

> **Source of truth:** the full architecture lives in [`docs/blueprint/`](blueprint/) —
> this file is only an index. Do not duplicate blueprint content here; edit the chapter
> files instead. (This file previously held a verbatim copy of the blueprint; that copy
> was removed to prevent drift.)

## Chapters

| # | Chapter | Covers |
|---|---------|--------|
| 00 | [Introduction, Product Context & First Principles](blueprint/00-introduction.md) | Problem framing, product goals, design principles |
| 01 | [System Architecture Overview](blueprint/01-system-architecture.md) | The three planes: cockpit, agent service, Phoenix |
| 02 | [Multi-Agent System Design & Agentic Patterns](blueprint/02-multi-agent-design.md) | ADK agent topology, why each primitive |
| 03 | [The Investigation Runtime Flow](blueprint/03-investigation-flow.md) | `investigate(txn)` end-to-end: tools, state, spans, evals |
| 04 | [The Self-Improvement Loop (USP deep dive)](blueprint/04-self-improvement-loop.md) | Diagnose → bounded edit → experiment → approval → version bump |
| 05 | [Observability: OTel, OpenInference & Phoenix](blueprint/05-observability-phoenix.md) | Tracing layer, SpanQuery, annotations |
| 06 | [Domain Model, Data & Eval Scoring](blueprint/06-domain-model.md) | Data shapes, scoring derivation |
| 07 | [The LLM Layer](blueprint/07-llm-layer.md) | Offline-deterministic vs Gemini modes, fallback |
| 08 | [Frontend Cockpit Architecture](blueprint/08-frontend-cockpit.md) | Next.js App Router, screens, live engine, hydration |
| 09 | [API Contract & Integration](blueprint/09-api-contract.md) | HTTP + SSE wire contract (see banner: superseded by implementation) |
| 10 | [Deployment & Operations](blueprint/10-deployment-operations.md) | Docker, Cloud Run, env vars, runbooks |
| 11 | [Build-From-Scratch Methodology & Recipe](blueprint/11-build-from-scratch.md) | Ordered reproduction recipe for both deployables |
| 12 | [Design Decisions, Trade-offs & Roadmap](blueprint/12-decisions-and-roadmap.md) | Why/why-not record, real-vs-illustrated accounting |

For the live API surface as implemented, prefer `agent/README.md` and
`agent/fraudlens_agent/server.py` over chapter 09 where they disagree.
