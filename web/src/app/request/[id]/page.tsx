import { Suspense } from "react";
import { LedgerView } from "./LedgerView";

export default function RequestPage() {
  return (
    <Suspense fallback={<p className="text-sm">Loading…</p>}>
      <LedgerView />
    </Suspense>
  );
}
