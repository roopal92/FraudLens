# FraudLens — Investigation Cockpit

A self-improving, **fully-traceable** fraud-investigation agent UI for Indian banks. Every fraud verdict is **explainable, traceable, evaluable, and safely improvable** — and the agent can only change its own behaviour through **bounded edits with human approval**.

Built as a Next.js (App Router) + TypeScript application, recreated pixel-for-pixel from the Claude Design prototype. Dark, calm, bank-grade "control-room" aesthetic — IBM Plex Sans / Mono / Devanagari.

---

## Screens

| Group   | Route             | Screen                     | What it answers |
|---------|-------------------|----------------------------|-----------------|
| Operate | `/`               | **Command Center**         | Live posture: suspicious volume, value under investigation / prevented, verdict mix, review queue, eval health, recent self-improvement proposals, system status. |
| Operate | `/investigation`  | **Investigation Workspace**| Per-transaction: risk/confidence, payer→payee, rules/ML/graph/agent signals, **interactive beneficiary graph**, similar cases, retrieved policy, agent reasoning, EN + हिन्दी reason codes, analyst decision panel — plus a live **OpenInference trace panel**. |
| Observe | `/phoenix`        | **Arize Phoenix · Traces** | Live trace stream, eval monitors with SLO targets, the agent's own **Phoenix-MCP self-queries**, and the experiments that back every version bump. |
| Improve | `/lab`            | **Self-Improvement Lab** ◇ | **The hero.** The full loop animates: diagnose failing cluster → bounded-edit diff + safety rails → Phoenix experiment (baseline vs proposed) → **approval gate** → version bump → failed cases re-run green → eval chart climbs (78 → 89). |
| Assure  | `/governance`     | **Governance & Compliance**| Compliance strip, fairness slices, model card, drift, DPDP purpose-binding, audit-log chain, RBI FMR-1 readiness, exportable audit package. |
| Assure  | `/policy`         | **Policy & Versions**      | Version-control UI for policy.yaml / prompt / retrieval-filter changes: who approved, linked experiment, before/after eval impact, rollback. The agent cannot silently rewrite itself. |

---

## Run locally

```bash
bun install
bun run dev          # http://localhost:3000
```

Type-check and production build:

```bash
bun run typecheck    # tsc --noEmit
bun run build        # emits .next/standalone (Cloud Run artifact)
```

To run the production build locally, use the **standalone server** (the same artifact Cloud Run runs) — copy the static assets next to it, then boot it:

```bash
cp -r .next/static .next/standalone/.next/static
cp -r public        .next/standalone/public
HOSTNAME=0.0.0.0 PORT=8080 node .next/standalone/server.js   # http://localhost:8080
```

> `bun run start` (`next start`) also works for a quick check, but prints a harmless warning because the project uses `output: "standalone"`. For a faithful production run prefer the standalone server above, or `docker run` (below).

The app works **fully offline** after `bun install` — fonts are self-hosted at build time (no runtime CDN), and the data layer is local mock data + a client-side live engine.

---

## Deploy to Cloud Run

The repo ships a multi-stage `Dockerfile` (bun installs/builds, Node runs the Next `output: "standalone"` server). It binds `0.0.0.0` and honours Cloud Run's injected `$PORT`.

```bash
# from the repo root
gcloud run deploy fraudlens \
  --source . \
  --region asia-south1 \
  --allow-unauthenticated
```

(`--source .` builds the Dockerfile via Cloud Build.) Or build/run the container locally:

```bash
docker build -t fraudlens .
docker run -p 8080:8080 fraudlens   # http://localhost:8080
```

---

## Architecture

