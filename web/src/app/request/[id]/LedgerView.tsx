"use client";

import { useParams, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { AddrLink, Box, Money, NetworkNote, TxLink } from "@/components/bits";
import type { Ledger } from "@/lib/types";

export function LedgerView() {
  const { id } = useParams<{ id: string }>();
  const b = useSearchParams().get("b");
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = `/api/request/${id}${b ? `?b=${encodeURIComponent(b)}` : ""}`;
    fetch(url)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
        setLedger(j as Ledger);
      })
      .catch((e: Error) => setError(e.message));
  }, [id, b]);

  const net = ledger?.network;
  const charged = ledger?.entries.filter((e) => e.event === "Charged").reduce((s, e) => s + BigInt(e.amount ?? "0"), 0n);
  return (
    <div className="space-y-4" data-testid="ledger">
      <h1 className="text-2xl font-semibold">Request ledger</h1>
      <p className="mono break-all text-xs">{id}</p>
      {error && <Box tone="bad">{error}</Box>}
      {!ledger && !error && <p className="text-sm">Reading the vault…</p>}
      {ledger && (
        <>
          <NetworkNote network={net} />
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
