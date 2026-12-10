import Link from "next/link";
import type { NetworkInfo, TimelineEvent, UpstreamEvent } from "@/lib/types";
import { AddrLink, Box, Money, TxLink } from "./bits";
import { Markdown } from "./Markdown";

export function Timeline({ events, network }: { events: TimelineEvent[]; network?: NetworkInfo }) {
  return (
    <ol className="em-timeline" data-testid="timeline">
      {events.map((e, i) => (
        <li key={i}>
          <Step e={e} network={network} />
        </li>
      ))}
    </ol>
  );
}

function Step({ e, network }: { e: TimelineEvent; network?: NetworkInfo }) {
  switch (e.type) {
    case "payment":
      return (
        <Box testId="step-payment" attrs={{ "data-request-id": e.requestId }}>
          <div className="font-medium">Customer paid <Money units={e.amount} /></div>
          <div className="text-sm text-zinc-600">
            The payment opened a budget for this request only: up to <Money units={e.maxUpstream} /> may go to the listed
            sellers, until {new Date(e.expiry * 1000).toLocaleTimeString()}.
          </div>
          <div className="mt-1 flex flex-wrap gap-3 text-xs">
            <TxLink hash={e.txHash} network={network} />
            <span className="mono text-zinc-500">request {e.requestId.slice(0, 10)}…</span>
          </div>
        </Box>
      );
    case "purchase": {
      const tone = e.outcome === "charged" ? "plain" : e.outcome === "refused" ? "bad" : "warn";
      return (
        <Box tone={tone} testId={`step-purchase-${e.outcome}`} attrs={{ "data-charge-nonce": e.chargeNonce?.toString(), "data-seller": e.seller }}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium">{e.label}</span>
            <span className="text-sm">
              {e.outcome === "charged" && <>paid <Money units={e.amount} /></>}
              {e.outcome === "refused" && <>refused on chain: <b data-testid="refusal-reason">{e.reason}</b></>}
              {e.outcome === "skipped" && <>not bought</>}
              {e.outcome === "failed" && <>seller failed</>}
            </span>
          </div>
          <div className="mt-1 text-xs text-zinc-600">
            {e.seller} seller <AddrLink addr={e.sellerAddress} network={network} />
            {e.detail && <> · {e.detail}</>}
            {e.remainingBudget !== undefined && <> · budget left <Money units={e.remainingBudget} /></>}
          </div>
          {(e.outcome === "skipped" || e.outcome === "failed") && e.reason && <div className="mt-1 text-xs">{e.reason}</div>}
          <div className="mt-1 flex flex-wrap gap-3">
            <TxLink hash={e.txHash} network={network} />
            {e.responseHash && <span className="mono text-xs text-zinc-500" title={e.responseHash}>receipt over response {e.responseHash.slice(0, 10)}…</span>}
          </div>
        </Box>
      );
    }
    case "upstream":
      return <Upstream e={e} network={network} />;
    case "answer":
      return (
        <Box tone="good" testId="step-answer">
          <div className="font-medium">Answer</div>
          <Markdown text={e.text} className="mt-1 text-sm" />
        </Box>
      );
    case "close":
      return (
        <Box testId="step-close">
          <div className="font-medium">{e.kind === "closed" ? "Request closed" : "Request refunded"}</div>
          <table className="mt-1 text-sm" data-testid="pnl">
            <tbody>
              <tr><td className="pr-4">Revenue (customer paid)</td><td data-testid="pnl-revenue"><Money units={e.revenue} /></td></tr>
              <tr><td className="pr-4">Upstream cost (paid to sellers)</td><td data-testid="pnl-upstream"><Money units={e.upstream} /></td></tr>
              <tr>
                <td className="pr-4">{e.kind === "closed" ? "Margin (to treasury)" : "Returned to customer"}</td>
                <td data-testid="pnl-margin"><Money units={e.margin} /></td>
              </tr>
            </tbody>
          </table>
          {e.kind === "closed" && e.price && e.maxUpstream && (
            <p className="mt-1 text-sm" data-testid="pnl-explained">
              The app set the price at <Money units={e.price} /> and allowed up to <Money units={e.maxUpstream} /> upstream. It spent{" "}
              <Money units={e.upstream} />, so <Money units={e.margin} /> stays with the app.
            </p>
          )}
          <div className="mt-1 text-xs text-zinc-600" data-testid="pnl-balanced" data-balanced={String(e.balanced)}>
            {e.balanced
              ? "Adds up to the unit: revenue = upstream + margin, and the charges sum to the upstream cost."
              : "Does NOT add up. Check the ledger."}
          </div>
          <TxLink hash={e.txHash} network={network} />
        </Box>
      );
    case "error":
      return (
        <Box tone="bad" testId="step-error">
          <div className="font-medium">Error: {e.code}</div>
          <div className="text-sm">{e.message}</div>
        </Box>
      );
    case "status":
      return <div className="text-xs text-zinc-500">{e.message}</div>;
    default:
      return null;
  }
}

/** The research desk's own request, opened by the payment above, and how it ended. */
function Upstream({ e, network }: { e: UpstreamEvent; network?: NetworkInfo }) {
  const deskNet = network ? { ...network, vault: e.vault } : undefined;
  const tone = e.status === "Closed" ? "plain" : "warn";
  return (
    <Box tone={tone} testId="step-upstream" attrs={{ "data-request-id": e.requestId, "data-status": e.status, "data-vault": e.vault }}>
      <div className="font-medium">
        {e.app}: its own request, paid by the charge above ({e.status})
      </div>
      <div className="mt-1 text-sm text-zinc-600">
        The payment of <Money units={e.price} /> opened request <span className="mono text-xs">{e.requestId.slice(0, 10)}…</span> on
        the desk&apos;s vault <AddrLink addr={e.vault} network={deskNet} />. Its customer is the desk&apos;s seller address{" "}
        <AddrLink addr={e.customer} network={deskNet} />, and it may spend at most <Money units={e.maxUpstream} /> on its own sellers.
      </div>
      <ul className="mt-1 space-y-1 text-xs">
        {e.openTx && <li>Opened with the payment: <TxLink hash={e.openTx} network={deskNet} /></li>}
        {e.charges.map((c, i) => (
          <li key={i}>
            {c.label}: {c.outcome === "charged" ? <>paid <Money units={c.amount} /></> : <>{c.outcome}{c.reason ? `: ${c.reason}` : ""}</>} <TxLink hash={c.txHash} network={deskNet} />
          </li>
        ))}
        {e.settle && (
          <li data-testid="upstream-settle">
            {e.settle.kind === "closed" ? (
              <>Closed: revenue <Money units={e.settle.revenue} />, upstream <Money units={e.settle.upstream} />, margin <Money units={e.settle.margin} /> to the desk</>
            ) : (
              <>Refunded <Money units={e.settle.margin} /> to its customer, the desk</>
            )}{" "}
            <TxLink hash={e.settle.txHash} network={deskNet} />
          </li>
        )}
        {e.forward && (
          <li data-testid="upstream-forward">
            The desk passed <Money units={e.forward.amount} /> back to this request&apos;s customer <TxLink hash={e.forward.txHash} network={network} />
          </li>
        )}
        {e.error && <li>Desk error: {e.error}</li>}
      </ul>
      {e.ledgerUrl && (
        <Link href={e.ledgerUrl} className="mt-1 inline-block text-xs underline" data-testid="upstream-ledger-link">
          Open the desk&apos;s ledger for this request
        </Link>
      )}
    </Box>
  );
}
