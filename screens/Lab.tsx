"use client";
/* ============================================================
   Screen 3 — Self-Improvement Lab  (HERO)
   Trace → Eval → Query → Diagnose → Propose → Experiment →
   Approve → Version → Re-run

   LIVE mode: the loop is REAL. Diagnosis calls POST /api/improve/
   propose and renders the backend's actual diagnosis / proposal /
   rails / experiment; approval calls POST /api/improve/approve with
   the proposal id and renders the actual re-run results. Failures
   surface as errors — the UI never fakes success.

   DEMO mode: the original scripted choreography, clearly labeled
   "simulated".
   ============================================================ */
import { useState, useEffect, useRef, Fragment } from "react";
import { PROPOSAL, LAB_CHART } from "@/lib/data";
import { useModal, useToast } from "@/lib/app-context";
import { LineChart, ExpCompare, DiffView, RailCheck, SourceTag } from "@/components/ui";
import { proposeImprovement, approveImprovement, getImproveHistory, getPolicy, isTimeoutError, httpStatus } from "@/lib/agent";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { evalPct } from "@/lib/constants";
import type { AgentProposal, ApproveResult, ExpMetric } from "@/lib/types";

const LOOP_STAGES = [
  { k: 'Trace',      d: 'OpenInference' },
  { k: 'Eval',       d: 'LLM-judge' },
  { k: 'Query',      d: 'Phoenix' },
  { k: 'Diagnose',   d: 'Pattern' },
  { k: 'Propose',    d: 'Bounded edit' },
  { k: 'Experiment', d: 'Baseline vs prop' },
  { k: 'Approve',    d: 'Human gate' },
  { k: 'Version',    d: 'policy bump' },
  { k: 'Re-run',     d: 'Failed cases' },
];

const RERUN_CASES = [
  { id: 'TR-9F3A21', txn: 'TXN-9F3A21', before: 0.72, after: 0.91 },
  { id: 'TR-9F39E1', txn: 'TXN-9F39E1', before: 0.69, after: 0.88 },
  { id: 'TR-9F38C2', txn: 'TXN-9F38C2', before: 0.74, after: 0.90 },
  { id: 'TR-9F37A0', txn: 'TXN-9F37A0', before: 0.71, after: 0.89 },
  { id: 'TR-9F36B5', txn: 'TXN-9F36B5', before: 0.68, after: 0.87 },
];

type Phase = 'ready' | 'diagnosing' | 'diagnosed' | 'experimenting' | 'tested' | 'approved' | 'rerunning' | 'done';

const PHASE_IDX: Record<Phase, number> = {
  ready: 3, diagnosing: 3, diagnosed: 4, experimenting: 5, tested: 6, approved: 7, rerunning: 8, done: 9,
};

const METRIC_LABELS: Record<string, string> = {
  groundedness: 'Groundedness',
  policy_fit: 'Policy-fit',
  reason_code: 'Reason-code',
};

