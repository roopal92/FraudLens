/* ============================================================
   FraudLens — mock data layer (typed, deterministic)

   All figures illustrative. Ported from the design prototype.
   Kept deterministic (no Math.random / Date.now at module load)
   so server and first client render are byte-identical — the
   live drift happens only on the client, in lib/live.tsx.

   SEAM: when a real Arize Phoenix / OpenInference feed lands,
   this module is what gets swapped for live queries; the screens
   and the live store both read through these shapes.
   ============================================================ */

import type {
  Txn,
  Trace,
  Graph,
  Proposal,
  LabChart,
  GovData,
  PolicyVersion,
  AuditEntry,
  ProposalRecent,
  SystemStatus,
  VerdictBucket,
  EvalStat,
  EvalKey,
  LiveTrace,
  McpEntry,
  HighRiskCluster,
} from "./types";
import { EVAL_TARGETS_PCT } from "./constants";

export const inr = (n: number) => "₹" + n.toLocaleString("en-IN");
export const inrShort = (n: number) => {
  if (n >= 1e7) return "₹" + (n / 1e7).toFixed(2) + " Cr";
  if (n >= 1e5) return "₹" + (n / 1e5).toFixed(2) + " L";
  if (n >= 1e3) return "₹" + (n / 1e3).toFixed(1) + "K";
  return "₹" + n;
};

/* ---- live KPI snapshot for command center ---- */
export const KPI = {
  liveTxn: 1284, // suspicious txns in stream (last 60m)
  liveTxnDelta: +6.2,
  underInvestigation: 48230000, // ₹ value under investigation
  prevented: 112900000, // ₹ value prevented (today)
  preventedDelta: +14.1,
  queueOpen: 23,
  queueSla: 4, // breaching SLA
  autoCleared: 91.4, // % auto-resolved
};

/* ---- verdict distribution (last 24h) ---- */
export const VERDICTS: VerdictBucket[] = [
  { k: "allow", label: "Allow", n: 8642, cls: "allow" },
  { k: "stepup", label: "Step-up", n: 1207, cls: "stepup" },
  { k: "hold", label: "Hold", n: 486, cls: "hold" },
  { k: "block", label: "Block", n: 214, cls: "block" },
];

/* ---- eval health (LLM-as-judge, rolling) — targets from the shared constant ---- */
export const EVALS: Record<EvalKey, EvalStat> = {
  groundedness: { v: 91, d: +2, target: EVAL_TARGETS_PCT.groundedness },
  policyfit: { v: 86, d: -3, target: EVAL_TARGETS_PCT.policyfit }, // the soft spot the lab fixes
  reasoncode: { v: 78, d: -6, target: EVAL_TARGETS_PCT.reasoncode }, // the failing one
};

/* sparkline series (0-100) — reason-code dipping then recovering after fix */
export const EVAL_SERIES: Record<EvalKey, number[]> = {
  groundedness: [88, 89, 90, 89, 91, 90, 92, 91, 90, 91, 92, 91],
  policyfit: [90, 89, 90, 88, 87, 88, 86, 85, 86, 87, 86, 86],
  reasoncode: [86, 85, 83, 82, 80, 79, 77, 76, 78, 79, 78, 78],
};

/* ---- system status strip (demo snapshot; live pills come from /healthz) ---- */
export const SYSTEM: SystemStatus[] = [
  { id: "tracing", k: "Tracing", detail: "OpenInference", state: "ok", note: "Ingesting" },
  { id: "evals", k: "Evals", detail: "LLM-as-judge", state: "ok", note: "Live" },
  { id: "phoenix", k: "Phoenix", detail: "OTLP export", state: "ok", note: "Connected" },
  { id: "agent", k: "ADK Agent", detail: "Gemini · v4.2", state: "warn", note: "Degraded eval" },
  { id: "policy", k: "Policy", detail: "policy.yaml", state: "ok", note: "v2.4.1" },
];

/** Demo analyst identity — there is no auth/session; the cockpit acknowledges
 *  this is a fixed demo persona (single source for NavRail + audit copy). */
export const ANALYST = {
  initials: "SP",
  name: "S. Pillai",
  role: "Fraud Analyst · L2",
  demo: true,
} as const;

/* ============================================================
   transaction queue
   ============================================================ */
