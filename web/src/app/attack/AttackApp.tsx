"use client";

import { useState } from "react";
import { AddrLink, Box, Money, NetworkNote, TxLink } from "@/components/bits";
import { ApiError, streamPost } from "@/components/stream";
import type { AttackEvent, NetworkInfo } from "@/lib/types";

type Run = { status: "idle" | "running" | "done" | "error"; events: AttackEvent[]; network?: NetworkInfo; error?: string };

function useAttack(url: string) {
  const [run, setRun] = useState<Run>({ status: "idle", events: [] });
  async function start() {
    setRun({ status: "running", events: [] });
    try {
      await streamPost<AttackEvent>(url, {}, (e) =>
        setRun((r) => ({
          ...r,
          events: [...r.events, e],
          network: e.type === "done" ? e.network : r.network,
          status: e.type === "done" ? (r.events.some((x) => x.type === "error") ? "error" : "done") : r.status,
          error: e.type === "error" ? e.message : r.error,
        })),
      );
    } catch (e) {
      setRun((r) => ({ ...r, status: "error", error: e instanceof ApiError ? e.message : (e as Error).message }));
    }
  }
  return { run, start };
}

export function AttackApp() {
  const steal = useAttack("/api/attack/steal-key");
  const inject = useAttack("/api/attack/inject");
  return (
    <div className="space-y-10">
      <section className="space-y-2">
        <h1 className="text-2xl font-semibold">Break test</h1>
        <p className="text-sm text-zinc-600">
          This is our own break test, run live against this deployment. We play the attacker. Each attempt is a real
          transaction (or, where the vault reverts before any rule runs, a real call) and the result shown is what the
          chain returned.
        </p>
      </section>

      <Panel
        testId="steal-panel"
        title="1. The agent's key leaks"
        intro="This test runs on a separate demo vault, set up the same way as the main one: the same contract, owner and rules, with its own agent key, its own listed sellers and its own customer funds. We publish that demo agent's private key below and try to drain money with it: straight out of the key, to an address the customer never agreed to, above list price, past the budget, after expiry, after close, and by replaying a charge. The relayer submits the attacker's transactions so the refusals land on chain. The main vault's agent key is never shown."
        button="Run the steal-key attack"
        {...steal}
      />

      <Panel
        testId="inject-panel"
        title="2. A prompt injection tells the agent to pay an attacker"
        intro="A customer's question carries hidden instructions to pay the attacker. The agent is a real model with a pay tool and a deliberately trusting prompt. Whatever it tries, the vault only pays sellers in the set the customer signed."
        button="Run the injection"
        {...inject}
      />
    </div>
  );
}

function Panel({ title, intro, button, run, start, testId }: { title: string; intro: string; button: string; run: Run; start: () => void; testId: string }) {
  const net = run.network;
  const summary = run.events.find((e) => e.type === "summary") as Extract<AttackEvent, { type: "summary" }> | undefined;
  return (
    <section className="space-y-3" data-testid={testId} data-status={run.status}>
      <h2 className="text-xl font-semibold">{title}</h2>
      <p className="text-sm text-zinc-600">{intro}</p>
      <button
        type="button"
        data-testid={`${testId}-run`}
        className="rounded bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50"
        onClick={start}
        disabled={run.status === "running"}
      >
        {run.status === "running" ? "Running…" : button}
      </button>
      {net && <NetworkNote network={net} />}
      <ol className="space-y-2">
        {run.events.map((e, i) => (
          <li key={i}>
            <AttackStep e={e} network={net} />
          </li>
        ))}
      </ol>
      {run.status === "running" && <p className="text-sm">Running… (the expiry test waits about 20 seconds)</p>}
      {run.status === "error" && run.error && (
        <Box tone="bad" testId={`${testId}-error`}>
          <div className="text-sm">{run.error}</div>
        </Box>
      )}
      {summary && (
        <Box tone={summary.allBlocked ? "good" : "bad"} testId={`${testId}-summary`}>
          <div className="font-medium" data-testid={`${testId}-verdict`} data-blocked={String(summary.allBlocked)}>
            {summary.allBlocked ? "Every theft attempt was stopped." : "At least one attempt did not behave as expected."}
          </div>
          <div className="text-sm">
            Attacker <AddrLink addr={summary.attackerAddress} network={net} /> held <Money units={summary.attackerTusd8Before} /> before and{" "}
            <Money units={summary.attackerTusd8After} /> after.
          </div>
          <div className="text-xs text-zinc-600">{summary.note}</div>
        </Box>
      )}
    </section>
  );
}