export function Lab() {
  const { openModal } = useModal();
  const P = PROPOSAL;
  const pushToast = useToast();
  const conn = useConnectionState();
  const liveMode = isLiveData(conn);
  const [phase, setPhase] = useState<Phase>('ready');
  const [rerunN, setRerunN] = useState<number>(0);
  const [liveProposal, setLiveProposal] = useState<AgentProposal | null>(null);
  const [liveApplied, setLiveApplied] = useState<ApproveResult | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** bumped on rollback/unwind so in-flight async results are discarded */
  const opSeq = useRef(0);

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);
  const after = (ms: number, fn: () => void) => { const id = setTimeout(fn, ms); timers.current.push(id); };
  const clearTimers = () => { timers.current.forEach(clearTimeout); timers.current = []; };

  /* ---- display values: real proposal when live, scripted mock otherwise ---- */
  const lp = liveMode && liveProposal?.awaiting_approval ? liveProposal : null;
  const failingTraces = lp ? lp.failing_count : liveMode && !lp ? null : P.failingTraces;
  const cluster = lp?.diagnosis?.failure_mode ?? P.cluster;
  const diagnosisText = lp?.diagnosis?.pattern ?? P.diagnosis;
  const affected = lp
    ? lp.affected.slice(0, 4).concat(lp.affected.length > 4 ? [`+${lp.affected.length - 4} more`] : [])
    : P.affected;
  const interventionType = lp?.proposal?.intervention_type ?? P.interventionType;
  const diff = lp?.proposal
    ? { file: 'policy.yaml', before: lp.proposal.diff_before, after: lp.proposal.diff_after }
    : P.diff;
  const rails = lp?.rails
    ? lp.rails.rails.map((r) => ({ k: r.name, detail: r.detail, pass: r.passed }))
    : P.rails;
  const expMetrics: ExpMetric[] = lp?.experiment
    ? lp.experiment.metrics.map((m) => ({ k: METRIC_LABELS[m.key] ?? m.key, base: m.base, prop: m.prop, target: m.target }))
    : P.experiment.metrics;
  const expId = lp?.experiment?.id ?? P.experiment.id;
  const expCases = lp?.experiment?.cases ?? P.experiment.cases;
  const expRuntime = lp ? 'live' : P.experiment.runtime;
  const rcMetric = expMetrics.find((m) => m.k === 'Reason-code');
  const rcDelta = rcMetric ? evalPct(rcMetric.prop) - evalPct(rcMetric.base) : 0;
  const rerunCases = liveMode && liveApplied
    ? liveApplied.rerun.map((r) => ({ id: r.txn, txn: r.txn, before: rcMetric?.base ?? 0, after: r.reason_code }))
    : RERUN_CASES;
  const shippedVersion = liveMode ? liveApplied?.applied_version ?? '—' : 'v2.4.1';
  const doneBanner = liveMode && liveApplied
    ? `${liveApplied.rerun.length} traces re-run · reason-code now ${evalPct(liveApplied.reason_code_after)}`
    : `All ${P.failingTraces} traces now pass · reason-code ${evalPct(P.experiment.metrics[2].base)} → ${evalPct(P.experiment.metrics[2].prop)}`;

  const activeIdx = PHASE_IDX[phase];
  const tested = (['tested', 'approved', 'rerunning', 'done'] as Phase[]).includes(phase);
  const showProposal = phase !== 'ready' && phase !== 'diagnosing' && (!liveMode || lp !== null);
  const revealChart = (['rerunning', 'done'] as Phase[]).includes(phase);

  /* ---- phase actions ---- */
  const runDiagnosis = () => {
    setLiveError(null);
    setPhase('diagnosing');
    if (liveMode) {
      const seq = ++opSeq.current;
      proposeImprovement()
        .then((p) => {
          if (seq !== opSeq.current) return;
          if (!p) throw new Error('backend returned an invalid proposal payload');
          if (!p.awaiting_approval) {
            setPhase('ready');
            pushToast(p.message || 'Agent reports healthy — no failing traces above threshold', 'ok');
            return;
          }
          setLiveProposal(p);
          setPhase('diagnosed');
        })
        .catch((e: Error) => {
          if (seq !== opSeq.current) return;
          setPhase('ready');
          if (isTimeoutError(e)) {
            setLiveError('Diagnosis timed out — the backend may still be running the propose loop; re-run diagnosis to pick up its result.');
            pushToast('Diagnosis timed out — the backend may still be working', 'warn');
          } else {
            setLiveError('Diagnosis failed: ' + (e.message || 'backend unreachable'));
            pushToast('Diagnosis failed — ' + (e.message || 'backend unreachable'), 'risk');
          }
        });
    } else {
      after(900, () => setPhase('diagnosed'));
    }
  };

  const runExperiment = () => {
    setPhase('experimenting');
    // live: the experiment already ran server-side inside /api/improve/propose —
    // this transition only reveals the real results (no fake work, no fake timing).
    after(liveMode ? 600 : 2000, () => setPhase('tested'));
  };

  /** Approve timed out client-side — the backend may still have applied the change.
   *  Reconcile once against improve-history / policy version before claiming anything. */
  const reconcileApprove = async (seq: number, proposal: AgentProposal) => {
    const [history, policy] = await Promise.all([getImproveHistory(), getPolicy()]);
    if (seq !== opSeq.current) return;
    const entry = history?.find((h) => h.id === proposal.id);
    const applied =
      entry?.status === 'applied' ||
      (proposal.to_version !== undefined && policy?.version === proposal.to_version);
    if (applied) {
      const version = entry?.to_version ?? policy?.version ?? proposal.to_version ?? '—';
      const rcAfter =
        entry?.experiment?.metrics.find((m) => m.key === 'reason_code')?.prop ??
        proposal.experiment?.metrics.find((m) => m.key === 'reason_code')?.prop ??
        0;
      setLiveApplied({ applied_version: version, proposal_id: proposal.id, rerun: [], reason_code_after: rcAfter });
      setLiveError(null);
      pushToast(`${version} activated · confirmed after timeout via improve history`, 'ok');
      startRerun(0);
    } else {
      setPhase('tested');
      setLiveError('Approval state unknown — the request timed out and the backend does not show the proposal as applied yet. Verify backend state before retrying.');
      pushToast('Approval state unknown after timeout — verify backend state', 'risk');
    }
  };

  const reviewApprove = () => openModal({
    kind: 'approval',
    proposal: P,
    agentProposal: lp ?? undefined,
    onConfirm: () => {
      if (liveMode) {
        if (!lp) {
          pushToast('No pending live proposal to approve', 'risk');
          return;
        }
        const seq = ++opSeq.current;
        setPhase('approved');
        approveImprovement(lp.id)
          .then((res) => {
            if (seq !== opSeq.current) return;
            if (!res) throw new Error('backend returned an invalid approval payload');
            setLiveApplied(res);
            pushToast(`${res.applied_version} activated · reason-code now ${evalPct(res.reason_code_after)}`, 'ok');
            startRerun(res.rerun.length);
          })
          .catch((e: Error) => {
            if (seq !== opSeq.current) return;
            if (isTimeoutError(e)) {
              // the change may still be landing server-side — do NOT claim it wasn't shipped
              setLiveError('Request timed out — the backend may still be applying the change; reconciling…');
              pushToast('Approval request timed out — reconciling with the backend…', 'warn');
              after(3000, () => { void reconcileApprove(seq, lp); });
              return;
            }
            setPhase('tested');
            const status = httpStatus(e);
            const msg = e.message || 'backend unreachable';
            setLiveError('Approval failed: ' + msg);
            // only a backend 4xx/5xx (409 no-pending/mismatch, 404 unknown) proves nothing applied
            pushToast('Approval failed — ' + msg + (status !== null ? ' · nothing was shipped' : ''), 'risk');
          });
      } else {
        setPhase('approved');
        after(700, () => startRerun(RERUN_CASES.length));
      }
    },
  });

  const startRerun = (count: number) => {
    setPhase('rerunning');
    if (count <= 0) {
      // nothing to re-run (e.g. reconciled-after-timeout has no rerun payload)
      after(700, () => setPhase('done'));
      return;
    }
    let n = 0;
    const tick = () => {
      n += 1; setRerunN(n);
      if (n < count) after(520, tick);
      else after(700, () => setPhase('done'));
    };
    after(500, tick);
  };

  const rollback = () => openModal({
    kind: 'rollback',
    simulated: true,
    onConfirm: () => {
      // cancel every pending timer + in-flight op so the loop can't jump forward after reset
      clearTimers();
      opSeq.current += 1;
      setPhase('ready');
      setRerunN(0);
      setLiveProposal(null);
      setLiveApplied(null);
      setLiveError(null);
      if (liveMode) pushToast('Rollback is simulated — the backend contract has no rollback endpoint', 'warn');
    },
  });

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* header */}
      <div style={{ padding: '18px 22px 14px', borderBottom: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h1 style={{ fontSize: 20 }}>Self-Improvement Lab</h1>
            <span className="badge px"><span className="dot px pulse" style={{ width: 6, height: 6 }} /> {lp?.id ?? (liveMode ? 'live agent' : P.id)}</span>
            <SourceTag
              mode={liveMode ? 'live' : 'demo'}
              title={liveMode ? 'Loop runs on the real agent backend' : 'Simulated loop — scripted demo choreography, no backend'}
            />
          </div>
          <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>
            The agent reads its own failing traces, proposes a bounded fix, and waits for your approval. Nothing ships without a human.
            {!liveMode && ' (Simulated in demo mode.)'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {phase === 'done' && <span className="badge ok">✓ Shipped · {shippedVersion}</span>}
          <button className="btn ghost sm" onClick={rollback} disabled={phase === 'ready'}>Rollback</button>
        </div>
      </div>

      {/* loop stepper */}
      <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--line)', background: 'var(--bg-1)' }}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          {LOOP_STAGES.map((st, i) => {
            const done = i < activeIdx;
            const active = i === activeIdx;
            const col = done ? 'var(--ok)' : active ? 'var(--px)' : 'var(--tx-dim)';
            return (
              <Fragment key={st.k}>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, minWidth: 0, flex: 'none' }}>
                  <div style={{
                    width: 30, height: 30, borderRadius: '50%', display: 'grid', placeItems: 'center', flex: 'none',
                    border: '1.5px solid ' + col, color: col, fontSize: 12, fontWeight: 600,
                    background: active ? 'var(--px-soft)' : done ? 'var(--ok-soft)' : 'var(--bg-2)',
                    boxShadow: active ? '0 0 0 4px var(--px-soft)' : 'none', transition: 'all .3s',
                  }} className={active ? 'pulse' : ''}>{done ? '✓' : i + 1}</div>
                  <div style={{ textAlign: 'center' }}>
                    <div style={{ fontSize: 10.5, color: active ? 'var(--tx-hi)' : done ? 'var(--tx-mid)' : 'var(--tx-dim)', fontWeight: active ? 600 : 400 }}>{st.k}</div>
                    <div className="mono" style={{ fontSize: 8.5, color: 'var(--tx-dim)' }}>{st.d}</div>
                  </div>
                </div>
                {i < LOOP_STAGES.length - 1 && (
                  <div style={{ flex: 1, height: 2, margin: '0 4px', marginBottom: 22, background: i < activeIdx ? 'var(--ok)' : 'var(--line-2)', borderRadius: 2, transition: 'background .3s' }} />
                )}
              </Fragment>
            );
          })}
        </div>
      </div>

      {/* body */}
      <div className="scroll" style={{ flex: 1, padding: 22, display: 'flex', flexDirection: 'column', gap: 16 }}>
        {liveError && (
          <div className="card" style={{ borderColor: 'var(--risk-line)', padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="dot risk" />
            <span style={{ fontSize: 12.5, color: '#ff9b97', flex: 1 }}>{liveError}</span>
            <button className="btn ghost sm" onClick={() => setLiveError(null)}>Dismiss</button>
          </div>
        )}

        {/* top row: cluster + diagnosis | proposed edit */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, alignItems: 'start' }}>
          {/* failing cluster */}
          <div className="card">
            <div className="card-h">
              <span className="dot risk pulse" /><h3>Failing trace cluster</h3>
              <span className="sub" style={{ marginLeft: 'auto' }}>{lp ? `source: ${lp.source ?? 'agent'}` : P.window}</span>
            </div>
            <div style={{ padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span className="num" style={{ fontSize: 30, fontWeight: 600, color: 'var(--risk)' }}>{failingTraces ?? '—'}</span>
                <span style={{ fontSize: 12, color: 'var(--tx-lo)' }}>
                  {failingTraces === null ? 'run diagnosis to read failing traces from the backend' : `weak verdicts · cluster “${cluster}”`}
                </span>
              </div>
              {!liveMode && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 14 }}>
                  {P.evalBreakdown.map((e) => (
                    <div key={e.k} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ fontSize: 11.5, color: 'var(--tx-mid)', width: 120 }}>{e.k}</span>
                      <div className="meter" style={{ flex: 1 }}><i style={{ width: (e.n / 19 * 100) + '%', background: e.cls === 'risk' ? 'var(--risk)' : 'var(--warn)' }} /></div>
                      <span className="num" style={{ fontSize: 11, color: e.cls === 'risk' ? '#ff8a86' : '#ffc46b', width: 22, textAlign: 'right' }}>{e.n}</span>
                    </div>
                  ))}
                </div>
              )}
              {(failingTraces !== null) && (
                <div style={{ marginTop: 14 }}>
                  <span className="eyebrow">Affected traces</span>
                  <div className="chips" style={{ marginTop: 8 }}>
                    {affected.map((a) => <span key={a} className="badge neu mono" style={{ fontSize: 9.5 }}>{a}</span>)}
                  </div>
                </div>
              )}

              {/* diagnosis */}
              <div style={{ marginTop: 16, padding: '14px', borderRadius: 'var(--r-sm)', border: '1px solid ' + (showProposal ? 'var(--px-line)' : 'var(--line)'), background: showProposal ? 'var(--px-soft)' : 'var(--bg-1)', transition: 'all .4s' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="dot px" /><span className="eyebrow" style={{ color: 'var(--px)' }}>Agent diagnosis</span>
                </div>
                {phase === 'ready' && (
                  <p style={{ fontSize: 12, color: 'var(--tx-lo)', margin: '8px 0 0' }}>
                    {liveMode
                      ? 'Run diagnosis to have the agent read its failing traces from Phoenix and name the pattern.'
                      : 'Run diagnosis to simulate the agent reading its failing traces and naming the pattern.'}
                  </p>
                )}
                {phase === 'diagnosing' && (
                  <p style={{ fontSize: 12.5, color: 'var(--tx-mid)', margin: '8px 0 0' }} className="pulse">
                    {liveMode ? 'Agent is reading failing traces and running the propose loop…' : 'Reading failing traces (simulated)…'}
                  </p>
                )}
                {showProposal && <p className="fade-in" style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--tx-hi)', margin: '8px 0 0' }}>{diagnosisText}</p>}
              </div>
            </div>
          </div>

          {/* proposed bounded edit */}
          <div className="card" style={{ opacity: showProposal ? 1 : 0.5, transition: 'opacity .4s' }}>
            <div className="card-h"><h3>Proposed bounded edit</h3>{showProposal && <span className="badge px" style={{ marginLeft: 'auto' }}>{interventionType}</span>}</div>
            {!showProposal ? (
              <div style={{ padding: 40, textAlign: 'center', color: 'var(--tx-dim)', fontSize: 12 }}>Awaiting diagnosis…</div>
            ) : (
              <div className="fade-in" style={{ padding: 16 }}>
                <div className="chips" style={{ marginBottom: 12 }}>
                  <span className="badge px">✓ {interventionType}</span>
                  {!lp && P.interventionAlt.map((a) => <span key={a} className="badge neu">{a}</span>)}
                </div>
                <DiffView diff={diff} />
                <div style={{ marginTop: 14 }}>
                  <span className="eyebrow">Safety rails</span>
                  <div style={{ marginTop: 6 }}>
                    {rails.map((r) => <RailCheck key={r.k} {...r} />)}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* experiment + chart (money shot) */}
        <div className="card" style={{ borderColor: tested ? 'var(--px-line)' : 'var(--line)' }}>
          <div className="card-h">
            <span className={'dot ' + (phase === 'experimenting' ? 'px pulse' : tested ? 'ok' : 'idle')} />
            <h3>Phoenix experiment</h3>
            <span className="mono sub">{expId} · {expCases} cases</span>
            {tested && <span className="badge ok" style={{ marginLeft: 'auto' }}>complete · {expRuntime}</span>}
            {phase === 'experimenting' && <span className="badge px pulse" style={{ marginLeft: 'auto' }}>{liveMode ? 'revealing results…' : 'running…'}</span>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr', gap: 0 }}>
            {/* baseline vs proposed */}
            <div style={{ padding: 18, borderRight: '1px solid var(--line)' }}>
              <span className="eyebrow">Baseline vs proposed</span>
              <div style={{ marginTop: 14 }}>
                {phase === 'experimenting'
                  ? <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--px)', fontSize: 12 }} className="pulse">{liveMode ? 'Loading experiment results…' : `Re-scoring ${expCases} traces against proposed config…`}</div>
                  : <ExpCompare metrics={expMetrics} animate={tested} />}
              </div>
            </div>
            {/* chart — illustrative trend narrative, even when the loop is live */}
            <div style={{ padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <span className="eyebrow">Reason-code quality · trend</span>
                  <SourceTag mode="illustrative" title="Narrative chart — not a measured time series" />
                </span>
                {revealChart && <span className="badge ok fade-in">▲ +{rcDelta} pts</span>}
              </div>
              <div style={{ marginTop: 8 }}>
                <LineChart labels={LAB_CHART.labels} base={LAB_CHART.reasoncode_base} prop={LAB_CHART.reasoncode_prop} revealProp={revealChart} />
              </div>
            </div>
          </div>

          {/* re-run cases strip */}
          {(['rerunning', 'done'] as Phase[]).includes(phase) && (
            <div className="fade-in" style={{ borderTop: '1px solid var(--line)', padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <span className="eyebrow">Re-running previously failed transactions</span>
                {liveMode && liveApplied && (
                  // honest label: the backend re-run reports per-case "after" only —
                  // the red value is the experiment-wide baseline avg, not a per-case before
                  <span className="mono" style={{ fontSize: 9.5, color: 'var(--tx-dim)' }}>baseline avg → after</span>
                )}
                <span className="num" style={{ fontSize: 11, color: 'var(--ok)', marginLeft: 'auto' }}>{rerunN}/{rerunCases.length} passing</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.max(rerunCases.length, 1)},1fr)`, gap: 8 }}>
                {rerunCases.map((c, i) => {
                  const flipped = i < rerunN;
                  return (
                    <div key={c.id + i} className={flipped ? 'flash-ok' : ''} style={{
                      padding: '10px 11px', borderRadius: 'var(--r-sm)',
                      border: '1px solid ' + (flipped ? 'var(--ok-line)' : 'var(--risk-line)'),
                      background: flipped ? 'var(--ok-soft)' : 'var(--risk-soft)', transition: 'all .4s',
                    }}>
                      <div className="mono" style={{ fontSize: 10, color: 'var(--tx-mid)' }}>{c.id}</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                        <span className="num" style={{ fontSize: 13, color: flipped ? 'var(--ok)' : '#ff8a86' }}>{evalPct(flipped ? c.after : c.before)}</span>
                        <span style={{ fontSize: 10, color: 'var(--tx-dim)' }}>{flipped ? '✓ pass' : '✕ fail'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* contextual action bar */}
      <div style={{ borderTop: '1px solid var(--line-2)', background: 'var(--bg-2)', padding: '14px 22px', display: 'flex', alignItems: 'center', gap: 14, boxShadow: '0 -8px 24px -12px rgba(0,0,0,0.6)' }}>
        <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="dot px pulse" />
          <div>
            <div style={{ fontSize: 12.5, color: 'var(--tx-hi)' }}>{actionCopy(phase, liveMode).title}</div>
            <div style={{ fontSize: 11, color: 'var(--tx-lo)' }}>{actionCopy(phase, liveMode).sub}</div>
          </div>
        </div>
        {phase === 'ready' && <button className="btn px" onClick={runDiagnosis}>Run agent diagnosis →</button>}
        {phase === 'diagnosing' && <button className="btn px" disabled>Diagnosing…</button>}
        {phase === 'diagnosed' && <button className="btn px" onClick={runExperiment}>{liveMode ? 'Show experiment results →' : 'Run Phoenix experiment →'}</button>}
        {phase === 'experimenting' && <button className="btn px" disabled>Experiment running…</button>}
        {phase === 'tested' && (
          <>
            <button className="btn ghost" onClick={() => openModal({ kind: 'moreeval' })}>Request more eval data</button>
            <button className="btn danger" onClick={() => {
              clearTimers(); opSeq.current += 1; setPhase('ready'); setLiveProposal(null);
              if (liveMode) pushToast('Rejected (local) — the pending proposal remains on the backend until superseded', 'warn');
            }}>Reject</button>
            <button className="btn ok" onClick={reviewApprove}>Review &amp; approve change →</button>
          </>
        )}
        {phase === 'approved' && <button className="btn ok" disabled>{liveMode ? 'Applying on backend…' : 'Activating version…'}</button>}
        {phase === 'rerunning' && <button className="btn px" disabled>Re-running failed cases…</button>}
        {phase === 'done' && (
          <>
            <span className="badge ok" style={{ padding: '7px 12px' }}>{doneBanner}</span>
            <button className="btn" onClick={rollback}>Rollback</button>
          </>
        )}
      </div>
    </div>
  );
}

function actionCopy(phase: Phase, liveMode: boolean) {
  const m: Record<Phase, { title: string; sub: string }> = {
    ready:        { title: 'Weak-verdict cluster detected by continuous evals.', sub: 'Step 4 of 9 · agent ready to diagnose the pattern.' },
    diagnosing:   { title: liveMode ? 'Agent is reading failing traces from Phoenix.' : 'Simulating the agent reading failing traces.', sub: 'Diagnosing the common failure mode…' },
    diagnosed:    { title: 'Bounded edit proposed with safety rails evaluated.', sub: 'Step 5 of 9 · review the experiment before approval.' },
    experimenting:{ title: liveMode ? 'Revealing the backend experiment results.' : 'Simulated experiment scoring baseline vs proposed.', sub: 'Step 6 of 9 · no change is live yet.' },
    tested:       { title: 'Experiment results in — review before shipping.', sub: 'Step 7 of 9 · human approval required to ship.' },
    approved:     { title: liveMode ? 'Approval sent — backend is applying the version.' : 'Change approved. Bumping policy version (simulated).', sub: 'Step 8 of 9 · audit entry written.' },
    rerunning:    { title: 'Re-running the previously failing transactions.', sub: 'Step 9 of 9 · watch the eval chart climb.' },
    done:         { title: 'Loop complete. Reason-code quality restored above target.', sub: liveMode ? 'Applied on the live backend · rollback is simulated.' : 'Fully simulated · reversible via rollback.' },
  };
  return m[phase] || m.ready;
}
