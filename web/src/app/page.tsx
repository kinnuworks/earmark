import { connection } from "next/server";
import { Suspense } from "react";
import { PRICE } from "@/lib/server/agent";
import { isForkNetwork } from "@/lib/server/chain";
import { env } from "@/lib/server/env";
import { AskApp } from "./AskApp";
import { ForAgents } from "./ForAgents";

/** Reads the deployment's config at request time, not at build time. */
async function Ask() {
  await connection();
  return <AskApp config={{ chainId: env.chainId(), isFork: isForkNetwork(), price: PRICE.toString() }} />;
}

export default function Home() {
  return (
    <>
      <Suspense fallback={<p className="text-sm">Loading…</p>}>
        <Ask />
      </Suspense>
      <ForAgents />
    </>
  );
}
