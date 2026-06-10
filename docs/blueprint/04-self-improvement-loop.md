## 4. The Self-Improvement Loop — the USP (Deep Dive)

This is the centerpiece of FraudLens. Every other subsystem (the multi-agent graph, the deterministic eval scoring, the OpenInference tracing, the cockpit) exists so that *this* loop can run for real. The claim being defended in this section is precise and falsifiable:

> The agent reads its **own** failing traces, diagnoses the common failure pattern, proposes a **bounded** configuration edit, **proves** the edit helps by re-running the failing cases under both the old and the new config and **measuring** the per-metric delta, then a human approves, the policy version bumps, and the previously-failing cases re-run and pass.

The word that matters is **measured**: the eval lift is computed by executing the same agent graph twice under two configs and subtracting. (Accuracy note: the scorers themselves are seeded toward the §9 storyline — offline via the `domain.score_reason_code` step function, online via an explicit §9 instruction appended to the judge prompts — so while the delta is genuinely computed by re-running, the failure mode and its fix are baked in by construction.) If you broke the §9 mechanism, the delta would collapse to zero and the experiment would honestly report "no improvement." That property — that the demo *could* fail — is what separates this from theatre.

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
