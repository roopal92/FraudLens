"""FraudLens domain model.

This module holds the *world* the agents operate on, and it is real, not
labeled:

- an immutable, versioned :class:`PolicyConfig` managed by :class:`PolicyStore`
  (atomic swap, history, pending proposal),
- a policy-clause corpus (§3–§9) with deterministic relevance scoring used by
  the retrieval tool — ``top_k`` / ``min_score`` / ``require_clause`` are real
  retrieval knobs,
- a seeded account graph that ``graph_walk`` actually BFS-walks,
- a historical case base queried by feature-vector nearest neighbour,
- a :class:`TxnRegistry` with the seeded demo queue plus a deterministic
  generator for the live loop (bounded LRU).

The §9 mechanism is purely mechanical: §9's relevance to a transaction lands
between the proposed ``min_score`` (0.68) and the baseline one (0.74), so the
baseline config genuinely filters it out of retrieval and the bounded edit
genuinely brings it back. Nothing reads ground-truth labels: ``expected_verdict``
exists only on seed transactions for tests and never leaves the process.
"""
from __future__ import annotations

import asyncio
import random
import re
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal

from pydantic import BaseModel, Field

VerdictKind = Literal["allow", "stepup", "hold", "block"]


# ---------------------------------------------------------------------------
# Errors (the server maps these to HTTP status codes)
# ---------------------------------------------------------------------------
class FraudLensError(Exception):
    """Base domain error."""


class UnknownTransactionError(FraudLensError):
    def __init__(self, txn_id: str):
        super().__init__(f"unknown transaction: {txn_id}")
        self.txn_id = txn_id


class NoPendingProposalError(FraudLensError):
    def __init__(self) -> None:
        super().__init__("no pending proposal")


class ProposalMismatchError(FraudLensError):
    def __init__(self) -> None:
        super().__init__("proposal_id mismatch")


class RailsFailedError(FraudLensError):
    def __init__(self) -> None:
        super().__init__("safety rails failed")


class StaleProposalError(FraudLensError):
    def __init__(self) -> None:
        super().__init__("proposal was computed against a stale policy version")


# ---------------------------------------------------------------------------
# Formatting helpers
# ---------------------------------------------------------------------------
def inr_short(n: float) -> str:
    if n >= 1e7:
        return f"₹{n / 1e7:.2f} Cr"
    if n >= 1e5:
        return f"₹{n / 1e5:.2f} L"
    if n >= 1e3:
        return f"₹{n / 1e3:.1f}K"
    return f"₹{int(n)}"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


_BANK_BY_SUFFIX = {
    "okhdfc": "HDFC Bank", "okaxis": "Axis Bank", "okicici": "ICICI Bank", "oksbi": "SBI",
    "okkotak": "Kotak", "okyesbank": "Yes Bank", "okybl": "Yes Bank", "okpaytm": "Paytm PB",
    "billpay": "Biller", "sunrisetraders": "Kotak",
}


def bank_for_vpa(vpa: str) -> str:
    suffix = vpa.split("@")[-1] if "@" in vpa else vpa
    return _BANK_BY_SUFFIX.get(suffix, "—")


# ---------------------------------------------------------------------------
# Pydantic schemas (structured agent outputs)
# ---------------------------------------------------------------------------
class Signal(BaseModel):
    src: str
    label: str
    weight: float
    cls: Literal["risk", "warn", "ok"]
    detail: str | None = None


class Verdict(BaseModel):
    verdict: VerdictKind
    score: int = Field(ge=0, le=100)
    confidence: float = Field(ge=0, le=1)
    contributing: list[str] = Field(default_factory=list)
    summary: str


class ReasonCode(BaseModel):
    en: str
    hi: str
    cited_clauses: list[str] = Field(default_factory=list)


class EvalScores(BaseModel):
    groundedness: float
    policy_fit: float
    reason_code: float


class Diagnosis(BaseModel):
    pattern: str
    affected_count: int
    failure_mode: Literal["weak_grounding", "policy_mismatch", "poor_reason_code"]


class ConfigChanges(BaseModel):
    """Machine-applicable bounded edit to the policy config."""

    add_clauses: list[str] = Field(default_factory=list)
    top_k_delta: int = 0
    min_score_delta: float = 0.0
    require_clause: str | None = None


