"use client";
/* ============================================================
   Screen 4 — Governance & compliance dashboard
   Eval numbers come from the shared live state (real when the
   agent is attached); purely illustrative panels (fairness
   slices, DPDP table) are tagged as such instead of pretending
   to be live.
   ============================================================ */
import { GOV, AUDIT } from "@/lib/data";
import { useGo, useModal } from "@/lib/app-context";
import { useLiveAgg } from "@/lib/live";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { EVAL_TARGETS_PCT } from "@/lib/constants";
import { Status, EvalBadge, SourceTag } from "@/components/ui";
import type { AuditEntry, StatusState } from "@/lib/types";

export function Governance() {
  const go = useGo();
  const { openModal } = useModal();
  const agg = useLiveAgg();
  const conn = useConnectionState();
  const live = isLiveData(conn);
  const G = GOV;
  const sc = (s: StatusState) => s === 'ok' ? 'var(--ok)' : s === 'warn' ? 'var(--warn)' : 'var(--risk)';
  const policyVersion = live && agg.health ? agg.health.policyVersion : G.policyVersion;
  const dpdpClean = G.dpdp.filter((d) => d.state === 'ok').length;

  return (
    <div style={{ padding: 22, display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ fontSize: 20 }}>Governance &amp; Compliance</h1>
          <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>Model-risk &amp; compliance view · everything an MRM committee needs to sign off the agent.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn sm" onClick={() => go('/policy')}>Policy versions →</button>
          <button className="btn primary sm" onClick={() => openModal({ kind: 'export' })}>Export audit package</button>
        </div>
      </div>

      {/* compliance status strip */}
      <div className="card" style={{ display: 'grid', gridTemplateColumns: 'repeat(5,1fr)', gap: 0 }}>
        {[
          { k: 'Active policy', v: policyVersion, s: 'ok', d: live ? 'from /healthz' : G.policyActiveSince },
          { k: 'Audit chain', v: G.auditChain.verified ? 'Verified' : 'Broken', s: G.auditChain.state, d: G.auditChain.entries.toLocaleString('en-IN') + ' entries' },
          { k: 'RBI reporting', v: G.rbiReady.pct + '% ready', s: G.rbiReady.state, d: 'FMR-1 export' },
          { k: 'DPDP binding', v: 'Bound', s: 'ok', d: 'purpose-tagged' },
          { k: 'Natural justice', v: G.njQueue + ' pending', s: 'warn', d: 'review queue' },
        ].map((x, i) => (
          <div key={x.k} style={{ padding: '14px 16px', borderRight: i < 4 ? '1px solid var(--line)' : 'none' }}>
            <Status state={x.s} pulse={x.s === 'ok'}><span className="eyebrow">{x.k}</span></Status>
            <div style={{ fontSize: 16, color: 'var(--tx-hi)', marginTop: 8, fontWeight: 600 }}>{x.v}</div>
            <div style={{ fontSize: 10.5, color: 'var(--tx-dim)', marginTop: 2 }}>{x.d}</div>
          </div>
        ))}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, alignItems: 'start' }}>
        {/* fairness slices — illustrative narrative, no live data path */}
        <div className="card">
          <div className="card-h">
            <h3>Fairness slices</h3><span className="sub">false-positive rate by cohort</span>
            <span style={{ marginLeft: 'auto' }}><SourceTag mode="illustrative" /></span>
          </div>
          <div style={{ padding: '6px 16px 14px' }}>
            {G.fairness.map((f) => (
              <div key={f.slice} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: '1px solid var(--line-soft)' }}>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{f.slice}</div>
                  <div className="num" style={{ fontSize: 10.5, color: 'var(--tx-dim)' }}>{f.n.toLocaleString('en-IN')} decisions</div>
                </div>
                <div style={{ width: 120 }}><div className="meter"><i style={{ width: (f.fpr / 5 * 100) + '%', background: sc(f.flag) }} /></div></div>
                <span className="num" style={{ fontSize: 12, color: sc(f.flag), width: 44, textAlign: 'right' }}>{f.fpr}% FPR</span>
              </div>
            ))}
            <div style={{ fontSize: 11, color: 'var(--tx-lo)', marginTop: 10 }}>⚠ Tier-2/3 &amp; rural cohorts run hotter — flagged for review before the next policy bump.</div>
          </div>
        </div>

        {/* model card + drift */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <div className="card-h"><h3>Model card</h3><button className="btn ghost sm" onClick={() => openModal({ kind: 'modelcard' })} style={{ marginLeft: 'auto' }}>Full card →</button></div>
            <div style={{ padding: 16 }}>
              <div className="kv"><span className="k">Agent</span><span className="v num">Gemini · ADK · v4.2</span></div>
              <div className="kv"><span className="k">Intended use</span><span className="v">UPI/IMPS/NEFT fraud triage</span></div>
              <div className="kv"><span className="k">Human oversight</span><span className="v" style={{ color: 'var(--ok)' }}>Mandatory on block/hold</span></div>
              <div className="kv"><span className="k">Known limitation</span><span className="v" style={{ color: '#ffc46b' }}>Rural FPR elevated</span></div>
              <div className="kv"><span className="k">Last validation</span><span className="v">EXP-2188 · 4d ago</span></div>
            </div>
          </div>
          <div className="card">
            <div className="card-h"><h3>Drift indicators</h3><span className="sub">vs validation baseline</span><span style={{ marginLeft: 'auto' }}><SourceTag mode="illustrative" /></span></div>
            <div style={{ padding: '6px 16px 14px' }}>
              {G.drift.map((d) => (
                <div key={d.k} className="kv">
                  <span className="k"><Status state={d.state}>{d.k}</Status></span>
                  <span className="v num" style={{ color: sc(d.state) }}>{d.v}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, alignItems: 'start' }}>
        {/* DPDP — illustrative narrative table */}
        <div className="card">
          <div className="card-h">
            <h3>DPDP purpose-binding</h3>
            <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <SourceTag mode="illustrative" />
              <span className={'badge ' + (dpdpClean === G.dpdp.length ? 'ok' : 'warn')}>{dpdpClean}/{G.dpdp.length} clean</span>
            </span>
          </div>
          <div style={{ padding: '6px 16px 14px' }}>
            {G.dpdp.map((d) => (
              <div key={d.k} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line-soft)' }}>
                <span style={{ width: 16, height: 16, borderRadius: 4, flex: 'none', display: 'grid', placeItems: 'center', background: d.state === 'ok' ? 'var(--ok-soft)' : 'var(--warn-soft)', color: sc(d.state), fontSize: 10, fontWeight: 700 }}>{d.state === 'ok' ? '✓' : '!'}</span>
                <span style={{ fontSize: 12, color: 'var(--tx-hi)' }}>{d.k}</span>
                <span style={{ fontSize: 11, color: 'var(--tx-lo)', marginLeft: 'auto' }}>{d.detail}</span>
              </div>
            ))}
          </div>
        </div>

        {/* exceptions + reason-code quality */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <div className="card-h">
              <h3>Customer reason-code quality</h3><span className="sub">EN + HI</span>
              <span style={{ marginLeft: 'auto' }}><SourceTag mode={agg.aggSource === 'agent' ? 'live' : 'demo'} /></span>
            </div>
            <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <EvalBadge label="Groundedness" v={agg.evals.groundedness} target={EVAL_TARGETS_PCT.groundedness} />
              <EvalBadge label="Policy-fit" v={agg.evals.policyfit} target={EVAL_TARGETS_PCT.policyfit} />
              <EvalBadge label="Reason-code" v={agg.evals.reasoncode} target={EVAL_TARGETS_PCT.reasoncode} />
              {agg.evals.reasoncode < EVAL_TARGETS_PCT.reasoncode && (
                <div style={{ fontSize: 11, color: 'var(--px)', marginTop: 2 }}>↑ Reason-code below target — improvement loop available in the Self-Improvement Lab.</div>
              )}
            </div>
          </div>
          <div className="card">
            <div className="card-h"><h3>Pending compliance exceptions</h3><span className="badge warn" style={{ marginLeft: 'auto' }}>{G.exceptions.length}</span></div>
            <div style={{ padding: '6px 16px 14px' }}>
              {G.exceptions.map((e) => (
                <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--line-soft)' }}>
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--tx-lo)', width: 56 }}>{e.id}</span>
                  <span style={{ fontSize: 12, color: 'var(--tx-mid)', flex: 1 }}>{e.t}</span>
                  <span className="badge warn">{e.age}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* audit log timeline */}
      <div className="card">
        <div className="card-h">
          <h3>Audit-log chain</h3><span className="mono sub">hash-linked · {GOV.auditChain.lastHash}</span>
          <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <SourceTag mode="illustrative" />
            <button className="btn ghost sm" onClick={() => openModal({ kind: 'export' })}>Export →</button>
          </span>
        </div>
        <div style={{ padding: 16 }}>
          <AuditTimeline items={AUDIT} />
        </div>
      </div>
    </div>
  );
}

