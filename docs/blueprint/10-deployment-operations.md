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

Each service builds and deploys independently.

```bash
# Agent — Vertex example (no key; ADC via the runtime service account)
gcloud run deploy fraudlens-agent --source agent/ --region <region> \
  --allow-unauthenticated --port 8080 \
  --set-env-vars GOOGLE_GENAI_USE_VERTEXAI=TRUE,GOOGLE_CLOUD_PROJECT=<proj>,GOOGLE_CLOUD_LOCATION=global,FRAUDLENS_MODEL=gemini-2.5-flash,PHOENIX_COLLECTOR_ENDPOINT=<phoenix-url>

# Cockpit — NEXT_PUBLIC_AGENT_URL is inlined at BUILD time (§ env table above),
# so it must be a docker build arg, NOT a runtime --set-env-vars:
docker build --build-arg NEXT_PUBLIC_AGENT_URL=https://fraudlens-agent-xxxx.run.app \
  -t <region>-docker.pkg.dev/<proj>/fraudlens/cockpit:latest .
docker push <region>-docker.pkg.dev/<proj>/fraudlens/cockpit:latest
gcloud run deploy fraudlens-cockpit \
  --image <region>-docker.pkg.dev/<proj>/fraudlens/cockpit:latest \
  --region <region> --allow-unauthenticated --port 8080
```

A plain `gcloud run deploy fraudlens-cockpit --source .` also works, but Cloud Build cannot
pass `--build-arg` to the Dockerfile that way, so the resulting image has no agent URL baked
in and runs in demo (mock) mode. Setting `NEXT_PUBLIC_AGENT_URL` with `--set-env-vars` at
deploy time has **no effect** — the already-built bundle never reads it. To bake the URL via
Cloud Build, use a `cloudbuild.yaml` whose docker build step forwards a substitution as the
build arg.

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
