"use client";
/* ============================================================
   FraudLens — root error boundary (replaces the whole document)
   Must render its own <html>/<body>; globals.css is not
   guaranteed here, so the theme is inlined.
   ============================================================ */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          background: "#0a0d12",
          color: "#e8edf5",
          fontFamily: "ui-sans-serif, system-ui, sans-serif",
        }}
      >
        <div
          style={{
            maxWidth: 480,
            padding: 28,
            textAlign: "center",
            background: "#10141b",
            border: "1px solid rgba(239,83,80,0.34)",
            borderRadius: 12,
          }}
        >
          <h2 style={{ fontSize: 16, margin: 0 }}>FraudLens hit a fatal error</h2>
          <p style={{ fontSize: 12.5, color: "#8b94a7", marginTop: 10, lineHeight: 1.6 }}>
            The cockpit shell failed to render
            {error?.digest ? <> · ref <span style={{ fontFamily: "ui-monospace, monospace" }}>{error.digest}</span></> : null}.
          </p>
          <button
            onClick={() => reset()}
            style={{
              marginTop: 18,
              padding: "8px 16px",
              background: "#4f8cf5",
              color: "#06101f",
              border: "none",
              borderRadius: 8,
              fontWeight: 600,
              cursor: "pointer",
              fontSize: 13,
            }}
          >
            Restart cockpit
          </button>
        </div>
      </body>
    </html>
  );
}
