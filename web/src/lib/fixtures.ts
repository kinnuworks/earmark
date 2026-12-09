// Sample data for ?state= previews only. Every preview is labelled as sample data on screen.
import type { Ledger, Quote, RecentRequest, TimelineEvent, UiState } from "./types";

const net = {
  label: "sample data",
  chainId: 44005,
  explorer: "https://explorer-test.qday.info",
  isFork: true,
  vault: "0x0000000000000000000000000000000000000001",
  token: "0x456569838f1d43009A91ebA4263147Afd7233483",
};
const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const rid = `0x${"ab".repeat(32)}`;

export const sampleQuote: Quote = {
  quoteId: "sample",
  question: "What is 100 US dollars in euros today, and what is the capital of Australia?",
  customer: "0x00000000000000000000000000000000000000c1",
  promptHash: `0x${"11".repeat(32)}`,
  sellers: [
    { name: "model", label: "Model seller (claude-haiku-4-5, priced from real token usage)", address: "0x00000000000000000000000000000000000000a1", listPrice: "5000" },
    { name: "research", label: "Earmark research desk (another Earmark app with its own vault; buys from the model seller)", address: "0x00000000000000000000000000000000000000b1", listPrice: "4000" },
    { name: "data", label: "Data seller (Wikipedia summaries, Frankfurter FX rates)", address: "0x00000000000000000000000000000000000000d1", listPrice: "1000" },
  ],
  price: "20000",
  maxUpstream: "12000",
  expiry: 1_800_000_000,
  salt: `0x${"22".repeat(32)}`,
  requestId: rid,
  network: net,
};

