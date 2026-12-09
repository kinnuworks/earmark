import { connection } from "next/server";
import { Suspense } from "react";
import { isForkNetwork } from "@/lib/server/chain";
import { env } from "@/lib/server/env";
import { AttackApp } from "./AttackApp";

/** Reads the deployment's config at request time, not at build time. */
async function Attack() {
  await connection();
  return <AttackApp chainId={env.chainId()} isFork={isForkNetwork()} />;
}

export default function AttackPage() {
  return (
    <Suspense fallback={<p className="text-sm">Loading…</p>}>
      <Attack />
    </Suspense>
  );
}
