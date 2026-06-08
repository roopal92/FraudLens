/* ============================================================
   FraudLens — live data engine
   A single ticking store that streams traces in and drifts KPIs,
   so every subscribed surface feels alive. Exposes useLive() +
   AnimatedNumber on window.
   ============================================================ */
const { useState: useStateLive, useEffect: useEffectLive, useRef: useRefLive } = React;

const _payers = [
  ['Rohan Mehta', 'okhdfc', 'HDFC'], ['Anjali Verma', 'oksbi', 'SBI'], ['Karthik Iyer', 'okhdfc', 'HDFC'],
  ['Priya Nair', 'okaxis', 'Axis'], ['Deepak Shah', 'okicici', 'ICICI'], ['Sana Khan', 'okhdfc', 'HDFC'],
  ['Vikram Rao', 'okaxis', 'Axis'], ['Meera Joshi', 'oksbi', 'SBI'], ['Arjun Pillai', 'okkotak', 'Kotak'],
  ['Neha Gupta', 'okicici', 'ICICI'], ['Imran Sheikh', 'okhdfc', 'HDFC'], ['Lakshmi Menon', 'okaxis', 'Axis'],
];
const _payees = [
  'QuickKart Retail', 'Simran Kaur', 'GD Enterprises', 'Invest4U Capital', 'BESCOM Electricity',
  'Meera Properties', 'PhonePe Merchant', 'Zentro Tech', 'Aakash Stores', 'FastCash Loans',
  'SwiftPay Wallet', 'GreenMart', 'Nova Traders', 'Bright Future Fund',
];
const _channels = ['UPI', 'UPI', 'UPI', 'UPI', 'IMPS', 'NEFT'];
const _ops = ['investigate · UPI', 'investigate · IMPS', 'investigate · NEFT', 're-score · UPI'];

let _seq = 0x9F3A40;
const _hx = () => (_seq++).toString(16).toUpperCase().slice(-6);

function _rand(a, b) { return a + Math.random() * (b - a); }
function _pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function _genVerdict() {
  const r = Math.random();
  if (r < 0.79) return 'allow';
  if (r < 0.90) return 'stepup';
  if (r < 0.96) return 'hold';
  return 'block';
}

function _genTrace() {
  const v = _genVerdict();
  const risky = v === 'block' || v === 'hold';
  const payer = _pick(_payers), payee = _pick(_payees), ch = _pick(_channels);
  const amt = Math.round(_rand(800, risky ? 900000 : 120000) / 100) * 100;
  const g = +_rand(risky ? 0.84 : 0.88, 0.97).toFixed(2);
  const p = +_rand(risky ? 0.80 : 0.85, 0.95).toFixed(2);
  const rc = +_rand(risky ? 0.70 : 0.80, 0.93).toFixed(2);
  return {
    key: 'TR-' + _hx() + '-' + Math.random().toString(36).slice(2, 5),
    id: 'TR-' + _hx(),
    txn: 'TXN-' + _hx(),
    op: _pick(_ops),
    payer: payer[0], payerBank: payer[2], payee, channel: ch, amount: amt,
    verdict: v,
    latency: Math.round(_rand(1.8, 3.6) * 1000),
    tokens: Math.round(_rand(6, 12) * 1000),
    spans: Math.round(_rand(8, 13)),
    evals: { g, p, rc },
    failing: rc < 0.85,
    t: Date.now(),
  };
}

const _mcpPool = [
  () => ({ call: 'query_spans(eval.reason_code < 0.85)', res: Math.round(_rand(28, 41)) + ' spans' }),
  () => ({ call: 'get_trace(' + 'TR-' + _hx() + ')', res: _pick([9, 10, 11, 12]) + ' spans · ' + _rand(2.1, 3.4).toFixed(2) + 's' }),
  () => ({ call: 'get_evaluations(cluster: reason-code)', res: 'G .9' + Math.round(_rand(0, 4)) + ' P .8' + Math.round(_rand(4, 9)) + ' R .7' + Math.round(_rand(0, 6)) }),
  () => ({ call: 'list_experiments(dataset: failing_rc)', res: '3 runs' }),
  () => ({ call: 'span_annotations(' + 'TR-' + _hx() + ')', res: 'tagged · review' }),
  () => ({ call: 'diff_versions(v2.4.0 → v2.4.1)', res: '1 clause Δ' }),
];