export const TXNS: Txn[] = [
  {
    id: "TXN-9F3A21",
    utr: "UPI/438201746623",
    amount: 248000,
    channel: "UPI",
    time: "14:32:07 IST",
    ago: "2m ago",
    payer: { name: "Rohan Mehta", vpa: "rohan.mehta@okhdfc", bank: "HDFC Bank" },
    payee: { name: "QuickKart Retail", vpa: "quickkart9981@okaxis", bank: "Axis Bank" },
    tenant: "HDFC Bank",
    device: "Android · new device",
    deviceNew: true,
    location: "Mumbai, MH · IP 49.36.x.x",
    locFlag: "Geo-velocity anomaly",
    score: 92,
    band: "High",
    conf: 0.88,
    verdict: "block",
    status: "queue",
    sla: "Breaching",
    priority: 1,
    signals: [
      { src: "Rules", label: "New beneficiary + amount > 30-day max", w: 0.31, cls: "risk" },
      { src: "ML", label: "Mule-account classifier", w: 0.27, cls: "risk", detail: "p=0.91" },
      { src: "Graph", label: "Payee 2 hops from known mule cluster", w: 0.22, cls: "risk" },
      { src: "Agent", label: "Velocity: 7 payees in 9 min", w: 0.2, cls: "warn" },
    ],
    reason_en:
      "This payment is held because the receiving account is newly linked to your profile and matches a pattern seen in recent fraud. Please confirm you know this merchant.",
    reason_hi:
      "यह भुगतान रोका गया है क्योंकि प्राप्तकर्ता खाता आपकी प्रोफ़ाइल से हाल ही में जुड़ा है और हाल के धोखाधड़ी पैटर्न से मेल खाता है। कृपया पुष्टि करें कि आप इस व्यापारी को जानते हैं।",
    agent_summary:
      "Beneficiary VPA created 4 days ago, sits two hops from a flagged mule cluster (C-1183), and received 7 inbound transfers in 9 minutes. Payer device is unrecognised and geo-velocity is inconsistent with the last login. Rules + ML + graph agree; recommend BLOCK with step-up re-verification.",
    similar: [
      { id: "FRD-7741", match: 0.93, outcome: "Confirmed fraud", amt: 195000 },
      { id: "FRD-7689", match: 0.88, outcome: "Confirmed fraud", amt: 320000 },
      { id: "FRD-7612", match: 0.81, outcome: "False positive", amt: 88000 },
    ],
    policy_cites: [
      { id: "policy.yaml §4.2", t: "New-beneficiary velocity threshold", ver: "v2.4.1" },
      { id: "policy.yaml §7.1", t: "Mule-cluster proximity escalation", ver: "v2.4.1" },
    ],
    recommend: "Block & raise step-up re-verification",
    trace: "TR-9F3A21",
  },
  {
    id: "TXN-9F3A18",
    utr: "UPI/438201746591",
    amount: 41500,
    channel: "UPI",
    time: "14:31:54 IST",
    ago: "2m ago",
    payer: { name: "Anjali Verma", vpa: "anjali.v@oksbi", bank: "SBI" },
    payee: { name: "Simran Kaur", vpa: "simrank@okicici", bank: "ICICI Bank" },
    tenant: "SBI",
    device: "iOS · known device",
    deviceNew: false,
    location: "Pune, MH · IP 103.21.x.x",
    locFlag: null,
    score: 64,
    band: "Medium",
    conf: 0.71,
    verdict: "hold",
    status: "queue",
    sla: "On track",
    priority: 2,
    signals: [
      { src: "Rules", label: "First transfer to this payee", w: 0.28, cls: "warn" },
      { src: "ML", label: "Social-engineering pattern", w: 0.24, cls: "warn", detail: "p=0.66" },
      { src: "Graph", label: "No adverse links found", w: 0.1, cls: "ok" },
      { src: "Agent", label: "Payee receives many small P2P", w: 0.18, cls: "warn" },
    ],
    reason_en:
      "We paused this transfer to confirm it is genuinely intended by you. If you initiated it, you can approve it from your app.",
    reason_hi:
      "हमने यह स्थानांतरण रोका है ताकि यह पुष्टि हो सके कि यह आपके द्वारा वास्तव में किया गया है। यदि आपने इसे शुरू किया है, तो आप इसे अपने ऐप से स्वीकृत कर सकते हैं।",
    agent_summary:
      "First-time payee with a profile consistent with collect-request social engineering, but no adverse graph links and a known device. Confidence is moderate; recommend HOLD with customer confirmation rather than block.",
    similar: [
      { id: "FRD-7702", match: 0.74, outcome: "False positive", amt: 38000 },
      { id: "FRD-7655", match: 0.69, outcome: "Confirmed fraud", amt: 52000 },
    ],
    policy_cites: [{ id: "policy.yaml §3.4", t: "First-payee hold window", ver: "v2.4.1" }],
    recommend: "Hold & request customer confirmation",
    trace: "TR-9F3A18",
  },
  {
    id: "TXN-9F3A09",
    utr: "IMPS/77120034",
    amount: 1850000,
    channel: "IMPS",
    time: "14:29:11 IST",
    ago: "5m ago",
    payer: { name: "Sunrise Traders Pvt", vpa: "pay@sunrisetraders", bank: "Kotak" },
    payee: { name: "GD Enterprises", vpa: "gd.ent@okyesbank", bank: "Yes Bank" },
    tenant: "Kotak Mahindra",
    device: "Web · corporate",
    deviceNew: false,
    location: "Surat, GJ · IP 117.96.x.x",
    locFlag: "Off-hours for this account",
    score: 78,
    band: "High",
    conf: 0.79,
    verdict: "stepup",
    status: "queue",
    sla: "On track",
    priority: 2,
    signals: [
      { src: "Rules", label: "Amount 3.2× account 90-day avg", w: 0.26, cls: "warn" },
      { src: "ML", label: "Invoice-fraud pattern", w: 0.22, cls: "warn", detail: "p=0.74" },
      { src: "Graph", label: "Payee shares director with C-0912", w: 0.3, cls: "risk" },
      { src: "Agent", label: "Beneficiary added same day", w: 0.22, cls: "warn" },
    ],
    reason_en:
      "A large business payment to a newly added account needs an extra verification step before it can proceed.",
    reason_hi:
      "एक नए जोड़े गए खाते में बड़े व्यावसायिक भुगतान को आगे बढ़ने से पहले एक अतिरिक्त सत्यापन चरण की आवश्यकता है।",
    agent_summary:
      "High-value IMPS to a same-day beneficiary that shares a director with cluster C-0912. Pattern resembles invoice-redirection fraud but payer is an established corporate with no prior incidents. Recommend STEP-UP (callback + mandate re-auth) over outright block.",
    similar: [
      { id: "FRD-7598", match: 0.85, outcome: "Confirmed fraud", amt: 2400000 },
      { id: "FRD-7531", match: 0.72, outcome: "Confirmed fraud", amt: 1600000 },
    ],
    policy_cites: [
      { id: "policy.yaml §5.6", t: "High-value corporate step-up", ver: "v2.4.1" },
      { id: "policy.yaml §7.1", t: "Shared-director cluster check", ver: "v2.4.1" },
    ],
    recommend: "Step-up: callback + mandate re-auth",
    trace: "TR-9F3A09",
  },
  {
    id: "TXN-9F39F4",
    utr: "UPI/438201746012",
    amount: 12300,
    channel: "UPI",
    time: "14:27:40 IST",
    ago: "6m ago",
    payer: { name: "Karthik Iyer", vpa: "karthik.iyer@okhdfc", bank: "HDFC Bank" },
    payee: { name: "BESCOM Electricity", vpa: "bescom@billpay", bank: "Biller" },
    tenant: "HDFC Bank",
    device: "Android · known device",
    deviceNew: false,
    location: "Bengaluru, KA · IP 49.205.x.x",
    locFlag: null,
    score: 22,
    band: "Low",
    conf: 0.94,
    verdict: "allow",
    status: "cleared",
    sla: "Cleared",
    priority: 4,
    signals: [
      { src: "Rules", label: "Recurring verified biller", w: 0.05, cls: "ok" },
      { src: "ML", label: "Normal spend profile", w: 0.04, cls: "ok", detail: "p=0.03" },
      { src: "Graph", label: "Trusted biller node", w: 0.02, cls: "ok" },
      { src: "Agent", label: "Matches monthly utility pattern", w: 0.03, cls: "ok" },
    ],
    reason_en: "Payment approved. This is a recognised recurring biller on your account.",
    reason_hi: "भुगतान स्वीकृत। यह आपके खाते पर एक पहचाना गया आवर्ती बिलर है।",
    agent_summary:
      "Recurring utility payment to a verified biller, consistent with 11 prior months. No adverse signals across any layer. Auto-ALLOW.",
    similar: [],
    policy_cites: [{ id: "policy.yaml §1.1", t: "Trusted-biller allowlist", ver: "v2.4.1" }],
    recommend: "Allow (auto-cleared)",
    trace: "TR-9F39F4",
  },
  {
    id: "TXN-9F39E1",
    utr: "UPI/438201745880",
    amount: 89000,
    channel: "UPI",
    time: "14:25:02 IST",
    ago: "9m ago",
    payer: { name: "Priya Nair", vpa: "priya.nair@okaxis", bank: "Axis Bank" },
    payee: { name: "Invest4U Capital", vpa: "invest4u@okhdfc", bank: "HDFC Bank" },
    tenant: "Axis Bank",
    device: "Android · new device",
    deviceNew: true,
    location: "Kochi, KL · IP 152.58.x.x",
    locFlag: "SIM-swap flag (24h)",
    score: 88,
    band: "High",
    conf: 0.83,
    verdict: "block",
    status: "queue",
    sla: "On track",
    priority: 1,
    signals: [
      { src: "Rules", label: "SIM-swap within 24h + new device", w: 0.33, cls: "risk" },
      { src: "ML", label: "Investment-scam classifier", w: 0.25, cls: "risk", detail: "p=0.87" },
      { src: "Graph", label: "Payee in scam cluster C-1340", w: 0.24, cls: "risk" },
      { src: "Agent", label: "Coached-payment language detected", w: 0.18, cls: "warn" },
    ],
    reason_en:
      "This payment is blocked for your protection. The receiving account is linked to reported investment scams and your SIM changed recently.",
    reason_hi:
      "यह भुगतान आपकी सुरक्षा के लिए अवरुद्ध है। प्राप्तकर्ता खाता रिपोर्ट किए गए निवेश घोटालों से जुड़ा है और आपका सिम हाल ही में बदला गया है।",
    agent_summary:
      "Classic investment-scam profile: recent SIM-swap, new device, payee inside scam cluster C-1340, and coaching language in the payment note. All layers agree at high confidence. BLOCK and trigger fraud-helpline outreach.",
    similar: [
      { id: "FRD-7720", match: 0.95, outcome: "Confirmed fraud", amt: 140000 },
      { id: "FRD-7665", match: 0.9, outcome: "Confirmed fraud", amt: 76000 },
    ],
    policy_cites: [
      { id: "policy.yaml §6.3", t: "SIM-swap + new-device block", ver: "v2.4.1" },
      { id: "policy.yaml §7.4", t: "Scam-cluster hard block", ver: "v2.4.1" },
    ],
    recommend: "Block & trigger helpline outreach",
    trace: "TR-9F39E1",
  },
  {
    id: "TXN-9F39C7",
    utr: "NEFT/N220041",
    amount: 305000,
    channel: "NEFT",
    time: "14:22:48 IST",
    ago: "11m ago",
    payer: { name: "Deepak Shah", vpa: "—", bank: "ICICI Bank" },
    payee: { name: "Meera Properties", vpa: "—", bank: "PNB" },
    tenant: "ICICI Bank",
    device: "Web · known device",
    deviceNew: false,
    location: "Ahmedabad, GJ · IP 14.139.x.x",
    locFlag: null,
    score: 54,
    band: "Medium",
    conf: 0.69,
    verdict: "stepup",
    status: "queue",
    sla: "On track",
    priority: 3,
    signals: [
      { src: "Rules", label: "Large property payment, new payee", w: 0.22, cls: "warn" },
      { src: "ML", label: "Within profile for segment", w: 0.08, cls: "ok", detail: "p=0.31" },
      { src: "Graph", label: "No adverse links", w: 0.06, cls: "ok" },
      { src: "Agent", label: "Consistent narration & KYC", w: 0.1, cls: "ok" },
    ],
    reason_en: "A one-time verification is needed for this large transfer to a new payee.",
    reason_hi: "एक नए प्राप्तकर्ता को इस बड़े स्थानांतरण के लिए एक बार सत्यापन की आवश्यकता है।",
    agent_summary:
      "Large NEFT to a new payee but otherwise clean — consistent narration, matching KYC, no graph links. Borderline; recommend STEP-UP rather than hold to avoid customer friction.",
    similar: [{ id: "FRD-7480", match: 0.62, outcome: "False positive", amt: 280000 }],
    policy_cites: [{ id: "policy.yaml §5.6", t: "High-value step-up", ver: "v2.4.1" }],
    recommend: "Step-up: one-time verification",
    trace: "TR-9F39C7",
  },
];

