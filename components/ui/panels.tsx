"use client";
/* ============================================================
   FraudLens UI — panels
   Modal shell (role="dialog", Escape-to-close, initial focus),
   safety-rail rows and the before/after diff viewer.
   ============================================================ */
import { useEffect, useRef, type ReactNode } from "react";

/* ---- modal shell ---- */
export function Modal({
  title,
  sub,
  children,
  onClose,
  footer,
  accent,
}: {
  title: ReactNode;
  sub?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  accent?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="scrim" onClick={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        ref={ref}
        style={{ outline: "none" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid var(--line)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: 12,
          }}
        >
          <div>
            <h3 style={{ fontSize: 15, color: accent || "var(--tx-hi)", lineHeight: 1.25 }}>{title}</h3>
            {sub && <div style={{ fontSize: 12, color: "var(--tx-lo)", marginTop: 5 }}>{sub}</div>}
          </div>
          <button className="btn ghost sm" onClick={onClose} style={{ fontFamily: "var(--mono)" }} aria-label="Close dialog">
            ESC
          </button>
        </div>
        <div style={{ padding: 20 }}>{children}</div>
        {footer && (
          <div style={{ padding: "14px 20px", borderTop: "1px solid var(--line)", display: "flex", justifyContent: "flex-end", gap: 10 }}>
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---- safety-rail check row ---- */
export function RailCheck({ k, detail, pass }: { k: ReactNode; detail: ReactNode; pass: boolean }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", borderBottom: "1px solid var(--line-soft)" }}>
      <span
        style={{
          width: 18,
          height: 18,
          borderRadius: 5,
          flex: "none",
          display: "grid",
          placeItems: "center",
          background: pass ? "var(--ok-soft)" : "var(--risk-soft)",
          border: "1px solid " + (pass ? "var(--ok-line)" : "var(--risk-line)"),
          color: pass ? "var(--ok)" : "var(--risk)",
          fontSize: 11,
          fontWeight: 700,
        }}
      >
        {pass ? "✓" : "✕"}
      </span>
      <span style={{ fontSize: 12, color: "var(--tx-hi)", flex: "none" }}>{k}</span>
      <span style={{ fontSize: 11, color: "var(--tx-lo)", marginLeft: "auto", textAlign: "right" }}>{detail}</span>
    </div>
  );
}

/* ---- diff viewer (before/after) ---- */
export function DiffView({ diff }: { diff: { file: string; before: string[]; after: string[] } }) {
  const Row = ({ line, kind }: { line: string; kind: "add" | "del" | "ctx" }) => (
    <div
      className="mono"
      style={{
        fontSize: 11.5,
        padding: "2px 12px",
        whiteSpace: "pre",
        background: kind === "add" ? "rgba(53,194,129,0.10)" : kind === "del" ? "rgba(239,83,80,0.09)" : "transparent",
        color: kind === "add" ? "#7fe3b0" : kind === "del" ? "#ff9b97" : "var(--tx-mid)",
        borderLeft: "2px solid " + (kind === "add" ? "var(--ok)" : kind === "del" ? "var(--risk)" : "transparent"),
      }}
    >
      <span style={{ color: "var(--tx-dim)", marginRight: 10, userSelect: "none" }}>
        {kind === "add" ? "+" : kind === "del" ? "−" : " "}
      </span>
      {line}
    </div>
  );
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: 1,
        background: "var(--line)",
        borderRadius: "var(--r-sm)",
        overflow: "hidden",
        border: "1px solid var(--line)",
      }}
    >
      <div style={{ background: "var(--bg-1)" }}>
        <div style={{ padding: "7px 12px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}>
          <span className="eyebrow">Baseline</span>
          <span className="mono" style={{ fontSize: 10, color: "var(--tx-dim)" }}>
            {diff.file}
          </span>
        </div>
        {diff.before.map((l, i) => (
          <Row key={i} line={l} kind={diff.after.includes(l) ? "ctx" : "del"} />
        ))}
      </div>
      <div style={{ background: "var(--bg-1)" }}>
        <div style={{ padding: "7px 12px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}>
          <span className="eyebrow" style={{ color: "var(--ok)" }}>
            Proposed
          </span>
          <span className="mono" style={{ fontSize: 10, color: "var(--tx-dim)" }}>
            {diff.file}
          </span>
        </div>
        {diff.after.map((l, i) => (
          <Row key={i} line={l} kind={diff.before.includes(l) ? "ctx" : "add"} />
        ))}
      </div>
    </div>
  );
}