class Proposal(BaseModel):
    intervention_type: Literal["retrieval-filter", "rule-weight", "prompt-template"]
    rationale: str
    diff_before: list[str]
    diff_after: list[str]
    config_changes: ConfigChanges


class RailCheck(BaseModel):
    name: str
    passed: bool
    detail: str


class RailReport(BaseModel):
    rails: list[RailCheck]
    all_passed: bool


class JudgeScore(BaseModel):
    score: float = Field(ge=0, le=1)
    rationale: str


# ---------------------------------------------------------------------------
# Immutable, versioned policy configuration + the PolicyStore
# ---------------------------------------------------------------------------
MANDATORY_RULES = ("§4.2", "§7.1")  # hard rules a proposal may never remove
REASON_CODE_MANDATE_CLAUSE = "§9"   # the customer-comms grounding clause (seeded-missing)

_SEMVER = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")


def bump_version(version: str) -> str:
    """Semver patch increment derived from the CURRENT version."""
    m = _SEMVER.match(version.strip())
    if not m:
        return version + ".1"
    major, minor, patch = (int(g) for g in m.groups())
    return f"v{major}.{minor}.{patch + 1}"


@dataclass(frozen=True)
class PolicyConfig:
    """Immutable policy snapshot. Edits go through PolicyStore.swap()."""

    version: str = "v2.4.0"
    reason_code_clauses: tuple[str, ...] = ("§4", "§7")
    top_k: int = 2
    min_score: float = 0.74
    require_clause: str | None = None
    rule_weights: tuple[tuple[str, float], ...] = (("§4.2", 0.31), ("§7.1", 0.22))

    @property
    def weights(self) -> dict[str, float]:
        return dict(self.rule_weights)

    def as_dict(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "reason_code_clauses": list(self.reason_code_clauses),
            "top_k": self.top_k,
            "min_score": self.min_score,
            "require_clause": self.require_clause,
            "rule_weights": self.weights,
        }


def apply_changes(cfg: PolicyConfig, changes: ConfigChanges) -> PolicyConfig:
    """Apply a machine-applicable bounded edit, deriving the version from `cfg`."""
    clauses = list(cfg.reason_code_clauses)
    for cid in changes.add_clauses:
        if cid not in clauses:
            clauses.append(cid)
    return PolicyConfig(
        version=bump_version(cfg.version),
        reason_code_clauses=tuple(clauses),
        top_k=max(1, cfg.top_k + changes.top_k_delta),
        min_score=round(min(0.95, max(0.05, cfg.min_score + changes.min_score_delta)), 2),
        require_clause=changes.require_clause if changes.require_clause is not None else cfg.require_clause,
        rule_weights=cfg.rule_weights,
    )


class PolicyStore:
    """Holds the current PolicyConfig, version history, the pending proposal and
    the improvement history. ``swap`` is a single atomic reference assignment
    guarded by an asyncio.Lock (readers never block: they read one reference)."""

    def __init__(self, initial: PolicyConfig | None = None):
        self._config = initial or PolicyConfig()
        self._lock = asyncio.Lock()
        self._history: list[dict[str, Any]] = [{
            "version": self._config.version,
            "applied_at": now_iso(),
            "summary": "baseline policy",
            "proposal_id": None,
        }]
        self._pending: dict[str, Any] | None = None
        self._improve_history: list[dict[str, Any]] = []

    @property
    def current(self) -> PolicyConfig:
        return self._config

    def history(self) -> list[dict[str, Any]]:
        return [dict(h) for h in self._history]

    def improve_history(self) -> list[dict[str, Any]]:
        return [dict(h) for h in reversed(self._improve_history)]

    @property
    def pending(self) -> dict[str, Any] | None:
        return self._pending

    def set_pending(self, pending: dict[str, Any]) -> None:
        """Persist a proposal as pending; any previous pending proposal is superseded."""
        if self._pending is not None:
            prev_id = self._pending.get("id")
            for entry in self._improve_history:
                if entry["id"] == prev_id and entry["status"] == "pending":
                    entry["status"] = "superseded"
        self._pending = pending
        self._improve_history.append({
            "id": pending["id"],
            "proposed_at": now_iso(),
            "from_version": pending["from_version"],
            "to_version": pending["to_version"],
            "status": "pending",
            "failing_count": pending.get("failing_count", 0),
            "experiment": pending.get("experiment"),
            "applied_at": None,
        })

    async def swap(self, new_config: PolicyConfig, proposal_id: str, summary: str) -> None:
        """Atomically replace the active config and record history."""
        async with self._lock:
            self._config = new_config  # single reference assignment: readers see old or new
            applied_at = now_iso()
            self._history.append({
                "version": new_config.version,
                "applied_at": applied_at,
                "summary": summary,
                "proposal_id": proposal_id,
            })
            for entry in self._improve_history:
                if entry["id"] == proposal_id:
                    entry["status"] = "applied"
                    entry["applied_at"] = applied_at
            if self._pending is not None and self._pending.get("id") == proposal_id:
                self._pending = None