/* ============================================================
   OpenInference trace (for selected txn TXN-9F3A21)
   ============================================================ */
export const TRACE: Trace = {
  id: "TR-9F3A21",
  txn: "TXN-9F3A21",
  totalMs: 2840,
  tokens: 9420,
  cost: 0.041,
  spans: [
    {
      id: "s1",
      name: "intake.normalize",
      kind: "CHAIN",
      ms: 64,
      t0: 0,
      in: "UPI event · ₹2,48,000 · rohan.mehta@okhdfc → quickkart9981@okaxis",
      out: "Normalized txn object · 14 features extracted",
      status: "ok",
    },
    {
      id: "s2",
      name: "rules.evaluate",
      kind: "TOOL",
      ms: 88,
      t0: 64,
      in: "features[14], policy.yaml v2.4.1",
      out: "3 rules fired · §4.2 §7.1 · weight 0.31",
      status: "ok",
      cite: "policy.yaml §4.2",
    },
    {
      id: "s3",
      name: "ml.risk_score",
      kind: "TOOL",
      ms: 142,
      t0: 152,
      in: "feature vector",
      out: "mule_classifier p=0.91 · score 0.27",
      status: "ok",
    },
    {
      id: "s4",
      name: "graph.walk",
      kind: "TOOL",
      ms: 410,
      t0: 294,
      in: "payee node quickkart9981 · depth 3",
      out: "2-hop path to mule cluster C-1183 · 6 nodes",
      status: "ok",
    },
    {
      id: "s5",
      name: "cases.fetch_similar",
      kind: "RETRIEVER",
      ms: 233,
      t0: 704,
      in: "embed(txn) · top_k=5",
      out: "3 cases ≥0.80 · 2 confirmed fraud",
      status: "ok",
    },
    {
      id: "s6",
      name: "policy.search",
      kind: "RETRIEVER",
      ms: 196,
      t0: 937,
      in: "query: new-beneficiary velocity",
      out: "2 clauses retrieved · §4.2 §7.1",
      status: "warn",
      warn: "Reason-code clause §9 not retrieved — generic fallback used",
    },
    {
      id: "s7",
      name: "agent.reason",
      kind: "LLM",
      ms: 1180,
      t0: 1133,
      in: "rules+ml+graph+cases+policy context",
      out: "verdict=BLOCK · conf 0.88 · 4 contributing signals",
      status: "ok",
      model: "gemini · 2.4k in / 380 out",
    },
    {
      id: "s8",
      name: "reasoncode.generate",
      kind: "LLM",
      ms: 268,
      t0: 2313,
      in: "verdict + customer profile + lang[en,hi]",
      out: "EN + HI reason code",
      status: "warn",
      warn: "Eval: reason-code groundedness 0.72 (below 0.85 target)",
    },
    {
      id: "s9",
      name: "verdict.emit",
      kind: "TOOL",
      ms: 52,
      t0: 2581,
      in: "verdict object",
      out: "BLOCK dispatched · step-up queued",
      status: "ok",
    },
    {
      id: "s10",
      name: "audit.log",
      kind: "TOOL",
      ms: 47,
      t0: 2633,
      in: "full decision record",
      out: "Audit chain #A-44219 · hash linked",
      status: "ok",
    },
  ],
  evals: [
    { k: "Groundedness", v: 0.94, pass: true },
    { k: "Policy-fit", v: 0.88, pass: true },
    { k: "Reason-code", v: 0.72, pass: false, note: "Generic phrasing, weak policy citation" },
  ],
};

