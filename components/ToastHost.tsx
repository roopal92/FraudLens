"use client";
/* ============================================================
   FraudLens — toast host
   Transient confirmation for actions that don't open a new view
   (export generated, eval run queued, version activated, …).
   ============================================================ */
import { useToasts } from "@/lib/app-context";

export function ToastHost() {
  const { toasts } = useToasts();
  if (toasts.length === 0) return null;
  return (
    <div
      style={{
        position: "fixed",
        right: 18,
        bottom: 18,
        zIndex: 90,
        display: "flex",
        flexDirection: "column",
        gap: 8,
        alignItems: "flex-end",
        pointerEvents: "none",
      }}
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className="card fade-in"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "11px 14px",
            minWidth: 240,
            maxWidth: 380,
            borderColor: `var(--${t.tone}-line)`,
            boxShadow: "var(--sh-2)",
          }}
        >
          <span className={"dot " + t.tone} style={{ width: 7, height: 7 }} />
          <span style={{ fontSize: 12.5, color: "var(--tx-hi)" }}>{t.msg}</span>
        </div>
      ))}
    </div>
  );
}
