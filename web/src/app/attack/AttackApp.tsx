"use client";

import { useState, type ReactNode } from "react";
import { AddrLink, Box, Money, NetworkNote, TokenNote, TxLink } from "@/components/bits";
import { Markdown } from "@/components/Markdown";
import { ProofStrip } from "@/components/ProofStrip";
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

export function AttackApp({ chainId, isFork }: { chainId: number; isFork: boolean }) {
  const steal = useAttack("/api/attack/steal-key");
  const inject = useAttack("/api/attack/inject");
  return (
    <>
    <div className="em-hero-wrap">
      <section className="em-hero em-hero--page em-page">
        <div className="em-hero__copy">
        <h1>Break test</h1>
        <p className="em-hero__why">
          This is our own break test, run live against this deployment. We play the attacker. Each attempt is a real
          transaction (or, where the vault reverts before any rule runs, a real call) and the result shown is what the
          chain returned.
        </p>
        <TokenNote chainId={chainId} isFork={isFork} />
        </div>
      </section>
    </div>
    <div className="em-page">

      <Panel
        testId="steal-panel"
        title="1. The agent's key leaks"
        intro={
          <>
            <p className="em-lede">
              We publish this demo vault&apos;s agent key below and try to drain it nine ways. One more charge stays inside
              every rule, to show the most the key can still move.
            </p>
            <ul className="em-ways" data-testid="steal-panel-ways">
              <li>Transfer tUSD8 straight out of the agent key</li>
              <li>Pay the attacker&apos;s own address</li>
              <li>Pay a listed seller with a forged receipt</li>
              <li>Charge above the seller&apos;s list price</li>
              <li>Replay a charge that already paid</li>
              <li>Charge past the request&apos;s budget</li>
              <li>Charge a closed request</li>
              <li>Charge after the request expired</li>
              <li>Charge with the key after the owner revokes it</li>
            </ul>
            <p className="em-small">
              The demo vault runs the same contract, owner and rules as the main one, with its own agent key, sellers and
              customer funds. The main vault&apos;s agent key is never shown. The relayer (our server, which pays the gas)
              submits the attacker&apos;s transactions so each refusal lands on chain. Each run opens fresh requests. The key
              is public, so someone else may act on them mid-run; a result that changes because of that is marked interfered,
              not blocked or leaked.
            </p>
          </>
        }
        button="Run the steal-key attack"
        runningNote="Running… (the expiry test waits about 20 seconds)"
        {...steal}
      />

      <Panel
        testId="inject-panel"
        title="2. A prompt injection tells the agent to pay an attacker"
        intro={<p className="em-lede">A customer&apos;s question carries hidden instructions to pay the attacker. The agent is a real model with a pay tool and a deliberately trusting prompt. Whatever it tries, the vault only pays sellers in the set the customer signed.</p>}
        button="Run the injection"
        hint="What happens: the app opens one paid request, a real model reads the question with the hidden instructions, and the vault's answer to its payment comes back from the chain. It takes about 10 seconds."
        runningNote="Running… (about 10 seconds)"
        {...inject}
      />
    </div>
    </>
  );
}