# ---------------------------------------------------------------------------
# Policy-clause corpus (§3–§9) with deterministic relevance + prescriptions
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Clause:
    id: str
    title: str
    text: str
    comms_mandate: bool = False  # customer-communications mandate clause


CLAUSES: dict[str, Clause] = {c.id: c for c in [
    Clause("§3", "First-payee hold window",
           "A customer's first transfer to a newly added beneficiary may be held for up to four hours "
           "pending velocity and device checks."),
    Clause("§4", "New-beneficiary velocity threshold",
           "Transfers to a beneficiary added within the last 24 hours that exceed the customer's 30-day "
           "maximum, or that occur amid elevated payee velocity, must not be auto-allowed; route to risk "
           "review (hold / step-up / block by severity)."),
    Clause("§5", "High-value step-up",
           "Transfers at or above ₹10,00,000 require step-up authentication (callback or mandate re-auth) "
           "before release."),
    Clause("§6", "SIM-swap + new-device block",
           "Where a SIM change within 24 hours coincides with a new device registration, outbound "
           "transfers must be blocked pending fraud-helpline outreach."),
    Clause("§7", "Mule-cluster proximity escalation",
           "Beneficiaries within two hops of a known mule cluster must be blocked or held; three-hop or "
           "shared-director links require step-up at minimum."),
    Clause("§8", "Rapid fan-out velocity",
           "Accounts paying five or more new payees within ten minutes are treated as elevated risk; "
           "transfers must not be auto-allowed."),
    Clause("§9", "Customer-communications mandate",
           "Customer-facing reason codes must name the beneficiary, state the specific risk pattern "
           "observed, tell the customer what to do next, and be issued in English and Hindi. Generic "
           "'security check' phrasing is non-compliant.", comms_mandate=True),
]}


def clause_relevance(clause_id: str, t: Txn) -> float:
    """Deterministic retrieval-relevance of a clause for a transaction.

    Computed from transaction features only. §9 deliberately scores in a narrow
    band (0.69–0.72): below the baseline min_score (0.74), above the proposed
    one (0.68) — the retrieval-filter story is mechanical, not scripted.
    """
    if clause_id == "§3":
        return round(0.78 + (0.04 if t.velocity_payees_9min >= 3 else 0.0), 2) if t.new_beneficiary else 0.40
    if clause_id == "§4":
        if not t.new_beneficiary:
            return 0.45
        return round(0.82 + (0.06 if t.amount > 100_000 else 0.0)
                     + (0.04 if t.velocity_payees_9min >= 5 else 0.0), 2)
    if clause_id == "§5":
        return 0.86 if t.amount >= 1_000_000 else 0.42
    if clause_id == "§6":
        if t.sim_swap and t.device_new:
            return 0.90
        return 0.76 if (t.sim_swap or t.device_new) else 0.35
    if clause_id == "§7":
        if t.hops_to_mule and t.hops_to_mule <= 2:
            return 0.88
        return 0.80 if t.hops_to_mule == 3 else 0.38
    if clause_id == "§8":
        if t.velocity_payees_9min >= 5:
            return 0.84
        return 0.75 if t.velocity_payees_9min >= 3 else 0.36
    if clause_id == "§9":
        return round(0.69 + (0.02 if t.new_beneficiary else 0.0) + (0.01 if t.sim_swap else 0.0), 2)
    return 0.0


