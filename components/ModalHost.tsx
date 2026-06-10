"use client";
/* ============================================================
   FraudLens — modal dispatcher
   Decision / approval-gate / rollback / policy / export /
   request-more-eval / detail modals. The approval modal renders
   the REAL backend proposal when one is pending; the raw-spans
   modal renders the trace it was opened with; simulated actions
   say so.
   ============================================================ */
import { PROPOSAL, TRACE } from "@/lib/data";
import { useModal, useToast } from "@/lib/app-context";
import { evalPct } from "@/lib/constants";
import { Modal, RailCheck, DiffView } from "./ui";

export function ModalHost() {
  const { modal: m, closeModal: close } = useModal();
  const pushToast = useToast();
  if (!m) return null;
  const done = (fn?: () => void) => {
    fn?.();
    close();
  };

  switch (m.kind) {
    case "decision": {
      const tone =
        ({ approve: "ok", override: "ac", escalate: "warn", evidence: "ac", fp: "risk" } as const)[m.action] || "ac";
      return (
        <Modal
          title="Confirm analyst decision"
          sub={"Transaction " + m.txn}
          onClose={close}
          footer={
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button
                className={"btn " + (tone === "risk" ? "danger" : tone === "ok" ? "ok" : "primary")}
                onClick={() => done(m.onConfirm)}
              >
                Confirm · {m.label}
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: "0 0 14px" }}>
            You are about to record <b style={{ color: "var(--tx-hi)" }}>{m.label}</b>.{" "}
            {m.live
              ? "This persists a decision record on the agent backend (POST /api/decisions), attributed to you."
              : "Demo mode — this decision is simulated and nothing is persisted."}
          </p>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <RailCheck k={m.live ? "Decision record persisted" : "Decision record (simulated)"} detail={m.live ? "POST /api/decisions" : "demo mode — not persisted"} pass />
            <RailCheck k="Reason code dispatched" detail="EN + HI to customer" pass />
            <RailCheck k="Reversible" detail="within SLA window" pass />
          </div>
        </Modal>
      );
    }

    case "approval": {
      const ap = m.agentProposal;
      if (ap && ap.diagnosis && ap.proposal && ap.rails && ap.experiment) {
        // REAL pending proposal — the human approves exactly what the backend will apply
        return (
          <Modal
            title="Approval gate — bounded edit"
            sub={ap.id + " · " + ap.proposal.intervention_type + " · " + ap.from_version + " → " + (ap.to_version ?? "next")}
            accent="var(--px)"
            onClose={close}
            footer={
              <>
                <button className="btn ghost" onClick={close}>
                  Cancel
                </button>
                <button className="btn ok" onClick={() => done(m.onConfirm)}>
                  Approve &amp; activate version →
                </button>
              </>
            }
          >
            <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: "0 0 14px" }}>{ap.diagnosis.pattern}</p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 16 }}>
              {ap.experiment.metrics.map((mm) => (
                <div key={mm.key} style={{ padding: 10, background: "var(--bg-1)", border: "1px solid var(--line)", borderRadius: "var(--r-sm)" }}>
                  <div className="eyebrow" style={{ fontSize: 9 }}>
                    {mm.key}
                  </div>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 5, marginTop: 5 }}>
                    <span className="num" style={{ fontSize: 12, color: "var(--tx-lo)" }}>
                      {evalPct(mm.base)}
                    </span>
                    <span style={{ color: "var(--tx-dim)" }}>→</span>
                    <span className="num" style={{ fontSize: 16, color: "var(--ok)" }}>
                      {evalPct(mm.prop)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <span className="eyebrow">Safety rails — all must pass to ship</span>
            <div style={{ marginTop: 6 }}>
              {ap.rails.rails.map((r) => (
                <RailCheck key={r.name} k={r.name} detail={r.detail} pass={r.passed} />
              ))}
            </div>
            <div
              style={{
                marginTop: 14,
                padding: "10px 12px",
                background: ap.rails.all_passed ? "var(--ok-soft)" : "var(--risk-soft)",
                border: "1px solid " + (ap.rails.all_passed ? "var(--ok-line)" : "var(--risk-line)"),
                borderRadius: "var(--r-sm)",
                fontSize: 12,
                color: ap.rails.all_passed ? "#7fe3b0" : "#ff9b97",
              }}
            >
              {ap.rails.all_passed
                ? `✓ Bounded change · backed by experiment ${ap.experiment.id} · your approval is recorded against policy ${ap.from_version}.`
                : "✕ One or more safety rails failed — the backend will reject this approval."}
            </div>
          </Modal>
        );
      }
      const P = m.proposal || PROPOSAL;
      return (
        <Modal
          title="Approval gate — bounded edit"
          sub={P.id + " · " + P.interventionType + " · simulated"}
          accent="var(--px)"
          onClose={close}
          footer={
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button className="btn ok" onClick={() => done(m.onConfirm)}>
                Approve &amp; activate version →
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: "0 0 14px" }}>{P.diagnosis}</p>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 10, marginBottom: 16 }}>
            {P.experiment.metrics.map((mm) => (
              <div key={mm.k} style={{ padding: 10, background: "var(--bg-1)", border: "1px solid var(--line)", borderRadius: "var(--r-sm)" }}>
                <div className="eyebrow" style={{ fontSize: 9 }}>
                  {mm.k}
                </div>
                <div style={{ display: "flex", alignItems: "baseline", gap: 5, marginTop: 5 }}>
                  <span className="num" style={{ fontSize: 12, color: "var(--tx-lo)" }}>
                    {evalPct(mm.base)}
                  </span>
                  <span style={{ color: "var(--tx-dim)" }}>→</span>
                  <span className="num" style={{ fontSize: 16, color: "var(--ok)" }}>
                    {evalPct(mm.prop)}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <span className="eyebrow">Safety rails — all must pass to ship</span>
          <div style={{ marginTop: 6 }}>
            {P.rails.map((r) => (
              <RailCheck key={r.k} {...r} />
            ))}
          </div>
          <div
            style={{
              marginTop: 14,
              padding: "10px 12px",
              background: "var(--ok-soft)",
              border: "1px solid var(--ok-line)",
              borderRadius: "var(--r-sm)",
              fontSize: 12,
              color: "#7fe3b0",
            }}
          >
            ✓ Bounded change · backed by experiment {P.experiment.id} · fully reversible. Simulated in demo mode — no
            backend change is applied.
          </div>
        </Modal>
      );
    }

    case "rollback":
      return (
        <Modal
          title="Roll back change"
          sub={m.simulated ? "Restore previous active version · simulated" : "Restore previous active version"}
          accent="var(--risk)"
          onClose={close}
          footer={
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button className="btn danger" onClick={() => done(m.onConfirm)}>
                Confirm rollback
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: 0 }}>
            This reverts to the last approved configuration. The rollback itself is versioned and audited — no history
            is lost.
            {m.simulated && (
              <span style={{ color: "#ffc46b" }}>
                {" "}
                Note: rollback is simulated in this cockpit — the backend contract has no rollback endpoint yet.
              </span>
            )}
          </p>
        </Modal>
      );

    case "policy": {
      // live clause body: explicit body plumbed by the caller, or the backend's
      // `text` on the cite itself; demo cites keep the substring-matched mock text
      const clauseText = m.body ?? m.cite.text;
      return (
        <Modal
          title={m.cite.id}
          sub={m.cite.t + " · " + m.cite.ver}
          accent="var(--ac)"
          onClose={close}
          footer={
            <button className="btn primary" onClick={close}>
              Close
            </button>
          }
        >
          <div
            className="mono"
            style={{
              fontSize: 12,
              background: "var(--bg-1)",
              border: "1px solid var(--line)",
              borderRadius: "var(--r-sm)",
              padding: 14,
              color: "var(--tx-mid)",
              lineHeight: 1.7,
              whiteSpace: "pre-wrap",
            }}
          >
            <span style={{ color: "var(--tx-dim)" }}># {m.cite.id}</span>
            <br />
            {clauseText ??
              (m.cite.id.includes("4.2")
                ? "when: new_beneficiary AND amount > rolling_30d_max\nthen: verdict = block\n      require: step_up_reverification\n      weight: 0.31"
                : m.cite.id.includes("7.1")
                  ? "when: payee within 2 hops of mule_cluster\nthen: escalate\n      weight: 0.22\n      mandatory: true   # cannot be edited by agent"
                  : "clause definition · retrieved as evidence for this verdict (illustrative).")}
          </div>
          <div style={{ marginTop: 12, fontSize: 12, color: "var(--tx-lo)" }}>
            {clauseText ? "Retrieved live as evidence" : "Cited"} in trace{" "}
            <span className="mono" style={{ color: "var(--ac-hi)" }}>
              {m.traceId ?? TRACE.id}
            </span>{" "}
            · span <span className="mono">policy.search</span>.
          </div>
        </Modal>
      );
    }

    case "export":
      return (
        <Modal
          title="Export audit package"
          sub="Regulator-ready · RBI FMR-1 aligned · simulated"
          accent="var(--ac)"
          onClose={close}
          footer={
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  pushToast("Audit package export simulated — no export endpoint in this demo", "ac");
                  close();
                }}
              >
                Generate package
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: "0 0 12px" }}>
            The package would bundle everything needed to defend a decision to an MRM committee or regulator
            (simulated in this cockpit):
          </p>
          {[
            "Original trace + spans (OpenInference)",
            "Policy version active at decision time",
            "Eval scores (groundedness, policy-fit, reason-code)",
            "Analyst approval & attribution",
            "Customer reason code (EN + HI)",
            "Hash-linked audit chain segment",
          ].map((x) => (
            <div
              key={x}
              style={{
                display: "flex",
                gap: 9,
                padding: "7px 0",
                borderBottom: "1px solid var(--line-soft)",
                fontSize: 12.5,
                color: "var(--tx-hi)",
                alignItems: "center",
              }}
            >
              <span style={{ color: "var(--ok)" }}>✓</span>
              {x}
            </div>
          ))}
        </Modal>
      );

    case "moreeval":
      return (
        <Modal
          title="Request more eval data"
          sub="Expand the experiment sample"
          accent="var(--px)"
          onClose={close}
          footer={
            <>
              <button className="btn ghost" onClick={close}>
                Cancel
              </button>
              <button
                className="btn px"
                onClick={() => {
                  pushToast("Larger eval run queued (simulated) · 210 traces over last 72h", "px");
                  close();
                }}
              >
                Queue larger run
              </button>
            </>
          }
        >
          <p style={{ fontSize: 13, color: "var(--tx-mid)", margin: 0 }}>
            Re-run the experiment against a larger window (last 72h, ~210 traces) before approving. Use this when the
            sample feels too small to ship a behaviour change with confidence.
          </p>
        </Modal>
      );

    case "trace_raw": {
      const tr = m.trace ?? TRACE;
      return (
        <Modal
          title="Raw spans"
          sub={"OpenInference · " + tr.id + " · " + tr.spans.length + " spans · " + (tr.totalMs === null ? "—" : tr.totalMs + "ms")}
          onClose={close}
          footer={
            <button className="btn primary" onClick={close}>
              Close
            </button>
          }
        >
          <div
            className="mono"
            style={{
              fontSize: 11,
              background: "var(--bg-1)",
              border: "1px solid var(--line)",
              borderRadius: "var(--r-sm)",
              padding: 12,
              maxHeight: 440,
              overflow: "auto",
              lineHeight: 1.55,
              color: "var(--tx-mid)",
            }}
          >
            {tr.spans.map((s) => (
              <div key={s.id} style={{ padding: "6px 0", borderBottom: "1px solid var(--line-soft)", whiteSpace: "pre-wrap" }}>
                <div>
                  <span style={{ color: s.status === "error" ? "var(--risk)" : s.status === "warn" ? "#ffc46b" : "var(--ac-hi)" }}>{s.name}</span>
                  <span style={{ color: "var(--tx-dim)" }}>
                    {"  "}· {s.kind} · {s.ms}ms · t0={s.t0}ms · {s.status}
                  </span>
                </div>
                <div style={{ color: "var(--tx-lo)" }}>in:  {s.in}</div>
                <div style={{ color: "var(--tx-mid)" }}>out: {s.out}</div>
                {s.model && <div style={{ color: "var(--px)" }}>model: {s.model}</div>}
                {s.cite && <div style={{ color: "var(--ac-hi)" }}>cite: {s.cite}</div>}
                {s.warn && <div style={{ color: "#ffc46b" }}>⚠ {s.warn}</div>}
              </div>
            ))}
          </div>
        </Modal>
      );
    }

    case "modelcard": {
      const rows: [string, string, "ok" | "warn" | ""][] = [
        ["Model", "FraudLens ADK Agent · Gemini · v4.2", ""],
        ["Owner", "Fraud Risk & Analytics · Model Risk Management", ""],
        ["Intended use", "Real-time UPI/IMPS/NEFT fraud triage with human-in-the-loop on block/hold", ""],
        ["Inputs", "Txn features, device/SIM signals, beneficiary graph, case memory, policy.yaml", ""],
        ["Decision classes", "allow · step-up · hold · block", ""],
        ["Human oversight", "Mandatory analyst approval on every block / hold", "ok"],
        ["Eval (LLM-as-judge)", "Groundedness 91 · Policy-fit 86 · Reason-code 78", "warn"],
        ["Fairness", "FPR tracked by cohort; Tier-2/3 + rural run hotter — flagged for review", "warn"],
        ["Known limitations", "Elevated rural FPR; reason-code quality below target (IMP-0042 pending)", "warn"],
        ["Drift", "Feature PSI 0.07 · verdict-mix 0.11 · eval-score 0.19", ""],
        ["Governance", "DPDP purpose-bound · hash-linked audit chain · RBI FMR-1 ready", "ok"],
        ["Last validation", "EXP-2188 · 4 days ago", ""],
      ];
      return (
        <Modal
          title="Model card"
          sub="FraudLens ADK Agent · v4.2 · illustrative"
          accent="var(--ac)"
          onClose={close}
          footer={
            <button className="btn primary" onClick={close}>
              Close
            </button>
          }
        >
          <div style={{ display: "flex", flexDirection: "column" }}>
            {rows.map(([k, v, tone]) => (
              <div key={k} style={{ display: "flex", gap: 12, padding: "8px 0", borderBottom: "1px solid var(--line-soft)" }}>
                <span style={{ fontSize: 11.5, color: "var(--tx-lo)", width: 138, flex: "none" }}>{k}</span>
                <span style={{ fontSize: 12, color: tone === "ok" ? "var(--ok)" : tone === "warn" ? "#ffc46b" : "var(--tx-hi)" }}>{v}</span>
              </div>
            ))}
          </div>
        </Modal>
      );
    }

    case "difffull":
      return (
        <Modal
          title="Full diff"
          sub={"bounded edit · " + PROPOSAL.diff.file}
          onClose={close}
          footer={
            <button className="btn primary" onClick={close}>
              Close
            </button>
          }
        >
          <DiffView diff={PROPOSAL.diff} />
        </Modal>
      );

    default: {
      // exhaustiveness check — a new modal kind must be handled explicitly
      const _exhaustive: never = m;
      return _exhaustive;
    }
  }
}
