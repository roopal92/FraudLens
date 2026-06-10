/* ============================================================
   FraudLens — route loading state
   Minimal on-theme shell shimmer while a segment streams in.
   ============================================================ */
export default function Loading() {
  return (
    <div style={{ padding: 22, display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="shimmer" style={{ height: 28, width: 260 }} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: 12 }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="shimmer" style={{ height: 96 }} />
        ))}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 16 }}>
        <div className="shimmer" style={{ height: 280 }} />
        <div className="shimmer" style={{ height: 280 }} />
      </div>
    </div>
  );
}
