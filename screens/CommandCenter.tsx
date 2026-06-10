"use client";
/* ============================================================
   Screen 1 — Executive command center
   Eval health / verdict mix / review queue use real backend
   aggregates when live; the operational KPI tiles have no real
   backing in the contract and are always labeled DEMO.
   ============================================================ */
import { KPI, VERDICTS, EVALS, PROPOSALS_RECENT, inr, inrShort } from "@/lib/data";
import { useLiveAgg, useLiveStream, useQueue, useSystemPills, AnimatedNumber } from "@/lib/live";
import { useGo } from "@/lib/app-context";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { EVAL_TARGETS_PCT } from "@/lib/constants";
import { Stat, Spark, SegBar, Verdict, VerdictDot, Status, SourceTag, pressProps } from "@/components/ui";
import type { EvalKey } from "@/lib/types";

const evalCol: Record<EvalKey, string> = { groundedness: 'var(--ok)', policyfit: 'var(--warn)', reasoncode: 'var(--risk)' };

export function CommandCenter() {
  const go = useGo();
  const agg = useLiveAgg();
  const { stream, streamSource } = useLiveStream();
  const { items: queueItems, source: queueSource } = useQueue();
  const { pills } = useSystemPills();
  const conn = useConnectionState();
  const live = isLiveData(conn);
  const newest = stream[0];
  const verdictItems = VERDICTS.map((v) => ({ ...v, n: agg.verdicts[v.k] }));
  const verdictTotal = verdictItems.reduce((s, x) => s + x.n, 0);
  const evalsBelowTarget = (Object.keys(EVAL_TARGETS_PCT) as EvalKey[]).filter((k) => agg.evals[k] < EVAL_TARGETS_PCT[k]).length;
  const queueOpen = queueItems.filter((q) => q.status === 'queue');
  const queueSla = queueOpen.filter((q) => q.sla === 'Breaching').length;

  return (
    <div style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* header line */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 16 }}>
        <div>
          <h1 style={{ fontSize: 20, letterSpacing: '-0.02em' }}>Command Center</h1>
          <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>Fraud-investigation posture across all bank tenants</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {live ? (
            <span className="badge ok"><span className="dot ok pulse" style={{ width: 6, height: 6 }} /> Live · agent</span>
          ) : conn === 'lost' ? (
            <span className="badge risk"><span className="dot risk" style={{ width: 6, height: 6 }} /> Backend lost</span>
          ) : (
            <span className="badge ac"><span className="dot ac pulse" style={{ width: 6, height: 6 }} /> Demo</span>
          )}
          <button className="btn sm" onClick={() => go('/investigation')}>Open review queue</button>
        </div>
      </div>

      {/* live incoming ticker */}
      <div className="card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '10px 16px', overflow: 'hidden' }}>
        <span className="badge px" style={{ flex: 'none' }}><span className="dot px pulse" style={{ width: 6, height: 6 }} /> Incoming</span>
        <div key={newest.key} className="fade-in" style={{ display: 'flex', alignItems: 'center', gap: 14, flex: 1, minWidth: 0 }}>
          <span className="num" style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{newest.txn}</span>
          <span style={{ fontSize: 12, color: 'var(--tx-mid)' }}>{newest.payer} <span style={{ color: 'var(--tx-dim)' }}>→</span> {newest.payee}</span>
          <span className="num" style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{inr(newest.amount)}</span>
          <span className="badge neu" style={{ fontSize: 9 }}>{newest.channel}</span>
          <VerdictDot v={newest.verdict} />
          <span className="mono" style={{ fontSize: 10, color: 'var(--tx-dim)', marginLeft: 'auto', flex: 'none' }}>traced → {newest.id}</span>
        </div>
        <SourceTag mode={streamSource === 'agent' ? 'live' : 'demo'} />
        <button className="btn ghost sm" onClick={() => go('/phoenix')} style={{ flex: 'none' }}>Phoenix →</button>
      </div>

      {/* KPI row — these operational tiles have no backend contract backing: always DEMO */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span className="eyebrow">Operational KPIs</span>
        <SourceTag mode="demo" title="These executive KPIs are synthetic — the agent contract has no backing data for them" />
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12, marginTop: -8 }}>
        <Stat label="Suspicious txn / 60m" value={<AnimatedNumber value={agg.liveTxn} />} delta={KPI.liveTxnDelta}
          sub="across 6 bank tenants" spark={agg.kpiHist.suspicious} sparkColor="var(--ac)" />
        <Stat label="Under investigation" value={<AnimatedNumber value={agg.underInv} format={(n) => inrShort(Math.round(n))} />} accent="var(--warn)"
          sub={queueOpen.length + ' open · ' + queueSla + ' breaching SLA'} spark={agg.kpiHist.underInv} sparkColor="var(--warn)" />
        <Stat label="Fraud value prevented" value={<AnimatedNumber value={agg.prevented} format={(n) => inrShort(Math.round(n))} />} delta={KPI.preventedDelta} accent="var(--ok)"
          sub="today · simulated" spark={agg.kpiHist.prevented} sparkColor="var(--ok)" />
        <Stat label="Auto-resolved" value={<AnimatedNumber value={agg.autoCleared} format={(n) => n.toFixed(1) + '%'} />} sub="straight-through · no analyst" spark={agg.kpiHist.auto} sparkColor="var(--tx-mid)" />
      </div>

      {/* main grid */}
      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 16, alignItems: 'start' }}>
        {/* left column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* verdict distribution */}
          <div className="card">
            <div className="card-h">
              <h3>Verdict distribution</h3>
              <span className="sub">
                {verdictTotal.toLocaleString('en-IN')} decisions · {agg.aggSource === 'agent' ? `last ${agg.traceWindow} investigations` : '24h'}
              </span>
              <span style={{ marginLeft: 'auto' }}><SourceTag mode={agg.aggSource === 'agent' ? 'live' : 'demo'} /></span>
            </div>
            <div style={{ padding: 16 }}><SegBar items={verdictItems} /></div>
          </div>

          {/* review queue */}
          <div className="card">
            <div className="card-h">
              <h3>Analyst review queue</h3>
              <span style={{ marginLeft: 'auto' }}><SourceTag mode={queueSource === 'agent' ? 'live' : 'demo'} /></span>
              <span className="badge warn">{queueOpen.length} open</span>
              {queueSource === 'demo' && <span className="badge risk">{queueSla} SLA</span>}
              <button className="btn ghost sm" onClick={() => go('/investigation')} style={{ marginLeft: 2 }}>Open →</button>
            </div>
            <div style={{ maxHeight: 250, overflow: 'auto' }}>
              <table className="t">
                <thead><tr><th>Txn</th><th>Amount</th><th>Channel</th><th>Score</th><th>Verdict</th><th>SLA</th></tr></thead>
                <tbody>
                  {queueOpen.map((t) => (
                    <tr key={t.id} className="focusable" {...pressProps(() => go('/investigation', t.id))} style={{ cursor: 'pointer' }}>
                      <td className="num" style={{ color: 'var(--tx-hi)' }}>{t.id}</td>
                      <td className="num">{inr(t.amount)}</td>
                      <td>{t.channel}</td>
                      <td>
                        <span className="num" style={{ color: t.score === null ? 'var(--tx-dim)' : t.score >= 80 ? '#ff8a86' : t.score >= 55 ? '#ffc46b' : 'var(--ok)' }}>
                          {t.score ?? '—'}
                        </span>
                      </td>
                      <td>{t.verdict ? <Verdict v={t.verdict} /> : <span className="badge neu" style={{ fontSize: 9 }}>queued</span>}</td>
                      <td><span style={{ fontSize: 11, color: t.sla === 'Breaching' ? 'var(--risk)' : 'var(--tx-lo)' }}>{t.sla ?? '—'}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* active high-risk UPI flows (synthetic narrative) */}
          <div className="card">
            <div className="card-h">
              <h3>Active high-risk UPI flows</h3><span className="sub">graph clusters under watch</span>
              <span style={{ marginLeft: 'auto' }}><SourceTag mode="demo" /></span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, padding: 16 }}>
              {agg.highRisk.map((cl) => (
                <div key={cl.c} {...pressProps(() => go('/investigation'))} className="focusable" style={{ border: '1px solid var(--risk-line)', background: 'var(--risk-soft)', borderRadius: 'var(--r-sm)', padding: 12, cursor: 'pointer' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span className="mono" style={{ fontSize: 12, color: '#ff8a86' }}>{cl.c}</span>
                    <Spark data={cl.trend} color="var(--risk)" w={70} h={24} fill={false} />
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--tx-hi)', marginTop: 6 }}>{cl.t}</div>
                  <div style={{ display: 'flex', gap: 14, marginTop: 6, fontSize: 11, color: 'var(--tx-lo)' }}>
                    <span>{cl.n} accounts</span><span className="num">₹{cl.amt} Cr exposed</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* right column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* eval health */}
          <div className="card">
            <div className="card-h">
              <h3>Eval health</h3><span className="sub">LLM-as-judge</span>
              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <SourceTag mode={agg.aggSource === 'agent' ? 'live' : 'demo'} />
                {evalsBelowTarget > 0 && <span className="badge risk">{evalsBelowTarget} below target</span>}
              </span>
            </div>
            <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {([['Groundedness', 'groundedness'], ['Policy-fit', 'policyfit'], ['Reason-code quality', 'reasoncode']] as [string, EvalKey][]).map(([label, key]) => {
                const e = EVALS[key];
                const lv = agg.evals[key];
                const tgt = EVAL_TARGETS_PCT[key];
                return (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{label}</span>
                        <span className="num" style={{ fontSize: 11, color: e.d >= 0 ? 'var(--ok)' : 'var(--risk)' }}>{e.d >= 0 ? '+' : ''}{e.d} · tgt {tgt}</span>
                      </div>
                      <div className="meter"><i style={{ width: lv + '%', background: lv >= tgt ? 'var(--ok)' : lv >= tgt - 6 ? 'var(--warn)' : 'var(--risk)' }} /></div>
                    </div>
                    <Spark data={agg.evalSeries[key]} color={evalCol[key]} w={64} h={26} fill={false} />
                    <span className="num" style={{ fontSize: 16, width: 30, textAlign: 'right', color: evalCol[key] }}><AnimatedNumber value={lv} /></span>
                  </div>
                );
              })}
              <button className="btn px sm" onClick={() => go('/lab')} style={{ marginTop: 2 }}>Investigate weak verdicts in Self-Improvement Lab →</button>
            </div>
          </div>

          {/* recent self-improvement */}
          <div className="card">
            <div className="card-h">
              <h3>Self-improvement proposals</h3>
              <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <SourceTag mode="demo" />
                <button className="btn ghost sm" onClick={() => go('/lab')}>Lab →</button>
              </span>
            </div>
            <div style={{ padding: '6px 16px 14px' }}>
              {PROPOSALS_RECENT.map((p) => {
                const sc = p.status === 'pending' ? 'px' : p.status === 'approved' ? 'ok' : 'risk';
                return (
                  <div key={p.id + p.when} {...pressProps(() => go('/lab'))} className="focusable" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line-soft)', cursor: 'pointer' }}>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--tx-lo)', width: 60 }}>{p.id}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12, color: 'var(--tx-hi)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.t}</div>
                      <div style={{ fontSize: 10.5, color: 'var(--tx-dim)' }}>{p.cluster} · {p.when}</div>
                    </div>
                    <span className="num" style={{ fontSize: 11, color: p.delta >= 0 ? 'var(--ok)' : 'var(--risk)' }}>{p.delta >= 0 ? '+' : ''}{p.delta}</span>
                    <span className={'badge ' + sc} style={{ width: 64, justifyContent: 'center' }}>{p.status}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* system status */}
          <div className="card">
            <div className="card-h">
              <h3>System status</h3><span className="sub">infrastructure</span>
              <span style={{ marginLeft: 'auto' }}><SourceTag mode={live ? 'live' : 'demo'} /></span>
            </div>
            <div style={{ padding: '6px 16px 12px' }}>
              {pills.map((s) => (
                <div key={s.id} className="kv">
                  <span className="k"><Status state={s.state} pulse={s.state === 'ok'}>{s.k}</Status> <span className="mono" style={{ color: 'var(--tx-dim)', fontSize: 10.5, marginLeft: 4 }}>{s.detail}</span></span>
                  <span className="v" style={{ color: s.state === 'warn' ? '#ffc46b' : 'var(--tx-mid)', fontSize: 11.5 }}>{s.note}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