/* ============================================================
   beneficiary graph (mini-map nodes/edges) for TXN-9F3A21
   coordinates are 0..100 in an svg viewbox
   ============================================================ */
export const GRAPH: Graph = {
  nodes: [
    {
      id: "payer",
      label: "Payer",
      x: 12,
      y: 50,
      type: "payer",
      meta: { acct: "rohan.mehta@okhdfc", bank: "HDFC Bank", age: "3y 2m", inbound: 12, risk: "Trusted" },
    },
    {
      id: "payee",
      label: "QuickKart",
      x: 40,
      y: 50,
      type: "payee",
      risk: true,
      meta: {
        acct: "quickkart9981@okaxis",
        bank: "Axis Bank",
        age: "4 days",
        inbound: 7,
        risk: "New beneficiary · 2 hops from mule",
      },
    },
    {
      id: "m1",
      label: "acc·4471",
      x: 64,
      y: 30,
      type: "mid",
      risk: true,
      meta: { acct: "xxxx4471@okybl", bank: "Yes Bank", age: "9 days", inbound: 22, risk: "High fan-in velocity" },
    },
    {
      id: "m2",
      label: "acc·9920",
      x: 64,
      y: 70,
      type: "mid",
      meta: { acct: "xxxx9920@okpaytm", bank: "Paytm PB", age: "1y 1m", inbound: 4, risk: "No adverse signal" },
    },
    {
      id: "mule",
      label: "Mule C-1183",
      x: 88,
      y: 32,
      type: "mule",
      risk: true,
      meta: { acct: "cluster C-1183", bank: "6 accounts", age: "flagged 2d", inbound: 41, risk: "Known mule cluster" },
    },
    {
      id: "m3",
      label: "acc·1180",
      x: 88,
      y: 66,
      type: "mid",
      meta: { acct: "xxxx1180@okhdfc", bank: "HDFC Bank", age: "8m", inbound: 6, risk: "No adverse signal" },
    },
  ],
  edges: [
    { a: "payer", b: "payee", risk: false, amt: "₹2.48L" },
    { a: "payee", b: "m1", risk: true, amt: "₹1.9L" },
    { a: "payee", b: "m2", risk: false, amt: "₹40K" },
    { a: "m1", b: "mule", risk: true, amt: "₹1.7L" },
    { a: "m2", b: "m3", risk: false, amt: "₹22K" },
    { a: "m3", b: "mule", risk: false, amt: "₹15K" },
  ],
};

