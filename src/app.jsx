/* ============================================================
   FraudLens — app shell, routing, modals
   ============================================================ */
const { useState: useStateApp, useEffect: useEffectApp } = React;

const NAV = [
  { k: 'command',       label: 'Command Center',   icon: '◧', group: 'Operate' },
  { k: 'investigation', label: 'Investigation',     icon: '⊞', group: 'Operate' },
  { k: 'phoenix',       label: 'Phoenix · Traces',  icon: '◈', group: 'Observe' },
  { k: 'lab',           label: 'Self-Improvement',  icon: '◇', group: 'Improve', hero: true },
  { k: 'governance',    label: 'Governance',        icon: '⊟', group: 'Assure' },
  { k: 'policy',        label: 'Policy & Versions', icon: '⊠', group: 'Assure' },
];

function NavRail({ route, go }) {
  const groups = ['Operate', 'Observe', 'Improve', 'Assure'];
  return (
    <div style={{ width: 'var(--nav-w)', flex: 'none', background: 'var(--bg-1)', borderRight: '1px solid var(--line)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {/* brand */}
      <div style={{ padding: '16px 16px 14px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ width: 30, height: 30, borderRadius: 8, background: 'linear-gradient(135deg, var(--ac), var(--px))', display: 'grid', placeItems: 'center', flex: 'none', boxShadow: '0 2px 8px rgba(79,140,245,0.4)' }}>
          <span style={{ fontSize: 15, color: '#06101f', fontWeight: 700 }}>◑</span>
        </div>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '-0.01em' }}>FraudLens</div>
          <div className="mono" style={{ fontSize: 9, color: 'var(--tx-dim)', letterSpacing: '0.08em' }}>INVESTIGATION COCKPIT</div>
        </div>
      </div>

      {/* nav */}
      <div className="scroll" style={{ flex: 1, padding: '10px 10px' }}>
        {groups.map((g) => (
          <div key={g} style={{ marginBottom: 8 }}>
            <div className="eyebrow" style={{ padding: '8px 8px 6px', fontSize: 9.5 }}>{g}</div>
            {NAV.filter((n) => n.group === g).map((n) => {
              const on = route === n.k;
              return (
                <button key={n.k} onClick={() => go(n.k)} style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 11, padding: '9px 10px', marginBottom: 2,
                  borderRadius: 'var(--r-sm)', border: '1px solid ' + (on ? 'var(--line-2)' : 'transparent'),
                  background: on ? 'var(--bg-3)' : 'transparent', color: on ? 'var(--tx-hi)' : 'var(--tx-mid)',
                  cursor: 'pointer', font: 'inherit', fontSize: 12.5, textAlign: 'left', transition: 'background .12s',
                }}
                  onMouseEnter={(e) => { if (!on) e.currentTarget.style.background = 'var(--bg-2)'; }}
                  onMouseLeave={(e) => { if (!on) e.currentTarget.style.background = 'transparent'; }}>
                  <span style={{ fontSize: 15, color: on ? ((n.hero || n.k === 'phoenix') ? 'var(--px)' : 'var(--ac)') : 'var(--tx-lo)', width: 16, textAlign: 'center' }}>{n.icon}</span>
                  <span style={{ flex: 1 }}>{n.label}</span>
                  {n.hero && <span className="dot px pulse" style={{ width: 6, height: 6 }} />}
                  {n.k === 'phoenix' && <span className="dot ok pulse" style={{ width: 6, height: 6 }} />}
                  {n.k === 'investigation' && <span className="badge warn" style={{ fontSize: 8.5, padding: '1px 5px' }}>23</span>}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* analyst footer */}
      <div style={{ padding: 12, borderTop: '1px solid var(--line)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div style={{ width: 28, height: 28, borderRadius: '50%', background: 'var(--bg-4)', display: 'grid', placeItems: 'center', fontSize: 11, color: 'var(--tx-mid)', flex: 'none' }}>SP</div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, color: 'var(--tx-hi)' }}>S. Pillai</div>
            <div style={{ fontSize: 10, color: 'var(--tx-dim)' }}>Fraud Analyst · L2</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---- top status strip ---- */
function TopStrip({ go }) {
  const F = window.FL;
  const live = window.useLive();
  const [clock, setClock] = useStateApp(new Date());
  useEffectApp(() => { const i = setInterval(() => setClock(new Date()), 1000); return () => clearInterval(i); }, []);
  return (
    <div style={{ height: 'var(--rail-h)', flex: 'none', borderBottom: '1px solid var(--line)', background: 'var(--bg-1)', display: 'flex', alignItems: 'center', gap: 16, padding: '0 18px' }}>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', flex: 1, overflow: 'hidden' }}>
        {F.SYSTEM.map((s) => (
          <div key={s.k} onClick={() => s.k === 'Phoenix' && go && go('phoenix')} style={{ display: 'flex', alignItems: 'center', gap: 7, flex: 'none', cursor: s.k === 'Phoenix' ? 'pointer' : 'default' }}>
            <span className={'dot ' + s.state + (s.state === 'ok' ? ' pulse' : '')} />
            <span style={{ fontSize: 11.5, color: 'var(--tx-mid)' }}>{s.k}</span>
            <span className="mono" style={{ fontSize: 10, color: s.state === 'warn' ? '#ffc46b' : 'var(--tx-dim)' }}>
              {s.k === 'Tracing' ? <AnimatedNumber value={live.spans} /> : s.k === 'Phoenix' ? (live.spansPerMin + '/min') : s.note}
            </span>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 14, flex: 'none' }}>
        <span className="badge ac" style={{ fontSize: 9.5 }}><span className="dot ac pulse" style={{ width: 5, height: 5 }} /> {live.liveTxn.toLocaleString('en-IN')} live</span>
        <span className="badge neu mono" style={{ fontSize: 9.5 }}>policy v2.4.1</span>
        <span className="num" style={{ fontSize: 12, color: 'var(--tx-mid)' }}>{clock.toLocaleTimeString('en-IN', { hour12: false })} IST</span>
      </div>
    </div>
  );
}

/* ============================================================
   modal dispatcher
   ============================================================ */
function ModalHost({ m, close }) {
  if (!m) return null;
  const F = window.FL;
  const done = (fn) => { fn && fn(); close(); };

  if (m.kind === 'decision') {
    const tone = { approve: 'ok', override: 'ac', escalate: 'warn', evidence: 'ac', fp: 'risk' }[m.action] || 'ac';
    return (
      <Modal title="Confirm analyst decision" sub={'Transaction ' + m.txn} onClose={close}
        footer={<><button className="btn ghost" onClick={close}>Cancel</button><button className={'btn ' + (tone === 'risk' ? 'danger' : tone === 'ok' ? 'ok' : 'primary')} onClick={() => done(m.onConfirm)}>Confirm · {m.label}</button></>}>
        <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: '0 0 14px' }}>You are about to record <b style={{ color: 'var(--tx-hi)' }}>{m.label}</b>. This writes an immutable, hash-linked audit entry attributed to you and is visible to compliance.</p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <RailCheck k="Audit entry created" detail="hash-linked to chain" pass />
          <RailCheck k="Reason code dispatched" detail="EN + HI to customer" pass />
          <RailCheck k="Reversible" detail="within SLA window" pass />
        </div>
      </Modal>
    );
  }

  if (m.kind === 'approval') {
    const P = m.proposal || F.PROPOSAL;
    return (
      <Modal title="Approval gate — bounded edit" sub={P.id + ' · ' + P.interventionType} accent="var(--px)" onClose={close}
        footer={<><button className="btn ghost" onClick={close}>Cancel</button><button className="btn ok" onClick={() => done(m.onConfirm)}>Approve &amp; activate version →</button></>}>
        <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: '0 0 14px' }}>{P.diagnosis}</p>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 10, marginBottom: 16 }}>
          {P.experiment.metrics.map((mm) => (
            <div key={mm.k} style={{ padding: 10, background: 'var(--bg-1)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)' }}>
              <div className="eyebrow" style={{ fontSize: 9 }}>{mm.k}</div>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 5, marginTop: 5 }}>
                <span className="num" style={{ fontSize: 12, color: 'var(--tx-lo)' }}>{(mm.base * 100).toFixed(0)}</span>
                <span style={{ color: 'var(--tx-dim)' }}>→</span>
                <span className="num" style={{ fontSize: 16, color: 'var(--ok)' }}>{(mm.prop * 100).toFixed(0)}</span>
              </div>
            </div>
          ))}
        </div>
        <span className="eyebrow">Safety rails — all must pass to ship</span>
        <div style={{ marginTop: 6 }}>{P.rails.map((r) => <RailCheck key={r.k} {...r} />)}</div>
        <div style={{ marginTop: 14, padding: '10px 12px', background: 'var(--ok-soft)', border: '1px solid var(--ok-line)', borderRadius: 'var(--r-sm)', fontSize: 12, color: '#7fe3b0' }}>
          ✓ Bounded change · backed by experiment {P.experiment.id} · fully reversible. Your approval is recorded against policy v2.4.1.
        </div>
      </Modal>
    );
  }

  if (m.kind === 'rollback') {
    return (
      <Modal title="Roll back change" sub="Restore previous active version" accent="var(--risk)" onClose={close}
        footer={<><button className="btn ghost" onClick={close}>Cancel</button><button className="btn danger" onClick={() => done(m.onConfirm)}>Confirm rollback</button></>}>
        <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: 0 }}>This reverts to the last approved configuration. The rollback itself is versioned and audited — no history is lost. Affected verdicts will be re-scored under the restored policy.</p>
      </Modal>
    );
  }

  if (m.kind === 'policy') {
    return (
      <Modal title={m.cite.id} sub={m.cite.t + ' · ' + m.cite.ver} accent="var(--ac)" onClose={close}
        footer={<button className="btn primary" onClick={close}>Close</button>}>
        <div className="mono" style={{ fontSize: 12, background: 'var(--bg-1)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', padding: 14, color: 'var(--tx-mid)', lineHeight: 1.7 }}>
          <span style={{ color: 'var(--tx-dim)' }}># {m.cite.id}</span><br />
          {m.cite.id.includes('4.2') && 'when: new_beneficiary AND amount > rolling_30d_max\nthen: verdict = block\n      require: step_up_reverification\n      weight: 0.31'}
          {m.cite.id.includes('7.1') && 'when: payee within 2 hops of mule_cluster\nthen: escalate\n      weight: 0.22\n      mandatory: true   # cannot be edited by agent'}
          {!m.cite.id.includes('4.2') && !m.cite.id.includes('7.1') && 'clause definition · retrieved as evidence for this verdict.'}
        </div>
        <div style={{ marginTop: 12, fontSize: 12, color: 'var(--tx-lo)' }}>Cited live in trace <span className="mono" style={{ color: 'var(--ac-hi)' }}>TR-9F3A21</span> · span <span className="mono">rules.evaluate</span>.</div>
      </Modal>
    );
  }

  if (m.kind === 'export') {
    return (
      <Modal title="Export audit package" sub="Regulator-ready · RBI FMR-1 aligned" accent="var(--ac)" onClose={close}
        footer={<><button className="btn ghost" onClick={close}>Cancel</button><button className="btn primary" onClick={close}>Generate package</button></>}>
        <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: '0 0 12px' }}>The package bundles everything needed to defend a decision to an MRM committee or regulator:</p>
        {['Original trace + spans (OpenInference)', 'Policy version active at decision time', 'Eval scores (groundedness, policy-fit, reason-code)', 'Analyst approval & attribution', 'Customer reason code (EN + HI)', 'Hash-linked audit chain segment'].map((x) => (
          <div key={x} style={{ display: 'flex', gap: 9, padding: '7px 0', borderBottom: '1px solid var(--line-soft)', fontSize: 12.5, color: 'var(--tx-hi)', alignItems: 'center' }}>
            <span style={{ color: 'var(--ok)' }}>✓</span>{x}
          </div>
        ))}
      </Modal>
    );
  }

  if (m.kind === 'moreeval') {
    return (
      <Modal title="Request more eval data" sub="Expand the experiment sample" accent="var(--px)" onClose={close}
        footer={<><button className="btn ghost" onClick={close}>Cancel</button><button className="btn px" onClick={close}>Queue larger run</button></>}>
        <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: 0 }}>Re-run the experiment against a larger window (last 72h, ~210 traces) before approving. Use this when the 34-case sample feels too small to ship a behaviour change with confidence.</p>
      </Modal>
    );
  }

  if (m.kind === 'modelcard' || m.kind === 'trace_raw' || m.kind === 'difffull') {
    const t = m.kind === 'modelcard' ? 'Model card' : m.kind === 'trace_raw' ? 'Raw spans' : 'Full diff';
    return (
      <Modal title={t} sub="detail view" onClose={close} footer={<button className="btn primary" onClick={close}>Close</button>}>
        {m.kind === 'difffull' ? <DiffView diff={F.PROPOSAL.diff} /> : <p style={{ fontSize: 13, color: 'var(--tx-mid)', margin: 0 }}>Detailed {t.toLowerCase()} would render here — kept compact for the demo. The trace panel already exposes per-span inputs/outputs, citations, and eval flags inline.</p>}
      </Modal>
    );
  }
  return null;
}

