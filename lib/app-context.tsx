"use client";
/* ============================================================
   FraudLens — app-level client state
   Split contexts so unrelated consumers don't re-render:
     • AppCtx        modal + selection (memoized value)
     • ToastApiCtx   stable pushToast fn (never changes identity)
     • ToastListCtx  the toast list (read only by ToastHost)
   ============================================================ */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AgentProposal, PolicyCite, Proposal, Trace } from "./types";

export interface Toast {
  id: number;
  msg: string;
  tone: "ok" | "ac" | "px" | "risk" | "warn";
}

export type ModalPayload =
  | {
      kind: "decision";
      action: "approve" | "override" | "escalate" | "evidence" | "fp";
      label: string;
      txn: string;
      /** true when the decision will be persisted via POST /api/decisions */
      live: boolean;
      onConfirm?: () => void;
    }
  | { kind: "approval"; proposal?: Proposal; agentProposal?: AgentProposal; onConfirm?: () => void }
  | { kind: "rollback"; simulated?: boolean; onConfirm?: () => void }
  | { kind: "policy"; cite: PolicyCite; body?: string; traceId?: string }
  | { kind: "export" }
  | { kind: "moreeval" }
  | { kind: "modelcard" }
  | { kind: "trace_raw"; trace?: Trace }
  | { kind: "difffull" };

interface AppCtxShape {
  modal: ModalPayload | null;
  openModal: (m: ModalPayload) => void;
  closeModal: () => void;
  selTxn: string;
  setSelTxn: (id: string) => void;
}

const AppCtx = createContext<AppCtxShape | null>(null);
const ToastApiCtx = createContext<((msg: string, tone?: Toast["tone"]) => void) | null>(null);
const ToastListCtx = createContext<Toast[]>([]);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [modal, setModal] = useState<ModalPayload | null>(null);
  const [selTxn, setSelTxn] = useState("TXN-9F3A21");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const timeouts = useRef<ReturnType<typeof setTimeout>[]>([]);

  const pushToast = useCallback((msg: string, tone: Toast["tone"] = "ok") => {
    const id = (seq.current += 1);
    setToasts((t) => [...t, { id, msg, tone }]);
    timeouts.current.push(setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3400));
  }, []);

  useEffect(() => {
    const pending = timeouts.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  const openModal = useCallback((m: ModalPayload) => setModal(m), []);
  const closeModal = useCallback(() => setModal(null), []);
  const appValue = useMemo<AppCtxShape>(
    () => ({ modal, openModal, closeModal, selTxn, setSelTxn }),
    [modal, openModal, closeModal, selTxn],
  );

  return (
    <AppCtx.Provider value={appValue}>
      <ToastApiCtx.Provider value={pushToast}>
        <ToastListCtx.Provider value={toasts}>{children}</ToastListCtx.Provider>
      </ToastApiCtx.Provider>
    </AppCtx.Provider>
  );
}

function useApp(): AppCtxShape {
  const c = useContext(AppCtx);
  if (!c) throw new Error("useApp must be used within <AppProvider>");
  return c;
}

export function useModal() {
  const { modal, openModal, closeModal } = useApp();
  return { modal, openModal, closeModal };
}

export function useSelection() {
  const { selTxn, setSelTxn } = useApp();
  return { selTxn, setSelTxn };
}

/** Transient action feedback. `pushToast(msg, tone)` from any client component. */
export function useToast() {
  const push = useContext(ToastApiCtx);
  if (!push) throw new Error("useToast must be used within <AppProvider>");
  return push;
}

/** For the toast host only. */
export function useToasts() {
  return { toasts: useContext(ToastListCtx) };
}

/** The prototype's `go(route, txn)` — navigate, optionally pre-selecting a txn. */
export function useGo() {
  const router = useRouter();
  const { setSelTxn } = useApp();
  return (path: string, txn?: string) => {
    if (txn) setSelTxn(txn);
    router.push(path);
  };
}
