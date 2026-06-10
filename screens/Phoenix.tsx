"use client";
/* ============================================================
   Screen — Arize Phoenix observability
   Live trace stream, eval monitors, the backend's REAL Phoenix
   self-query log, and the experiments table.

   Honesty: the connection badge comes from real /healthz tracing
   status (no fabricated "Connected via MCP" claim); headline stats
   and the experiments table come from the backend when live; every
   synthetic surface carries a DEMO tag.
   ============================================================ */
import { useEffect, useState, type ReactNode } from "react";
import { useLiveAgg, useLiveStream, AnimatedNumber } from "@/lib/live";
import { Spark, SourceTag, VerdictDot, pressProps } from "@/components/ui";
import { useGo } from "@/lib/app-context";
import { getImproveHistory } from "@/lib/agent";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { EVAL_TARGETS, EVAL_TARGETS_PCT, evalPct } from "@/lib/constants";
import { EXPERIMENTS_DEMO } from "@/lib/data";
import type { EvalKey, ImproveHistoryEntry } from "@/lib/types";

const quantile = (sorted: number[], q: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null;

export function Phoenix() {
  const go = useGo();
  const agg = useLiveAgg();
  const { stream, queries, streamSource, queriesSource } = useLiveStream();
  const conn = useConnectionState();
  const live = isLiveData(conn);
  const h = agg.health;

  // experiments: real improve history when live, static demo rows otherwise
  const [history, setHistory] = useState<ImproveHistoryEntry[] | null>(null);
  useEffect(() => {
    // stale history is kept while disconnected — every render usage is
    // live-gated, and the poll refreshes it on reconnect
    if (!live) return;
    let stop = false;
    const load = () => {
      getImproveHistory().then((rows) => {
        if (!stop && rows) setHistory(rows);
      });
    };
    load();
    const id = setInterval(load, 12000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [live]);

  /* ---- derived honest stats ---- */
  const evaluated = stream.filter((t) => t.evals !== null);
  const passRate =
    evaluated.length === 0
      ? null
      : (evaluated.filter(
          (t) =>
            t.evals!.g >= EVAL_TARGETS.groundedness &&
            t.evals!.p >= EVAL_TARGETS.policy_fit &&
            t.evals!.rc >= EVAL_TARGETS.reason_code,
        ).length /
          evaluated.length) *
        100;
  const lats = stream.map((t) => t.latency).filter((l): l is number => l !== null).sort((a, b) => a - b);
  const p50 = quantile(lats, 0.5);
  const p95 = quantile(lats, 0.95);
  const openExperiments = live
    ? history
      ? String(history.filter((e) => e.status === "pending").length)
      : "—"
    : "3";

  const connBadge = !live ? (
    conn === "lost" ? (
      <span className="badge risk"><span className="dot risk" style={{ width: 6, height: 6 }} /> Backend lost · demo data</span>
    ) : (
      <span className="badge neu"><span className="dot idle" style={{ width: 6, height: 6 }} /> Demo · simulated stream</span>
    )
  ) : h?.phoenix ? (
    <span className="badge ok"><span className="dot ok pulse" style={{ width: 6, height: 6 }} /> Phoenix connected{h.endpoint ? " · " + h.endpoint.replace(/^https?:\/\//, "") : ""}</span>
  ) : (
    <span className="badge warn"><span className="dot warn" style={{ width: 6, height: 6 }} /> Phoenix exporter off</span>
  );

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
            <span className="badge px mono">project: {h?.project ?? 'fraudlens-prod'}</span>
            {connBadge}
          </div>
          <p style={{ fontSize: 12, color: 'var(--tx-lo)', marginTop: 3 }}>Every agent decision is traced with OpenInference, scored by LLM-as-judge, and queryable by the agent itself.</p>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="num" style={{ fontSize: 20, color: 'var(--tx-hi)', fontWeight: 600 }}><AnimatedNumber value={agg.spans} /></div>
          <div className="eyebrow" style={{ fontSize: 9, display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
            spans ingested <SourceTag mode={agg.aggSource === 'agent' ? 'live' : 'demo'} />
          </div>
        </div>
      </div>

      {/* stat row */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4,1fr)', borderBottom: '1px solid var(--line)', flex: 'none' }}>
        {([
          { k: 'Traces today', v: <AnimatedNumber value={agg.tracesToday} />, c: 'var(--tx-hi)' },
          // spans/min has no real backing in the contract — never faked when live
          { k: 'Spans / min', v: live ? '—' : <AnimatedNumber value={agg.spansPerMin} />, c: 'var(--ac)', live: !live },
          { k: 'Eval pass-rate', v: passRate === null ? '—' : passRate.toFixed(1) + '%', c: 'var(--ok)' },
          { k: 'Open experiments', v: openExperiments, c: 'var(--px)' },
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
            <span className="sub">OpenInference{streamSource === 'agent' ? ' · real-time' : ''}</span>
            <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <SourceTag mode={streamSource === 'agent' ? 'live' : 'demo'} />
            </span>
          </div>
          <div style={{ maxHeight: 480, overflow: 'hidden' }}>
            <table className="t">
              <thead><tr><th>Trace</th><th>Operation</th><th>Lat</th><th>Verdict</th><th>G · P · R</th></tr></thead>
              <tbody>
                {stream.map((tr, i) => (
                  <tr key={tr.key} className={i === 0 ? 'flash-ok focusable' : 'focusable'} {...pressProps(() => go('/investigation', tr.txn))} style={{ animation: i === 0 ? 'fadeIn .4s ease' : 'none', cursor: 'pointer' }}>
                    <td className="num" style={{ color: 'var(--tx-hi)', fontSize: 11 }}>{tr.id}</td>
                    <td><span className="mono" style={{ fontSize: 11, color: 'var(--tx-mid)' }}>{tr.op}</span></td>
                    <td className="num" style={{ fontSize: 11, color: 'var(--tx-lo)' }}>{tr.latency === null ? '—' : (tr.latency / 1000).toFixed(1) + 's'}</td>
                    <td><VerdictDot v={tr.verdict} /></td>
                    <td>
                      {tr.evals === null ? (
                        <span className="mono" style={{ fontSize: 10, color: 'var(--tx-dim)' }}>—</span>
                      ) : (
                        <span style={{ display: 'inline-flex', gap: 4 }}>
                          {([['g', EVAL_TARGETS.groundedness], ['p', EVAL_TARGETS.policy_fit], ['rc', EVAL_TARGETS.reason_code]] as ['g' | 'p' | 'rc', number][]).map(([k, t]) => {
                            const val = tr.evals![k]; const pass = val >= t;
                            return <span key={k} className="num" title={k} style={{ fontSize: 10, width: 24, textAlign: 'center', borderRadius: 3, padding: '1px 0', color: pass ? 'var(--ok)' : '#ff8a86', background: pass ? 'var(--ok-soft)' : 'var(--risk-soft)' }}>{evalPct(val)}</span>;
                          })}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ padding: '8px 14px', borderTop: '1px solid var(--line)', fontSize: 11, color: 'var(--tx-dim)', display: 'flex', justifyContent: 'space-between' }}>
            <span>Showing newest {stream.length} of {agg.tracesToday.toLocaleString('en-IN')} today</span>
            <span className="num">{p50 === null ? 'latency —' : `latency p50 ${(p50 / 1000).toFixed(1)}s · p95 ${((p95 ?? p50) / 1000).toFixed(1)}s`}</span>
          </div>
        </div>

        {/* eval monitors */}
        <div className="card">
          <div className="card-h">
            <h3>Eval monitors</h3><span className="sub">LLM-as-judge</span>
            <span style={{ marginLeft: 'auto' }}><SourceTag mode={agg.aggSource === 'agent' ? 'live' : 'demo'} /></span>
          </div>
          <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 16 }}>
            {([['Groundedness', 'groundedness', 'var(--ok)'], ['Policy-fit', 'policyfit', 'var(--warn)'], ['Reason-code quality', 'reasoncode', 'var(--risk)']] as [string, EvalKey, string][]).map(([label, key, col]) => {
              const v = agg.evals[key];
              const tgt = EVAL_TARGETS_PCT[key];
              const pass = v >= tgt;
              return (
                <div key={key}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 6 }}>
                    <span style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{label}</span>
                    <span className="num" style={{ fontSize: 16, color: pass ? 'var(--ok)' : '#ff8a86' }}><AnimatedNumber value={v} /></span>
                  </div>
                  <Spark data={agg.evalSeries[key]} color={col} w={300} h={32} />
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

        {/* Phoenix self-queries (real log when live; labeled synthetic feed in demo) */}
        <div className="card">
          <div className="card-h">
            <span className="dot px pulse" /><h3>Phoenix self-queries</h3><span className="sub">SpanQuery · annotations</span>
            <span style={{ marginLeft: 'auto' }}><SourceTag mode={queriesSource === 'agent' ? 'live' : 'demo'} /></span>
          </div>
          <div style={{ padding: '10px 14px' }}>
            <p style={{ fontSize: 11, color: 'var(--tx-lo)', margin: '0 0 10px' }}>
              {queriesSource === 'agent'
                ? 'Every Phoenix read the agent backend actually performs — this is how it diagnoses and improves.'
                : 'Simulated example of the agent reading its own failing traces from Phoenix.'}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
              {queries.map((m, i) => (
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
          <div className="card-h">
            <h3>Improvement experiments</h3><span className="sub">baseline vs proposed · backs every version bump</span>
            <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <SourceTag mode={live && history ? 'live' : 'demo'} />
              <button className="btn ghost sm" onClick={() => go('/lab')}>Run new in Lab →</button>
            </span>
          </div>
          <table className="t">
            <thead><tr><th>Experiment</th><th>Source</th><th>Cases</th><th>Groundedness</th><th>Policy-fit</th><th>Reason-code</th><th>Status</th></tr></thead>
            <tbody>
              {live && history ? (
                history.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', color: 'var(--tx-dim)', fontSize: 12, padding: '18px 0' }}>No improvement runs recorded yet — run one in the Lab.</td></tr>
                ) : (
                  history.map((e) => {
                    const delta = (key: string) => {
                      const m = e.experiment?.metrics.find((x) => x.key === key);
                      if (!m) return '—';
                      const d = Math.round(m.delta * 100);
                      return (d >= 0 ? '+' : '−') + Math.abs(d);
                    };
                    const sc = e.status === 'pending' ? 'px' : e.status === 'applied' ? 'ok' : 'neu';
                    return (
                      <tr key={e.id} className="focusable" {...pressProps(() => go('/policy'))} style={{ cursor: 'pointer' }}>
                        <td className="num" style={{ color: 'var(--px)' }}>{e.experiment?.id ?? e.id}</td>
                        <td><span className="mono" style={{ fontSize: 11, color: 'var(--tx-mid)' }}>{e.experiment?.source ?? '—'} · {e.from_version} → {e.to_version}</span></td>
                        <td className="num">{e.experiment?.cases ?? e.failing_count}</td>
                        {(['groundedness', 'policy_fit', 'reason_code'] as const).map((k) => {
                          const d = delta(k);
                          return <td key={k} className="num" style={{ color: d.startsWith('−') ? '#ff8a86' : 'var(--ok)' }}>{d} pts</td>;
                        })}
                        <td><span className={'badge ' + sc}>{e.status}</span></td>
                      </tr>
                    );
                  })
                )
              ) : (
                EXPERIMENTS_DEMO.map((e) => (
                  <tr key={e.id} className="focusable" {...pressProps(() => go('/policy'))} style={{ cursor: 'pointer' }}>
                    <td className="num" style={{ color: 'var(--px)' }}>{e.id}</td>
                    <td><span className="mono" style={{ fontSize: 11, color: 'var(--tx-mid)' }}>{e.ds}</span></td>
                    <td className="num">{e.n}</td>
                    {[e.g, e.p, e.rc].map((d, i) => (
                      <td key={i} className="num" style={{ color: d.startsWith('−') ? '#ff8a86' : 'var(--ok)' }}>{d} pts</td>
                    ))}
                    <td><span className={'badge ' + e.sc}>{e.s}</span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