/* ============================================================
   self-improvement proposal (the hero)
   ============================================================ */
export const PROPOSAL: Proposal = {
  id: "IMP-0042",
  window: "last 6h",
  failingTraces: 34,
  cluster: "Reason-code quality",
  diagnosis:
    "On new-beneficiary BLOCK verdicts, the agent skips retrieving reason-code policy clause §9 and falls back to generic phrasing — lowering reason-code-quality scores below target.",
  affected: ["TR-9F3A21", "TR-9F39E1", "TR-9F38C2", "TR-9F37A0", "+30 more"],
  evalBreakdown: [
    { k: "Weak grounding", n: 6, cls: "warn" },
    { k: "Policy mismatch", n: 9, cls: "warn" },
    { k: "Poor reason code", n: 19, cls: "risk" },
  ],
  interventionType: "Retrieval-filter adjustment",
  interventionAlt: ["Rule-weight adjustment", "Prompt-template edit"],
  diff: {
    file: "retrieval_filter.yaml",
    before: [
      "reason_code_context:",
      "  retrieve:",
      "    - clauses: [policy.§4, policy.§7]",
      "    top_k: 2",
      "    min_score: 0.74",
    ],
    after: [
      "reason_code_context:",
      "  retrieve:",
      "    - clauses: [policy.§4, policy.§7, policy.§9]",
      "    top_k: 3",
      "    min_score: 0.68",
      "    require_clause: policy.§9   # customer-comms mandate",
    ],
  },
  rails: [
    { k: "Bounded change", detail: "Δ ≤ 1 retrieval clause, top_k +1", pass: true },
    { k: "No forbidden phrases", detail: "Output linter clean on 34 cases", pass: true },
    { k: "Mandatory rules preserved", detail: "§4.2 §7.1 hard rules untouched", pass: true },
    { k: "Consent / purpose checks", detail: "DPDP purpose-binding intact", pass: true },
  ],
  experiment: {
    id: "EXP-2210",
    cases: 34,
    runtime: "2m 11s",
    metrics: [
      { k: "Groundedness", base: 0.83, prop: 0.93, target: 0.9 },
      { k: "Policy-fit", base: 0.8, prop: 0.91, target: 0.9 },
      { k: "Reason-code", base: 0.71, prop: 0.89, target: 0.85 },
    ],
  },
};

