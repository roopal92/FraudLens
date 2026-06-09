"use client";
/* ============================================================
   FraudLens — application shell
   Mounts the live-data + app-state providers once, then frames
   every route with the nav rail, status strip, and modal host.
   ============================================================ */
import { LiveProvider } from "@/lib/live";
import { AppProvider } from "@/lib/app-context";
import { NavRail } from "./NavRail";
import { TopStrip } from "./TopStrip";
import { ModalHost } from "./ModalHost";
import { ToastHost } from "./ToastHost";

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <LiveProvider>
      <AppProvider>
        <div style={{ display: "flex", height: "100%", overflow: "hidden" }}>
          <NavRail />
          <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
            <TopStrip />
            <div style={{ flex: 1, overflow: "hidden", position: "relative" }}>{children}</div>
          </div>
          <ModalHost />
          <ToastHost />
        </div>
      </AppProvider>
    </LiveProvider>
  );
}
