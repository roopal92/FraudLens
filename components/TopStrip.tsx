"use client";
/* ============================================================
   FraudLens — top status strip
   System pills (real /healthz-derived when live, mock in demo),
   the agent connection state, the policy-version badge (real
   from health when live) and a clock. The clock is mount-gated
   so server/client first paint match.
   ============================================================ */
import { useEffect, useState } from "react";
import { useLiveAgg, useSystemPills, AnimatedNumber } from "@/lib/live";
import { useGo } from "@/lib/app-context";
import { agentEnabled } from "@/lib/agent";
import { isLiveData, useConnectionState, type ConnState } from "@/lib/agent-status";
import { pressProps } from "@/components/ui";

const CONN_BADGE: Record<ConnState, { cls: string; label: string } | null> = {
  off: null,
  connecting: { cls: "neu", label: "agent · connecting" },
  live: { cls: "ok", label: "agent · live" },
  degraded: { cls: "warn", label: "agent · degraded" },
  lost: { cls: "risk", label: "agent · lost" },
};

export function TopStrip() {
  const agg = useLiveAgg();
  const { pills } = useSystemPills();
  const conn = useConnectionState();
  const live = isLiveData(conn);
  const go = useGo();
  const [clock, setClock] = useState<Date | null>(null);
  useEffect(() => {
    // first tick is deferred a frame: keeps SSR/client first paint identical
    // ("--:--:--") without a synchronous setState inside the effect body
    const tick = () => setClock(new Date());
    const t = setTimeout(tick, 0);
    const i = setInterval(tick, 1000);
    return () => {
      clearTimeout(t);
      clearInterval(i);
    };
  }, []);

  const policyVersion = live && agg.health ? agg.health.policyVersion : "v2.4.1";
  const connBadge = agentEnabled() ? CONN_BADGE[conn] : null;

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
        {pills.map((s) => {
          const clickable = s.id === "phoenix";
          const interactive = clickable ? { ...pressProps(() => go("/phoenix")), className: "focusable" } : {};
          return (
            <div
              key={s.id}
              {...interactive}
              style={{ display: "flex", alignItems: "center", gap: 7, flex: "none", cursor: clickable ? "pointer" : "default" }}
            >
              <span className={"dot " + s.state + (s.state === "ok" ? " pulse" : "")} />
              <span style={{ fontSize: 11.5, color: "var(--tx-mid)" }}>{s.k}</span>
              <span className="mono" style={{ fontSize: 10, color: s.state === "warn" ? "#ffc46b" : "var(--tx-dim)" }}>
                {s.id === "tracing" ? (
                  <AnimatedNumber value={agg.spans} />
                ) : s.id === "phoenix" && !live ? (
                  agg.spansPerMin + "/min"
                ) : (
                  s.note
                )}
              </span>
            </div>
          );
        })}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 14, flex: "none" }}>
        {connBadge && (
          <span className={"badge mono " + connBadge.cls} style={{ fontSize: 9.5 }}>
            {connBadge.label}
          </span>
        )}
        {/* drifting txn count is synthetic — hidden while real backend data is live */}
        {!live && (
          <span className="badge ac" style={{ fontSize: 9.5 }}>
            <span className="dot ac pulse" style={{ width: 5, height: 5 }} /> {agg.liveTxn.toLocaleString("en-IN")} live
          </span>
        )}
        <span className="badge neu mono" style={{ fontSize: 9.5 }} title={live ? "Active policy version from /healthz" : "Demo policy version"}>
          policy {policyVersion}
        </span>
        <span className="num" style={{ fontSize: 12, color: "var(--tx-mid)" }}>
          {clock ? clock.toLocaleTimeString("en-IN", { hour12: false }) : "--:--:--"} IST
        </span>
      </div>
    </div>
  );
}
