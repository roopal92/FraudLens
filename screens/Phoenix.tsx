"use client";
/* ============================================================
   Screen — Arize Phoenix observability
   Live trace stream, eval monitors, and the agent's own
   Phoenix-MCP self-queries. Answers "where is Phoenix".
   ============================================================ */
import type { ReactNode } from "react";
import { useLive, AnimatedNumber } from "@/lib/live";
import { Spark } from "@/components/ui";
import { useGo } from "@/lib/app-context";
import type { EvalKey } from "@/lib/types";

export function Phoenix() {
  const go = useGo();
  const live = useLive();
  const verdictCol: Record<string, string> = { allow: 'var(--ok)', stepup: 'var(--ac)', hold: 'var(--warn)', block: 'var(--risk)' };

  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* header */}
      <div style={{ padding: '16px 22px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 14 }}>
        <div style={{ width: 32, height: 32, borderRadius: 8, background: 'var(--px-soft)', border: '1px solid var(--px-line)', display: 'grid', placeItems: 'center', flex: 'none' }}>
          <span style={{ color: 'var(--px)', fontSize: 16 }}>◈</span>
        </div>
        <div style={{ flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <h1 style={{ fontSize: 19 }}>Arize Phoenix</h1>
            <span className="badge px mono">project: fraudlens-prod</span>
            <span className="badge ok"><span className="dot ok pulse" style={{ width: 6, height: 6 }} /> Connected via MCP</span>
          </div>
          <p style={{ fontSize: 12, color: 'var(--tx-lo)', marginTop: 3 }}>Every agent decision is traced with OpenInference, scored by LLM-as-judge, and queryable by the agent itself.</p>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="num" style={{ fontSize: 20, color: 'var(--tx-hi)', fontWeight: 600 }}><AnimatedNumber value={live.spans} /></div>
          <div className="eyebrow" style={{ fontSize: 9 }}>spans ingested</div>
        </div>
      </div>

      {/* stat row */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', borderBottom: '1px solid var(--line)', flex: 'none' }}>
        {([
          { k: 'Traces today', v: <AnimatedNumber value={live.tracesToday} />, c: 'var(--tx-hi)' },
          { k: 'Spans / min', v: <AnimatedNumber value={live.spansPerMin} />, c: 'var(--ac)', live: true },
          { k: 'Eval pass-rate', v: '88.4%', c: 'var(--ok)' },
          { k: 'Open experiments', v: '3', c: 'var(--px)' },
        ] as { k: string; v: ReactNode; c: string; live?: boolean }[]).map((s, i) => (
          <div key={s.k} style={{ padding: '13px 18px', borderRight: i < 3 ? '1px solid var(--line)' : 'none', display: 'flex', alignItems: 'center', gap: 10 }}>
            {s.live && <span className="dot ac pulse" />}
            <div>
              <div className="eyebrow" style={{ fontSize: 9 }}>{s.k}</div>
              <div className="num" style={{ fontSize: 19, color: s.c, fontWeight: 600, marginTop: 3 }}>{s.v}</div>
            </div>
          </div>
        ))}
      </div>

      {/* body */}
      <div className="scroll" style={{ flex: 1, padding: 18, display: 'grid', gridTemplateColumns: '1.5fr 1fr', gap: 16, alignItems: 'start' }}>
        {/* live trace stream */}
        <div className="card" style={{ gridRow: 'span 2' }}>
          <div className="card-h">
            <span className="dot px pulse" /><h3>Live trace stream</h3>
            <span className="sub">OpenInference · real-time</span>
            <span className="badge px mono" style={{ marginLeft: 'auto', fontSize: 9 }}>auto-scrolling</span>
          </div>
          <div style={{ maxHeight: 480, overflow: 'hidden' }}>
            <table className="t">
              <thead><tr><th>Trace</th><th>Operation</th><th>Lat</th><th>Verdict</th><th>G · P · R</th></tr></thead>
              <tbody>
                {live.stream.map((tr, i) => (
                  <tr key={tr.key} className={i === 0 ? 'flash-ok' : ''} onClick={() => go('/investigation')} style={{ animation: i === 0 ? 'fadeIn .4s ease' : 'none' }}>
                    <td className="num" style={{ color: 'var(--tx-hi)', fontSize: 11 }}>{tr.id}</td>
                    <td><span className="mono" style={{ fontSize: 11, color: 'var(--tx-mid)' }}>{tr.op}</span></td>
                    <td className="num" style={{ fontSize: 11, color: 'var(--tx-lo)' }}>{(tr.latency / 1000).toFixed(1)}s</td>
                    <td><span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><span style={{ width: 6, height: 6, borderRadius: 2, background: verdictCol[tr.verdict] }} /><span style={{ fontSize: 11, color: verdictCol[tr.verdict], textTransform: 'capitalize' }}>{tr.verdict}</span></span></td>
                    <td>
                      <span style={{ display: 'inline-flex', gap: 4 }}>
                        {([['g', 0.90], ['p', 0.90], ['rc', 0.85]] as ['g' | 'p' | 'rc', number][]).map(([k, t]) => {
                          const val = tr.evals[k]; const pass = val >= t;
                          return <span key={k} className="num" title={k} style={{ fontSize: 10, width: 24, textAlign: 'center', borderRadius: 3, padding: '1px 0', color: pass ? 'var(--ok)' : '#ff8a86', background: pass ? 'var(--ok-soft)' : 'var(--risk-soft)' }}>{(val * 100).toFixed(0)}</span>;
                        })}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ padding: '8px 14px', borderTop: '1px solid var(--line)', fontSize: 11, color: 'var(--tx-dim)', display: 'flex', justifyContent: 'space-between' }}>
            <span>Showing newest {live.stream.length} of {live.tracesToday.toLocaleString('en-IN')} today</span>
            <span className="num">latency p50 2.4s · p95 3.3s</span>
          </div>
        </div>

        {/* eval monitors */}
        <div className="card">
          <div className="card-h"><h3>Eval monitors</h3><span className="sub">LLM-as-judge · live</span></div>
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
            {([['Groundedness', 'groundedness', 90, 'var(--ok)'], ['Policy-fit', 'policyfit', 90, 'var(--warn)'], ['Reason-code quality', 'reasoncode', 85, 'var(--risk)']] as [string, EvalKey, number, string][]).map(([label, key, tgt, col]) => {
              const v = live.evals[key];
              const pass = v >= tgt;
              return (
                <div key={key}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
                    <span style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{label}</span>
                    <span className="num" style={{ fontSize: 16, color: pass ? 'var(--ok)' : '#ff8a86' }}><AnimatedNumber value={v} /></span>
                  </div>
                  <Spark data={live.evalSeries[key]} color={col} w={300} h={32} />
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 2 }}>
                    <span className="mono" style={{ fontSize: 9, color: 'var(--tx-dim)' }}>target {tgt}</span>
                    <span className="mono" style={{ fontSize: 9, color: pass ? 'var(--ok)' : 'var(--warn)' }}>{pass ? 'within SLO' : 'below SLO'}</span>
                  </div>
                </div>
              );
            })}
            <button className="btn px sm" onClick={() => go('/lab')}>Reason-code below SLO → open Self-Improvement Lab →</button>
          </div>
        </div>

        {/* MCP activity */}
        <div className="card">
          <div className="card-h"><span className="dot px pulse" /><h3>Phoenix MCP activity</h3><span className="sub">agent self-queries</span></div>
          <div style={{ padding: '10px 14px' }}>
            <p style={{ fontSize: 11, color: 'var(--tx-lo)', margin: '0 0 10px' }}>The ADK agent reads its own failing traces through the Phoenix MCP server — this is how it diagnoses and improves.</p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
              {live.mcp.map((m, i) => (
                <div key={m.key} className={i === 0 ? 'fade-in' : ''} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 0', borderBottom: '1px solid var(--line-soft)' }}>
                  <span className="num" style={{ fontSize: 9.5, color: 'var(--tx-dim)', width: 52, flex: 'none' }}>{m.time}</span>
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--px)', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>phoenix.{m.call}</span>
                  <span className="mono" style={{ fontSize: 10, color: 'var(--tx-mid)', flex: 'none' }}>→ {m.res}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* experiments */}
        <div className="card" style={{ gridColumn: '1 / -1' }}>
          <div className="card-h"><h3>Phoenix experiments</h3><span className="sub">baseline vs proposed · backs every version bump</span><button className="btn ghost sm" onClick={() => go('/lab')} style={{ marginLeft: 'auto' }}>Run new in Lab →</button></div>
          <table className="t">
            <thead><tr><th>Experiment</th><th>Dataset</th><th>Cases</th><th>Groundedness</th><th>Policy-fit</th><th>Reason-code</th><th>Status</th></tr></thead>
            <tbody>
              {[
                { id: 'EXP-2210', ds: 'failing_reasoncodes', n: 34, g: '+10', p: '+11', rc: '+18', s: 'pending', sc: 'px' },
                { id: 'EXP-2188', ds: 'scam_cluster_block', n: 120, g: '+2', p: '+5', rc: '+1', s: 'shipped', sc: 'ok' },
                { id: 'EXP-2090', ds: 'verdict_rationale', n: 88, g: '+4', p: '+1', rc: '+3', s: 'shipped', sc: 'ok' },
                { id: 'EXP-1977', ds: 'min_score_sweep', n: 64, g: '+1', p: '−2', rc: '−3', s: 'rolled-back', sc: 'risk' },
              ].map((e) => (
                <tr key={e.id} onClick={() => go('/policy')}>
                  <td className="num" style={{ color: 'var(--px)' }}>{e.id}</td>
                  <td><span className="mono" style={{ fontSize: 11, color: 'var(--tx-mid)' }}>{e.ds}</span></td>
                  <td className="num">{e.n}</td>
                  {[e.g, e.p, e.rc].map((d, i) => (
                    <td key={i} className="num" style={{ color: d.startsWith('−') ? '#ff8a86' : 'var(--ok)' }}>{d} pts</td>
                  ))}
                  <td><span className={'badge ' + e.sc}>{e.s}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
