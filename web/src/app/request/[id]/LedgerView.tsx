"use client";

import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { AddrLink, Box, Money, NetworkNote, TxLink } from "@/components/bits";
import { LEDGER_STATES, sampleLedgers, type LedgerState } from "@/lib/fixtures";
import type { Ledger, LinkedRequest } from "@/lib/types";

export function LedgerView() {
  const { id } = useParams<{ id: string }>();
  const params = useSearchParams();
  const b = params.get("b");
  const preview = params.get("state") as LedgerState | null;
  const isPreview = preview !== null && LEDGER_STATES.includes(preview);
  const [fetched, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isPreview) return;
    const url = `/api/request/${id}${b ? `?b=${encodeURIComponent(b)}` : ""}`;
    fetch(url)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
        setLedger(j as Ledger);
      })
      .catch((e: Error) => setError(e.message));
  }, [id, b, isPreview]);

  const ledger = isPreview ? sampleLedgers[preview!] : fetched;
  const state = isPreview ? preview! : ledger ? ledger.onchain.status.toLowerCase() : error ? "error" : "loading";
  const net = ledger ? { ...ledger.network, vault: ledger.vault } : undefined;
  const charged = ledger?.entries.filter((e) => e.event === "Charged").reduce((s, e) => s + BigInt(e.amount ?? "0"), 0n);
  const refund = ledger?.entries.find((e) => e.event === "Refunded");
  const settled = ledger && (ledger.onchain.status === "Closed" || ledger.onchain.status === "Refunded");
  const exportUrl = (format: string) => `/api/request/${ledger?.requestId}/export?format=${format}${b ? `&b=${encodeURIComponent(b)}` : ""}`;

  return (
    <div className="space-y-4" data-testid="ledger" data-state={state}>
      {isPreview && (
        <Box tone="warn">
          <span className="text-sm">
            Preview of a <b>{preview}</b> ledger with sample data (from <code>?state={preview}</code>). Nothing here happened on chain.
          </span>
        </Box>
      )}
      <h1 className="text-2xl font-semibold">Request ledger</h1>
      {ledger && <p className="text-sm" data-testid="ledger-app">{ledger.app}</p>}
      <p className="mono break-all text-xs">{ledger?.requestId ?? id}</p>
      {error && !isPreview && <Box tone="bad">{error}</Box>}
      {!ledger && !error && <p className="text-sm">Reading the vault…</p>}
      {ledger && (
        <>
          <NetworkNote network={net} />
          {ledger.parent && <Parent p={ledger.parent} />}
          <Box>
            <table className="text-sm">
              <tbody>
                <tr><td className="pr-4">Status on chain</td><td data-testid="ledger-status">{ledger.onchain.status}</td></tr>
                <tr><td className="pr-4">Customer</td><td><AddrLink addr={ledger.onchain.customer} network={net} /></td></tr>
                <tr><td className="pr-4">Paid</td><td><Money units={ledger.onchain.price} /></td></tr>
                <tr><td className="pr-4">Seller budget</td><td><Money units={ledger.onchain.maxUpstream} /></td></tr>
                <tr><td className="pr-4">Spent on sellers</td><td><Money units={ledger.onchain.spent} /></td></tr>
                <tr><td className="pr-4">Sum of Charged events</td><td><Money units={charged ?? 0n} /></td></tr>
                <tr><td className="pr-4">Expiry</td><td>{new Date(ledger.onchain.expiry * 1000).toLocaleString()}</td></tr>
              </tbody>
            </table>
          </Box>
          {refund && (
            <Box tone="warn" testId="ledger-refund">
              Refunded <Money units={refund.amount!} /> to the customer <AddrLink addr={ledger.onchain.customer} network={net} />. No answer was
              delivered; the sellers were paid only for calls they completed (<Money units={refund.upstream!} />). <TxLink hash={refund.txHash} network={net} />
            </Box>
          )}
          {ledger.children.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-lg font-semibold">Requests this request paid for</h2>
              {ledger.children.map((c) => <Child key={c.requestId} c={c} network={net} />)}
            </section>
          )}
          {settled && (
            <div className="flex gap-4 text-sm">
              {isPreview ? (
                <span className="text-zinc-500">Downloads are off in the preview.</span>
              ) : (
                <>
                  <a href={exportUrl("csv")} download className="underline" data-testid="download-csv">Download CSV</a>
                  <a href={exportUrl("focus")} download className="underline" data-testid="download-focus">FinOps FOCUS row (JSON)</a>
                </>
              )}
              <span className="text-xs text-zinc-500">Built only from the vault&apos;s events below.</span>
            </div>
          )}
          <h2 className="text-lg font-semibold">Vault events for this request</h2>
          <table className="w-full text-left text-sm" data-testid="ledger-entries">
            <thead>
              <tr className="border-b border-zinc-200">
                <th className="py-1">Event</th>
                <th>Detail</th>
                <th>Block</th>
                <th>Tx</th>
              </tr>
            </thead>
            <tbody>
              {ledger.entries.map((e, i) => (
                <tr key={i} className="border-b border-zinc-100 align-top">
                  <td className="py-1">{e.event}</td>
                  <td>
                    {e.event === "RequestOpened" && <>paid <Money units={e.amount!} /></>}
                    {e.event === "Charged" && <><Money units={e.amount!} /> to <AddrLink addr={e.seller!} network={net} /> (nonce {e.chargeNonce})</>}
                    {e.event === "Refused" && <>{e.reason}: <Money units={e.amount!} /> to <AddrLink addr={e.seller!} network={net} /> (nonce {e.chargeNonce})</>}
                    {e.event === "Closed" && <>revenue <Money units={e.revenue!} />, upstream <Money units={e.upstream!} />, margin <Money units={e.margin!} /></>}
                    {e.event === "Refunded" && <>returned <Money units={e.amount!} /> to the customer, upstream <Money units={e.upstream!} /></>}
                  </td>
                  <td className="mono text-xs">{e.block}</td>
                  <td><TxLink hash={e.txHash} network={net} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-xs text-zinc-500">
            Read from the vault&apos;s logs, blocks {ledger.scannedFrom} to {ledger.scannedTo} (the RPC returns at most 1,000 blocks per query).
          </p>
        </>
      )}
    </div>
  );
}

// a full page load per ledger, so one request's ledger never shows another's state
function ledgerHref(r: LinkedRequest) {
  return `/request/${r.requestId}?b=${r.block}`;
}

/** This request was opened by another app's payment: link back to it. */
function Parent({ p }: { p: LinkedRequest }) {
  return (
    <Box testId="ledger-parent" attrs={{ "data-request-id": p.requestId }}>
      <div className="text-sm">
        Paid for by request <a href={ledgerHref(p)} className="mono text-xs underline">{p.requestId.slice(0, 10)}…</a> on {p.app}:
        its vault paid <Money units={p.chargeAmount} /> to this desk&apos;s seller address, which is this request&apos;s customer.{" "}
        <span className="mono text-xs">charge tx {p.chargeTx.slice(0, 10)}…</span>
      </div>
      {p.forward && (
        <div className="mt-1 text-xs">
          This request was refunded, and the desk passed <Money units={p.forward.amount} /> back to that request&apos;s customer
          (tx <span className="mono">{p.forward.txHash.slice(0, 10)}…</span>).
        </div>
      )}
    </Box>
  );
}

/** A request on another app's vault that one of this request's charges opened. */
function Child({ c, network }: { c: LinkedRequest; network?: Ledger["network"] }) {
  return (
    <Box testId="ledger-child" attrs={{ "data-request-id": c.requestId, "data-status": c.status }}>
      <div className="text-sm">
        <a href={ledgerHref(c)} className="mono text-xs underline">{c.requestId.slice(0, 10)}…</a> on {c.app} ({c.status}): opened by the
        charge of <Money units={c.chargeAmount} /> <TxLink hash={c.chargeTx} network={network} />. Its budget was{" "}
        {c.maxUpstream && <Money units={c.maxUpstream} />}; it spent {c.spent && <Money units={c.spent} />}.
      </div>
      {c.forward && (
        <div className="mt-1 text-xs">
          It was refunded, and the desk passed <Money units={c.forward.amount} /> back to this request&apos;s customer.{" "}
          <TxLink hash={c.forward.txHash} network={network} />
        </div>
      )}
    </Box>
  );
}
