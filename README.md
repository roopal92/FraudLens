# FraudLens — Investigation Cockpit

A self-improving, **fully-traceable** fraud-investigation agent UI for Indian banks. Every fraud verdict is **explainable, traceable, evaluable, and safely improvable** — and the agent can only change its own behaviour through **bounded edits with human approval**.

Built as a Next.js (App Router) + TypeScript application, recreated pixel-for-pixel from the Claude Design prototype. Dark, calm, bank-grade "control-room" aesthetic — IBM Plex Sans / Mono / Devanagari.

---

## Two data modes — what's real, what's demo

The cockpit runs in one of two modes, and **the UI labels each surface accordingly**:

- **DEMO (default).** With no backend configured, every screen is driven by a deterministic
  client-side synthetic engine (`lib/`): typed mock transactions plus a simulated live tick.
  Numbers move, but nothing is being investigated — it is a self-contained demo.
- **LIVE.** With `NEXT_PUBLIC_AGENT_URL` set (at **build time** for production builds — see
  Deploy below), the trace stream, investigation details, policy version, and the
  Self-Improvement Lab are fed by the real agent backend in [`agent/`](agent/README.md) over
  HTTP + SSE. Surfaces the backend doesn't serve fall back to the demo engine, labeled as such.

---

## Screens

| Group   | Route             | Screen                     | What it answers |
|---------|-------------------|----------------------------|-----------------|
| Operate | `/`               | **Command Center**         | Posture at a glance: suspicious volume, value under investigation / prevented, verdict mix, review queue, eval health, recent self-improvement proposals, system status. |
| Operate | `/investigation`  | **Investigation Workspace**| Per-transaction: risk/confidence, payer→payee, rules/ML/graph/agent signals, **interactive beneficiary graph**, similar cases, retrieved policy, agent reasoning, EN + हिन्दी reason codes, analyst decision panel — plus an **OpenInference trace panel**. |
| Observe | `/phoenix`        | **Arize Phoenix · Traces** | Trace stream, eval monitors with SLO targets, the agent's own **Phoenix self-queries**, and the experiments that back every version bump. |
| Improve | `/lab`            | **Self-Improvement Lab** ◇ | **The hero.** The full loop: diagnose failing cluster → bounded-edit diff + safety rails → Phoenix experiment (baseline vs proposed) → **approval gate** → version bump → failed cases re-run green. |
| Assure  | `/governance`     | **Governance & Compliance**| Compliance strip, fairness slices, model card, drift, DPDP purpose-binding, audit-log chain, RBI FMR-1 readiness, exportable audit package. |
| Assure  | `/policy`         | **Policy & Versions**      | Version-control UI for policy.yaml / prompt / retrieval-filter changes: who approved, linked experiment, before/after eval impact, rollback. The agent cannot silently rewrite itself. |

### Gallery

| | |
|---|---|
| ![Investigation Workspace — evidence & OpenInference trace panel](screenshots/01-graph2.png) | ![Arize Phoenix — trace stream and eval monitors](screenshots/phoenix.png) |
| ![Self-Improvement Lab — failing-cluster diagnosis](screenshots/lab.png) | ![Self-Improvement Lab — human approval gate](screenshots/02-flow.png) |
| ![Self-Improvement Lab — loop complete, failed cases re-run green](screenshots/05-money.png) | |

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

The app works **fully offline** after `bun install` — fonts are self-hosted at build time (no runtime CDN), and the default data layer is the local demo engine.

---

## Quality gates

Frontend (repo root):

```bash
bun run typecheck    # tsc --noEmit
bun run lint         # eslint
bun run build        # next build must pass
```

Agent backend (`agent/`):

```bash
uv run ruff check .                  # lint
FRAUDLENS_OFFLINE=1 uv run pytest -q # test suite (deterministic, no keys needed)
```

All of the above run on every push / pull request to `main` — see
[`.github/workflows/ci.yml`](.github/workflows/ci.yml).

---

## Deploy to Cloud Run

The repo ships a multi-stage `Dockerfile` (bun installs/builds, Node runs the Next `output: "standalone"` server). It binds `0.0.0.0` and honours Cloud Run's injected `$PORT`.

