// Sample data for ?state= previews only. Every preview is labelled as sample data on screen.
import type { Quote, TimelineEvent, UiState } from "./types";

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
const buy3: TimelineEvent = { type: "purchase", index: 3, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 2: final answer", detail: "801 in x 1 + 96 out x 5 = 1281 units", amount: "1281", outcome: "charged", txHash: tx(4), responseHash: tx(40), chargeNonce: 3, remainingBudget: "8737" };

export const sampleEvents: Record<UiState, TimelineEvent[]> = {
  idle: [],
  quoting: [],
  paying: [],
  working: [pay, buy1],
  answered: [
    pay,
    buy1,
    buy2,
    buy3,
    { type: "answer", text: "Sample answer: 100 USD is about 92 EUR at today's ECB reference rate (Frankfurter). The capital of Australia is Canberra." },
    { type: "close", kind: "closed", txHash: tx(5), revenue: "20000", upstream: "3263", margin: "16737", chargedSum: "3263", balanced: true },
  ],
  refused: [
    pay,
    buy1,
    { type: "purchase", index: 2, seller: "model", sellerAddress: "0x00000000000000000000000000000000000000a1", label: "Model call 2: final answer", amount: "11500", outcome: "refused", reason: "OverBudget", txHash: tx(6), chargeNonce: 2, remainingBudget: "11018" },
    { type: "close", kind: "refunded", txHash: tx(7), revenue: "20000", upstream: "982", margin: "19018", chargedSum: "982", balanced: true },
  ],
  error: [{ type: "error", code: "customer-no-funds", message: "The demo customer holds 0 tUSD8 units; this request costs 20000." }],
  "relayer-out-of-gas": [
    { type: "error", code: "relayer-out-of-gas", message: "The relayer 0x00…0000 has 0 native gas; one request needs about 0.0012." },
  ],
};

export const sampleNetwork = net;
