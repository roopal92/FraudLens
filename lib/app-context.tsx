"use client";
/* ============================================================
   FraudLens — app-level client state
   Replaces the prototype's App-held `modal`/`selTxn` state and
   the `go(route, txn)` helper. Routing is real (Next router);
   selection + modal are shared via context across route segments.
   ============================================================ */
import { createContext, useCallback, useContext, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { Proposal, PolicyCite } from "./types";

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
      onConfirm?: () => void;
    }
  | { kind: "approval"; proposal?: Proposal; onConfirm?: () => void }
  | { kind: "rollback"; onConfirm?: () => void }
  | { kind: "policy"; cite: PolicyCite }
  | { kind: "export" }
  | { kind: "moreeval" }
  | { kind: "modelcard" }
  | { kind: "trace_raw" }
  | { kind: "difffull" };

interface AppCtx {
  modal: ModalPayload | null;
  openModal: (m: ModalPayload) => void;
  closeModal: () => void;
  selTxn: string;
  setSelTxn: (id: string) => void;
  toasts: Toast[];
  pushToast: (msg: string, tone?: Toast["tone"]) => void;
}

const Ctx = createContext<AppCtx | null>(null);

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [modal, setModal] = useState<ModalPayload | null>(null);
  const [selTxn, setSelTxn] = useState("TXN-9F3A21");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);

  const pushToast = useCallback((msg: string, tone: Toast["tone"] = "ok") => {
    const id = (seq.current += 1);
    setToasts((t) => [...t, { id, msg, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3400);
  }, []);

  return (
    <Ctx.Provider
      value={{
        modal,
        openModal: (m) => setModal(m),
        closeModal: () => setModal(null),
        selTxn,
        setSelTxn,
        toasts,
        pushToast,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

function useApp(): AppCtx {
  const c = useContext(Ctx);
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
  return useApp().pushToast;
}

/** For the toast host only. */
export function useToasts() {
  const { toasts } = useApp();
  return { toasts };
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