> **Important:** `NEXT_PUBLIC_AGENT_URL` is inlined into the bundle at **build time**
> (that's how Next.js handles all `NEXT_PUBLIC_*` vars). Passing it as a *runtime* env var
> (`--set-env-vars`) has **no effect** — the image must be built with it.

**Live cockpit** (pointed at a deployed agent — see [`agent/README.md`](agent/README.md) for deploying the agent first):

```bash
# build with the agent URL baked in, push, deploy
docker build \
  --build-arg NEXT_PUBLIC_AGENT_URL=https://fraudlens-agent-xxxx.a.run.app \
  -t asia-south1-docker.pkg.dev/PROJECT/fraudlens/cockpit:latest .
docker push asia-south1-docker.pkg.dev/PROJECT/fraudlens/cockpit:latest

gcloud run deploy fraudlens \
  --image asia-south1-docker.pkg.dev/PROJECT/fraudlens/cockpit:latest \
  --region asia-south1 \
  --allow-unauthenticated
```

**Demo-only cockpit** (no agent; everything runs on the synthetic engine, labeled DEMO):

```bash
gcloud run deploy fraudlens --source . --region asia-south1 --allow-unauthenticated
```

(`--source .` builds the Dockerfile via Cloud Build, but cannot pass `--build-arg` — so it
always produces a demo-mode image. To bake the agent URL through Cloud Build, use a
`cloudbuild.yaml` with a substitution passed to `docker build --build-arg`.) Or build/run the
container locally:

```bash
docker build --build-arg NEXT_PUBLIC_AGENT_URL=http://localhost:8088 -t fraudlens .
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
lib/                      types, demo data + synthetic engine, agent client, app context
```

Full system documentation lives in [`docs/blueprint/`](docs/blueprint/) (indexed by
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)).

**Hydration safety.** The demo engine's initial state is a deterministic seed (identical on server and client). All randomness runs only inside the interval tick, started in `useEffect` — i.e. client-only, after hydration. The clock is mount-gated and `Spark` uses `useId()` (not `Math.random()`), so there are no server/client mismatches.

---

## Live agent backend (`agent/`)

A **real Google ADK multi-agent system** lives in [`agent/`](agent/README.md): it investigates
transactions (Verdict + bilingual ReasonCode agents over deterministic signal tools), self-evaluates
with an **LLM-as-judge** panel, and — the core USP — **learns from its own traces**: it reads its
failing traces out of **Arize Phoenix** (`SpanQuery`), diagnoses the pattern, proposes a *bounded*
edit, runs a baseline-vs-proposed experiment, and on **human approval** updates its own policy
version and re-runs. Everything is OpenTelemetry / OpenInference traced into Phoenix. It runs
offline (deterministic model, no key) and upgrades to **Gemini** with one env var.

Run the cockpit against the live agent:

```bash
# 1) the agent (uv) — see agent/README.md
cd agent && uv sync
uv run fraudlens serve --port 8088          # /api/investigate, /api/stream (SSE), /api/improve/*

# 2) the cockpit, pointed at it (gated on NEXT_PUBLIC_AGENT_URL)
NEXT_PUBLIC_AGENT_URL=http://localhost:8088 bun run dev
```

With the env set, the trace stream and Investigation/Phoenix surfaces are fed by real agent
investigations over SSE, and the **Self-Improvement Lab** buttons drive the real
`/api/improve/propose` + `/approve` loop. Without it, the cockpit runs entirely on its
synthetic demo engine (default) — see "Two data modes" above. The wire contract is documented
in [`agent/README.md`](agent/README.md) (and `agent/fraudlens_agent/server.py` is the
implementation of record).

The approval gate, safety rails, version history, and rollback are deliberately first-class UI: the agent's self-improvement is **bounded + human-approved + reversible + audited** by construction.

---

## Provenance

Recreated from a Claude Design (`claude.ai/design`) handoff bundle. The HTML/CSS/JS prototype was the visual source of truth; this implementation matches its output while upgrading the React-via-Babel prototype to a typed, buildable, deployable Next.js app. (The prototype itself has been removed from the repo.)
