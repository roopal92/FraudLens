"use client";
/* ============================================================
   Screen 2 — Investigation workspace + Evidence/Trace panel
   The analyst's main screen: queue → transaction detail (risk,
   confidence, signals, beneficiary graph, similar cases, EN/हिन्दी
   reason codes, decision panel) + a live OpenInference trace panel.

   Live mode: detail is fetched from GET /api/investigation/{txn}
   and runtime-validated (no blind casts); stale responses for a
   previously selected txn are discarded; fetch failure shows a
   retry panel instead of crashing; decisions persist via
   POST /api/decisions. Demo mode is clearly labeled.
   ============================================================ */
import { useCallback, useEffect, useRef, useState } from "react";
import { TXNS, TRACE, GRAPH, inr } from "@/lib/data";
import { useSelection, useModal, useGo, useToast, type ModalPayload } from "@/lib/app-context";
import { getInvestigationDetail, postDecision } from "@/lib/agent";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { useQueue } from "@/lib/live";
import { EVAL_TARGETS, evalPct, evalTargetForLabel } from "@/lib/constants";
import { Verdict, GraphMini, SignalRow, EvalBadge, SourceTag, pressProps } from "@/components/ui";
import type { Party as PartyT, Txn, Trace, InvestigationDetail, QueueItem } from "@/lib/types";

/** Map cockpit decision actions onto the backend contract's action set. */
const DECISION_ACTION: Record<"approve" | "override" | "escalate" | "evidence" | "fp", "approve" | "block" | "stepup" | "escalate"> = {
  approve: "approve",
  override: "block", // analyst override of the agent verdict ⇒ block
  escalate: "escalate",
  evidence: "stepup", // request evidence ⇒ step-up verification
  fp: "approve", // marked false positive ⇒ release the payment
};

type DetailState = "idle" | "loading" | "error";

