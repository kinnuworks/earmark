import type { NetworkInfo, TimelineEvent } from "@/lib/types";
import { AddrLink, Box, Money, TxLink } from "./bits";

export function Timeline({ events, network }: { events: TimelineEvent[]; network?: NetworkInfo }) {
  return (
    <ol className="space-y-2" data-testid="timeline">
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
        <Box testId="step-payment">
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
        <Box tone={tone} testId={`step-purchase-${e.outcome}`}>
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
    case "answer":
      return (
        <Box tone="good" testId="step-answer">
          <div className="font-medium">Answer</div>
          <p className="mt-1 whitespace-pre-wrap text-sm">{e.text}</p>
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
