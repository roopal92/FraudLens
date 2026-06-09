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
