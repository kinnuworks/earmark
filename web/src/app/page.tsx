import { Suspense } from "react";
import { AskApp } from "./AskApp";

export default function Home() {
  return (
    <Suspense fallback={<p className="text-sm">Loading…</p>}>
      <AskApp />
    </Suspense>
  );
}
