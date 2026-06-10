"use client";
/* ============================================================
   Screen 5 — Policy & prompt versioning (version-control UI)
   Live mode: the version list and active header come from
   GET /api/policy + GET /api/policy/history. Actions that the
   backend contract does not support (rollback/restore/export)
   stay simulated and are labeled as such.
   ============================================================ */
import { useEffect, useState } from "react";
import { VERSIONS, PROPOSAL } from "@/lib/data";
import { useModal, useToast } from "@/lib/app-context";
import { getPolicy, getPolicyHistory } from "@/lib/agent";
import { isLiveData, useConnectionState } from "@/lib/agent-status";
import { DiffView, SourceTag, pressProps } from "@/components/ui";
import type { PolicyInfo, PolicyVersion } from "@/lib/types";

/** Unified view row across mock versions and live policy history. */
interface VersionItem {
  key: string;
  id: string;
  type: string;
  active: boolean;
  proposed: boolean;
  title: string;
  author: string;
  when: string;
  exp: string;
  impact: PolicyVersion["impact"] | null;
  status: "active" | "pending" | "superseded" | "rolled-back";
}

const fmtWhen = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-IN", { hour12: false });
};

function mockItems(): VersionItem[] {
  return VERSIONS.map((v, i) => ({
    key: v.id + v.type + i,
    id: v.id,
    type: v.type,
    active: v.active,
    proposed: v.proposed,
    title: v.title,
    author: v.author,
    when: v.when,
    exp: v.exp,
    impact: v.impact,
    status: v.status,
  }));
}

