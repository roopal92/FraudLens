"use client";
/* ============================================================
   FraudLens — route-segment error boundary
   On-theme recover panel: a bad payload or render fault degrades
   to this panel inside the shell instead of blanking the cockpit.
   ============================================================ */
export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div style={{ height: "100%", display: "grid", placeItems: "center", padding: 24 }}>
      <div className="card" style={{ maxWidth: 480, padding: 28, textAlign: "center", borderColor: "var(--risk-line)" }}>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 10 }}>
          <span className="dot risk" />
          <h2 style={{ fontSize: 16, color: "var(--tx-hi)" }}>This panel hit an unexpected error</h2>
        </div>
        <p style={{ fontSize: 12.5, color: "var(--tx-lo)", marginTop: 10, lineHeight: 1.6 }}>
          The rest of the cockpit is unaffected. The fault has been contained to this view
          {error?.digest ? (
            <>
              {" "}· ref <span className="mono" style={{ color: "var(--tx-mid)" }}>{error.digest}</span>
            </>
          ) : null}
          .
        </p>
        <button className="btn primary" style={{ marginTop: 18 }} onClick={() => reset()}>
          Reload this view
        </button>
      </div>
    </div>
  );
}
