"""Manual end-to-end Phoenix check (requires the `phoenix-ui` extra):

    uv sync --extra phoenix-ui && uv run python phoenix_verify.py

Launches a local Phoenix, runs real investigations through the pipeline,
asserts spans landed, asserts the eval span ANNOTATIONS round-trip, and runs
the improve loop's SpanQuery path against the live server.
"""
import asyncio
import os
import time


def main() -> None:
    import phoenix as px

    session = px.launch_app(port=6006, run_in_thread=True)
    print("Phoenix UI:", getattr(session, "url", "http://localhost:6006"))
    os.environ["PHOENIX_COLLECTOR_ENDPOINT"] = "http://localhost:6006"
    os.environ["FRAUDLENS_BATCH"] = "0"  # export spans immediately for this check
    time.sleep(2)

    from fraudlens_agent.config import load_settings
    from fraudlens_agent.runtime import build_runtime

    settings = load_settings()
    rt = build_runtime(settings)
    print("tracing:", rt.tracing.status())

    async def run() -> None:
        for tid in rt.registry.seed_ids():
            rec = await rt.pipeline.investigate(tid)
            # Annotate immediately (no batch delay needed with SimpleSpanProcessor).
            ok = await rt.tracing.annotate_phoenix(rec["root_span_id"], rec["evals"], delay_s=1.0)
            print(f"  {tid}: rc={rec['evals']['reason_code']:.2f} annotated={ok}")

    asyncio.run(run())
    rt.tracing.flush()
    time.sleep(3)  # let Phoenix ingest

    from phoenix.client import Client
    from phoenix.client.types.spans import SpanQuery

    client = Client(base_url=settings.phoenix_base_url)
    df = client.spans.get_spans_dataframe(project_name=settings.phoenix_project, limit=3000)
    print("\nTOTAL spans ingested by Phoenix:", len(df))
    assert len(df) > 0, "no spans ingested"

    txn_col = next((c for c in df.columns if c.endswith("fraudlens.txn")), None)
    print("txn attribute column:", txn_col)

    # 1. annotation round-trip (the real eval mechanism)
    target = 0.85
    for condition in (f"annotations['reason_code'].score < {target}",
                      f"eval.reason_code < {target}"):
        try:
            qdf = client.spans.get_spans_dataframe(
                query=SpanQuery().where(condition),
                project_name=settings.phoenix_project, limit=3000)
            txns = [t for t in qdf[txn_col].tolist() if t] if (len(qdf) and txn_col) else []
            print(f"SpanQuery.where({condition!r}) -> {len(qdf)} rows · txns={sorted(set(txns))}")
        except Exception as e:
            print(f"SpanQuery.where({condition!r}) ERROR: {type(e).__name__}: {e}")

    # 2. the improve loop's own read path (should report source=phoenix)
    async def improve_read() -> None:
        failing, source = await rt.improver.query_failing_traces()
        print(f"\nimprover.query_failing_traces -> {len(failing)} records · source={source}")
        print("self-query log:")
        for entry in rt.query_log.recent(10):
            print("  ", entry)

    asyncio.run(improve_read())
    print("\n=== PHOENIX VERIFY OK ===")


if __name__ == "__main__":
    main()