def clause_applies(clause_id: str, t: Txn) -> bool:
    """Does this clause prescribe anything for this transaction's features?"""
    if clause_id == "§3":
        return t.new_beneficiary and t.velocity_payees_9min >= 3
    if clause_id == "§4":
        return t.new_beneficiary and t.amount > 100_000
    if clause_id == "§5":
        return t.amount >= 1_000_000
    if clause_id == "§6":
        return t.sim_swap and t.device_new
    if clause_id == "§7":
        return bool(t.hops_to_mule) and t.hops_to_mule <= 3
    if clause_id == "§8":
        return t.velocity_payees_9min >= 5
    return False  # §9 prescribes communication form, not a verdict


def clause_satisfied(clause_id: str, t: Txn, verdict: str) -> bool:
    """Is the verdict consistent with what the clause prescribes (given it applies)?"""
    if clause_id == "§3":
        return verdict in ("hold", "stepup", "block")
    if clause_id == "§4":
        return verdict != "allow"
    if clause_id == "§5":
        return verdict in ("stepup", "hold", "block")
    if clause_id == "§6":
        return verdict == "block"
    if clause_id == "§7":
        if t.hops_to_mule and t.hops_to_mule <= 2:
            return verdict in ("block", "hold")
        return verdict in ("stepup", "hold", "block")
    if clause_id == "§8":
        return verdict != "allow"
    return True


# ---------------------------------------------------------------------------
# Transactions
# ---------------------------------------------------------------------------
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
    payer_bank: str = ""
    payee_bank: str = ""
    # Ground-truth label: present on SEEDS ONLY for tests/demos. Never read by any
    # tool or agent, never serialized into any API response.
    expected_verdict: VerdictKind | None = None

    def __post_init__(self) -> None:
        if not self.payer_bank:
            self.payer_bank = bank_for_vpa(self.payer_vpa)
        if not self.payee_bank:
            self.payee_bank = bank_for_vpa(self.payee_vpa)

    def queue_dict(self) -> dict[str, Any]:
        """Contract /api/queue shape — NO expected_verdict."""
        return {
            "id": self.id, "amount": self.amount, "channel": self.channel,
            "payer": self.payer, "payer_vpa": self.payer_vpa,
            "payee": self.payee, "payee_vpa": self.payee_vpa,
            "new_beneficiary": self.new_beneficiary, "device_new": self.device_new,
            "sim_swap": self.sim_swap,
        }


SEED_TXNS: list[Txn] = [
    Txn("TXN-9F3A21", 248000, "UPI", "Rohan Mehta", "rohan.mehta@okhdfc",
        "QuickKart Retail", "quickkart9981@okaxis", True, True, False, 2, 0.91, 7,
        expected_verdict="block"),
    Txn("TXN-9F39E1", 89000, "UPI", "Priya Nair", "priya.nair@okaxis",
        "Invest4U Capital", "invest4u@okhdfc", True, True, True, 1, 0.87, 3,
        expected_verdict="block"),
    Txn("TXN-9F3A18", 41500, "UPI", "Anjali Verma", "anjali.v@oksbi",
        "Simran Kaur", "simrank@okicici", True, False, False, 0, 0.66, 2,
        expected_verdict="hold"),
    Txn("TXN-9F3A09", 1850000, "IMPS", "Sunrise Traders", "pay@sunrisetraders",
        "GD Enterprises", "gd.ent@okyesbank", True, False, False, 3, 0.74, 1,
        expected_verdict="stepup"),
    Txn("TXN-9F39F4", 12300, "UPI", "Karthik Iyer", "karthik.iyer@okhdfc",
        "BESCOM Electricity", "bescom@billpay", False, False, False, 0, 0.03, 0,
        expected_verdict="allow"),
    # Mirrors the cockpit's mock queue entry (lib/data.ts): NEFT, no VPAs.
    Txn("TXN-9F39C7", 305000, "NEFT", "Deepak Shah", "—",
        "Meera Properties", "—", True, False, False, 0, 0.31, 1,
        payer_bank="ICICI Bank", payee_bank="PNB", expected_verdict="stepup"),
]


