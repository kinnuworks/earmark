import { Suspense } from "react";
import { AskApp } from "./AskApp";
import { ForAgents } from "./ForAgents";

export default function Home() {
  return (
    <>
      <Suspense fallback={<p className="text-sm">Loading…</p>}>
        <AskApp />
      </Suspense>
      <ForAgents />
    </>
  );
}