export function Versioning() {
  const { openModal } = useModal();
  const pushToast = useToast();
  const conn = useConnectionState();
  const live = isLiveData(conn);

  const [policy, setPolicy] = useState<PolicyInfo | null>(null);
  const [liveItems, setLiveItems] = useState<VersionItem[] | null>(null);
  useEffect(() => {
    // stale policy/items are kept while disconnected — every render usage is
    // gated on `usingLive`, and the poll refreshes them on reconnect
    if (!live) return;
    let stop = false;
    const load = async () => {
      const [p, hist] = await Promise.all([getPolicy(), getPolicyHistory()]);
      if (stop) return;
      if (p) setPolicy(p);
      if (hist) {
        const sorted = [...hist].reverse(); // newest first
        setLiveItems(
          sorted.map((e, i) => ({
            key: e.version + "-" + i,
            id: e.version,
            type: "policy.yaml",
            active: p ? e.version === p.version : i === 0,
            proposed: false,
            title: e.summary,
            author: e.proposal_id ? e.proposal_id + " · agent (human-approved)" : "baseline",
            when: fmtWhen(e.applied_at),
            exp: e.proposal_id ?? "—",
            impact: null,
            status: (p ? e.version === p.version : i === 0) ? "active" : "superseded",
          })),
        );
      }
    };
    load();
    const id = setInterval(load, 12000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [live]);

  const items = live && liveItems && liveItems.length ? liveItems : mockItems();
  const usingLive = live && liveItems !== null && liveItems.length > 0;
  const [selKey, setSelKey] = useState<string | null>(null);
  const [filter, setFilter] = useState<string>("all");

  const typeCol: Record<string, string> = { 'policy.yaml': 'var(--ac)', 'prompt': 'var(--px)', 'retrieval-filter': 'var(--warn)' };
  const statusBadge: Record<string, string> = { active: 'ok', pending: 'px', superseded: 'neu', 'rolled-back': 'risk' };
  const list = items.filter((v) => filter === 'all' || v.type === filter);
  const sel = items.find((v) => v.key === selKey) ?? list[0] ?? items[0];

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 420px', height: '100%', overflow: 'hidden' }}>
      {/* left — version graph/list */}
      <div className="scroll" style={{ padding: 22 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16 }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <h1 style={{ fontSize: 20 }}>Policy &amp; Prompt Versioning</h1>
              <SourceTag mode={usingLive ? 'live' : 'demo'} />
            </div>
            <p style={{ fontSize: 12.5, color: 'var(--tx-lo)', marginTop: 4 }}>Every change to agent behaviour is versioned, experiment-backed, human-approved, and reversible. The agent cannot silently rewrite itself.</p>
          </div>
          {usingLive && policy && (
            <span className="badge ok mono" style={{ flex: 'none' }}>active {policy.version}</span>
          )}
        </div>

        <div className="chips" style={{ marginBottom: 16 }}>
          {['all', 'policy.yaml', 'prompt', 'retrieval-filter'].map((f) => (
            <span key={f} {...pressProps(() => setFilter(f))} aria-pressed={filter === f} className={'badge focusable ' + (filter === f ? 'ac' : 'neu')} style={{ cursor: 'pointer' }}>{f}</span>
          ))}
        </div>

        {/* version timeline */}
        <div style={{ position: 'relative', paddingLeft: 4 }}>
          <div style={{ position: 'absolute', left: 19, top: 10, bottom: 10, width: 2, background: 'var(--line)' }} />
          {list.map((v) => {
            const isSel = sel?.key === v.key;
            return (
              <div key={v.key} {...pressProps(() => setSelKey(v.key))} className="focusable" style={{ display: 'flex', gap: 16, marginBottom: 12, cursor: 'pointer', position: 'relative' }}>
                <div style={{ width: 32, flex: 'none', display: 'flex', justifyContent: 'center', paddingTop: 16 }}>
                  <span style={{
                    width: 14, height: 14, borderRadius: '50%', background: v.active ? 'var(--ok)' : v.proposed ? 'var(--px)' : 'var(--bg-3)',
                    border: '2px solid ' + (v.active ? 'var(--ok)' : v.proposed ? 'var(--px)' : 'var(--line-2)'),
                    zIndex: 1, boxShadow: (v.active || v.proposed) ? '0 0 0 4px ' + (v.active ? 'var(--ok-soft)' : 'var(--px-soft)') : 'none',
                  }} className={v.proposed ? 'pulse' : ''} />
                </div>
                <div className="card" style={{ flex: 1, padding: 14, borderColor: isSel ? 'var(--ac-line)' : v.proposed ? 'var(--px-line)' : 'var(--line)', background: isSel ? 'var(--bg-3)' : 'var(--bg-2)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span className="mono" style={{ fontSize: 13, color: 'var(--tx-hi)', fontWeight: 600 }}>{v.id}</span>
                    <span className="badge" style={{ color: typeCol[v.type] ?? 'var(--tx-lo)', borderColor: typeCol[v.type] ?? 'var(--line-2)', background: 'transparent' }}>{v.type}</span>
                    <span className={'badge ' + statusBadge[v.status]} style={{ marginLeft: 'auto' }}>{v.status}</span>
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--tx-hi)', marginTop: 8 }}>{v.title}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 11, color: 'var(--tx-lo)' }}>{v.author}</span>
                    <span className="num" style={{ fontSize: 10.5, color: 'var(--tx-dim)' }}>{v.when}</span>
                    <span className="badge neu mono" style={{ fontSize: 9 }}>{v.exp}</span>
                    {v.impact && (
                      <span style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
                        {Object.entries(v.impact).map(([k, val]) => (
                          <span key={k} className="num" style={{ fontSize: 10.5, color: val > 0 ? 'var(--ok)' : val < 0 ? 'var(--risk)' : 'var(--tx-dim)' }}>{k.slice(0, 4)} {val > 0 ? '+' : ''}{val}</span>
                        ))}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* right — detail / inspector */}
      <div style={{ borderLeft: '1px solid var(--line)', background: 'var(--bg-1)', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '16px 18px', borderBottom: '1px solid var(--line)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="mono" style={{ fontSize: 15, color: 'var(--tx-hi)', fontWeight: 600 }}>{sel.id}</span>
            <span className={'badge ' + statusBadge[sel.status]}>{sel.status}</span>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--tx-mid)', marginTop: 6 }}>{sel.title}</div>
        </div>

        <div className="scroll" style={{ flex: 1, padding: 18 }}>
          <span className="eyebrow">Change metadata</span>
          <div style={{ marginTop: 8 }}>
            <div className="kv"><span className="k">Type</span><span className="v mono">{sel.type}</span></div>
            <div className="kv"><span className="k">Approved by</span><span className="v">{sel.author}</span></div>
            <div className="kv"><span className="k">When</span><span className="v num">{sel.when}</span></div>
            <div className="kv"><span className="k">Linked proposal</span><span className="v mono" style={{ color: 'var(--ac-hi)' }}>{sel.exp}</span></div>
          </div>

          {sel.impact ? (
            <div style={{ marginTop: 18 }}>
              <span className="eyebrow">Before / after eval impact</span>
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 12 }}>
                {Object.entries(sel.impact).map(([k, val]) => {
                  const labels: Record<string, string> = { groundedness: 'Groundedness', policyfit: 'Policy-fit', reasoncode: 'Reason-code' };
                  return (
                    <div key={k}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 5 }}>
                        <span style={{ fontSize: 11.5, color: 'var(--tx-mid)' }}>{labels[k]}</span>
                        <span className="num" style={{ fontSize: 11, color: val > 0 ? 'var(--ok)' : val < 0 ? 'var(--risk)' : 'var(--tx-dim)' }}>{val > 0 ? '+' : ''}{val} pts</span>
                      </div>
                      <div style={{ position: 'relative', height: 6 }}>
                        <div className="meter" style={{ position: 'absolute', inset: 0 }}><i style={{ width: '50%', background: 'var(--bg-4)' }} /></div>
                        <div style={{ position: 'absolute', left: '50%', top: 0, bottom: 0, width: Math.abs(val) * 1.6 + '%', background: val > 0 ? 'var(--ok)' : 'var(--risk)', borderRadius: 3, transform: val < 0 ? 'translateX(-100%)' : 'none' }} />
                        <div style={{ position: 'absolute', left: '50%', top: -2, bottom: -2, width: 1, background: 'var(--tx-dim)' }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            usingLive &&
            policy &&
            sel.active && (
              <div style={{ marginTop: 18 }}>
                <span className="eyebrow">Active policy snapshot</span>
                <div style={{ marginTop: 8 }}>
                  <div className="kv"><span className="k">Clauses</span><span className="v mono">{policy.reason_code_clauses.join(' · ')}</span></div>
                  <div className="kv"><span className="k">top_k</span><span className="v num">{policy.top_k}</span></div>
                  <div className="kv"><span className="k">min_score</span><span className="v num">{policy.min_score}</span></div>
                  <div className="kv"><span className="k">require_clause</span><span className="v mono">{policy.require_clause ?? '—'}</span></div>
                </div>
              </div>
            )
          )}

          {sel.proposed && (
            <div style={{ marginTop: 18 }}>
              <span className="eyebrow" style={{ color: 'var(--px)' }}>Proposed diff</span>
              <div style={{ marginTop: 8 }}><DiffView diff={PROPOSAL.diff} /></div>
            </div>
          )}

          <div style={{ marginTop: 18, padding: 12, background: 'var(--bg-2)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)' }}>
            <span className="eyebrow">Audit trail</span>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {(usingLive
                ? ([
                    ['applied', sel.when],
                    ['proposal', sel.exp],
                    ['source', 'GET /api/policy/history'],
                  ] as [string, string][])
                : ([
                    ['proposed', sel.proposed ? 'IMP-0042 · agent' : sel.author],
                    ['experiment', sel.exp + ' passed'],
                    ['rails', '4/4 safety checks'],
                    [sel.active ? 'activated' : sel.proposed ? 'awaiting approval' : 'archived', sel.when],
                  ] as [string, string][])
              ).map(([k, v], i) => (
                <div key={i} style={{ display: 'flex', gap: 8, fontSize: 11 }}>
                  <span className="dot ac" style={{ marginTop: 5 }} />
                  <span style={{ color: 'var(--tx-mid)' }}>{k}</span>
                  <span style={{ color: 'var(--tx-lo)', marginLeft: 'auto' }}>{v}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* actions — rollback/restore are not in the backend contract: simulated + labeled */}
        <div style={{ padding: 14, borderTop: '1px solid var(--line)', display: 'flex', gap: 10, alignItems: 'center' }}>
          {sel.proposed ? (
            <>
              <button className="btn" style={{ flex: 1 }} onClick={() => openModal({ kind: 'difffull' })}>View diff</button>
              <button className="btn ok" style={{ flex: 1 }} onClick={() => openModal({ kind: 'approval', proposal: PROPOSAL, onConfirm: () => pushToast('Approved · ' + sel.id + ' activated · simulated (demo)', 'ok') })}>Approve &amp; activate</button>
            </>
          ) : sel.active ? (
            <>
              <span className="badge ok" style={{ padding: '8px 12px' }}>● Currently active</span>
              <button className="btn danger" style={{ marginLeft: 'auto' }} onClick={() => openModal({ kind: 'rollback', simulated: true, onConfirm: () => pushToast('Rollback simulated — no rollback endpoint in the backend contract', 'warn') })}>Rollback</button>
            </>
          ) : (
            <button className="btn" style={{ width: '100%' }} onClick={() => openModal({ kind: 'rollback', simulated: true, onConfirm: () => pushToast('Restore simulated — no restore endpoint in the backend contract', 'ac') })}>Restore this version</button>
          )}
        </div>
      </div>
    </div>
  );
}