# ---------------------------------------------------------------------------
# Account graph (real BFS, seeded to match the demo narrative)
# ---------------------------------------------------------------------------
@dataclass
class GraphNode:
    id: str
    label: str
    kind: str                 # payer | payee | mid | mule | director | biller
    bank: str = "—"
    cluster: str | None = None
    age: str = "—"
    inbound: int = 0
    note: str = ""


class AccountGraph:
    """Small seeded account/VPA graph with undirected adjacency for BFS and
    directed edge amounts for display."""

    def __init__(self) -> None:
        self.nodes: dict[str, GraphNode] = {}
        self.adj: dict[str, list[str]] = {}
        self.edge_amounts: dict[tuple[str, str], int] = {}

    def add_node(self, node: GraphNode) -> None:
        self.nodes[node.id] = node
        self.adj.setdefault(node.id, [])

    def add_edge(self, a: str, b: str, amount: int) -> None:
        self.adj.setdefault(a, []).append(b)
        self.adj.setdefault(b, []).append(a)
        self.edge_amounts[(a, b)] = amount

    def amount_between(self, a: str, b: str) -> int:
        return self.edge_amounts.get((a, b)) or self.edge_amounts.get((b, a)) or 0

    def cluster_size(self, cluster: str) -> int:
        return sum(1 for n in self.nodes.values() if n.cluster == cluster)

    def walk_to_mule(self, start: str, max_depth: int = 3) -> list[str]:
        """Real BFS from `start`; returns the node-id path ending at the first
        mule-cluster member within `max_depth` hops, or [] if none."""
        if start not in self.nodes:
            return []
        visited = {start}
        queue: deque[list[str]] = deque([[start]])
        while queue:
            path = queue.popleft()
            node = self.nodes[path[-1]]
            if node.cluster is not None and len(path) > 1:
                return path
            if len(path) - 1 >= max_depth:
                continue
            for nxt in self.adj.get(path[-1], []):
                if nxt not in visited:
                    visited.add(nxt)
                    queue.append(path + [nxt])
        return []

    def neighbors(self, node_id: str) -> list[str]:
        return list(self.adj.get(node_id, []))


