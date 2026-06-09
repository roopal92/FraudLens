"use client";
/* ============================================================
   FraudLens — top status strip
   Live system pills + a live "incoming" txn counter + clock.
   The clock is mount-gated so server/client first paint match.
   ============================================================ */
import { useEffect, useState } from "react";
import { SYSTEM } from "@/lib/data";
import { useLive, AnimatedNumber } from "@/lib/live";
import { useGo } from "@/lib/app-context";

export function TopStrip() {
  const live = useLive();
  const go = useGo();
  const [clock, setClock] = useState<Date | null>(null);
  useEffect(() => {
    setClock(new Date());
    const i = setInterval(() => setClock(new Date()), 1000);
    return () => clearInterval(i);
  }, []);

  return (
    <div
      style={{
        height: "var(--rail-h)",
        flex: "none",
        borderBottom: "1px solid var(--line)",
        background: "var(--bg-1)",
        display: "flex",
        alignItems: "center",
        gap: 16,
        padding: "0 18px",
      }}
    >
      <div style={{ display: "flex", gap: 16, alignItems: "center", flex: 1, overflow: "hidden" }}>
        {SYSTEM.map((s) => (
          <div
            key={s.k}
            onClick={() => s.k === "Phoenix" && go("/phoenix")}
            style={{ display: "flex", alignItems: "center", gap: 7, flex: "none", cursor: s.k === "Phoenix" ? "pointer" : "default" }}
          >
            <span className={"dot " + s.state + (s.state === "ok" ? " pulse" : "")} />
            <span style={{ fontSize: 11.5, color: "var(--tx-mid)" }}>{s.k}</span>
            <span className="mono" style={{ fontSize: 10, color: s.state === "warn" ? "#ffc46b" : "var(--tx-dim)" }}>
              {s.k === "Tracing" ? <AnimatedNumber value={live.spans} /> : s.k === "Phoenix" ? live.spansPerMin + "/min" : s.note}
            </span>
          </div>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 14, flex: "none" }}>
        <span className="badge ac" style={{ fontSize: 9.5 }}>
          <span className="dot ac pulse" style={{ width: 5, height: 5 }} /> {live.liveTxn.toLocaleString("en-IN")} live
        </span>
        <span className="badge neu mono" style={{ fontSize: 9.5 }}>
          policy v2.4.1
        </span>
        <span className="num" style={{ fontSize: 12, color: "var(--tx-mid)" }}>
          {clock ? clock.toLocaleTimeString("en-IN", { hour12: false }) : "--:--:--"} IST
        </span>
      </div>
    </div>
  );
}
