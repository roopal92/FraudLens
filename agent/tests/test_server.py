"""Contract tests against the ASGI app (httpx, no network)."""
import httpx
import pytest

from fraudlens_agent import domain
from fraudlens_agent.server import create_app

from .conftest import make_settings


@pytest.fixture
async def client():
    app = create_app(make_settings())
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            yield c


async def test_healthz_shape(client):
    r = await client.get("/healthz")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["mode"] == "offline-deterministic"
    assert body["degraded"] is False and body["fallback_count"] == 0
    tracing = body["tracing"]
    assert set(tracing) == {"phoenix", "endpoint", "project", "spans", "export_errors"}
    assert tracing["phoenix"] is False  # not configured -> honestly false
    assert body["sse"] == {"subscribers": 0, "dropped": 0}
    assert body["investigations"] == 0
    assert body["policy_version"] == "v2.4.0"


async def test_queue_has_contract_fields_and_no_labels(client):
    r = await client.get("/api/queue")
    assert r.status_code == 200
    items = r.json()
    assert len(items) == 6
    assert {t["id"] for t in items} >= {"TXN-9F3A21", "TXN-9F39C7"}
    required = {"id", "amount", "channel", "payer", "payer_vpa", "payee", "payee_vpa",
                "new_beneficiary", "device_new", "sim_swap"}
    for t in items:
        assert required.issubset(t.keys())
        assert "expected_verdict" not in t and "expected" not in t


async def test_investigate_known_and_unknown(client):
    r = await client.post("/api/investigate", json={"txn_id": "TXN-9F3A21"})
    assert r.status_code == 200
    rec = r.json()
    assert rec["txn"] == "TXN-9F3A21" and rec["verdict"]["verdict"] == "block"
    assert "expected_verdict" not in str(rec)

    r404 = await client.post("/api/investigate", json={"txn_id": "TXN-NOPE"})
    assert r404.status_code == 404
    assert r404.json() == {"detail": "unknown transaction: TXN-NOPE"}

    r422 = await client.post("/api/investigate", json={})
    assert r422.status_code == 422


async def test_investigation_detail(client):
    r = await client.get("/api/investigation/TXN-9F3A21")
    assert r.status_code == 200
    d = r.json()
    assert d["id"] == "TXN-9F3A21"
    assert d["utr"].startswith("UPI/") and len(d["utr"].split("/")[1]) == 12
    td = d["traceDetail"]
    assert td["cost"] is None  # unknown -> null, never fabricated
    assert isinstance(td["spans"], list) and len(td["spans"]) > 0  # REAL captured spans
    names = {s["name"] for s in td["spans"]}
    assert {"investigation", "rules.evaluate", "policy.search"}.issubset(names)
    for s in td["spans"]:
        assert s["ms"] >= 0 and s["t0"] >= 0
    graph = d["graph"]
    node_ids = {n["id"] for n in graph["nodes"]}
    assert "quickkart9981@okaxis" in node_ids        # the real payee node
    assert any(n["type"] == "mule" for n in graph["nodes"])  # the real BFS path

    clauses = d["retrieved_clauses"]                 # record shape exposed on the detail
    assert isinstance(clauses, list) and clauses
    cites = d["policy_cites"]
    assert [c["id"] for c in cites] == [f"policy.yaml {cid}" for cid in clauses]
    for cid, cite in zip(clauses, cites, strict=True):
        assert cite["t"] == domain.CLAUSES[cid].title
        assert cite["text"] == domain.CLAUSES[cid].text  # actual clause text from the corpus
        assert cite["ver"] == d["config_version"]

    r404 = await client.get("/api/investigation/TXN-NOPE")
    assert r404.status_code == 404


async def test_traces_n_clamping(client):
    for _ in range(3):
        await client.post("/api/investigate", json={"txn_id": "TXN-9F39F4"})
    assert len((await client.get("/api/traces?n=2")).json()) == 2
    assert len((await client.get("/api/traces?n=0")).json()) >= 1      # clamped up to 1
    assert (await client.get("/api/traces?n=999999")).status_code == 200  # clamped to cap
    assert (await client.get("/api/traces?n=abc")).status_code == 422