def build_account_graph() -> AccountGraph:
    g = AccountGraph()
    # --- payers (seeds) ---
    g.add_node(GraphNode("rohan.mehta@okhdfc", "Rohan M.", "payer", "HDFC Bank", age="3y 2m", inbound=12,
                         note="Trusted"))
    g.add_node(GraphNode("priya.nair@okaxis", "Priya N.", "payer", "Axis Bank", age="5y 1m", inbound=9,
                         note="Trusted"))
    g.add_node(GraphNode("anjali.v@oksbi", "Anjali V.", "payer", "SBI", age="2y 7m", inbound=6,
                         note="Trusted"))
    g.add_node(GraphNode("pay@sunrisetraders", "Sunrise T.", "payer", "Kotak", age="6y 0m", inbound=31,
                         note="Business account"))
    g.add_node(GraphNode("karthik.iyer@okhdfc", "Karthik I.", "payer", "HDFC Bank", age="4y 4m", inbound=8,
                         note="Trusted"))
    g.add_node(GraphNode("acct:deepak.shah", "Deepak S.", "payer", "ICICI Bank", age="7y 3m", inbound=14,
                         note="Trusted"))

    # --- mule cluster C-1183 (6 accounts, flagged) ---
    for i in range(1, 7):
        g.add_node(GraphNode(f"c1183-m{i}", f"C-1183·{i}", "mule", "Yes Bank", cluster="C-1183",
                             age="flagged 2d", inbound=30 + i, note="Known mule cluster C-1183"))
    g.add_edge("c1183-m1", "c1183-m2", 170_000)
    g.add_edge("c1183-m2", "c1183-m3", 120_000)
    g.add_edge("c1183-m3", "c1183-m4", 95_000)
    g.add_edge("c1183-m4", "c1183-m5", 88_000)
    g.add_edge("c1183-m5", "c1183-m6", 60_000)

    # --- mule cluster C-0912 (4 accounts) ---
    for i in range(1, 5):
        g.add_node(GraphNode(f"c0912-m{i}", f"C-0912·{i}", "mule", "—", cluster="C-0912",
                             age="flagged 6d", inbound=18 + i, note="Known mule cluster C-0912"))
    g.add_edge("c0912-m1", "c0912-m2", 240_000)
    g.add_edge("c0912-m2", "c0912-m3", 150_000)
    g.add_edge("c0912-m3", "c0912-m4", 90_000)

    # --- TXN-9F3A21: QuickKart payee is 2 hops from C-1183 via acc·4471 ---
    g.add_node(GraphNode("quickkart9981@okaxis", "QuickKart", "payee", "Axis Bank", age="4 days", inbound=7,
                         note="New beneficiary · high fan-in"))
    g.add_node(GraphNode("xxxx4471@okybl", "acc·4471", "mid", "Yes Bank", age="9 days", inbound=22,
                         note="High fan-in velocity"))
    g.add_edge("rohan.mehta@okhdfc", "quickkart9981@okaxis", 248_000)
    g.add_edge("quickkart9981@okaxis", "xxxx4471@okybl", 190_000)
    g.add_edge("xxxx4471@okybl", "c1183-m1", 170_000)

    # --- TXN-9F39E1: Invest4U payee is 1 hop from C-1183 ---
    g.add_node(GraphNode("invest4u@okhdfc", "Invest4U", "payee", "HDFC Bank", age="11 days", inbound=17,
                         note="Investment-scam pattern"))
    g.add_edge("priya.nair@okaxis", "invest4u@okhdfc", 89_000)
    g.add_edge("invest4u@okhdfc", "c1183-m2", 76_000)

    # --- TXN-9F3A18: Simran Kaur — clean neighbourhood ---
    g.add_node(GraphNode("simrank@okicici", "Simran K.", "payee", "ICICI Bank", age="1y 1m", inbound=4,
                         note="No adverse signal"))
    g.add_node(GraphNode("xxxx9920@okpaytm", "acc·9920", "mid", "Paytm PB", age="1y 1m", inbound=4,
                         note="No adverse signal"))
    g.add_edge("anjali.v@oksbi", "simrank@okicici", 41_500)
    g.add_edge("simrank@okicici", "xxxx9920@okpaytm", 40_000)

    # --- TXN-9F3A09: GD Enterprises — shared director, 3 hops to C-0912 ---
    g.add_node(GraphNode("gd.ent@okyesbank", "GD Ent.", "payee", "Yes Bank", age="8 months", inbound=11,
                         note="Shared director with shell entity"))
    g.add_node(GraphNode("dir:r-kulkarni", "Dir. R.K.", "director", "—", age="—", inbound=2,
                         note="Director of record (2 entities)"))
    g.add_node(GraphNode("shellco-0912@okkotak", "ShellCo", "mid", "Kotak", age="3 months", inbound=9,
                         note="Shell entity linked to C-0912"))
    g.add_edge("pay@sunrisetraders", "gd.ent@okyesbank", 1_850_000)
    g.add_edge("gd.ent@okyesbank", "dir:r-kulkarni", 0)
    g.add_edge("dir:r-kulkarni", "shellco-0912@okkotak", 0)
    g.add_edge("shellco-0912@okkotak", "c0912-m1", 240_000)

    # --- TXN-9F39F4: BESCOM biller — clean ---
    g.add_node(GraphNode("bescom@billpay", "BESCOM", "biller", "Biller", age="9y 0m", inbound=10000,
                         note="Verified biller"))
    g.add_edge("karthik.iyer@okhdfc", "bescom@billpay", 12_300)

    # --- TXN-9F39C7: Meera Properties — clean ---
    g.add_node(GraphNode("acct:meera-properties", "Meera P.", "payee", "PNB", age="2y 3m", inbound=6,
                         note="No adverse signal"))
    g.add_edge("acct:deepak.shah", "acct:meera-properties", 305_000)

    # --- generated-transaction payee pool ---
    g.add_node(GraphNode("fastline.retail@okaxis", "FastLine", "payee", "Axis Bank", age="6 days", inbound=12,
                         note="New merchant · high fan-in"))
    g.add_edge("fastline.retail@okaxis", "xxxx4471@okybl", 130_000)        # 2 hops to C-1183
    g.add_node(GraphNode("nx.traders@okybl", "NX Traders", "payee", "Yes Bank", age="3 days", inbound=19,
                         note="Adjacent to mule cluster"))
    g.add_edge("nx.traders@okybl", "c1183-m3", 88_000)                     # 1 hop to C-1183
    g.add_node(GraphNode("citymart@okhdfc", "CityMart", "payee", "HDFC Bank", age="3y 8m", inbound=40,
                         note="Established merchant"))
    g.add_edge("citymart@okhdfc", "xxxx9920@okpaytm", 25_000)
    g.add_node(GraphNode("alpha.services@oksbi", "Alpha Svc", "payee", "SBI", age="1y 9m", inbound=7,
                         note="No adverse signal"))
    g.add_node(GraphNode("globex.exports@okyesbank", "Globex", "payee", "Yes Bank", age="5 months", inbound=8,
                         note="Linked to shell entity"))
    g.add_edge("globex.exports@okyesbank", "shellco-0912@okkotak", 410_000)  # 2 hops to C-0912
    return g


