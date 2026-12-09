import "server-only";
import type { Ledger } from "../types";
import { clients } from "./chain";
import { AppError } from "./errors";

// Per-request P&L, built only from the ledger, which is read from chain events. Nothing here
// comes from server memory. Amounts are tUSD8 base units (6 decimals).
//
// FOCUS: FinOps Open Cost and Usage Specification v1.5 (https://focus.finops.org), Cost and Usage
// dataset, a subset of its columns. BillingCurrency must be a national currency, so it is "USD":
// this app prices 1 tUSD8 as 1 US dollar. The settlement token itself is in x_SettlementCurrency.

export const FOCUS_VERSION = "1.5";

function dec(units: bigint): string {
  const neg = units < 0n;
  const a = neg ? -units : units;
  return `${neg ? "-" : ""}${a / 1_000_000n}.${(a % 1_000_000n).toString().padStart(6, "0")}`;
}

function iso(unixSeconds?: number): string | null {
  return unixSeconds === undefined ? null : new Date(unixSeconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sellerNames(): Map<string, { name: string; service: string; category: string }> {
  const main = clients().main;
  const m = new Map<string, { name: string; service: string; category: string }>();
  m.set(main.modelSeller.address.toLowerCase(), { name: "Model seller", service: "claude-haiku-4-5 model call", category: "AI and Machine Learning" });
  if (main.dataSeller) m.set(main.dataSeller.address.toLowerCase(), { name: "Data seller", service: "Public data lookup (Wikipedia, Frankfurter FX)", category: "Other" });
  if (main.researchSeller) m.set(main.researchSeller.address.toLowerCase(), { name: "Earmark research desk", service: "Researched answer (another Earmark app)", category: "AI and Machine Learning" });
  return m;
}

/** Revenue, every charge, and the margin (or the refund) of one settled request. */
export function pnl(l: Ledger) {
  if (l.onchain.status !== "Closed" && l.onchain.status !== "Refunded") {
    throw new AppError("bad-input", `This request is ${l.onchain.status}; its P&L is final once it is closed or refunded`, 409);
  }
  const opened = l.entries.find((e) => e.event === "RequestOpened");
  const settled = l.entries.find((e) => e.event === "Closed" || e.event === "Refunded");
  if (!opened || !settled) throw new AppError("chain", "The ledger is missing the request's RequestOpened or settlement event in the scanned blocks");
  const charges = l.entries.filter((e) => e.event === "Charged");
  const revenue = BigInt(opened.amount!);
  const upstream = charges.reduce((s, e) => s + BigInt(e.amount!), 0n);
  const kept = settled.event === "Closed" ? BigInt(settled.margin!) : 0n; // margin to the app's treasury
  const refunded = settled.event === "Refunded" ? BigInt(settled.amount!) : 0n; // back to the customer
  const settledUpstream = BigInt(settled.upstream!);
  if (upstream !== settledUpstream || revenue !== upstream + kept + refunded) {
    throw new AppError("chain", `The chain events don't add up: revenue ${revenue}, charges ${upstream}, settlement upstream ${settledUpstream}, margin ${kept}, refund ${refunded}`);
  }
  return { opened, settled, charges, revenue, upstream, margin: kept, refunded };
}

const CSV_COLUMNS = ["RowType", "Event", "BlockNumber", "BlockTime", "TxHash", "Counterparty", "CounterpartyName", "ChargeNonce", "AmountUnits", "AmountTusd8", "RequestId", "Vault", "App"];

function csvCell(v: string | number | null | undefined): string {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** One row for revenue, one per charge, and one for the margin (or the refund). */
export function pnlCsv(l: Ledger): string {
  const p = pnl(l);
  const names = sellerNames();
  const row = (type: string, e: { event: string; block: number; time?: number; txHash: string }, who: string, whoName: string, nonce: string, units: bigint) =>
    [type, e.event, e.block, iso(e.time), e.txHash, who, whoName, nonce, units.toString(), dec(units), l.requestId, l.vault, l.app];
  const rows: (string | number | null)[][] = [row("revenue", p.opened, l.onchain.customer, "customer", "", p.revenue)];
  for (const c of p.charges) rows.push(row("charge", c, c.seller!, names.get(c.seller!.toLowerCase())?.name ?? "seller", c.chargeNonce ?? "", BigInt(c.amount!)));
  if (p.settled.event === "Closed") rows.push(row("margin", p.settled, "treasury", `${l.app} treasury`, "", p.margin));
  else rows.push(row("refund", p.settled, l.onchain.customer, "customer", "", p.refunded));
  return [CSV_COLUMNS, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

/** FOCUS v1.5 Cost and Usage rows: one per charge, plus the request's revenue and margin. */
export function pnlFocus(l: Ledger) {
  const p = pnl(l);
  const names = sellerNames();
  const start = iso(l.openedAt);
  const end = iso(l.settledAt);
  const rows = p.charges.map((c) => {
    const s = names.get(c.seller!.toLowerCase()) ?? { name: "Seller", service: "Seller response", category: "Other" };
    const cost = dec(BigInt(c.amount!));
    return {
      BilledCost: cost,
      EffectiveCost: cost,
      BillingCurrency: "USD",
      ChargeCategory: "Usage",
      ChargeClass: null,
      ChargeDescription: `${s.service}, paid from request ${l.requestId} against the seller's signed receipt (charge nonce ${c.chargeNonce})`,
      ChargeFrequency: "Usage-Based",
      ChargePeriodStart: start,
      ChargePeriodEnd: end,
      BillingPeriodStart: start,
      BillingPeriodEnd: end,
      BillingAccountId: l.onchain.customer,
      InvoiceIssuerName: l.app,
      ServiceProviderName: s.name,
      ServiceName: s.service,
      ServiceCategory: s.category,
      ResourceId: c.seller!,
      x_RequestId: l.requestId,
      x_TransactionId: c.txHash,
      x_BlockNumber: c.block,
      x_ChargeNonce: c.chargeNonce ?? null,
      x_AmountUnits: c.amount!,
      x_SettlementCurrency: "tUSD8",
      x_VaultId: l.vault,
      x_ChainId: l.network.chainId,
    };
  });
  return {
    FocusVersion: FOCUS_VERSION,
    x_Note:
      "FOCUS v1.5 Cost and Usage columns (a subset), one row per on-chain charge. Costs are in USD at 1 tUSD8 = 1 USD, this app's own pricing basis; x_ columns are Earmark's own. Every value is read from the vault's events.",
    x_RequestId: l.requestId,
    x_App: l.app,
    x_Status: l.onchain.status,
    x_Revenue: dec(p.revenue),
    x_UpstreamCost: dec(p.upstream),
    x_Margin: dec(p.margin),
    x_RefundedToCustomer: dec(p.refunded),
    x_OpenTransactionId: p.opened.txHash,
    x_SettleTransactionId: p.settled.txHash,
    rows,
  };
}
