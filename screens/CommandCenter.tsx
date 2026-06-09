"use client";
/* ============================================================
   Screen 1 — Executive command center
   ============================================================ */
import { KPI, VERDICTS, EVALS, TXNS, PROPOSALS_RECENT, SYSTEM, inr, inrShort } from "@/lib/data";
import { useLive, AnimatedNumber } from "@/lib/live";
import { useGo } from "@/lib/app-context";
import { Stat, Spark, SegBar, Verdict, Status } from "@/components/ui";
import type { EvalKey } from "@/lib/types";

export function CommandCenter() {
  const go = useGo();
  const live = useLive();
  const evalCol: Record<string, string> = { groundedness: 'var(--ok)', policyfit: 'var(--warn)', reasoncode: 'var(--risk)' };
  const newest = live.stream[0];
  const verdictCol: Record<string, string> = { allow: 'var(--ok)', stepup: 'var(--ac)', hold: 'var(--warn)', block: 'var(--risk)' };
  const verdictItems = VERDICTS.map((v) => ({ ...v, n: live.verdicts[v.k] }));
  const verdictTotal = verdictItems.reduce((s, x) => s + x.n, 0);

  return (
    <div style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* header line */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 16 }}>
        <div>
          <h1 style={{ fontSize: 20, letterSpacing: '-0.02em' }}>Command Center</h1>
          <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>Live fraud-investigation posture across all bank tenants · last 24h</p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <span className="badge ac"><span className="dot ac pulse" style={{ width: 6, height: 6 }} /> Live</span>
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
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 6, height: 6, borderRadius: 2, background: verdictCol[newest.verdict] }} /><span style={{ fontSize: 11, color: verdictCol[newest.verdict], textTransform: 'capitalize' }}>{newest.verdict}</span></span>
          <span className="mono" style={{ fontSize: 10, color: 'var(--tx-dim)', marginLeft: 'auto', flex: 'none' }}>traced → {newest.id}</span>
        </div>
        <button className="btn ghost sm" onClick={() => go('/phoenix')} style={{ flex: 'none' }}>Phoenix →</button>
      </div>

      {/* KPI row — every card is live: value drifts and the sparkline shows its own recent history */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', gap: 12 }}>
        <Stat label="Suspicious txn / 60m" value={<AnimatedNumber value={live.liveTxn} />} delta={KPI.liveTxnDelta}
          sub="across 6 bank tenants" spark={live.kpiHist.suspicious} sparkColor="var(--ac)" />
        <Stat label="Under investigation" value={<AnimatedNumber value={live.underInv} format={(n) => inrShort(Math.round(n))} />} accent="var(--warn)"
          sub={KPI.queueOpen + ' open · ' + KPI.queueSla + ' breaching SLA'} spark={live.kpiHist.underInv} sparkColor="var(--warn)" />
        <Stat label="Fraud value prevented" value={<AnimatedNumber value={live.prevented} format={(n) => inrShort(Math.round(n))} />} delta={KPI.preventedDelta} accent="var(--ok)"
          sub="today · live as blocks land" spark={live.kpiHist.prevented} sparkColor="var(--ok)" />
        <Stat label="Auto-resolved" value={<AnimatedNumber value={live.autoCleared} format={(n) => n.toFixed(1) + '%'} />} sub="straight-through · no analyst" spark={live.kpiHist.auto} sparkColor="var(--tx-mid)" />
      </div>

      {/* main grid */}
      <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 16, alignItems: 'start' }}>
        {/* left column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* verdict distribution — counts climb live as decisions land */}
          <div className="card">
            <div className="card-h"><h3>Verdict distribution</h3><span className="sub">{verdictTotal.toLocaleString('en-IN')} decisions · 24h</span></div>
            <div style={{ padding: 16 }}><SegBar items={verdictItems} /></div>
          </div>

          {/* review queue */}
          <div className="card">
            <div className="card-h">
              <h3>Analyst review queue</h3>
              <span className="badge warn" style={{ marginLeft: 'auto' }}>{KPI.queueOpen} open</span>
              <span className="badge risk">{KPI.queueSla} SLA</span>
              <button className="btn ghost sm" onClick={() => go('/investigation')} style={{ marginLeft: 2 }}>Open →</button>
            </div>
            <div style={{ maxHeight: 250, overflow: 'auto' }}>
              <table className="t">
                <thead><tr><th>Txn</th><th>Amount</th><th>Channel</th><th>Score</th><th>Verdict</th><th>SLA</th></tr></thead>
                <tbody>
                  {TXNS.filter((t) => t.status === 'queue').map((t) => (
                    <tr key={t.id} onClick={() => go('/investigation', t.id)}>
                      <td className="num" style={{ color: 'var(--tx-hi)' }}>{t.id}</td>
                      <td className="num">{inr(t.amount)}</td>
                      <td>{t.channel}</td>
                      <td><span className="num" style={{ color: t.score >= 80 ? '#ff8a86' : t.score >= 55 ? '#ffc46b' : 'var(--ok)' }}>{t.score}</span></td>
                      <td><Verdict v={t.verdict} /></td>
                      <td><span style={{ fontSize: 11, color: t.sla === 'Breaching' ? 'var(--risk)' : 'var(--tx-lo)' }}>{t.sla}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* active high-risk UPI flows */}
          <div className="card">
            <div className="card-h"><h3>Active high-risk UPI flows</h3><span className="sub">graph clusters under watch</span></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14, padding: 16 }}>
              {live.highRisk.map((cl) => (
                <div key={cl.c} onClick={() => go('/investigation')} style={{ border: '1px solid var(--risk-line)', background: 'var(--risk-soft)', borderRadius: 'var(--r-sm)', padding: 12, cursor: 'pointer' }}>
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
              <span className="badge risk" style={{ marginLeft: 'auto' }}>1 below target</span>
            </div>
            <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {([['Groundedness', 'groundedness'], ['Policy-fit', 'policyfit'], ['Reason-code quality', 'reasoncode']] as [string, EvalKey][]).map(([label, key]) => {
                const e = EVALS[key];
                const lv = live.evals[key];
                return (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
                        <span style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{label}</span>
                        <span className="num" style={{ fontSize: 11, color: e.d >= 0 ? 'var(--ok)' : 'var(--risk)' }}>{e.d >= 0 ? '+' : ''}{e.d} · tgt {e.target}</span>
                      </div>
                      <div className="meter"><i style={{ width: lv + '%', background: lv >= e.target ? 'var(--ok)' : lv >= e.target - 6 ? 'var(--warn)' : 'var(--risk)' }} /></div>
                    </div>
                    <Spark data={live.evalSeries[key]} color={evalCol[key]} w={64} h={26} fill={false} />
                    <span className="num" style={{ fontSize: 16, width: 30, textAlign: 'right', color: evalCol[key] }}><AnimatedNumber value={lv} /></span>
                  </div>
                );
              })}
              <button className="btn px sm" onClick={() => go('/lab')} style={{ marginTop: 2 }}>Investigate weak verdicts in Self-Improvement Lab →</button>
            </div>
          </div>

          {/* recent self-improvement */}
          <div className="card">
            <div className="card-h"><h3>Self-improvement proposals</h3><button className="btn ghost sm" onClick={() => go('/lab')} style={{ marginLeft: 'auto' }}>Lab →</button></div>
            <div style={{ padding: '6px 16px 14px' }}>
              {PROPOSALS_RECENT.map((p) => {
                const sc = p.status === 'pending' ? 'px' : p.status === 'approved' ? 'ok' : 'risk';
                return (
                  <div key={p.id + p.when} onClick={() => go('/lab')} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line-soft)', cursor: 'pointer' }}>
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
            <div className="card-h"><h3>System status</h3><span className="sub">infrastructure</span></div>
            <div style={{ padding: '6px 16px 12px' }}>
              {SYSTEM.map((s) => (
                <div key={s.k} className="kv">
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