```
app/                      route segments (server components → client screens)
  layout.tsx              fonts (next/font) + <AppShell>
  globals.css             design-system tokens (ported verbatim)
  page.tsx                /            → Command Center
  investigation/ phoenix/ lab/ governance/ policy/
components/
  AppShell.tsx            providers + nav rail + status strip + modal host
  NavRail.tsx             route-driven nav (usePathname + Link)
  TopStrip.tsx            live system pills + mount-gated clock
  ModalHost.tsx           decision / approval / rollback / export / … modals
  ui.tsx                  shared primitives (Verdict, GraphMini, LineChart, …)
screens/                  the six screen components
lib/
  types.ts                domain types (the contract a real feed must satisfy)
  data.ts                 typed, deterministic mock data
  live.tsx                LiveProvider + useLive + AnimatedNumber
  app-context.tsx         modal host + selected-txn + useGo()
```

**Hydration safety.** The live engine's initial state is the deterministic seed in `lib/data.ts` (identical on server and client). All randomness runs only inside the interval tick, started in `useEffect` — i.e. client-only, after hydration. The clock is mount-gated and `Spark` uses `useId()` (not `Math.random()`), so there are no server/client mismatches.

---

## Live agent backend (`agent/`)

A **real Google ADK multi-agent system** lives in [`agent/`](agent/README.md): it investigates
transactions (Verdict + bilingual ReasonCode agents over deterministic signal tools), self-evaluates
with an **LLM-as-judge** panel, and — the core USP — **learns from its own traces**: it reads its
failing traces out of **Arize Phoenix** (`SpanQuery`), diagnoses the pattern, proposes a *bounded*
edit, runs a baseline-vs-proposed experiment (a **measured** reason-code lift 0.72 → 0.93), and on
**human approval** updates its own policy version and re-runs. Everything is OpenTelemetry /
OpenInference traced into Phoenix. It runs offline (deterministic model, no key) and upgrades to
**Gemini** with one env var.

Run the cockpit against the live agent:

```bash
# 1) the agent (uv) — see agent/README.md
cd agent && uv venv --python 3.12 .venv && uv pip install -e .
uv run fraudlens serve --port 8088          # /api/investigate, /api/stream (SSE), /api/improve/*

# 2) the cockpit, pointed at it (gated on NEXT_PUBLIC_AGENT_URL)
NEXT_PUBLIC_AGENT_URL=http://localhost:8088 bun run dev
```

With the env set, the **Phoenix/Investigation live stream** is fed by real agent investigations over
SSE, and the **Self-Improvement Lab** buttons drive the real `/api/improve/propose` + `/approve`
loop. Without it, the cockpit runs entirely on its mock/live engine (default).

## Phoenix / ADK integration seams

The cockpit's default is **mock data** (as the prototype did) so it demos with zero backend; the
`agent/` service above is the real implementation behind these seams:

- **`lib/data.ts`** — the typed snapshots (transactions, traces, evals, proposals, governance). Swap these for live queries against your trace store. The types in `lib/types.ts` are the contract.
- **`lib/live.tsx` → `nextState()`** — the synthetic trace/eval generator. Replace it with a push from a real **Arize Phoenix / OpenInference** trace feed (e.g. an SSE/WebSocket route under `app/api/`), keeping the `LiveState` shape.
- **Phoenix MCP** — the Phoenix screen's "MCP activity" panel mirrors the agent reading its own failing traces via the Phoenix MCP server. In production, point this at the real MCP (`phoenix.query_spans`, `get_evaluations`, `list_experiments`, …); locally you can use the MCP **or** query Phoenix directly.
- **Google ADK agent** — the Investigation/Lab screens render the ADK (Gemini) agent's reasoning, verdicts, and bounded-edit proposals. Wire the agent's OpenInference spans into the same trace store so the trace panel and Phoenix stream show real spans.

The approval gate, safety rails, version history, and rollback are deliberately first-class UI: the agent's self-improvement is **bounded + human-approved + reversible + audited** by construction.

---

## Provenance

Recreated from a Claude Design (`claude.ai/design`) handoff bundle. The HTML/CSS/JS prototype was the visual source of truth; this implementation matches its output while upgrading the React-via-Babel prototype to a typed, buildable, deployable Next.js app.