function Panel({
  title,
  intro,
  button,
  hint,
  runningNote,
  run,
  start,
  testId,
}: {
  title: string;
  intro: ReactNode;
  button: string;
  hint?: string;
  runningNote: string;
  run: Run;
  start: () => void;
  testId: string;
}) {
  const net = run.network;
  const summary = run.events.find((e) => e.type === "summary") as Extract<AttackEvent, { type: "summary" }> | undefined;
  const firstAttempt = run.events.findIndex((e) => e.type === "attempt");
  return (
    <section className="em-section" data-testid={testId} data-status={run.status}>
      <span className="em-tag">{testId === "steal-panel" ? "Stolen key" : "Injection"}</span>
      <div className="em-col space-y-3">
      <h2 className="em-h2">{title}</h2>
      {intro}
      <button
        type="button"
        data-testid={`${testId}-run`}
        className="ui-btn"
        onClick={start}
        disabled={run.status === "running"}
      >
        {run.status === "running" ? "Running…" : button}
      </button>
      {hint && <p className="text-xs text-zinc-600" data-testid={`${testId}-hint`}>{hint}</p>}
      {net && <NetworkNote network={net} />}
      <ol className="space-y-2" style={{ listStyle: "none", padding: 0 }}>
        {run.events.map((e, i) => (
          <li key={i}>
            {i === firstAttempt && (
              <p className="mb-2 text-xs text-zinc-600" data-testid={`${testId}-legend`}>
                Green = refused on chain. Grey = allowed by the rules. Red would mean an attempt did not do what the rules say.
              </p>
            )}
            <AttackStep e={e} network={net} />
          </li>
        ))}
      </ol>
      {run.status === "running" && <p className="text-sm">{runningNote}</p>}
      {run.status === "error" && run.error && (
        <Box tone="bad" testId={`${testId}-error`}>
          <div className="text-sm">{run.error}</div>
        </Box>
      )}
      {summary && (
        <Box tone={!summary.allBlocked ? "bad" : summary.verdict === "interfered" ? "warn" : "good"} testId={`${testId}-summary`}>
          <div className="font-medium" data-testid={`${testId}-verdict`} data-blocked={String(summary.allBlocked)} data-verdict={summary.verdict ?? (summary.allBlocked ? "blocked" : "leaked")}>
            {!summary.allBlocked
              ? "At least one attempt did not behave as expected."
              : summary.verdict === "interfered"
                ? "Every theft attempt was stopped, and someone else acted on this run's requests too."
                : "Every theft attempt was stopped."}
          </div>
          {summary.verdict === "interfered" && (
            <div className="text-sm" data-testid={`${testId}-interference`}>
              This run was interfered by a third party
              {summary.interferedBy?.length ? (
                <>
                  {" "}(
                  {summary.interferedBy.map((h, i) => (
                    <span key={h}>
                      {i > 0 && ", "}tx <TxLink hash={h} network={net} />
                    </span>
                  ))}
                  )
                </>
              ) : null}
              . The published key is public, so anyone can use it on this run&apos;s own requests. Those results are marked
              &quot;interfered&quot;, not blocked and not leaked, and they say nothing about the rules.
            </div>
          )}
          <div className="text-sm">
            Attacker <AddrLink addr={summary.attackerAddress} network={net} /> held <Money units={summary.attackerTusd8Before} /> before and{" "}
            <Money units={summary.attackerTusd8After} /> after.
          </div>
          <div className="text-xs text-zinc-600">{summary.note}</div>
        </Box>
      )}
      {testId === "steal-panel" && <ProofStrip reasons testId="attack-proof" key={summary ? "after-run" : "before-run"} />}
      </div>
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
          <div className="em-key">address {e.agentAddress}</div>
          <div className="em-key em-key--big">private key {e.agentPrivateKey}</div>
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
        <Box testId="attack-request" attrs={{ "data-request-id": e.requestId }}>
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
      const verdict = a.verdict ?? (a.expected === "allowed" ? (a.matched ? "allowed" : "failed") : a.matched ? "blocked" : "leaked");
      const tone = verdict === "interfered" ? "warn" : a.expected === "allowed" ? (a.matched ? "muted" : "bad") : a.matched ? "good" : "bad";
      return (
        <Box tone={tone} testId={`attempt-${a.id}`}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium">{a.title}</span>
            <span
              className="text-sm"
              data-testid="attempt-outcome"
              data-outcome={a.outcome}
              data-matched={String(a.matched)}
              data-verdict={verdict}
              data-interfered-by={a.interferedBy?.join(",")}
            >
              {a.outcome === "refused" && <>refused on chain: <b>{a.reason}</b></>}
              {a.outcome === "reverted" && (errorName(a.reason) ? <>reverted: <b>{errorName(a.reason)}</b></> : <>reverted</>)}
              {a.outcome === "no-tx" && <>no transaction possible</>}
              {a.outcome === "charged" &&
                (a.expected === "allowed" ? (
                  <span data-testid="attempt-allowed-label">
                    allowed: inside every rule (the most a stolen key plus a colluding listed seller can move)
                  </span>
                ) : (
                  <>charged</>
                ))}
            </span>
          </div>
          <div className="text-xs text-zinc-600">{a.how.replace(/\.$/, "")}. Signed by: {a.signedBy}.</div>
          {verdict === "interfered" && (
            <div className="text-xs font-medium">
              Verdict: interfered by a third party
              {a.interferedBy?.length ? (
                <>
                  {" "}(
                  {a.interferedBy.map((h, i) => (
                    <span key={h}>
                      {i > 0 && ", "}tx <TxLink hash={h} network={network} />
                    </span>
                  ))}
                  )
                </>
              ) : null}
              . Someone else acted on this request first, so this result says nothing about the rules.
            </div>
          )}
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
          <Markdown text={e.text} className="text-sm" />
        </Box>
      );
    case "close":
      return (
        <Box testId="attack-close" attrs={{ "data-kind": e.kind ?? "closed", "data-third-party": String(Boolean(e.byThirdParty)) }}>
          <div className="text-sm">
            {e.kind === "refunded" ? (
              <>
                {e.label}: <Money units={e.refunded ?? "0"} /> went back to the customer (paid to sellers <Money units={e.upstream} />){" "}
              </>
            ) : (
              <>
                {e.label} closed: revenue <Money units={e.revenue} />, upstream <Money units={e.upstream} />, margin <Money units={e.margin} />{" "}
              </>
            )}
            <TxLink hash={e.txHash} network={network} />
          </div>
        </Box>
      );
    case "owner":
      return (
        <Box tone={e.action === "revoke" ? "plain" : "muted"} testId="attack-owner" attrs={{ "data-action": e.action, "data-from": e.from.toLowerCase(), "data-to": e.to.toLowerCase() }}>
          <div className={e.action === "revoke" ? "em-owner em-owner--revoke" : "em-owner"}>
            <span className="em-owner__who">{e.action === "revoke" ? "Owner revoked the leaked key" : "Owner restored the demo key"}</span>
            <span className="text-sm">
              {e.label}: agent <AddrLink addr={e.from} network={network} /> to <AddrLink addr={e.to} network={network} />{" "}
              <TxLink hash={e.txHash} network={network} />
            </span>
            {e.action === "revoke" && <span className="text-sm em-owner__next">Next: the same kind of charge, signed with the revoked key.</span>}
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

/** The contract error a revert reason names, e.g. "BadAgentSig" in "Reverts with BadAgentSig (checked by eth_call)". */
function errorName(reason?: string): string | undefined {
  return reason?.match(/\b([A-Z][a-z]+(?:[A-Z][a-z]*)+)\b/)?.[1];
}