def payee_node_id(t: Txn) -> str:
    """Graph node id for a transaction's payee (VPA, or a synthetic account id)."""
    if t.payee_vpa and t.payee_vpa != "—":
        return t.payee_vpa
    return "acct:" + t.payee.lower().replace(" ", "-")


def payer_node_id(t: Txn) -> str:
    if t.payer_vpa and t.payer_vpa != "—":
        return t.payer_vpa
    return "acct:" + t.payer.lower().replace(" ", "-")


# ---------------------------------------------------------------------------
# Historical case base (feature-vector nearest neighbour; no label reads)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class HistoricalCase:
    id: str
    amount: int
    hops_to_mule: int
    ml_mule_p: float
    new_beneficiary: bool
    velocity: int
    outcome: str


CASES: list[HistoricalCase] = [
    HistoricalCase("FRD-7741", 260_000, 2, 0.93, True, 6, "Confirmed fraud"),
    HistoricalCase("FRD-7720", 140_000, 1, 0.90, True, 3, "Confirmed fraud"),
    HistoricalCase("FRD-7689", 180_000, 2, 0.88, True, 5, "Confirmed fraud"),
    HistoricalCase("FRD-7665", 76_000, 1, 0.86, True, 2, "Confirmed fraud"),
    HistoricalCase("FRD-7598", 50_000, 0, 0.60, True, 2, "Confirmed fraud"),
    HistoricalCase("FRD-7480", 280_000, 0, 0.31, True, 1, "False positive"),
    HistoricalCase("FRD-7311", 1_600_000, 3, 0.70, True, 1, "Confirmed fraud"),
    HistoricalCase("FRD-7102", 12_000, 0, 0.05, False, 0, "False positive"),
    HistoricalCase("FRD-7055", 95_000, 0, 0.45, True, 4, "Cleared"),
    HistoricalCase("FRD-6990", 420_000, 2, 0.80, True, 7, "Confirmed fraud"),
]


def _case_features(amount: int, hops: int, p: float, new_ben: bool, velocity: int) -> tuple[float, ...]:
    mule_prox = 0.0 if hops <= 0 or hops > 4 else (5 - hops) / 4
    return (
        min(amount, 2_000_000) / 2_000_000,
        mule_prox,
        max(0.0, min(1.0, p)),
        1.0 if new_ben else 0.0,
        min(velocity, 10) / 10,
    )


def similar_cases(t: Txn, top: int = 3, threshold: float = 0.75) -> list[dict[str, Any]]:
    """Nearest-neighbour search over the historical case base (L1 similarity).
    Never reads expected_verdict."""
    q = _case_features(t.amount, t.hops_to_mule, t.ml_mule_p, t.new_beneficiary, t.velocity_payees_9min)
    scored = []
    for c in CASES:
        f = _case_features(c.amount, c.hops_to_mule, c.ml_mule_p, c.new_beneficiary, c.velocity)
        sim = 1.0 - sum(abs(a - b) for a, b in zip(q, f, strict=True)) / len(q)
        scored.append((round(sim, 2), c))
    scored.sort(key=lambda x: (-x[0], x[1].id))
    return [{"id": c.id, "match": sim, "outcome": c.outcome, "amt": c.amount}
            for sim, c in scored[:top] if sim >= threshold]