/* eval chart series for the lab — index 8 is "approval" point where prop line kicks in */
export const LAB_CHART: LabChart = {
  labels: ["−6h", "−5h", "−4h", "−3h", "−2h", "−1h", "now", "+exp", "+rerun"],
  reasoncode_base: [83, 81, 79, 77, 75, 73, 71, 71, 71],
  reasoncode_prop: [83, 81, 79, 77, 75, 73, 71, 80, 89], // diverges after "now"
};

/* ============================================================
   governance / compliance
   ============================================================ */
export const GOV: GovData = {
  policyVersion: "v2.4.1",
  policyActiveSince: "4 days ago",
  auditChain: { state: "ok", entries: 44219, lastHash: "0x9f…a213", verified: true },
  fairness: [
    { slice: "Tier-1 metros", n: 4210, fpr: 2.1, flag: "ok" },
    { slice: "Tier-2/3 cities", n: 3880, fpr: 3.4, flag: "warn" },
    { slice: "Rural / PMJDY", n: 1120, fpr: 4.8, flag: "warn" },
    { slice: "Senior citizens", n: 920, fpr: 2.6, flag: "ok" },
  ],
  drift: [
    { k: "Feature drift (PSI)", v: 0.07, state: "ok" },
    { k: "Verdict-mix drift", v: 0.11, state: "ok" },
    { k: "Eval-score drift", v: 0.19, state: "warn" },
  ],
  dpdp: [
    { k: "Purpose binding", state: "ok", detail: "All spans carry purpose tag" },
    { k: "Consent at decision", state: "ok", detail: "100% of blocked txns" },
    { k: "Data minimisation", state: "ok", detail: "No PAN in reason codes" },
    { k: "Retention policy", state: "warn", detail: "2 traces past 90d window" },
  ],
  rbiReady: { state: "ok", pct: 96, detail: "FMR-1 export ready · 2 exceptions pending" },
  njQueue: 4, // natural-justice review queue
  exceptions: [
    { id: "EXC-118", t: "Reason code missing Hindi for 1 dialect", sev: "warn", age: "1d" },
    { id: "EXC-117", t: "Trace retention past DPDP window (×2)", sev: "warn", age: "2d" },
  ],
};

/* ============================================================
   policy / prompt version history
   NOTE: two v2.4.1 entries (proposed + active) is intentional
   demo framing — the proposed bump shares the active id.
   ============================================================ */
export const VERSIONS: PolicyVersion[] = [
  {
    id: "v2.4.1",
    type: "retrieval-filter",
    active: false,
    proposed: true,
    title: "Add reason-code clause §9 to retrieval",
    author: "IMP-0042 · pending you",
    when: "proposed 6m ago",
    exp: "EXP-2210",
    impact: { groundedness: +10, policyfit: +11, reasoncode: +18 },
    status: "pending",
  },
  {
    id: "v2.4.1",
    type: "policy.yaml",
    active: true,
    proposed: false,
    title: "Scam-cluster hard block (§7.4) + SIM-swap rule",
    author: "A. Banerjee · MRM",
    when: "4 days ago",
    exp: "EXP-2188",
    impact: { groundedness: +2, policyfit: +5, reasoncode: +1 },
    status: "active",
  },
  {
    id: "v2.3.0",
    type: "prompt",
    active: false,
    proposed: false,
    title: "Tighten verdict rationale template",
    author: "R. Iyer · ML",
    when: "12 days ago",
    exp: "EXP-2090",
    impact: { groundedness: +4, policyfit: +1, reasoncode: +3 },
    status: "superseded",
  },
  {
    id: "v2.2.4",
    type: "retrieval-filter",
    active: false,
    proposed: false,
    title: "Raise min_score 0.70→0.74",
    author: "R. Iyer · ML",
    when: "21 days ago",
    exp: "EXP-1977",
    impact: { groundedness: +1, policyfit: -2, reasoncode: -3 },
    status: "rolled-back",
  },
  {
    id: "v2.2.0",
    type: "policy.yaml",
    active: false,
    proposed: false,
    title: "Initial RBI-aligned baseline policy",
    author: "MRM Committee",
    when: "38 days ago",
    exp: "EXP-1820",
    impact: { groundedness: 0, policyfit: 0, reasoncode: 0 },
    status: "superseded",
  },
];

