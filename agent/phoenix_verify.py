"""Actually run Arize Phoenix: launch it, export ADK/OpenInference spans via OTLP,
confirm they land, and confirm the USP SpanQuery returns the failing traces."""
import asyncio
import os
import time


async def _run(investigate):
    for tid in ["TXN-9F3A21", "TXN-9F39E1", "TXN-9F3A18", "TXN-9F3A09", "TXN-9F39F4"]:
        await investigate(tid)


def main():
    import phoenix as px
    session = px.launch_app(port=6006, run_in_thread=True)
    print("Phoenix UI:", getattr(session, "url", "http://localhost:6006"))
    os.environ["PHOENIX_COLLECTOR_ENDPOINT"] = "http://localhost:6006"
    time.sleep(2)

    from fraudlens_agent.tracing import setup_tracing
    from fraudlens_agent.pipeline import investigate
    print("setup_tracing:", setup_tracing())

    asyncio.run(_run(investigate))

    from opentelemetry import trace as ot
    tp = ot.get_tracer_provider()
    if hasattr(tp, "force_flush"):
        tp.force_flush()
    time.sleep(5)  # let the batch exporter ship + Phoenix ingest

    from phoenix.client import Client
    c = Client()
    df = c.spans.get_spans_dataframe(project_name="fraudlens-prod", limit=3000)
    print("\nTOTAL spans ingested by Phoenix:", len(df))
    cols = list(df.columns)
    rc_col = next((col for col in cols if col.endswith("eval.reason_code")), None)
    txn_col = next((col for col in cols if col.endswith("fraudlens.txn")), None)
    kind_col = next((col for col in cols if "span_kind" in col), None)
    print("attr columns:", rc_col, "|", txn_col, "|", kind_col)

    if rc_col:
        sub = df[df[rc_col].notna()]
        print(f"\ninvestigation spans carrying eval.reason_code: {len(sub)}")
        show = [x for x in [txn_col, rc_col] if x]
        print(sub[show].to_string(index=False) if show else "(no cols)")

    from phoenix.trace.dsl import SpanQuery
    for cond in ["eval.reason_code < 0.85", "attributes['eval.reason_code'] < 0.85"]:
        try:
            q = SpanQuery().where(cond)
            qdf = c.spans.get_spans_dataframe(query=q, project_name="fraudlens-prod", limit=3000)
            print(f"\nSpanQuery.where({cond!r}) -> {len(qdf)} failing rows")
            if len(qdf) and txn_col and txn_col in qdf.columns:
                print("  txns:", [t for t in qdf[txn_col].tolist() if t])
        except Exception as e:
            print(f"SpanQuery.where({cond!r}) ERROR: {type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
