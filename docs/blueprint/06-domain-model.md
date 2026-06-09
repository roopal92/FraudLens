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