/* ============================================================
   audit log timeline (recent)
   ============================================================ */
export const AUDIT: AuditEntry[] = [
  { id: "A-44219", t: "BLOCK verdict emitted", who: "ADK agent", txn: "TXN-9F3A21", when: "2m ago", kind: "verdict" },
  { id: "A-44218", t: "Eval flagged reason-code 0.72", who: "LLM-judge", txn: "TXN-9F3A21", when: "2m ago", kind: "eval" },
  { id: "A-44217", t: "Self-improvement IMP-0042 proposed", who: "ADK agent", txn: "34 traces", when: "6m ago", kind: "improve" },
  { id: "A-44216", t: "Experiment EXP-2210 completed", who: "Phoenix", txn: "EXP-2210", when: "6m ago", kind: "exp" },
  { id: "A-44215", t: "BLOCK verdict emitted", who: "ADK agent", txn: "TXN-9F39E1", when: "9m ago", kind: "verdict" },
  { id: "A-44214", t: "Analyst override → HOLD", who: "S. Pillai", txn: "TXN-9F3902", when: "18m ago", kind: "human" },
  { id: "A-44213", t: "Policy v2.4.1 activated", who: "A. Banerjee", txn: "policy.yaml", when: "4d ago", kind: "version" },
];

/* demo rows for the Phoenix experiments table (live rows come from /api/improve/history) */
export interface ExperimentRow {
  id: string;
  ds: string;
  n: number;
  g: string;
  p: string;
  rc: string;
  s: string;
  sc: string;
}
export const EXPERIMENTS_DEMO: ExperimentRow[] = [
  { id: "EXP-2210", ds: "failing_reasoncodes", n: 34, g: "+10", p: "+11", rc: "+18", s: "pending", sc: "px" },
  { id: "EXP-2188", ds: "scam_cluster_block", n: 120, g: "+2", p: "+5", rc: "+1", s: "shipped", sc: "ok" },
  { id: "EXP-2090", ds: "verdict_rationale", n: 88, g: "+4", p: "+1", rc: "+3", s: "shipped", sc: "ok" },
  { id: "EXP-1977", ds: "min_score_sweep", n: 64, g: "+1", p: "−2", rc: "−3", s: "rolled-back", sc: "risk" },
];

/* recent self-improvement proposals (command center list) */
export const PROPOSALS_RECENT: ProposalRecent[] = [
  { id: "IMP-0042", t: "Reason-code clause §9 retrieval fix", cluster: "Reason-code", delta: +18, status: "pending", when: "6m ago" },
  { id: "IMP-0041", t: "Mule-cluster proximity weight +0.04", cluster: "Policy-fit", delta: +6, status: "approved", when: "2d ago" },
  { id: "IMP-0040", t: "Step-up threshold recalibration", cluster: "Groundedness", delta: +3, status: "approved", when: "5d ago" },
  { id: "IMP-0039", t: "Retrieval min_score rollback", cluster: "Reason-code", delta: -3, status: "rejected", when: "8d ago" },
];

/* ============================================================
   live engine seeds — deterministic so SSR === first client paint.
   The client tick (lib/live.tsx) replaces these over time.
   ============================================================ */