function _genMcp() {
  const f = _pick(_mcpPool)();
  const d = new Date();
  return { key: Math.random().toString(36).slice(2, 9), time: d.toLocaleTimeString('en-IN', { hour12: false }), ...f };
}

/* ---- the store ---- */
const liveStore = (() => {
  const F = window.FL;
  let state = {
    tick: 0,
    liveTxn: F.KPI.liveTxn,
    prevented: F.KPI.prevented,
    underInv: F.KPI.underInvestigation,
    spans: 1842930,
    spansPerMin: 412,
    tracesToday: 84219,
    evals: { groundedness: F.EVALS.groundedness.v, policyfit: F.EVALS.policyfit.v, reasoncode: F.EVALS.reasoncode.v },
    evalSeries: {
      groundedness: [...F.EVAL_SERIES.groundedness],
      policyfit: [...F.EVAL_SERIES.policyfit],
      reasoncode: [...F.EVAL_SERIES.reasoncode],
    },
    stream: Array.from({ length: 9 }, _genTrace).reverse(),
    mcp: Array.from({ length: 5 }, _genMcp),
    lastVerdict: null,
  };
  const listeners = new Set();
  const emit = () => { const snap = state; listeners.forEach((l) => l(snap)); };

  function tick() {
    const nt = _genTrace();
    const newStream = [nt, ...state.stream].slice(0, 11);
    let prevented = state.prevented;
    let liveTxn = state.liveTxn + Math.round(_rand(-3, 6));
    if (nt.verdict === 'block') prevented += nt.amount;
    const drift = (v, lo, hi) => Math.max(lo, Math.min(hi, v + _rand(-0.6, 0.6)));
    const evals = {
      groundedness: +drift(state.evals.groundedness, 89, 93).toFixed(0),
      policyfit: +drift(state.evals.policyfit, 84, 88).toFixed(0),
      reasoncode: +drift(state.evals.reasoncode, 76, 80).toFixed(0),
    };
    const pushSeries = (arr, v) => [...arr.slice(1), v];
    const evalSeries = {
      groundedness: pushSeries(state.evalSeries.groundedness, evals.groundedness),
      policyfit: pushSeries(state.evalSeries.policyfit, evals.policyfit),
      reasoncode: pushSeries(state.evalSeries.reasoncode, evals.reasoncode),
    };
    const mcp = (state.tick % 2 === 0) ? [_genMcp(), ...state.mcp].slice(0, 6) : state.mcp;

    state = {
      ...state,
      tick: state.tick + 1,
      liveTxn,
      prevented,
      spans: state.spans + Math.round(_rand(60, 140)),
      spansPerMin: Math.round(drift(state.spansPerMin, 360, 470)),
      tracesToday: state.tracesToday + 1,
      evals, evalSeries,
      stream: newStream,
      mcp,
      lastVerdict: nt.verdict,
    };
    emit();
  }

  let timer = setInterval(tick, 2200);
  return {
    get: () => state,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    pause() { clearInterval(timer); },
    resume() { timer = setInterval(tick, 2200); },
  };
})();

function useLive() {
  const [s, set] = useStateLive(liveStore.get());
  useEffectLive(() => liveStore.subscribe(set), []);
  return s;
}

/* ---- smoothly tweened number ---- */
function AnimatedNumber({ value, format, dur = 700 }) {
  const [disp, setDisp] = useStateLive(value);
  const from = useRefLive(value);
  useEffectLive(() => {
    const start = performance.now(), a = from.current, b = value;
    let raf;
    const step = (t) => {
      const k = Math.min(1, (t - start) / dur);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      setDisp(a + (b - a) * e);
      if (k < 1) raf = requestAnimationFrame(step); else from.current = b;
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span>{format ? format(disp) : Math.round(disp).toLocaleString('en-IN')}</span>;
}

window.useLive = useLive;
window.AnimatedNumber = AnimatedNumber;
window.liveStore = liveStore;