/* ============================================================
   root
   ============================================================ */
function App() {
  const [route, setRoute] = useStateApp('command');
  const [selTxn, setSelTxn] = useStateApp('TXN-9F3A21');
  const [modal, setModal] = useStateApp(null);

  const go = (r, txn) => { if (txn) setSelTxn(txn); setRoute(r); };
  useEffectApp(() => { window.__go = go; }, []);

  return (
    <div style={{ display: 'flex', height: '100%', overflow: 'hidden' }}>
      <NavRail route={route} go={go} />
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden' }}>
        <TopStrip go={go} />
        <div style={{ flex: 1, overflow: 'hidden', position: 'relative' }}>
          {route === 'command' && <CommandCenter go={go} />}
          {route === 'investigation' && <Investigation selId={selTxn} setSel={setSelTxn} openModal={setModal} />}
          {route === 'phoenix' && <Phoenix go={go} />}
          {route === 'lab' && <Lab openModal={setModal} />}
          {route === 'governance' && <Governance go={go} openModal={setModal} />}
          {route === 'policy' && <Versioning openModal={setModal} />}
        </div>
      </div>
      <ModalHost m={modal} close={() => setModal(null)} />
    </div>
  );
}

ReactDOM.createRoot(document.getElementById('root')).render(<App />);