async def test_approve_cold_is_409(client):
    r = await client.post("/api/improve/approve", json={"proposal_id": "IMP-XXXX"})
    assert r.status_code == 409
    assert r.json() == {"detail": "no pending proposal"}


async def test_approve_stale_proposal_is_409():
    """A pending proposal whose from_version no longer matches the active policy must 409."""
    app = create_app(make_settings())
    async with app.router.lifespan_context(app):
        rt = app.state.rt
        rt.policy.set_pending({
            "id": "IMP-STAL", "from_version": "v1.0.0", "to_version": "v1.0.1",
            "failing_count": 1, "affected": ["TXN-9F3A21"],
            "config": domain.PolicyConfig(version="v1.0.1"),
            "rails_passed": True, "experiment": None, "summary": "stale proposal", "payload": {},
        })
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            r = await c.post("/api/improve/approve", json={"proposal_id": "IMP-STAL"})
            assert r.status_code == 409
            assert r.json() == {"detail": "proposal was computed against a stale policy version"}
        assert rt.policy.current.version == "v2.4.0"  # nothing applied


async def test_improve_flow_and_policy_history(client):
    for tid in ("TXN-9F3A21", "TXN-9F39E1"):
        await client.post("/api/investigate", json={"txn_id": tid})

    proposal = (await client.post("/api/improve/propose")).json()
    assert proposal["awaiting_approval"] is True

    wrong = await client.post("/api/improve/approve", json={"proposal_id": "IMP-WRONG"})
    assert wrong.status_code == 409
    assert wrong.json() == {"detail": "proposal_id mismatch"}

    ok = await client.post("/api/improve/approve", json={"proposal_id": proposal["id"]})
    assert ok.status_code == 200
    applied = ok.json()
    assert applied["applied_version"] == "v2.4.1"
    assert applied["reason_code_after"] >= 0.85

    history = (await client.get("/api/policy/history")).json()
    assert [h["version"] for h in history] == ["v2.4.0", "v2.4.1"]
    assert history[1]["proposal_id"] == proposal["id"]

    imp_history = (await client.get("/api/improve/history")).json()
    assert imp_history[0]["id"] == proposal["id"]
    assert imp_history[0]["status"] == "applied"
    assert imp_history[0]["applied_at"] is not None

    policy = (await client.get("/api/policy")).json()
    assert policy["version"] == "v2.4.1"
    assert "§9" in policy["reason_code_clauses"]
    assert policy["require_clause"] == "§9"

    queries = (await client.get("/api/phoenix/queries")).json()
    assert len(queries) >= 1  # the failing-trace read was logged (source: store offline)
    assert all(q["source"] in ("phoenix", "store") for q in queries)


async def test_decisions_roundtrip(client):
    r = await client.post("/api/decisions",
                          json={"txn_id": "TXN-9F3A21", "action": "block", "note": "confirmed mule"})
    assert r.status_code == 200
    decision = r.json()
    assert decision["id"].startswith("DEC-")
    assert decision["action"] == "block" and decision["note"] == "confirmed mule"
    assert decision["policy_version"] == "v2.4.0"

    listed = (await client.get("/api/decisions?n=10")).json()
    assert listed[0]["id"] == decision["id"]

    assert (await client.post("/api/decisions",
                              json={"txn_id": "TXN-NOPE", "action": "block"})).status_code == 404
    assert (await client.post("/api/decisions",
                              json={"txn_id": "TXN-9F3A21", "action": "yolo"})).status_code == 422


async def test_no_200_with_error_body(client):
    """Contract: errors are HTTP status codes, never 200 + {'error': ...}."""
    r = await client.get("/api/investigation/TXN-NOPE")
    assert r.status_code == 404 and "error" not in r.json()
