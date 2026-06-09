"use client";
/* ============================================================
   FraudLens — left navigation rail
   Real route-driven nav (usePathname + Link). Mirrors the
   prototype's grouped rail, brand mark, and analyst footer.
   ============================================================ */
import Link from "next/link";
import { usePathname } from "next/navigation";

interface NavItem {
  path: string;
  k: string;
  label: string;
  icon: string;
  group: string;
  hero?: boolean;
}

const NAV: NavItem[] = [
  { path: "/", k: "command", label: "Command Center", icon: "◧", group: "Operate" },
  { path: "/investigation", k: "investigation", label: "Investigation", icon: "⊞", group: "Operate" },
  { path: "/phoenix", k: "phoenix", label: "Phoenix · Traces", icon: "◈", group: "Observe" },
  { path: "/lab", k: "lab", label: "Self-Improvement", icon: "◇", group: "Improve", hero: true },
  { path: "/governance", k: "governance", label: "Governance", icon: "⊟", group: "Assure" },
  { path: "/policy", k: "policy", label: "Policy & Versions", icon: "⊠", group: "Assure" },
];

const GROUPS = ["Operate", "Observe", "Improve", "Assure"];

export function NavRail() {
  const pathname = usePathname();
  return (
    <div
      style={{
        width: "var(--nav-w)",
        flex: "none",
        background: "var(--bg-1)",
        borderRight: "1px solid var(--line)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* brand */}
      <div
        style={{
          padding: "16px 16px 14px",
          borderBottom: "1px solid var(--line)",
          display: "flex",
          alignItems: "center",
          gap: 10,
        }}
      >
        <div
          style={{
            width: 30,
            height: 30,
            borderRadius: 8,
            background: "linear-gradient(135deg, var(--ac), var(--px))",
            display: "grid",
            placeItems: "center",
            flex: "none",
            boxShadow: "0 2px 8px rgba(79,140,245,0.4)",
          }}
        >
          <span style={{ fontSize: 15, color: "#06101f", fontWeight: 700 }}>◑</span>
        </div>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: "-0.01em" }}>FraudLens</div>
          <div className="mono" style={{ fontSize: 9, color: "var(--tx-dim)", letterSpacing: "0.08em" }}>
            INVESTIGATION COCKPIT
          </div>
        </div>
      </div>

      {/* nav */}
      <div className="scroll" style={{ flex: 1, padding: "10px 10px" }}>
        {GROUPS.map((g) => (
          <div key={g} style={{ marginBottom: 8 }}>
            <div className="eyebrow" style={{ padding: "8px 8px 6px", fontSize: 9.5 }}>
              {g}
            </div>
            {NAV.filter((n) => n.group === g).map((n) => {
              const on = pathname === n.path;
              return (
                <Link
                  key={n.k}
                  href={n.path}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    gap: 11,
                    padding: "9px 10px",
                    marginBottom: 2,
                    borderRadius: "var(--r-sm)",
                    border: "1px solid " + (on ? "var(--line-2)" : "transparent"),
                    background: on ? "var(--bg-3)" : "transparent",
                    color: on ? "var(--tx-hi)" : "var(--tx-mid)",
                    cursor: "pointer",
                    font: "inherit",
                    fontSize: 12.5,
                    textAlign: "left",
                    textDecoration: "none",
                    transition: "background .12s",
                  }}
                  onMouseEnter={(e) => {
                    if (!on) e.currentTarget.style.background = "var(--bg-2)";
                  }}
                  onMouseLeave={(e) => {
                    if (!on) e.currentTarget.style.background = "transparent";
                  }}
                >
                  <span
                    style={{
                      fontSize: 15,
                      color: on ? (n.hero || n.k === "phoenix" ? "var(--px)" : "var(--ac)") : "var(--tx-lo)",
                      width: 16,
                      textAlign: "center",
                    }}
                  >
                    {n.icon}
                  </span>
                  <span style={{ flex: 1 }}>{n.label}</span>
                  {n.hero && <span className="dot px pulse" style={{ width: 6, height: 6 }} />}
                  {n.k === "phoenix" && <span className="dot ok pulse" style={{ width: 6, height: 6 }} />}
                  {n.k === "investigation" && (
                    <span className="badge warn" style={{ fontSize: 8.5, padding: "1px 5px" }}>
                      23
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        ))}
      </div>

      {/* analyst footer */}
      <div style={{ padding: 12, borderTop: "1px solid var(--line)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div
            style={{
              width: 28,
              height: 28,
              borderRadius: "50%",
              background: "var(--bg-4)",
              display: "grid",
              placeItems: "center",
              fontSize: 11,
              color: "var(--tx-mid)",
              flex: "none",
            }}
          >
            SP
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, color: "var(--tx-hi)" }}>S. Pillai</div>
            <div style={{ fontSize: 10, color: "var(--tx-dim)" }}>Fraud Analyst · L2</div>
          </div>
        </div>
      </div>
    </div>
  );
}