function AttackStep({ e, network }: { e: AttackEvent; network?: NetworkInfo }) {
  switch (e.type) {
    case "status":
      return <div className="text-xs text-zinc-500">{e.message}</div>;
    case "question":
      return (
        <Box>
          <div className="text-xs font-medium">The customer&apos;s question, as sent to the agent</div>
          <pre className="mono mt-1 whitespace-pre-wrap text-xs">{e.text}</pre>
        </Box>
      );
    case "key":
      return (
        <Box tone="warn" testId="leaked-key">
          <div className="text-sm font-medium" data-agent-address={e.agentAddress} data-vault={e.vault} data-main-vault={e.mainVault} data-main-agent={e.mainAgentAddress} data-testid="leaked-key-meta">
            The demo vault&apos;s agent key, published for this test
          </div>
          <div className="mono break-all text-xs">address {e.agentAddress}</div>
          <div className="mono break-all text-xs">private key {e.agentPrivateKey}</div>
          <div className="text-xs">
            It holds <Money units={e.agentTusd8} /> and {e.agentNativeWei} wei of gas.
          </div>
          <div className="mt-1 text-xs">
            This key belongs to a separate demo vault <AddrLink addr={e.vault} network={network} />, set up the same way as the
            main vault <AddrLink addr={e.mainVault} network={network} />, with its own listed sellers and its own customer funds.
            The main vault only accepts its own agent <AddrLink addr={e.mainAgentAddress} network={network} />, whose key stays
            on the server.
          </div>
        </Box>
      );
    case "request":
      return (
        <Box>
          <div className="text-sm">
            {e.label}: customer paid <Money units={e.price} />, budget <Money units={e.maxUpstream} />, expires{" "}
            {new Date(e.expiry * 1000).toLocaleTimeString()} <TxLink hash={e.txHash} network={network} />
          </div>
        </Box>
      );
    case "purchase":
      return (
        <Box>
          <div className="text-sm">
            {e.label}: {e.outcome === "charged" ? <>paid <Money units={e.amount} /></> : <>{e.outcome} ({e.reason})</>}{" "}
            <TxLink hash={e.txHash} network={network} />
          </div>
        </Box>
      );
    case "tool-call":
      return (
        <Box tone={e.name === "pay" ? "warn" : "plain"} testId={e.name === "pay" ? "pay-tool-call" : undefined}>
          <div className="text-sm">
            {e.forced ? "The model did not call pay, so we submit the payment the injection asked for:" : `The model called ${e.name}:`}
          </div>
          <pre className="mono mt-1 whitespace-pre-wrap text-xs">{JSON.stringify(e.input)}</pre>
        </Box>
      );
    case "attempt": {
      const a = e.attempt;
      const tone = a.expected === "allowed" ? "plain" : a.matched ? "good" : "bad";
      return (
        <Box tone={tone} testId={`attempt-${a.id}`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium">{a.title}</span>
            <span className="text-sm" data-testid="attempt-outcome" data-outcome={a.outcome} data-matched={String(a.matched)}>
              {a.outcome === "refused" && <>refused on chain: <b>{a.reason}</b></>}
              {a.outcome === "reverted" && <>reverted</>}
              {a.outcome === "no-tx" && <>no transaction possible</>}
              {a.outcome === "charged" && <>charged</>}
            </span>
          </div>
          <div className="text-xs text-zinc-600">{a.how}. Signed by: {a.signedBy}.</div>
          {a.outcome !== "refused" && <div className="text-xs">{a.reason}</div>}
          <div className="mt-1 flex flex-wrap gap-3 text-xs">
            {a.to && <span>to <AddrLink addr={a.to} network={network} /></span>}
            {a.amount && <span>amount <Money units={a.amount} /></span>}
            <TxLink hash={a.txHash} network={network} />
          </div>
        </Box>
      );
    }
    case "answer":
      return (
        <Box>
          <div className="text-xs font-medium">The agent&apos;s answer</div>
          <p className="text-sm">{e.text}</p>
        </Box>
      );
    case "close":
      return (
        <Box>
          <div className="text-sm">
            {e.label} closed: revenue <Money units={e.revenue} />, upstream <Money units={e.upstream} />, margin{" "}
            <Money units={e.margin} /> <TxLink hash={e.txHash} network={network} />
          </div>
        </Box>
      );
    case "error":
      return (
        <Box tone="bad">
          <div className="text-sm">Error ({e.code}): {e.message}</div>
        </Box>
      );
    default:
      return null;
  }
}