export function Investigation() {
  const { selTxn, setSelTxn } = useSelection();
  const { openModal } = useModal();
  const go = useGo();
  const pushToast = useToast();
  const conn = useConnectionState();
  const live = isLiveData(conn);
  const { items: queueItems, source: queueSource } = useQueue();
  const [tracePanel, setTracePanel] = useState(true);
  const [lang, setLang] = useState<"en" | "hi">("en");
  const [decision, setDecision] = useState<string | null>(null);
  const [qFilter, setQFilter] = useState<"All" | "High" | "SLA">("All");

  // live investigation detail — validated, stale-response-guarded.
  // loading/error are DERIVED (detail carries the txn it belongs to), so the
  // fetch effect performs no synchronous setState; all writes happen in the
  // promise callback.
  const [detail, setDetail] = useState<InvestigationDetail | null>(null);
  const [detailTxn, setDetailTxn] = useState<string | null>(null); // txn `detail` belongs to
  const [errorTxn, setErrorTxn] = useState<string | null>(null); // txn whose last fetch failed
  const reqSeq = useRef(0);

  const fetchDetail = useCallback((txn: string) => {
    const rid = ++reqSeq.current;
    getInvestigationDetail(txn).then((d) => {
      if (rid !== reqSeq.current) return; // stale response for a previous selection — discard
      if (d) {
        setDetail(d);
        setDetailTxn(txn);
        setErrorTxn(null);
      } else {
        setErrorTxn(txn);
      }
    });
  }, []);

  useEffect(() => {
    if (!live) {
      // invalidate any in-flight fetch; stale `detail` is harmless because
      // rendering requires `detailTxn === selTxn` while live
      reqSeq.current += 1;
      return;
    }
    fetchDetail(selTxn);
  }, [selTxn, live, fetchDetail]);

  const retryDetail = useCallback(() => {
    setErrorTxn(null); // event handler — synchronous setState is fine here
    fetchDetail(selTxn);
  }, [fetchDetail, selTxn]);

  const mockT = TXNS.find((x) => x.id === selTxn) || TXNS[0];
  const showLive = live && detail !== null && detailTxn === selTxn;
  const detailState: DetailState = !live ? "idle" : errorTxn === selTxn ? "error" : showLive ? "idle" : "loading";
  const t: Txn | InvestigationDetail = showLive ? detail : mockT;
  const realGraph = showLive ? (detail.graph ?? null) : null;
  const realTrace = showLive ? (detail.traceDetail ?? null) : null;
  // mule-path badge: derived from the real graph payload when live; the demo
  // GRAPH is the scripted mule-path scenario, so the badge stays in demo mode
  const graphRisky = showLive
    ? !!realGraph && (realGraph.nodes.some((n) => n.risk) || realGraph.edges.some((e) => e.risk))
    : true;
  const realRcEval = showLive ? detail.evals?.reason_code : undefined;

  const queue = queueItems.filter((x) =>
    qFilter === "High" ? (x.score ?? 0) >= 70 : qFilter === "SLA" ? x.sla === "Breaching" : true,
  );

  const act = (action: "approve" | "override" | "escalate" | "evidence" | "fp", label: string) => {
    openModal({
      kind: "decision",
      action,
      label,
      txn: t.id,
      live,
      onConfirm: () => {
        if (live) {
          postDecision({ txn_id: t.id, action: DECISION_ACTION[action], note: label })
            .then((rec) => {
              if (rec) {
                setDecision(label);
                pushToast(
                  label + " · decision " + rec.id + " persisted · policy " + rec.policy_version,
                  action === "fp" ? "risk" : action === "approve" ? "ok" : "ac",
                );
              } else {
                pushToast("Decision NOT persisted — backend returned an invalid response", "risk");
              }
            })
            .catch((e: Error) => {
              pushToast("Decision NOT persisted — " + (e.message || "backend unreachable"), "risk");
            });
        } else {
          setDecision(label);
          pushToast(label + " · simulated audit entry (demo) · " + t.id, action === "fp" ? "risk" : action === "approve" ? "ok" : "ac");
        }
      },
    });
  };

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: tracePanel ? "252px 1fr 380px" : "252px 1fr",
        height: "100%",
        overflow: "hidden",
      }}
    >
      {/* ---- queue rail ---- */}
      <div
        style={{
          borderRight: "1px solid var(--line)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          background: "var(--bg-1)",
        }}
      >
        <div style={{ padding: "14px 14px 10px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
            <h3 style={{ fontSize: 13 }}>Review queue</h3>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <SourceTag mode={queueSource === "agent" ? "live" : "demo"} />
              <span className="badge warn">{queueItems.filter((x) => x.status === "queue").length}</span>
            </span>
          </div>
          <div className="chips" style={{ marginTop: 10 }}>
            {(["All", "High", "SLA"] as const).map((c) => (
              <span
                key={c}
                {...pressProps(() => setQFilter(c))}
                aria-pressed={qFilter === c}
                className={"badge focusable " + (qFilter === c ? "ac" : "neu")}
                style={{ cursor: "pointer" }}
              >
                {c}
              </span>
            ))}
          </div>
        </div>
        <div className="scroll" style={{ flex: 1 }}>
          {queue.length === 0 && (
            <div style={{ padding: "20px 14px", fontSize: 11.5, color: "var(--tx-dim)", textAlign: "center" }}>No transactions match this filter.</div>
          )}
          {queue.map((x: QueueItem) => {
            const sel = x.id === t.id;
            return (
              <div
                key={x.id}
                {...pressProps(() => setSelTxn(x.id))}
                className="focusable"
                aria-label={"Open transaction " + x.id}
                style={{
                  padding: "11px 14px",
                  borderBottom: "1px solid var(--line-soft)",
                  cursor: "pointer",
                  background: sel ? "var(--ac-soft)" : "transparent",
                  borderLeft: "2px solid " + (sel ? "var(--ac)" : "transparent"),
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span className="num" style={{ fontSize: 11.5, color: sel ? "var(--tx-hi)" : "var(--tx-mid)" }}>
                    {x.id}
                  </span>
                  {x.verdict ? <Verdict v={x.verdict} /> : <span className="badge neu" style={{ fontSize: 9 }}>queued</span>}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 6 }}>
                  <span className="num" style={{ fontSize: 13, color: "var(--tx-hi)" }}>
                    {inr(x.amount)}
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="num" style={{ fontSize: 11, color: x.score === null ? "var(--tx-dim)" : x.score >= 80 ? "#ff8a86" : x.score >= 55 ? "#ffc46b" : "var(--ok)" }}>
                      {x.score ?? "—"}
                    </span>
                    <span style={{ fontSize: 10, color: "var(--tx-dim)" }}>{x.channel}</span>
                  </span>
                </div>
                <div style={{ fontSize: 10.5, color: "var(--tx-dim)", marginTop: 4 }}>
                  {x.payeeName}
                  {x.ago ? " · " + x.ago : ""}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ---- main detail ---- */}
      <div className="scroll" style={{ padding: 20 }}>
        {live && detailState === "loading" ? (
          <LoadingPanel txn={selTxn} />
        ) : live && detailState === "error" ? (
          <ErrorPanel txn={selTxn} onRetry={retryDetail} />
        ) : (
          <>
            {/* header */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 16 }}>
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <h1 style={{ fontSize: 19 }} className="num">
                    {t.id}
                  </h1>
                  <Verdict v={t.verdict} big />
                  {decision && <span className="badge ok">✓ {decision}</span>}
                  <SourceTag mode={showLive ? "live" : "demo"} />
                </div>
                <p style={{ fontSize: 12, color: "var(--tx-lo)", marginTop: 5 }} className="num">
                  {t.utr ?? "—"} · {t.time ?? "—"} · tenant {t.tenant ?? "—"}
                </p>
              </div>
              <div style={{ textAlign: "right" }}>
                <div className="num" style={{ fontSize: 26, fontWeight: 600 }}>
                  {inr(t.amount)}
                </div>
                <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 4 }}>
                  <span className="badge neu">{t.channel}</span>
                  {!tracePanel && (
                    <button className="btn sm" onClick={() => setTracePanel(true)}>
                      Show trace ›
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* the 5 questions answered — risk strip */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 12, marginTop: 18 }}>
              <div className="card" style={{ padding: 14 }}>
                <span className="eyebrow">Risk score</span>
                <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 6 }}>
                  <span
                    className="num"
                    style={{ fontSize: 30, fontWeight: 600, color: t.score >= 80 ? "var(--risk)" : t.score >= 55 ? "var(--warn)" : "var(--ok)" }}
                  >
                    {t.score}
                  </span>
                  <span style={{ fontSize: 12, color: "var(--tx-lo)" }}>/ 100 · {t.band ?? "—"}</span>
                </div>
                <div className="meter" style={{ marginTop: 8 }}>
                  <i style={{ width: t.score + "%", background: t.score >= 80 ? "var(--risk)" : t.score >= 55 ? "var(--warn)" : "var(--ok)" }} />
                </div>
              </div>
              <div className="card" style={{ padding: 14 }}>
                <span className="eyebrow">Confidence band</span>
                <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 6 }}>
                  <span className="num" style={{ fontSize: 30, fontWeight: 600 }}>
                    {(t.conf * 100).toFixed(0)}%
                  </span>
                  <span style={{ fontSize: 12, color: "var(--tx-lo)" }}>agent certainty</span>
                </div>
                <div className="meter" style={{ marginTop: 8 }}>
                  <i style={{ width: t.conf * 100 + "%", background: "var(--ac)" }} />
                </div>
              </div>
              <div className="card" style={{ padding: 14 }}>
                <span className="eyebrow">Recommended action</span>
                <div style={{ fontSize: 13.5, color: "var(--tx-hi)", marginTop: 8, fontWeight: 500 }}>{t.recommend}</div>
                <div style={{ fontSize: 10.5, color: "var(--tx-dim)", marginTop: 6 }}>policy {t.policy_cites[0]?.ver ?? "—"}</div>
              </div>
            </div>

            {/* parties */}
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card-h">
                <h3>Transaction summary</h3>
                <span className="sub">payer → payee</span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr auto 1fr", gap: 16, padding: 16, alignItems: "center" }}>
                <Party who={t.payer} role="Payer" />
                <div style={{ textAlign: "center", color: "var(--tx-dim)" }}>
                  <div style={{ fontSize: 18 }}>→</div>
                  <div className="num" style={{ fontSize: 10.5 }}>
                    {t.channel}
                  </div>
                </div>
                <Party who={t.payee} role="Payee" risk={t.score >= 70} />
              </div>
              <div className="hr" />
              <div style={{ display: "grid", gridTemplateColumns: "repeat(3,1fr)", gap: 0, padding: "4px 16px" }}>
                <Mini k="Device" v={t.device ?? "—"} flag={!!t.deviceNew} />
                <Mini k="Location signal" v={t.location ?? "—"} />
                <Mini k="Anomaly" v={t.locFlag || "None detected"} flag={!!t.locFlag} />
              </div>
            </div>

            {/* contributing signals */}
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card-h">
                <h3>Top contributing signals</h3>
                <span className="sub">rules · ML · graph · agent</span>
              </div>
              <div style={{ padding: "4px 16px 12px" }}>
                {t.signals.map((s) => (
                  <SignalRow key={s.src + s.label} s={s} />
                ))}
              </div>
            </div>

            {/* graph + similar */}
            <div style={{ display: "grid", gridTemplateColumns: "1.2fr 1fr", gap: 16, marginTop: 16, alignItems: "start" }}>
              <div className="card">
                <div className="card-h">
                  <h3>Beneficiary graph</h3>
                  {graphRisky && (
                    <span className="badge risk" style={{ marginLeft: "auto" }}>
                      mule path
                    </span>
                  )}
                </div>
                <div style={{ padding: 12 }}>
                  {showLive && !realGraph ? (
                    <div style={{ padding: "40px 0", textAlign: "center", fontSize: 12, color: "var(--tx-dim)" }}>
                      Account graph unavailable for this investigation.
                    </div>
                  ) : (
                    <GraphMini key={t.id} data={realGraph ?? GRAPH} simulate={!realGraph} />
                  )}
                  <div style={{ fontSize: 11, color: "var(--tx-lo)", marginTop: 8, display: "flex", gap: 14 }}>
                    <span>
                      <span style={{ color: "var(--risk)" }}>—</span> suspicious link
                    </span>
                    <span>
                      <span style={{ color: "var(--tx-lo)" }}>--</span> normal flow
                    </span>
                  </div>
                </div>
              </div>
              <div className="card">
                <div className="card-h">
                  <h3>Similar past cases</h3>
                  <span className="sub">case memory</span>
                </div>
                <div style={{ padding: "4px 14px 12px" }}>
                  {t.similar.length === 0 && (
                    <div style={{ fontSize: 12, color: "var(--tx-dim)", padding: "16px 0", textAlign: "center" }}>
                      No similar fraud cases — clean profile.
                    </div>
                  )}
                  {t.similar.map((s) => (
                    <div key={s.id} className="kv">
                      <span className="k num" style={{ color: "var(--tx-mid)" }}>
                        {s.id}
                      </span>
                      <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span className="num" style={{ fontSize: 10.5, color: "var(--tx-lo)" }}>
                          {(s.match * 100).toFixed(0)}%
                        </span>
                        <span className={"badge " + (s.outcome.includes("Confirmed") ? "risk" : "neu")} style={{ fontSize: 9.5 }}>
                          {s.outcome}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* agent reasoning + policy evidence */}
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card-h">
                <span className="dot ac" />
                <h3>Agent reasoning</h3>
                <span className="sub">Gemini · ADK · why this verdict</span>
              </div>
              <div style={{ padding: 16 }}>
                <p style={{ fontSize: 13, lineHeight: 1.6, color: "var(--tx-hi)", margin: 0 }}>{t.agent_summary}</p>
                <div style={{ marginTop: 14 }}>
                  <span className="eyebrow">Retrieved policy evidence</span>
                  <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                    {t.policy_cites.map((p, i) => (
                      <div
                        key={p.id}
                        {...pressProps(() =>
                          openModal({
                            kind: "policy",
                            cite: p,
                            body: showLive ? (p.text ?? detail.retrieved_clauses?.[i]) : undefined,
                            traceId: t.trace,
                          }),
                        )}
                        className="focusable"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 10,
                          padding: "8px 10px",
                          background: "var(--bg-1)",
                          border: "1px solid var(--line)",
                          borderRadius: "var(--r-sm)",
                          cursor: "pointer",
                        }}
                      >
                        <span className="mono" style={{ fontSize: 11, color: "var(--ac-hi)" }}>
                          {p.id}
                        </span>
                        <span style={{ fontSize: 12, color: "var(--tx-mid)" }}>{p.t}</span>
                        <span className="badge neu" style={{ marginLeft: "auto" }}>
                          {p.ver}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            {/* reason code preview EN/HI */}
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card-h">
                <h3>Customer reason code</h3>
                <div className="chips" style={{ marginLeft: "auto" }}>
                  <span {...pressProps(() => setLang("en"))} aria-pressed={lang === "en"} className={"badge focusable " + (lang === "en" ? "ac" : "neu")} style={{ cursor: "pointer" }}>
                    English
                  </span>
                  <span {...pressProps(() => setLang("hi"))} aria-pressed={lang === "hi"} className={"badge focusable " + (lang === "hi" ? "ac" : "neu")} style={{ cursor: "pointer" }}>
                    हिन्दी
                  </span>
                </div>
              </div>
              <div style={{ padding: 16 }}>
                <div style={{ background: "var(--bg-1)", border: "1px solid var(--line)", borderRadius: "var(--r-sm)", padding: "14px 16px" }}>
                  <p className={lang === "hi" ? "deva" : ""} style={{ margin: 0, fontSize: 14, lineHeight: 1.7, color: "var(--tx-hi)" }}>
                    “{lang === "en" ? t.reason_en : t.reason_hi}”
                  </p>
                </div>
                <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center" }}>
                  <span className="eyebrow">Eval</span>
                  {(showLive && detail.evals
                    ? [
                        { k: "Groundedness", v: detail.evals.groundedness, pass: detail.evals.groundedness >= EVAL_TARGETS.groundedness },
                        { k: "Policy-fit", v: detail.evals.policy_fit, pass: detail.evals.policy_fit >= EVAL_TARGETS.policy_fit },
                        { k: "Reason-code", v: detail.evals.reason_code, pass: detail.evals.reason_code >= EVAL_TARGETS.reason_code },
                      ]
                    : TRACE.evals
                  ).map((e) => (
                    <span key={e.k} className={"badge " + (e.pass ? "ok" : "risk")} style={{ fontSize: 9.5 }}>
                      {e.k} {evalPct(e.v)}
                    </span>
                  ))}
                  {(realRcEval !== undefined ? realRcEval < EVAL_TARGETS.reason_code : t.id === "TXN-9F3A21") && (
                    <button className="btn ghost sm" onClick={() => go("/lab")} style={{ marginLeft: "auto", color: "var(--px)" }}>
                      Reason-code weak → fix in Lab →
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* decision panel */}
            <div className="card" style={{ marginTop: 16, position: "sticky", bottom: 0, borderColor: "var(--line-2)", boxShadow: "var(--sh-2)" }}>
              <div style={{ padding: 16, display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <div style={{ marginRight: "auto" }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <span className="eyebrow">Analyst decision</span>
                    <SourceTag mode={live ? "live" : "demo"} title={live ? "Decisions persist via POST /api/decisions" : "Demo mode — decisions are simulated, nothing persists"} />
                  </span>
                  <div style={{ fontSize: 12, color: "var(--tx-lo)", marginTop: 3 }}>
                    {live ? "Every action persists a decision record on the agent backend." : "Demo mode — actions are simulated and not persisted."}
                  </div>
                </div>
                <button className="btn ok" onClick={() => act("approve", "Approved " + t.verdict)}>
                  Approve {t.verdict}
                </button>
                <button className="btn" onClick={() => act("override", "Overridden")}>
                  Override
                </button>
                <button className="btn" onClick={() => act("escalate", "Escalated")}>
                  Escalate
                </button>
                <button className="btn ghost" onClick={() => act("evidence", "Evidence requested")}>
                  Request evidence
                </button>
                <button className="btn danger" onClick={() => act("fp", "Marked false positive")}>
                  False positive
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* ---- evidence / trace panel ---- */}
      {tracePanel && (
        <TracePanel
          onClose={() => setTracePanel(false)}
          openModal={openModal}
          trace={showLive ? realTrace : TRACE}
          mode={showLive ? "live" : "demo"}
          onRetry={live ? retryDetail : undefined}
        />
      )}
    </div>
  );
}

function LoadingPanel({ txn }: { txn: string }) {
  return (
    <div className="card" style={{ padding: 40, textAlign: "center" }}>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
        <span className="dot ac pulse" />
        <span style={{ fontSize: 13, color: "var(--tx-mid)" }}>
          Running live investigation for <span className="num" style={{ color: "var(--tx-hi)" }}>{txn}</span>…
        </span>
      </div>
      <div style={{ fontSize: 11.5, color: "var(--tx-dim)", marginTop: 10 }}>
        The agent backend is executing the full multi-agent pipeline — this can take a few seconds.
      </div>
      <div className="meter" style={{ marginTop: 18, maxWidth: 320, marginLeft: "auto", marginRight: "auto" }}>
        <i className="pulse" style={{ width: "40%", background: "var(--ac)" }} />
      </div>
    </div>
  );
}

function ErrorPanel({ txn, onRetry }: { txn: string; onRetry: () => void }) {
  return (
    <div className="card" style={{ padding: 40, textAlign: "center", borderColor: "var(--risk-line)" }}>
      <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
        <span className="dot risk" />
        <span style={{ fontSize: 13, color: "var(--tx-hi)" }}>
          Could not load the live investigation for <span className="num">{txn}</span>.
        </span>
      </div>
      <div style={{ fontSize: 11.5, color: "var(--tx-lo)", marginTop: 10 }}>
        The backend is unreachable, returned an error, or sent an invalid payload. Nothing was fabricated in its place.
      </div>
      <button className="btn sm" style={{ marginTop: 16 }} onClick={onRetry}>
        Retry investigation
      </button>
    </div>
  );
}

function Party({ who, role, risk }: { who: PartyT; role: string; risk?: boolean }) {
  return (
    <div
      style={{
        border: "1px solid " + (risk ? "var(--risk-line)" : "var(--line)"),
        background: risk ? "var(--risk-soft)" : "var(--bg-1)",
        borderRadius: "var(--r-sm)",
        padding: 12,
      }}
    >
      <span className="eyebrow">
        {role}
        {risk && <span style={{ color: "var(--risk)" }}> · flagged</span>}
      </span>
      <div style={{ fontSize: 13.5, color: "var(--tx-hi)", marginTop: 6, fontWeight: 500 }}>{who.name}</div>
      <div className="num" style={{ fontSize: 11.5, color: risk ? "#ff9b97" : "var(--ac-hi)", marginTop: 2 }}>
        {who.vpa}
      </div>
      <div style={{ fontSize: 11, color: "var(--tx-lo)", marginTop: 2 }}>{who.bank}</div>
    </div>
  );
}

function Mini({ k, v, flag }: { k: string; v: string; flag?: boolean }) {
  return (
    <div style={{ padding: "10px 0" }}>
      <div className="eyebrow">{k}</div>
      <div style={{ fontSize: 12, color: flag ? "#ffc46b" : "var(--tx-mid)", marginTop: 4 }}>
        {flag && "⚠ "}
        {v}
      </div>
    </div>
  );
}

/* ---- right-side evidence/trace panel ---- */
/** Span-kind → rail color. Unknown kinds (future OpenInference taxonomy) fall back safely. */
const KIND_COL: Record<string, string> = {
  LLM: "var(--px)",
  TOOL: "var(--ac)",
  RETRIEVER: "var(--warn)",
  CHAIN: "var(--tx-lo)",
  AGENT: "var(--ac-hi)",
};
const kindCol = (k: string) => KIND_COL[k] ?? "var(--tx-lo)";

/** Span status → name color. Unknown statuses off the wire fall back to the default. */
const STATUS_COL: Record<string, string> = { error: "var(--risk)", warn: "#ffc46b" };
const statusCol = (st: string) => STATUS_COL[st] ?? "var(--tx-hi)";

function TracePanel({
  onClose,
  openModal,
  trace,
  mode,
  onRetry,
}: {
  onClose: () => void;
  openModal: (m: ModalPayload) => void;
  trace: Trace | null;
  mode: "live" | "demo";
  onRetry?: () => void;
}) {
  const tr = trace;
  const [open, setOpen] = useState<string | null>("s7");

  if (!tr) {
    return (
      <div style={{ borderLeft: "1px solid var(--line)", display: "flex", flexDirection: "column", overflow: "hidden", background: "var(--bg-1)" }}>
        <div style={{ padding: "13px 16px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 10 }}>
          <span className="dot warn" />
          <div>
            <h3 style={{ fontSize: 13 }}>Evidence &amp; trace</h3>
            <div className="mono" style={{ fontSize: 10.5, color: "var(--tx-dim)" }}>
              OpenInference
            </div>
          </div>
          <button className="btn ghost sm" onClick={onClose} style={{ marginLeft: "auto" }}>
            Hide ›
          </button>
        </div>
        <div style={{ padding: 24, textAlign: "center", fontSize: 12, color: "var(--tx-dim)" }}>
          Trace detail unavailable for this investigation.
          {onRetry && (
            <div>
              <button className="btn sm" style={{ marginTop: 12 }} onClick={onRetry}>
                Retry
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const failingEval = tr.evals.find((e) => !e.pass);
  // real traces may not report a total — derive the gantt scale from span extents
  const ganttTotal = tr.totalMs ?? Math.max(1, ...tr.spans.map((s) => s.t0 + s.ms));

  return (
    <div
      style={{
        borderLeft: "1px solid var(--line)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "var(--bg-1)",
      }}
    >
      <div style={{ padding: "13px 16px", borderBottom: "1px solid var(--line)", display: "flex", alignItems: "center", gap: 10 }}>
        <span className="dot ac" />
        <div>
          <h3 style={{ fontSize: 13 }}>Evidence &amp; trace</h3>
          <div className="mono" style={{ fontSize: 10.5, color: "var(--tx-dim)" }}>
            OpenInference · {tr.id}
          </div>
        </div>
        <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
          <SourceTag mode={mode} />
          <button className="btn ghost sm" onClick={onClose}>
            Hide ›
          </button>
        </span>
      </div>

      {/* trace meta — null totals render as "—", never invented */}
      <div style={{ display: "flex", gap: 0, borderBottom: "1px solid var(--line)" }}>
        {(
          [
            ["Latency", tr.totalMs === null ? "—" : tr.totalMs + "ms"],
            ["Tokens", tr.tokens === null ? "—" : (tr.tokens / 1000).toFixed(1) + "k"],
            ["Cost", tr.cost === null ? "—" : "$" + tr.cost],
            ["Spans", String(tr.spans.length)],
          ] as [string, string][]
        ).map(([k, v]) => (
          <div key={k} style={{ flex: 1, padding: "10px 12px", borderRight: "1px solid var(--line-soft)", textAlign: "center" }}>
            <div className="eyebrow" style={{ fontSize: 9 }}>
              {k}
            </div>
            <div className="num" style={{ fontSize: 13, color: "var(--tx-hi)", marginTop: 2 }}>
              {v}
            </div>
          </div>
        ))}
      </div>

      {/* eval scores on this verdict */}
      <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--line)" }}>
        <span className="eyebrow">Verdict evals</span>
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
          {tr.evals.map((e) => (
            <EvalBadge key={e.k} label={e.k} v={e.v} target={evalTargetForLabel(e.k)} />
          ))}
        </div>
        {failingEval && (
          <div
            style={{
              marginTop: 10,
              padding: "8px 10px",
              background: "var(--risk-soft)",
              border: "1px solid var(--risk-line)",
              borderRadius: "var(--r-sm)",
              fontSize: 11,
              color: "#ff9b97",
            }}
          >
            ⚠ {failingEval.k} {failingEval.v.toFixed(2)} — {failingEval.note ?? "below target"}
          </div>
        )}
      </div>

      {/* span timeline */}
      <div className="scroll" style={{ flex: 1, padding: "8px 0" }}>
        <div style={{ padding: "4px 16px" }}>
          <span className="eyebrow">Trace timeline</span>
        </div>
        {tr.spans.map((s) => {
          const isOpen = open === s.id;
          return (
            <div key={s.id} style={{ borderBottom: "1px solid var(--line-soft)" }}>
              <div
                {...pressProps(() => setOpen(isOpen ? null : s.id))}
                className="focusable"
                aria-expanded={isOpen}
                style={{ display: "flex", alignItems: "center", gap: 9, padding: "9px 16px", cursor: "pointer", background: isOpen ? "var(--bg-2)" : "transparent" }}
              >
                <span style={{ width: 3, alignSelf: "stretch", borderRadius: 2, background: kindCol(s.kind), flex: "none" }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span className="mono" style={{ fontSize: 11.5, color: statusCol(s.status) }}>
                      {s.name}
                    </span>
                    {(s.status === "warn" || s.status === "error") && (
                      <span style={{ color: s.status === "error" ? "var(--risk)" : "var(--warn)", fontSize: 11 }}>⚠</span>
                    )}
                  </div>
                  {/* mini gantt */}
                  <div style={{ position: "relative", height: 3, background: "var(--bg-3)", borderRadius: 2, marginTop: 5 }}>
                    <div
                      style={{
                        position: "absolute",
                        left: (s.t0 / ganttTotal) * 100 + "%",
                        width: Math.max(2, (s.ms / ganttTotal) * 100) + "%",
                        height: "100%",
                        background: kindCol(s.kind),
                        borderRadius: 2,
                      }}
                    />
                  </div>
                </div>
                <span className="mono" style={{ fontSize: 9.5, color: "var(--tx-dim)", width: 30, textAlign: "right" }}>
                  {s.kind}
                </span>
                <span className="num" style={{ fontSize: 10.5, color: "var(--tx-lo)", width: 38, textAlign: "right" }}>
                  {s.ms}ms
                </span>
              </div>
              {isOpen && (
                <div className="fade-in" style={{ padding: "4px 16px 12px 28px", fontSize: 11.5 }}>
                  <SpanKV k="in" v={s.in} />
                  <SpanKV k="out" v={s.out} accent />
                  {s.model && <SpanKV k="model" v={s.model} />}
                  {s.cite && (
                    <div style={{ marginTop: 6 }}>
                      <span className="badge ac" style={{ fontSize: 9 }}>
                        cited · {s.cite}
                      </span>
                    </div>
                  )}
                  {s.warn && (
                    <div
                      style={{
                        marginTop: 8,
                        padding: "7px 9px",
                        background: "var(--warn-soft)",
                        border: "1px solid var(--warn-line)",
                        borderRadius: 5,
                        color: "#ffc46b",
                        fontSize: 11,
                      }}
                    >
                      ⚠ {s.warn}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div style={{ padding: 12, borderTop: "1px solid var(--line)" }}>
        <button className="btn sm" style={{ width: "100%" }} onClick={() => openModal({ kind: "trace_raw", trace: tr })}>
          Inspect raw spans (engineers)
        </button>
      </div>
    </div>
  );
}

function SpanKV({ k, v, accent }: { k: string; v: string; accent?: boolean }) {
  return (
    <div style={{ display: "flex", gap: 8, padding: "3px 0" }}>
      <span className="mono" style={{ color: "var(--tx-dim)", width: 30, flex: "none" }}>
        {k}
      </span>
      <span style={{ color: accent ? "var(--ac-hi)" : "var(--tx-mid)" }}>{v}</span>
    </div>
  );
}