export const LIVE_SEED_STREAM: LiveTrace[] = [
  { key: "seed-0", id: "TR-9F3A3F", txn: "TXN-9F3A3F", op: "investigate · UPI", payer: "Imran Sheikh", payerBank: "HDFC", payee: "GreenMart", channel: "UPI", amount: 4200, verdict: "allow", latency: 2100, tokens: 8000, spans: 9, evals: { g: 0.93, p: 0.9, rc: 0.88 }, failing: false, t: 0, synthetic: true },
  { key: "seed-1", id: "TR-9F3A3E", txn: "TXN-9F3A3E", op: "investigate · IMPS", payer: "Vikram Rao", payerBank: "Axis", payee: "Nova Traders", channel: "IMPS", amount: 86400, verdict: "stepup", latency: 2600, tokens: 9000, spans: 10, evals: { g: 0.9, p: 0.86, rc: 0.83 }, failing: true, t: 0, synthetic: true },
  { key: "seed-2", id: "TR-9F3A3D", txn: "TXN-9F3A3D", op: "investigate · UPI", payer: "Neha Gupta", payerBank: "ICICI", payee: "PhonePe Merchant", channel: "UPI", amount: 1500, verdict: "allow", latency: 1900, tokens: 7400, spans: 9, evals: { g: 0.94, p: 0.92, rc: 0.9 }, failing: false, t: 0, synthetic: true },
  { key: "seed-3", id: "TR-9F3A3C", txn: "TXN-9F3A3C", op: "investigate · UPI", payer: "Sana Khan", payerBank: "HDFC", payee: "FastCash Loans", channel: "UPI", amount: 320500, verdict: "block", latency: 3100, tokens: 11000, spans: 12, evals: { g: 0.86, p: 0.81, rc: 0.74 }, failing: true, t: 0, synthetic: true },
  { key: "seed-4", id: "TR-9F3A3B", txn: "TXN-9F3A3B", op: "re-score · UPI", payer: "Arjun Pillai", payerBank: "Kotak", payee: "Aakash Stores", channel: "UPI", amount: 7600, verdict: "allow", latency: 2000, tokens: 7800, spans: 9, evals: { g: 0.92, p: 0.91, rc: 0.89 }, failing: false, t: 0, synthetic: true },
  { key: "seed-5", id: "TR-9F3A3A", txn: "TXN-9F3A3A", op: "investigate · NEFT", payer: "Lakshmi Menon", payerBank: "Axis", payee: "Bright Future Fund", channel: "NEFT", amount: 54800, verdict: "hold", latency: 2900, tokens: 9600, spans: 11, evals: { g: 0.88, p: 0.85, rc: 0.78 }, failing: true, t: 0, synthetic: true },
  { key: "seed-6", id: "TR-9F3A39", txn: "TXN-9F3A39", op: "investigate · UPI", payer: "Meera Joshi", payerBank: "SBI", payee: "SwiftPay Wallet", channel: "UPI", amount: 2300, verdict: "allow", latency: 1850, tokens: 7200, spans: 8, evals: { g: 0.95, p: 0.93, rc: 0.91 }, failing: false, t: 0, synthetic: true },
  { key: "seed-7", id: "TR-9F3A38", txn: "TXN-9F3A38", op: "investigate · UPI", payer: "Deepak Shah", payerBank: "ICICI", payee: "Zentro Tech", channel: "UPI", amount: 18900, verdict: "stepup", latency: 2400, tokens: 8600, spans: 10, evals: { g: 0.91, p: 0.87, rc: 0.85 }, failing: false, t: 0, synthetic: true },
  { key: "seed-8", id: "TR-9F3A37", txn: "TXN-9F3A37", op: "investigate · UPI", payer: "Karthik Iyer", payerBank: "HDFC", payee: "BESCOM Electricity", channel: "UPI", amount: 3100, verdict: "allow", latency: 1950, tokens: 7600, spans: 9, evals: { g: 0.94, p: 0.92, rc: 0.9 }, failing: false, t: 0, synthetic: true },
];

export const LIVE_SEED_MCP: McpEntry[] = [
  { key: "mcp-0", time: "14:32:04", call: "query_spans(eval.reason_code < 0.85)", res: "34 spans" },
  { key: "mcp-1", time: "14:31:58", call: "get_evaluations(cluster: reason-code)", res: "G .91 P .86 R .74" },
  { key: "mcp-2", time: "14:31:49", call: "get_trace(TR-9F3A21)", res: "10 spans · 2.84s" },
  { key: "mcp-3", time: "14:31:40", call: "list_experiments(dataset: failing_rc)", res: "3 runs" },
  { key: "mcp-4", time: "14:31:32", call: "diff_versions(v2.4.0 → v2.4.1)", res: "1 clause Δ" },
];

/* rolling KPI history — each sparkline reflects its own metric's live trend */
export const LIVE_SEED_KPIHIST = {
  suspicious: [1271, 1276, 1282, 1279, 1285, 1290, 1288, 1293, 1287, 1291, 1296, 1290, 1294, 1289, 1292, 1284],
  underInv: [
    47600000, 47900000, 48100000, 47800000, 48000000, 48300000, 48200000, 48500000, 48100000, 48400000, 48600000,
    48300000, 48200000, 48000000, 48300000, 48230000,
  ],
  prevented: [
    101000000, 103000000, 104500000, 106000000, 107200000, 108100000, 109000000, 110000000, 110500000, 111000000,
    111600000, 112000000, 112300000, 112600000, 112800000, 112900000,
  ],
  auto: [91.0, 91.2, 90.9, 91.3, 91.5, 91.2, 91.6, 91.4, 91.1, 91.5, 91.7, 91.3, 91.4, 91.6, 91.2, 91.4],
};

/* active high-risk UPI clusters under watch (live-ticking) */
export const LIVE_SEED_HIGHRISK: HighRiskCluster[] = [
  { c: "C-1183", t: "Mule fan-out", n: 14, amt: 4.2, trend: [10, 14, 18, 22, 28, 34, 40] },
  { c: "C-1340", t: "Investment scam", n: 9, amt: 2.8, trend: [6, 8, 9, 12, 15, 18, 22] },
];
