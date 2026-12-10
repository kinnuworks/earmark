"use client";

import { useEffect, useState } from "react";
import { formatTusd8, type NetworkInfo } from "@/lib/types";

/** "0.000000 tUSD8" becomes "0", "0.016497 tUSD8" stays "0.016497": the same amount, without trailing zeros. */
function plainTusd8(units: string): string {
  const n = formatTusd8(units).replace(/\s*tUSD8$/, "");
  return n.includes(".") ? n.replace(/0+$/, "").replace(/\.$/, "") : n;
}

interface StatsReply {
  stats: {
    source: "explorer" | "rpc";
    totals: { requests: number; charges: number; refusals: number; closed: number; refunded: number };
    refusalsByReason: Record<string, number>;
    attacker: string;
    paidToAttackerUnits: string;
    readAt: string;
  };
  network: NetworkInfo;
}

type State = { kind: "loading" } | { kind: "error" } | { kind: "shown"; data: StatsReply };

/** Totals since deploy, read live from /api/stats. Shows nothing it didn't read. */
export function ProofStrip({ reasons = false, testId = "proof-strip" }: { reasons?: boolean; testId?: string }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  useEffect(() => {
    let live = true;
    fetch("/api/stats", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const data = (await r.json()) as StatsReply;
        if (!data?.stats?.totals) throw new Error("no totals");
        if (live) setState({ kind: "shown", data });
      })
      .catch(() => live && setState({ kind: "error" }));
    return () => {
      live = false;
    };
  }, []);

  if (state.kind === "loading")
    return (
      <section className="em-proof" data-testid={testId} data-state="loading">
        <p className="em-proof__note">Reading Aevum…</p>
      </section>
    );
  if (state.kind === "error")
    return (
      <section className="em-proof" data-testid={testId} data-state="error">
        <p className="em-proof__note">Couldn&apos;t read the explorer just now.</p>
      </section>
    );

  const { stats, network } = state.data;
  const t = stats.totals;
  const where = network.isFork ? "On this local fork of Aevum testnet so far" : "On Aevum testnet so far";
  const reasonList = Object.entries(stats.refusalsByReason).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  return (
    <section className="em-proof" data-testid={testId} data-state="shown" data-source={stats.source}>
      <p className="em-proof__where">{where}</p>
      <dl className="em-proof__row">
        <div data-testid="proof-requests"><dt>paid requests</dt><dd>{t.requests}</dd></div>
        <div data-testid="proof-charges"><dt>charges paid</dt><dd>{t.charges}</dd></div>
        <div data-testid="proof-refusals"><dt>refused on chain</dt><dd>{t.refusals}</dd></div>
        <div data-testid="proof-attacker"><dt>to the attacker</dt><dd>{plainTusd8(stats.paidToAttackerUnits)} <small>tUSD8</small></dd></div>
      </dl>
      {reasons && reasonList.length > 0 && (
        <ul className="em-chips em-proof__reasons" data-testid="proof-reasons" aria-label="Refusals by reason">
          {reasonList.map(([r, n]) => (
            <li key={r} className="em-chip" data-reason={r}>
              {r} <b>{n}</b>
            </li>
          ))}
        </ul>
      )}
      <p className="em-proof__note">
        Read {new Date(stats.readAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} from{" "}
        {stats.source === "explorer" ? "the explorer" : "the chain"}.{" "}
        {!network.isFork && (
          <a href={`${network.explorer}/address/${network.vault}`} target="_blank" rel="noreferrer" data-testid="proof-explorer">
            Check on the explorer
          </a>
        )}
      </p>
    </section>
  );
}
