"""Vertical slice: prove ADK Runner + output_schema + per-instance DeterministicLlm
+ OpenInference span emission all work offline (no Gemini key, no Phoenix server)."""
import asyncio
import json
from collections.abc import AsyncGenerator
from typing import Any, Literal

from google.adk.agents import LlmAgent
from google.adk.models import BaseLlm
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.runners import InMemoryRunner
from google.genai import types
from openinference.instrumentation.google_adk import GoogleADKInstrumentor
from opentelemetry import trace as otel_trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import ConsoleSpanExporter, SimpleSpanProcessor
from pydantic import BaseModel

# --- (b)/(c): tracing via console exporter (proves spans fire; no Phoenix needed) ---
_provider = TracerProvider()
_provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
otel_trace.set_tracer_provider(_provider)
GoogleADKInstrumentor().instrument(tracer_provider=_provider)

# also confirm phoenix register() doesn't hang/throw with no server listening
import time  # noqa: E402

from phoenix.otel import register as _phx_register  # noqa: E402


class Verdict(BaseModel):
    verdict: Literal["allow", "stepup", "hold", "block"]
    score: int
    confidence: float
    summary: str


class DeterministicLlm(BaseLlm):
    """Offline model: each agent holds its own responder (no tag parsing)."""
    model_config = {"arbitrary_types_allowed": True, "extra": "allow"}
    responder: Any = None

    async def generate_content_async(
        self, llm_request: LlmRequest, stream: bool = False
    ) -> AsyncGenerator[LlmResponse, None]:
        text = self.responder(llm_request)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))


def _verdict_response(req: LlmRequest) -> str:
    return json.dumps({
        "verdict": "block",
        "score": 92,
        "confidence": 0.88,
        "summary": "New beneficiary two hops from mule cluster C-1183; rules+ML+graph agree. BLOCK.",
    })


verdict_agent = LlmAgent(
    name="verdict_agent",
    model=DeterministicLlm(model="deterministic", responder=_verdict_response),
    instruction="Decide the fraud verdict for the transaction.",
    output_schema=Verdict,
    output_key="verdict",
)


async def main():
    # (c) register() must not hang/throw with no Phoenix
    t0 = time.time()
    try:
        _phx_register(endpoint="http://localhost:6006/v1/traces", batch=True,
                      set_global_tracer_provider=False, verbose=False)
        print(f"[c] phoenix.register() returned in {time.time()-t0:.2f}s (no hang)")
    except Exception as e:
        print(f"[c] phoenix.register() raised (non-fatal): {type(e).__name__}: {e}")

    runner = InMemoryRunner(agent=verdict_agent, app_name="fraudlens")
    await runner.session_service.create_session(app_name="fraudlens", user_id="analyst", session_id="s1")
    msg = types.Content(role="user", parts=[types.Part(text="Investigate TXN-9F3A21 (UPI, new beneficiary)")])
    async for _ in runner.run_async(user_id="analyst", session_id="s1", new_message=msg):
        pass
    sess = await runner.session_service.get_session(app_name="fraudlens", user_id="analyst", session_id="s1")
    out = sess.state.get("verdict")
    print("\n[a] output_schema parsed from DeterministicLlm:", out)
    assert out and out["verdict"] == "block" and out["score"] == 92, "schema parse failed"
    print("\n=== SLICE OK: Runner + output_schema + per-instance DeterministicLlm"
          " + OpenInference span all work offline ===")


if __name__ == "__main__":
    asyncio.run(main())