function AuditTimeline({ items }: { items: AuditEntry[] }) {
  const kindMap: Record<string, { c: string; l: string }> = {
    verdict: { c: 'var(--ac)', l: 'verdict' }, eval: { c: 'var(--warn)', l: 'eval' },
    improve: { c: 'var(--px)', l: 'improve' }, exp: { c: 'var(--px)', l: 'experiment' },
    human: { c: 'var(--ok)', l: 'human' }, version: { c: 'var(--ac)', l: 'version' },
  };
  return (
    <div style={{ position: 'relative', paddingLeft: 8 }}>
      <div style={{ position: 'absolute', left: 12, top: 4, bottom: 4, width: 1, background: 'var(--line)' }} />
      {items.map((a) => {
        const m = kindMap[a.kind] || kindMap.verdict;
        return (
          <div key={a.id} style={{ display: 'flex', gap: 14, padding: '8px 0', position: 'relative' }}>
            <span style={{ width: 9, height: 9, borderRadius: '50%', background: m.c, border: '2px solid var(--bg-2)', flex: 'none', marginLeft: 0, zIndex: 1 }} />
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--tx-dim)', width: 56 }}>{a.id}</span>
              <span style={{ fontSize: 12.5, color: 'var(--tx-hi)' }}>{a.t}</span>
              <span className="num" style={{ fontSize: 10.5, color: 'var(--tx-lo)' }}>{a.txn}</span>
              <span style={{ fontSize: 11, color: 'var(--tx-lo)', marginLeft: 'auto' }}>{a.who}</span>
              <span className="num" style={{ fontSize: 10.5, color: 'var(--tx-dim)', width: 60, textAlign: 'right' }}>{a.when}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
