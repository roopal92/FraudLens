/* ============================================================
   FraudLens UI — public surface
   Re-exports the split modules so screens keep importing from
   "@/components/ui" (the former 828-line god-module).
   ============================================================ */
export { Verdict, VerdictDot, Status, SourceTag, EvalBadge, SignalRow, Kvs, pressProps } from "./primitives";
export { Spark, Stat, SegBar, ExpCompare, LineChart } from "./charts";
export { GraphMini } from "./graph";
export { Modal, RailCheck, DiffView } from "./panels";
