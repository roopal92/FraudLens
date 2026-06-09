"use client";
/* ============================================================
   Screen 3 — Self-Improvement Lab  (HERO)
   Trace → Eval → Query → Diagnose → Propose → Experiment →
   Approve → Version → Re-run  (animated approval loop)
   ============================================================ */
import { useState, useEffect, useRef, Fragment } from "react";
import { PROPOSAL, LAB_CHART } from "@/lib/data";
import { useModal, useToast } from "@/lib/app-context";
import { LineChart, ExpCompare, DiffView, RailCheck } from "@/components/ui";
import { agentEnabled, proposeImprovement, approveImprovement } from "@/lib/agent";

const LOOP_STAGES = [
  { k: 'Trace',      d: 'OpenInference' },
  { k: 'Eval',       d: 'LLM-judge' },
  { k: 'Query',      d: 'Phoenix MCP' },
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

const PHASE_IDX: Record<string, number> = { ready: 3, diagnosed: 4, experimenting: 5, tested: 6, approved: 7, rerunning: 8, done: 9 };

export function Lab() {
  const { openModal } = useModal();
  const P = PROPOSAL;
  const pushToast = useToast();
  const [phase, setPhase] = useState<string>('ready');
  const [rerunN, setRerunN] = useState<number>(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  const after = (ms: number, fn: () => void) => { const id = setTimeout(fn, ms); timers.current.push(id); };

  const activeIdx = PHASE_IDX[phase] ?? -1;
  const tested = ['tested', 'approved', 'rerunning', 'done'].includes(phase);
  const showProposal = phase !== 'ready';
  const revealChart = ['rerunning', 'done'].includes(phase);

  const runDiagnosis = () => { setPhase('diagnosing'); after(900, () => setPhase('diagnosed')); };
  const runExperiment = () => {
    setPhase('experimenting');
    if (agentEnabled()) {
      proposeImprovement()
        .then((d) => {
          const rc = (d as { experiment?: { id: string; metrics: { key: string; base: number; prop: number; delta: number }[] } })?.experiment;
          const m = rc?.metrics?.find((x) => x.key === 'reason_code');
          if (m) pushToast(`Live agent · ${rc!.id}: reason-code ${m.base.toFixed(2)} → ${m.prop.toFixed(2)} (+${Math.round(m.delta * 100)} pts)`, 'px');
        })
        .catch(() => pushToast('Agent backend unreachable — showing demo data', 'warn'));
    }
    after(2000, () => setPhase('tested'));
  };
  const reviewApprove = () => openModal({
    kind: 'approval',
    proposal: P,
    onConfirm: () => {
      if (agentEnabled()) {
        approveImprovement()
          .then((d) => {
            const r = d as { applied_version: string; reason_code_after: number };
            pushToast(`Live agent · ${r.applied_version} activated · reason-code now ${r.reason_code_after}`, 'ok');
          })
          .catch(() => {});
      }
      setPhase('approved');
      after(700, () => {
        setPhase('rerunning');
        let n = 0;
        const tick = () => {
          n += 1; setRerunN(n);
          if (n < RERUN_CASES.length) after(520, tick);
          else after(700, () => setPhase('done'));
        };
        after(500, tick);
      });
    },
  });

  const rollback = () => openModal({ kind: 'rollback', onConfirm: () => { setPhase('ready'); setRerunN(0); } });

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* header */}
      <div style={{ padding: '18px 22px 14px', borderBottom: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h1 style={{ fontSize: 20 }}>Self-Improvement Lab</h1>
            <span className="badge px"><span className="dot px pulse" style={{ width: 6, height: 6 }} /> {P.id}</span>
          </div>
          <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>The agent reads its own failing traces, proposes a bounded fix, and waits for your approval. Nothing ships without a human.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {phase === 'done' && <span className="badge ok">✓ Shipped · v2.4.1</span>}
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
        {/* top row: cluster + diagnosis | proposed edit */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, alignItems: 'start' }}>
          {/* failing cluster */}
          <div className="card">
            <div className="card-h"><span className="dot risk pulse" /><h3>Failing trace cluster</h3><span className="sub" style={{ marginLeft: 'auto' }}>{P.window}</span></div>
            <div style={{ padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <span className="num" style={{ fontSize: 30, fontWeight: 600, color: 'var(--risk)' }}>{P.failingTraces}</span>
                <span style={{ fontSize: 12, color: 'var(--tx-lo)' }}>weak verdicts · cluster “{P.cluster}”</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 14 }}>
                {P.evalBreakdown.map((e) => (
                  <div key={e.k} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--tx-mid)', width: 120 }}>{e.k}</span>
                    <div className="meter" style={{ flex: 1 }}><i style={{ width: (e.n / 19 * 100) + '%', background: e.cls === 'risk' ? 'var(--risk)' : 'var(--warn)' }} /></div>
                    <span className="num" style={{ fontSize: 11, color: e.cls === 'risk' ? '#ff8a86' : '#ffc46b', width: 22, textAlign: 'right' }}>{e.n}</span>
                  </div>
                ))}
              </div>
              <div style={{ marginTop: 14 }}>
                <span className="eyebrow">Affected traces</span>
                <div className="chips" style={{ marginTop: 8 }}>
                  {P.affected.map((a) => <span key={a} className="badge neu mono" style={{ fontSize: 9.5 }}>{a}</span>)}
                </div>
              </div>

              {/* diagnosis */}
              <div style={{ marginTop: 16, padding: '14px', borderRadius: 'var(--r-sm)', border: '1px solid ' + (showProposal ? 'var(--px-line)' : 'var(--line)'), background: showProposal ? 'var(--px-soft)' : 'var(--bg-1)', transition: 'all .4s' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="dot px" /><span className="eyebrow" style={{ color: 'var(--px)' }}>Agent diagnosis</span>
                </div>
                {phase === 'ready' && <p style={{ fontSize: 12, color: 'var(--tx-lo)', margin: '8px 0 0' }}>Run diagnosis to have the agent read its failing traces through Phoenix MCP and name the pattern.</p>}
                {phase === 'diagnosing' && <p style={{ fontSize: 12.5, color: 'var(--tx-mid)', margin: '8px 0 0' }} className="pulse">Reading 34 failing traces via Phoenix MCP…</p>}
                {showProposal && <p className="fade-in" style={{ fontSize: 13, lineHeight: 1.6, color: 'var(--tx-hi)', margin: '8px 0 0' }}>{P.diagnosis}</p>}
              </div>
            </div>
          </div>

          {/* proposed bounded edit */}
          <div className="card" style={{ opacity: showProposal ? 1 : 0.5, transition: 'opacity .4s' }}>
            <div className="card-h"><h3>Proposed bounded edit</h3>{showProposal && <span className="badge px" style={{ marginLeft: 'auto' }}>{P.interventionType}</span>}</div>
            {!showProposal ? (
              <div style={{ padding: 40, textAlign: 'center', color: 'var(--tx-dim)', fontSize: 12 }}>Awaiting diagnosis…</div>
            ) : (
              <div className="fade-in" style={{ padding: 16 }}>
                <div className="chips" style={{ marginBottom: 12 }}>
                  <span className="badge px">✓ {P.interventionType}</span>
                  {P.interventionAlt.map((a) => <span key={a} className="badge neu">{a}</span>)}
                </div>
                <DiffView diff={P.diff} />
                <div style={{ marginTop: 14 }}>
                  <span className="eyebrow">Safety rails</span>
                  <div style={{ marginTop: 6 }}>
                    {P.rails.map((r) => <RailCheck key={r.k} {...r} />)}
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
            <span className="mono sub">{P.experiment.id} · {P.experiment.cases} cases</span>
            {tested && <span className="badge ok" style={{ marginLeft: 'auto' }}>complete · {P.experiment.runtime}</span>}
            {phase === 'experimenting' && <span className="badge px pulse" style={{ marginLeft: 'auto' }}>running…</span>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr', gap: 0 }}>
            {/* baseline vs proposed */}
            <div style={{ padding: 18, borderRight: '1px solid var(--line)' }}>
              <span className="eyebrow">Baseline vs proposed</span>
              <div style={{ marginTop: 14 }}>
                {phase === 'experimenting'
                  ? <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--px)', fontSize: 12 }} className="pulse">Re-scoring {P.experiment.cases} traces against proposed config…</div>
                  : <ExpCompare metrics={P.experiment.metrics} animate={tested} />}
              </div>
            </div>
            {/* live chart */}
            <div style={{ padding: 18 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span className="eyebrow">Reason-code quality · live</span>
                {revealChart && <span className="badge ok fade-in">▲ +18 pts</span>}
              </div>
              <div style={{ marginTop: 8 }}>
                <LineChart labels={LAB_CHART.labels} base={LAB_CHART.reasoncode_base} prop={LAB_CHART.reasoncode_prop} revealProp={revealChart} />
              </div>
            </div>
          </div>

          {/* re-run cases strip */}
          {['rerunning', 'done'].includes(phase) && (
            <div className="fade-in" style={{ borderTop: '1px solid var(--line)', padding: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <span className="eyebrow">Re-running previously failed transactions</span>
                <span className="num" style={{ fontSize: 11, color: 'var(--ok)', marginLeft: 'auto' }}>{rerunN}/{RERUN_CASES.length} passing</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5,1fr)', gap: 8 }}>
                {RERUN_CASES.map((c, i) => {
                  const flipped = i < rerunN;
                  return (
                    <div key={c.id} className={flipped ? 'flash-ok' : ''} style={{
                      padding: '10px 11px', borderRadius: 'var(--r-sm)',
                      border: '1px solid ' + (flipped ? 'var(--ok-line)' : 'var(--risk-line)'),
                      background: flipped ? 'var(--ok-soft)' : 'var(--risk-soft)', transition: 'all .4s',
                    }}>
                      <div className="mono" style={{ fontSize: 10, color: 'var(--tx-mid)' }}>{c.id}</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                        <span className="num" style={{ fontSize: 13, color: flipped ? 'var(--ok)' : '#ff8a86' }}>{((flipped ? c.after : c.before) * 100).toFixed(0)}</span>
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
            <div style={{ fontSize: 12.5, color: 'var(--tx-hi)' }}>{actionCopy(phase).title}</div>
            <div style={{ fontSize: 11, color: 'var(--tx-lo)' }}>{actionCopy(phase).sub}</div>
          </div>
        </div>
        {phase === 'ready' && <button className="btn px" onClick={runDiagnosis}>Run agent diagnosis →</button>}
        {phase === 'diagnosing' && <button className="btn px" disabled>Diagnosing…</button>}
        {phase === 'diagnosed' && <button className="btn px" onClick={runExperiment}>Run Phoenix experiment →</button>}
        {phase === 'experimenting' && <button className="btn px" disabled>Experiment running…</button>}
        {phase === 'tested' && (
          <>
            <button className="btn ghost" onClick={() => openModal({ kind: 'moreeval' })}>Request more eval data</button>
            <button className="btn danger" onClick={() => setPhase('ready')}>Reject</button>
            <button className="btn ok" onClick={reviewApprove}>Review &amp; approve change →</button>
          </>
        )}
        {phase === 'approved' && <button className="btn ok" disabled>Activating version…</button>}
        {phase === 'rerunning' && <button className="btn px" disabled>Re-running failed cases…</button>}
        {phase === 'done' && (
          <>
            <span className="badge ok" style={{ padding: '7px 12px' }}>All 34 traces now pass · reason-code 78 → 89</span>
            <button className="btn" onClick={rollback}>Rollback</button>
          </>
        )}
      </div>
    </div>
  );
}

function actionCopy(phase: string) {
  const m: Record<string, { title: string; sub: string }> = {
    ready:        { title: 'Weak-verdict cluster detected by continuous evals.', sub: 'Step 4 of 9 · agent ready to diagnose the pattern.' },
    diagnosing:   { title: 'Agent is reading failing traces via Phoenix MCP.', sub: 'Diagnosing the common failure mode…' },
    diagnosed:    { title: 'Bounded edit proposed with safety rails passing.', sub: 'Step 5 of 9 · run an experiment to prove it before approval.' },
    experimenting:{ title: 'Phoenix is scoring baseline vs proposed.', sub: 'Step 6 of 9 · no change is live yet.' },
    tested:       { title: 'Proposed config beats baseline on all three evals.', sub: 'Step 7 of 9 · human approval required to ship.' },
    approved:     { title: 'Change approved. Bumping policy version.', sub: 'Step 8 of 9 · audit entry written.' },
    rerunning:    { title: 'Re-running the previously failing transactions.', sub: 'Step 9 of 9 · watch the eval chart climb.' },
    done:         { title: 'Loop complete. Reason-code quality restored above target.', sub: 'Fully audited · reversible via rollback.' },
  };
  return m[phase] || m.ready;
}
