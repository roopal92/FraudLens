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
out — the parallel judge panel — the docstring promises that the server serializes
investigations with an async lock, but **no such lock exists in the code**: correctness
rests on each request/loop iteration being a single asyncio task and on the judges being
read-only against `Working`. `current()` raises `RuntimeError("no active FraudLens investigation context")`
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
