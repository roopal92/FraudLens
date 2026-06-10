"use client";
/* ============================================================
   FraudLens UI — primitives
   Badges, dots, eval meters, signal rows, the LIVE/DEMO source
   tag and the keyboard-accessible press helper.
   ============================================================ */
import type { KeyboardEvent, ReactNode } from "react";
import type { Signal, VerdictKind } from "@/lib/types";
import { EVAL_TARGETS_PCT, VERDICT_COLORS, evalPct } from "@/lib/constants";

/* ---- verdict badge ---- */
export function Verdict({ v, big }: { v: VerdictKind; big?: boolean }) {
  const map: Record<VerdictKind, { cls: string; t: string }> = {
    block: { cls: "block", t: "Block" },
    hold: { cls: "hold", t: "Hold" },
    stepup: { cls: "stepup", t: "Step-up" },
    allow: { cls: "allow", t: "Allow" },
  };
  const m = map[v] || map.allow;
  return (
    <span className={"verdict " + m.cls} style={big ? { fontSize: 14, padding: "9px 15px" } : undefined}>
      <span className="v-dot" />
      {m.t}
    </span>
  );
}

/* ---- compact verdict dot + label (the one shared copy) ---- */
export function VerdictDot({ v }: { v: VerdictKind }) {
  const c = VERDICT_COLORS[v] ?? "var(--tx-lo)";
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
      <span style={{ width: 6, height: 6, borderRadius: 2, background: c }} />
      <span style={{ fontSize: 11, color: c, textTransform: "capitalize" }}>{v}</span>
    </span>
  );
}

/* ---- generic status dot + label ---- */
export function Status({
  state,
  children,
  pulse,
}: {
  state: string;
  children: ReactNode;
  pulse?: boolean;
}) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
      <span className={"dot " + state + (pulse ? " pulse" : "")} />
      {children}
    </span>
  );
}

/* ---- LIVE / DEMO / ILLUSTRATIVE source tag (the honesty mechanism) ----
   A tiny pill for panel headers: LIVE = backed by the real agent backend,
   DEMO = synthetic data, ILLUSTRATIVE = static narrative content. */
export function SourceTag({ mode, title }: { mode: "live" | "demo" | "illustrative"; title?: string }) {
  const m = {
    live: { cls: "ok", label: "LIVE", t: "Backed by the live agent backend" },
    demo: { cls: "neu", label: "DEMO", t: "Synthetic demo data — not from a live backend" },
    illustrative: { cls: "neu", label: "ILLUSTRATIVE", t: "Static illustrative content" },
  }[mode];
  return (
    <span
      className={"badge " + m.cls}
      title={title ?? m.t}
      style={{ fontSize: 8, padding: "2px 6px", letterSpacing: "0.07em", flex: "none" }}
    >
      {m.label}
    </span>
  );
}

/* ---- keyboard-accessible press props for non-button interactive elements ----
   Spread onto a div/span/tr that acts as a button: adds role, tab stop and
   Enter/Space activation. Pair with className "focusable" for the focus ring. */
export function pressProps(onActivate: () => void) {
  return {
    role: "button" as const,
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onActivate();
      }
    },
  };
}

/* ---- eval-score badge (0..1 or 0..100 via the shared evalPct helper) ---- */
export function EvalBadge({
  label,
  v,
  target,
  compact,
}: {
  label?: string;
  v: number;
  target?: number;
  compact?: boolean;
}) {
  const pct = evalPct(v);
  const tgt = target !== undefined ? (target <= 1 ? target * 100 : target) : EVAL_TARGETS_PCT.reasoncode;
  const pass = pct >= tgt;
  const cls = pass ? "ok" : pct >= tgt - 8 ? "warn" : "risk";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: compact ? 0 : 120 }}>
      {label && (
        <span style={{ fontSize: 11, color: "var(--tx-lo)", width: compact ? "auto" : 92 }}>{label}</span>
      )}
      <div style={{ flex: 1, minWidth: 40 }}>
        <div className="meter">
          <i style={{ width: pct + "%", background: cls === "ok" ? "var(--ok)" : cls === "warn" ? "var(--warn)" : "var(--risk)" }} />
        </div>
      </div>
      <span
        className="num"
        style={{
          fontSize: 12,
          color: cls === "ok" ? "var(--ok)" : cls === "warn" ? "#ffc46b" : "#ff8a86",
          width: 26,
          textAlign: "right",
        }}
      >
        {pct}
      </span>
    </div>
  );
}

/* ---- signal contribution row ---- */
/** Meter normalizer: mock/backend signal weights top out around this value. */
const MAX_SIGNAL_WEIGHT = 0.35;

export function SignalRow({ s }: { s: Signal }) {
  const c = s.cls === "risk" ? "var(--risk)" : s.cls === "warn" ? "var(--warn)" : "var(--ok)";
  const width = Math.min(100, (s.w * 100) / MAX_SIGNAL_WEIGHT);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid var(--line-soft)" }}>
      <span className="badge neu" style={{ width: 50, justifyContent: "center" }}>
        {s.src}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, color: "var(--tx-hi)" }}>
          {s.label}
          {s.detail && (
            <span className="num" style={{ color: "var(--tx-lo)", marginLeft: 6 }}>
              {s.detail}
            </span>
          )}
        </div>
        <div className="meter" style={{ marginTop: 5, height: 4 }}>
          <i style={{ width: width + "%", background: c }} />
        </div>
      </div>
      <span className="num" style={{ fontSize: 11, color: c, width: 34, textAlign: "right" }}>
        {(s.w * 100).toFixed(0)}%
      </span>
    </div>
  );
}

/* ---- key/value row (used by graph inspector + small panels) ---- */
export function Kvs({ k, v }: { k: ReactNode; v: ReactNode }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5 }}>
      <span style={{ color: "var(--tx-lo)" }}>{k}</span>
      <span className="num" style={{ color: "var(--tx-mid)" }}>
        {v}
      </span>
    </div>
  );
}
