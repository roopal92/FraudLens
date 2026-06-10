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

**Derivation 7 — Why responders read a `ContextVar` working record instead of the prompt.** Online, ADK injects state into the prompt string. Offline there *is* no model to read a prompt, so each responder reads the shared `Working` record via `context.current()` — e.g. `verdict_responder` reads `w.signals`/`w.txn`, computes a verdict deterministically, and *also writes it back* (`w.verdict = out`) so the downstream `reasoncode_responder` and judges can read it. The `Working` record is set per-investigation through a `contextvars.ContextVar`, isolating concurrent investigations. (Accuracy note: the server-side async lock that `context.py`'s docstring promises is not actually implemented — isolation rests on each request/loop iteration being one asyncio task with its own `ContextVar` copy.) This is what makes the offline path a faithful stand-in: the *same data dependencies* hold (verdict before reason code before judging), just resolved through the working record instead of session-state interpolation. Critically, the **§9 grounding mechanism holds in both modes** — offline judges call `domain.score_reason_code(...)` which returns `0.71` without §9 and `~0.90+` with it; online judges are *instructed* to score a non-§9 reason code below 0.80 (`_JUDGE_RULE`). Same failure, same fix, either way.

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