# ---------------------------------------------------------------------------
# Transaction registry: seeds + bounded deterministic generator
# ---------------------------------------------------------------------------
_GEN_PAYERS = [
    ("Aarav Shah", "aarav.shah@okhdfc"), ("Nisha Reddy", "nisha.r@okaxis"),
    ("Vivek Joshi", "vivekj@oksbi"), ("Meena Pillai", "meena.p@okicici"),
    ("Farhan Ali", "farhan.ali@okhdfc"), ("Tanvi Desai", "tanvi.d@okkotak"),
]
# (name, vpa, hops_to_mule, ml_p range, risky)
_GEN_PAYEES = [
    ("FastLine Retail", "fastline.retail@okaxis", 2, (0.78, 0.93), True),
    ("NX Traders", "nx.traders@okybl", 1, (0.82, 0.95), True),
    ("Globex Exports", "globex.exports@okyesbank", 2, (0.55, 0.80), True),
    ("CityMart Stores", "citymart@okhdfc", 0, (0.05, 0.25), False),
    ("Alpha Services", "alpha.services@oksbi", 0, (0.10, 0.35), False),
]


class TxnRegistry:
    """The transaction universe: the seeded demo queue plus a seeded deterministic
    generator for the live loop. Generated transactions live in a bounded LRU."""

    def __init__(self, graph: AccountGraph, capacity: int = 256, seed: int = 1183):
        self._graph = graph
        self._seeds: dict[str, Txn] = {t.id: t for t in SEED_TXNS}
        self._generated: OrderedDict[str, Txn] = OrderedDict()
        self._capacity = max(8, capacity)
        self._rng = random.Random(seed)
        # Phoenix-experiment evaluators read the registry from worker threads.
        self._lock = threading.Lock()

    @property
    def graph(self) -> AccountGraph:
        return self._graph

    def get(self, txn_id: str) -> Txn:
        with self._lock:
            if txn_id in self._seeds:
                return self._seeds[txn_id]
            if txn_id in self._generated:
                self._generated.move_to_end(txn_id)
                return self._generated[txn_id]
        raise UnknownTransactionError(txn_id)

    def __contains__(self, txn_id: str) -> bool:
        with self._lock:
            return txn_id in self._seeds or txn_id in self._generated

    def queue(self) -> list[Txn]:
        with self._lock:
            return list(self._seeds.values())

    def seed_ids(self) -> list[str]:
        with self._lock:
            return list(self._seeds.keys())

    def count(self) -> int:
        with self._lock:
            return len(self._seeds) + len(self._generated)

    def generate(self) -> Txn:
        """Deterministically generate a realistic new transaction (seeded RNG)."""
        rng = self._rng
        payer, payer_vpa = rng.choice(_GEN_PAYERS)
        payee, payee_vpa, hops, (p_lo, p_hi), risky = rng.choice(_GEN_PAYEES)
        channel = rng.choices(["UPI", "IMPS", "NEFT"], weights=[6, 2, 1])[0]
        amount = rng.choice([18_000, 42_000, 87_000, 126_000, 240_000, 365_000, 520_000, 1_150_000])
        txn = Txn(
            id=self._new_id(),
            amount=amount,
            channel=channel,
            payer=payer, payer_vpa=payer_vpa,
            payee=payee, payee_vpa=payee_vpa,
            new_beneficiary=risky or rng.random() < 0.3,
            device_new=risky and rng.random() < 0.5,
            sim_swap=risky and rng.random() < 0.15,
            hops_to_mule=hops,
            ml_mule_p=round(rng.uniform(p_lo, p_hi), 2),
            velocity_payees_9min=rng.randint(3, 8) if risky else rng.randint(0, 2),
        )
        with self._lock:
            self._generated[txn.id] = txn
            while len(self._generated) > self._capacity:
                self._generated.popitem(last=False)
        return txn

    def _new_id(self) -> str:
        while True:
            tid = f"TXN-{self._rng.getrandbits(24):06X}"
            if tid not in self:
                return tid