const pay: TimelineEvent = { type: "payment", requestId: rid, customer: sampleQuote.customer, amount: "20000", maxUpstream: "12000", expiry: 1_800_000_000, txHash: tx(1), block: 1 };
const buy1: TimelineEvent = { type: "purchase", index: 1, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 1: plan and draft", detail: "612 in x 1 + 74 out x 5 = 982 units", amount: "982", outcome: "charged", txHash: tx(2), responseHash: tx(20), chargeNonce: 1, remainingBudget: "11018" };
const buy2: TimelineEvent = { type: "purchase", index: 2, seller: "data", sellerAddress: "0x00000000000000000000000000000000000000d1", label: "Data: FX rates: USD -> EUR", detail: "fixed list price 1000 units", amount: "1000", outcome: "charged", txHash: tx(3), responseHash: tx(30), chargeNonce: 2, remainingBudget: "10018" };
const deskId = `0x${"cd".repeat(32)}`;
const research: TimelineEvent = { type: "purchase", index: 3, seller: "research", sellerAddress: "0x00000000000000000000000000000000000000b1", label: "Research desk: a researched answer", detail: "pays for request 0xcdcdcdcd… on the desk's vault, which may spend at most 3000 units on its own sellers", amount: "4000", outcome: "charged", txHash: tx(8), responseHash: tx(80), chargeNonce: 3, remainingBudget: "6018" };
const upstream: TimelineEvent = {
  type: "upstream",
  app: "Earmark research desk",
  vault: "0x0000000000000000000000000000000000000002",
  requestId: deskId,
  customer: "0x00000000000000000000000000000000000000b1",
  price: "4000",
  maxUpstream: "3000",
  fundedByTx: tx(8),
  openTx: tx(9),
  charges: [{ label: "Desk model call", seller: "0x00000000000000000000000000000000000000a1", amount: "1105", outcome: "charged", txHash: tx(10) }],
  settle: { kind: "closed", txHash: tx(11), revenue: "4000", upstream: "1105", margin: "2895" },
  status: "Closed",
  answer: "Sample: lower air pressure lowers the boiling point.",
  ledgerUrl: "/request/sample?state=chained-child",
};
const buy3: TimelineEvent = { type: "purchase", index: 4, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 2: final answer", detail: "801 in x 1 + 96 out x 5 = 1281 units", amount: "1281", outcome: "charged", txHash: tx(4), responseHash: tx(40), chargeNonce: 4, remainingBudget: "4737" };

export const sampleEvents: Record<UiState, TimelineEvent[]> = {
  idle: [],
  quoting: [],
  paying: [],
  working: [pay, buy1],
  answered: [
    pay,
    buy1,
    buy2,
    research,
    upstream,
    buy3,
    { type: "answer", text: "Sample answer: 100 USD is about **92 EUR** at today's ECB reference rate (Frankfurter). The capital of Australia is *Canberra*." },
    { type: "close", kind: "closed", txHash: tx(5), revenue: "20000", upstream: "7263", margin: "12737", price: "20000", maxUpstream: "12000", chargedSum: "7263", balanced: true },
  ],
  refused: [
    pay,
    buy1,
    { type: "purchase", index: 2, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 2: final answer", amount: "11500", outcome: "refused", reason: "OverBudget", txHash: tx(6), chargeNonce: 2, remainingBudget: "11018" },
    { type: "close", kind: "refunded", txHash: tx(7), revenue: "20000", upstream: "982", margin: "19018", chargedSum: "982", balanced: true },
  ],
  refunded: [
    pay,
    buy1,
    { type: "purchase", index: 2, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 2: final answer", amount: "0", outcome: "failed", reason: "receipt does not verify (signature is not the seller's); not paid", chargeNonce: 2 },
    { type: "status", state: "working", message: "A seller failed. It was not paid. No answer, so the agent refunds the unspent budget to the customer on chain." },
    { type: "close", kind: "refunded", txHash: tx(12), revenue: "20000", upstream: "982", margin: "19018", chargedSum: "982", balanced: true },
  ],
  error: [{ type: "error", code: "customer-no-funds", message: "The demo customer holds 0 tUSD8 units; this request costs 20000." }],
  "relayer-out-of-gas": [
    { type: "error", code: "relayer-out-of-gas", message: "The relayer 0x00…0000 has 0 native gas; one request needs about 0.0012." },
  ],
  busy: [
    { type: "error", code: "busy", message: "Sample: Busy: 40 paid questions opened on chain in the last 1,000 blocks (limit 40). Please try again in a few minutes (about 4 min)." },
  ],
};

export const sampleNetwork = net;

/** The "Last paid question" card in the idle preview. */
export const sampleRecent: RecentRequest = {
  requestId: rid,
  block: 5,
  question: sampleQuote.question,
  promptHash: sampleQuote.promptHash,
  revenue: "20000",
  upstream: "7263",
  margin: "12737",
  maxUpstream: "12000",
  openTx: tx(1),
  openBlock: 1,
  closeTx: tx(5),
};

// ---------------------------------------------------------------- ledger previews (?state= on /request/[id])

export const LEDGER_STATES = ["closed", "refunded", "chained-child"] as const;
export type LedgerState = (typeof LEDGER_STATES)[number];

const at = 1_800_000_000;
const ledgerBase = {
  network: net,
  scannedFrom: 1,
  scannedTo: 20,
};

export const sampleLedgers: Record<LedgerState, Ledger> = {
  closed: {
    ...ledgerBase,
    requestId: rid,
    app: "Earmark",
    vault: net.vault,
    onchain: { customer: sampleQuote.customer, price: "20000", maxUpstream: "12000", spent: "7263", expiry: at + 600, status: "Closed" },
    entries: [
      { event: "RequestOpened", block: 1, time: at, txHash: tx(1), amount: "20000" },
      { event: "Charged", block: 2, time: at + 3, txHash: tx(2), seller: "0x00000000000000000000000000000000000000a1", amount: "982", chargeNonce: "1" },
      { event: "Charged", block: 3, time: at + 4, txHash: tx(3), seller: "0x00000000000000000000000000000000000000d1", amount: "1000", chargeNonce: "2" },
      { event: "Charged", block: 4, time: at + 6, txHash: tx(8), seller: "0x00000000000000000000000000000000000000b1", amount: "4000", chargeNonce: "3" },
      { event: "Charged", block: 8, time: at + 12, txHash: tx(4), seller: "0x00000000000000000000000000000000000000a1", amount: "1281", chargeNonce: "4" },
      { event: "Closed", block: 9, time: at + 13, txHash: tx(5), revenue: "20000", upstream: "7263", margin: "12737" },
    ],
    openedAt: at,
    settledAt: at + 13,
    children: [
      { app: "Earmark research desk", vault: "0x0000000000000000000000000000000000000002", requestId: deskId, chargeTx: tx(8), chargeAmount: "4000", block: 4, status: "Closed", price: "4000", maxUpstream: "3000", spent: "1105" },
    ],
  },
  refunded: {
    ...ledgerBase,
    requestId: rid,
    app: "Earmark",
    vault: net.vault,
    onchain: { customer: sampleQuote.customer, price: "20000", maxUpstream: "12000", spent: "982", expiry: at + 600, status: "Refunded" },
    entries: [
      { event: "RequestOpened", block: 1, time: at, txHash: tx(1), amount: "20000" },
      { event: "Charged", block: 2, time: at + 3, txHash: tx(2), seller: "0x00000000000000000000000000000000000000a1", amount: "982", chargeNonce: "1" },
      { event: "Refunded", block: 3, time: at + 9, txHash: tx(12), amount: "19018", upstream: "982" },
    ],
    openedAt: at,
    settledAt: at + 9,
    children: [],
  },
  "chained-child": {
    ...ledgerBase,
    requestId: deskId,
    app: "Earmark research desk",
    vault: "0x0000000000000000000000000000000000000002",
    onchain: { customer: "0x00000000000000000000000000000000000000b1", price: "4000", maxUpstream: "3000", spent: "1105", expiry: at + 300, status: "Closed" },
    entries: [
      { event: "RequestOpened", block: 5, time: at + 7, txHash: tx(9), amount: "4000" },
      { event: "Charged", block: 6, time: at + 9, txHash: tx(10), seller: "0x00000000000000000000000000000000000000a1", amount: "1105", chargeNonce: "1" },
      { event: "Closed", block: 7, time: at + 10, txHash: tx(11), revenue: "4000", upstream: "1105", margin: "2895" },
    ],
    openedAt: at + 7,
    settledAt: at + 10,
    parent: { app: "Earmark", vault: net.vault, requestId: rid, chargeTx: tx(8), chargeAmount: "4000", block: 4 },
    children: [],
  },
};
