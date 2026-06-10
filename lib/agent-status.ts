"use client";
/* ============================================================
   FraudLens — agent connection state machine

   "off"        — NEXT_PUBLIC_AGENT_URL unset; pure demo mode.
   "connecting" — backend configured, no successful health poll yet.
   "live"       — health polls succeeding, backend healthy.
   "degraded"   — backend reachable but reports degraded:true
                  (Gemini→deterministic fallback happened recently).
   "lost"       — WAS live, health polls now failing. The synthetic
                  engine may resume, and every surface it feeds is
                  labeled DEMO. Recovers to live when polls succeed.

   No write-once latches: the state always reflects the latest poll
   and recovers when the backend comes back. Driven by reportHealth()
   from the LiveProvider's poll loop; consumed via useConnectionState().
   ============================================================ */
import { useSyncExternalStore } from "react";
import { agentEnabled } from "./agent";
import type { AgentHealth } from "./types";

export type ConnState = "off" | "connecting" | "live" | "degraded" | "lost";

let state: ConnState = agentEnabled() ? "connecting" : "off";
let everConnected = false;
const listeners = new Set<() => void>();

function set(next: ConnState) {
  if (next === state) return;
  state = next;
  listeners.forEach((l) => l());
}

/** Feed one health-poll result into the machine (null = poll failed). */
export function reportHealth(h: AgentHealth | null): void {
  if (!agentEnabled()) {
    set("off");
    return;
  }
  if (h) {
    everConnected = true;
    set(h.degraded ? "degraded" : "live");
  } else {
    set(everConnected ? "lost" : "connecting");
  }
}

export function getConnectionState(): ConnState {
  return state;
}

export function subscribeConnection(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** True when surfaces should treat backend data as authoritative. */
export function isLiveData(s: ConnState): boolean {
  return s === "live" || s === "degraded";
}

/** Server snapshot is deterministic (env is build-time inlined), so SSR-safe. */
function getServerSnapshot(): ConnState {
  return agentEnabled() ? "connecting" : "off";
}

export function useConnectionState(): ConnState {
  return useSyncExternalStore(subscribeConnection, getConnectionState, getServerSnapshot);
}
