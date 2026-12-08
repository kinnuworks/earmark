import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import {
  keccak256,
  toBytes,
  toHex,
  verifyTypedData,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { generatePrivateKey } from "viem/accounts";
import type { Quote, SellerInfo, TimelineEvent, UiState } from "../types";
import {
  assertTokenDomain,
  chargeTypes,
  clients,
  closeTypes,
  computeRequestId,
  effectivePrice,
  latestTimestamp,
  network,
  receiptTypes,
  receiveWithAuthorizationTypes,
  refundTypes,
  remainingBudget,
  sortAddresses,
  tokenBalance,
  tokenDomain,
  vaultAbi,
  vaultDomain,
  type Vault,
} from "./chain";
import { env } from "./env";
import { AppError, toAppError } from "./errors";
import { assertRelayerGas, relay, vaultEvents } from "./relayer";
import { signSellerCall } from "./sellerAuth";
import type { SellerResponse } from "./sellers";

export const PRICE = 20_000n; // 0.02 tUSD8 per question
export const MAX_UPSTREAM = 12_000n; // at most 0.012 tUSD8 of it may go to sellers
export const TTL_SECONDS = 600n;

export type Emit = (e: TimelineEvent) => void;

// ---------------------------------------------------------------- quotes

type StoredQuote = { quote: Quote; created: number };
const g = globalThis as unknown as { __earmarkQuotes?: Map<string, StoredQuote> };
const quotes = (g.__earmarkQuotes ??= new Map());

export async function sellerInfos(v: Vault = clients().main): Promise<SellerInfo[]> {
  const { modelSeller, dataSeller } = v;
  const [mp, dp] = await Promise.all([effectivePrice(modelSeller.address, v.address), effectivePrice(dataSeller.address, v.address)]);
  const list: SellerInfo[] = [
    { name: "model", label: "Model seller (claude-haiku-4-5, priced from real token usage)", address: modelSeller.address, listPrice: mp.toString() },
    { name: "data", label: "Data seller (Wikipedia summaries, Frankfurter FX rates)", address: dataSeller.address, listPrice: dp.toString() },
  ];
  const order = sortAddresses(list.map((s) => s.address as Address));
  return order.map((a) => list.find((s) => s.address === a)!);
}

export async function makeQuote(
  question: string,
  opts: { price?: bigint; maxUpstream?: bigint; ttl?: bigint; vault?: Vault; customer?: Address; store?: boolean } = {},
): Promise<Quote> {
  const q = question.trim();
  if (!q) throw new AppError("bad-input", "Ask a question first", 400);
  if (q.length > 2000) throw new AppError("bad-input", "Question is too long (2000 characters max)", 400);
  const v = opts.vault ?? clients().main;
  // an outside payer (x402) or the app's own demo customer
  const customer = { address: opts.customer ?? v.customer.address };
  const price = opts.price ?? PRICE;
  const maxUpstream = opts.maxUpstream ?? MAX_UPSTREAM;
  const [sellers, chainNow] = await Promise.all([sellerInfos(v), latestTimestamp()]);
  // a chain that mines only on demand can have a latest block well in the past; count from
  // whichever clock is later so a short expiry is never already over when the request opens
  const wallNow = BigInt(Math.floor(Date.now() / 1000));
  const now = chainNow > wallNow ? chainNow : wallNow;
  const expiry = now + (opts.ttl ?? TTL_SECONDS);
  const salt = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const promptHash = keccak256(toBytes(q));
  const params = {
    customer: customer.address,
    promptHash,
    sellers: sellers.map((s) => s.address as Address),
    price,
    maxUpstream,
    expiry,
    salt,
  };
  const requestId = computeRequestId(params, v.address);
  // the contract must agree with our id, or the customer's signature is worthless
  const onchainId = await clients().pub.readContract({
    address: v.address,
    abi: vaultAbi,
    functionName: "computeRequestId",
    args: [params],
  });
  if (onchainId !== requestId) throw new AppError("config", "Local requestId differs from the vault's computeRequestId");
  const quote: Quote = {
    quoteId: crypto.randomUUID(),
    question: q,
    customer: customer.address,
    promptHash,
    sellers,
    price: price.toString(),
    maxUpstream: maxUpstream.toString(),
    expiry: Number(expiry),
    salt,
    requestId,
    network: network(v.address),
  };
  // only main-vault quotes for the demo customer can be redeemed through /api/ask
  if (v.name !== "main" || opts.store === false) return quote;
  const cutoff = Date.now() - 15 * 60_000;
  for (const [k, v] of quotes) if (v.created < cutoff) quotes.delete(k);
  quotes.set(quote.quoteId, { quote, created: Date.now() });
  return quote;
}

export function takeQuote(quoteId: string): Quote {
  const s = quotes.get(quoteId);
  if (!s) throw new AppError("quote-expired", "That quote is gone (expired or already used). Get a new one.", 410);
  quotes.delete(quoteId);
  if (s.quote.expiry * 1000 < Date.now()) throw new AppError("quote-expired", "That quote has expired. Get a new one.", 410);
  return s.quote;
}

// ---------------------------------------------------------------- one paid request

/** A payer's own EIP-3009 signature, used instead of the demo customer's. */
export interface CustomerPayment {
  from: Address;
  validAfter: bigint;
  validBefore: bigint;
  signature: Hex;
}

export interface PurchaseResult {
  outcome: "charged" | "refused" | "skipped" | "failed";
  amount: bigint;
  reason?: string;
  txHash?: Hex;
  body?: unknown;
}

export class RequestSession {
  nonce = 0;
  charged = 0n;
  openBlock = 0;
  purchases = 0;
  constructor(
    public quote: Quote,
    public origin: string,
    public emit: Emit,
    public v: Vault = clients().main,
    public payment?: CustomerPayment,
  ) {}

  get id(): Hex {
    return this.quote.requestId as Hex;
  }
  get sellerSet(): Address[] {
    return this.quote.sellers.map((s) => s.address as Address);
  }

  /** The customer's EIP-3009 authorization (the payer's own, or the demo customer's); relayer submits payAndOpen. */
  async open() {
    const q = this.quote;
    const customer = { address: q.customer as Address };
    const who = this.payment ? "The payer" : "The demo customer";
    if (this.payment && this.payment.from.toLowerCase() !== customer.address.toLowerCase()) {
      throw new AppError("bad-input", "The payment is from a different address than the one quoted", 402);
    }
    if (!this.payment && customer.address !== this.v.customer.address) throw new AppError("config", "Quote is for an outside payer but no payment was given");
    await assertTokenDomain();
    await assertRelayerGas();
    const bal = await tokenBalance(customer.address);
    if (bal < BigInt(q.price)) {
      throw new AppError("customer-no-funds", `${who} ${customer.address} holds ${bal} tUSD8 units; this request costs ${q.price}.`, 402, {
        customer: customer.address,
        balance: bal.toString(),
      });
    }
    const validAfter = this.payment?.validAfter ?? 0n;
    const validBefore = this.payment?.validBefore ?? BigInt(q.expiry);
    const signature = this.payment?.signature ?? await this.v.customer.signTypedData({
      domain: tokenDomain(),
      types: receiveWithAuthorizationTypes,
      primaryType: "ReceiveWithAuthorization",
      message: {
        from: customer.address,
        to: this.v.address,
        value: BigInt(q.price),
        validAfter,
        validBefore,
        nonce: this.id,
      },
    });
    const params = {
      customer: customer.address,
      promptHash: q.promptHash as Hex,
      sellers: this.sellerSet,
      price: BigInt(q.price),
      maxUpstream: BigInt(q.maxUpstream),
      expiry: BigInt(q.expiry),
      salt: q.salt as Hex,
    };
    const { hash, receipt } = await relay({ functionName: "payAndOpen", args: [params, { validAfter, validBefore, signature }] }, this.v.address);
    const opened = vaultEvents(receipt).find((e) => e.eventName === "RequestOpened");
    if (!opened || (opened.args as { requestId: Hex }).requestId !== this.id) {
      throw new AppError("chain", "payAndOpen mined without a matching RequestOpened event");
    }
    this.openBlock = Number(receipt.blockNumber);
    this.emit({
      type: "payment",
      requestId: this.id,
      customer: customer.address,
      amount: q.price,
      maxUpstream: q.maxUpstream,
      expiry: q.expiry,
      txHash: hash,
      block: this.openBlock,
    });
  }

  sellerAddress(name: "model" | "data"): Address {
    return this.quote.sellers.find((s) => s.name === name)!.address as Address;
  }

  /** Buy one response from a seller service, then pay it through the vault. */
  async buy(name: "model" | "data", payload: Record<string, unknown>, label: string, detail?: string): Promise<PurchaseResult> {
    const index = ++this.purchases;
    const seller = this.sellerAddress(name);
    const listPrice = BigInt(this.quote.sellers.find((s) => s.name === name)!.listPrice);
    const left = await remainingBudget(this.id, this.v.address);
    if (left < listPrice) {
      const reason = `budget left ${left} is below this seller's max ${listPrice}; agent did not buy`;
      this.emit({ type: "purchase", index, seller: name, sellerAddress: seller, label, detail, amount: "0", outcome: "skipped", reason, remainingBudget: left.toString() });
      return { outcome: "skipped", amount: 0n, reason };
    }
    const chargeNonce = ++this.nonce;
    if (this.v.name !== "main") throw new AppError("config", "Seller services only serve the main vault");
    const body = JSON.stringify({ requestId: this.id, chargeNonce, sellers: this.sellerSet, ...payload });
    const res = await fetch(`${this.origin}/api/sellers/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signSellerCall(body) },
      body,
      signal: AbortSignal.timeout(60_000),
    });
    const json = (await res.json().catch(() => ({}))) as SellerResponse & { error?: string; code?: string };
    if (!res.ok) {
      const reason = json.error ?? `seller answered ${res.status}`;
      this.emit({ type: "purchase", index, seller: name, sellerAddress: seller, label, detail, amount: "0", outcome: "failed", reason });
      if (json.code === "model-cap") throw new AppError("model-cap", reason, 503);
      return { outcome: "failed", amount: 0n, reason };
    }
    await this.checkReceipt(json, seller, BigInt(chargeNonce));
    const r = await this.charge(seller, BigInt(json.amount), json.responseHash, BigInt(chargeNonce), json.signature);
    const after = await remainingBudget(this.id, this.v.address);
    this.emit({
      type: "purchase",
      index,
      seller: name,
      sellerAddress: seller,
      label,
      detail: detail ? `${detail}; ${json.pricing}` : json.pricing,
      amount: json.amount,
      outcome: r.outcome,
      reason: r.reason,
      txHash: r.txHash,
      responseHash: json.responseHash,
      chargeNonce,
      remainingBudget: after.toString(),
    });
    return { ...r, body: r.outcome === "charged" ? JSON.parse(json.response) : undefined };
  }

  async checkReceipt(r: SellerResponse, seller: Address, chargeNonce: bigint) {
    if (keccak256(toBytes(r.response)) !== r.responseHash) throw new AppError("seller-failed", "Seller's response does not match its hash");
    const ok = await verifyTypedData({
      address: seller,
      domain: vaultDomain(this.v.address),
      types: receiptTypes,
      primaryType: "Receipt",
      message: { requestId: this.id, amount: BigInt(r.amount), responseHash: r.responseHash, chargeNonce },
      signature: r.signature,
    });
    if (!ok) throw new AppError("seller-failed", "Seller's receipt signature is invalid");
  }

  /** Agent signs a Charge; relayer submits tryCharge so a refusal is recorded on chain. */
  async charge(seller: Address, amount: bigint, responseHash: Hex, chargeNonce: bigint, sellerSig: Hex, sellerSet = this.sellerSet) {
    const agentSig = await this.v.agent.signTypedData({
      domain: vaultDomain(this.v.address),
      types: chargeTypes,
      primaryType: "Charge",
      message: { requestId: this.id, seller, amount, responseHash, chargeNonce },
    });
    return submitCharge(this.id, sellerSet, seller, amount, responseHash, chargeNonce, agentSig, sellerSig, (a) => (this.charged += a), this.v.address);
  }

  async close() {
    const sig = await this.v.agent.signTypedData({
      domain: vaultDomain(this.v.address),
      types: closeTypes,
      primaryType: "Close",
      message: { requestId: this.id },
    });
    const { hash, receipt } = await relay({ functionName: "close", args: [this.id, sig] }, this.v.address);
    this.emitSettlement("closed", hash, receipt);
  }

  async refund() {
    const sig = await this.v.agent.signTypedData({
      domain: vaultDomain(this.v.address),
      types: refundTypes,
      primaryType: "Refund",
      message: { requestId: this.id },
    });
    const { hash, receipt } = await relay({ functionName: "refund", args: [this.id, sig] }, this.v.address);
    this.emitSettlement("refunded", hash, receipt);
  }

  private emitSettlement(kind: "closed" | "refunded", hash: Hex, receipt: TransactionReceipt) {
    const ev = vaultEvents(receipt);
    if (kind === "closed") {
      const c = ev.find((e) => e.eventName === "Closed");
      if (!c) throw new AppError("chain", "close mined without a Closed event");
      const a = c.args as { revenue: bigint; upstreamCost: bigint; margin: bigint };
      this.emit({
        type: "close",
        kind,
        txHash: hash,
        revenue: a.revenue.toString(),
        upstream: a.upstreamCost.toString(),
        margin: a.margin.toString(),
        chargedSum: this.charged.toString(),
        balanced: a.revenue === a.upstreamCost + a.margin && this.charged === a.upstreamCost,
      });
    } else {
      const r = ev.find((e) => e.eventName === "Refunded");
      if (!r) throw new AppError("chain", "refund mined without a Refunded event");
      const a = r.args as { amount: bigint; upstreamCost: bigint };
      const revenue = BigInt(this.quote.price);
      this.emit({
        type: "close",
        kind,
        txHash: hash,
        revenue: revenue.toString(),
        upstream: a.upstreamCost.toString(),
        margin: a.amount.toString(),
        chargedSum: this.charged.toString(),
        balanced: revenue === a.upstreamCost + a.amount && this.charged === a.upstreamCost,
      });
    }
  }
}

export async function submitCharge(
  requestId: Hex,
  sellerSet: Address[],
  seller: Address,
  amount: bigint,
  responseHash: Hex,
  chargeNonce: bigint,
  agentSig: Hex,
  sellerSig: Hex,
  onCharged?: (amount: bigint) => void,
  vault: Address = env.vault(),
): Promise<PurchaseResult> {
  const { hash, receipt } = await relay(
    { functionName: "tryCharge", args: [requestId, sellerSet, seller, amount, responseHash, chargeNonce, agentSig, sellerSig] },
    vault,
  );
  const ev = vaultEvents(receipt);
  const charged = ev.find((e) => e.eventName === "Charged");
  if (charged) {
    onCharged?.(amount);
    return { outcome: "charged", amount, txHash: hash };
  }
  const refused = ev.find((e) => e.eventName === "Refused");
  if (refused) {
    const reasons = ["NotOpen", "Expired", "Paused", "SellerNotInSet", "SellerInactive", "OverListPrice", "OverBudget", "NonceUsed"];
    const reason = reasons[Number((refused.args as { reason: number }).reason)] ?? "Unknown";
    return { outcome: "refused", amount, reason, txHash: hash };
  }
  throw new AppError("chain", `tryCharge mined with neither Charged nor Refused (tx ${hash})`);
}

// ---------------------------------------------------------------- the ask flow

export const DATA_TOOLS: Anthropic.Tool[] = [
  {
    name: "lookup_wikipedia",
    description: "Buy the summary of one English Wikipedia article. Costs the data seller's list price.",
    input_schema: {
      type: "object",
      properties: { title: { type: "string", description: "Exact article title, e.g. 'Canberra'" } },
      required: ["title"],
    },
  },
  {
    name: "get_fx_rates",
    description: "Buy today's reference exchange rates (European Central Bank, via Frankfurter). Costs the data seller's list price.",
    input_schema: {
      type: "object",
      properties: {
        base: { type: "string", description: "Base currency code, e.g. USD" },
        symbols: { type: "string", description: "Comma-separated target codes, e.g. EUR,JPY" },
      },
      required: ["base"],
    },
  },
];

const ASK_SYSTEM =
  "You answer one customer question. Each model call and each data lookup is paid from the customer's budget for this question, so look up data only when a current or specific fact would make the answer better, and at most twice. Answer in under 120 words, plainly, and say where a fact came from.";

export function toolToDataPayload(name: string, input: Record<string, unknown>): { payload: Record<string, unknown>; label: string } | null {
  if (name === "lookup_wikipedia") return { payload: { source: "wikipedia", title: String(input.title ?? "") }, label: `Wikipedia: ${String(input.title ?? "")}` };
  if (name === "get_fx_rates") {
    return {
      payload: { source: "fx", base: String(input.base ?? "USD"), symbols: String(input.symbols ?? "") },
      label: `FX rates: ${String(input.base ?? "USD")} -> ${String(input.symbols ?? "all")}`,
    };
  }
  return null;
}

type ModelBody = { content: Anthropic.ContentBlock[]; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };

export function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** Runs one paid request end to end and streams every step. */
export async function runAsk(quote: Quote, origin: string, emit: Emit, payment?: CustomerPayment): Promise<void> {
  const s = new RequestSession(quote, origin, emit, clients().main, payment);
  let final: UiState = "error";
  let opened = false;
  try {
    emit({ type: "status", state: "paying", message: "Customer signs the payment; relayer submits payAndOpen" });
    await s.open();
    opened = true;
    emit({ type: "status", state: "working", message: "Budget open. Agent is buying what it needs." });

    const messages: Anthropic.MessageParam[] = [{ role: "user", content: quote.question }];
    // planner turn: may call data tools
    const plan = await s.buy("model", { system: ASK_SYSTEM, messages, tools: DATA_TOOLS, max_tokens: 400 }, "Model call 1: plan and draft", "planner, tools offered");
    if (plan.outcome !== "charged") return void (final = await giveUp(s, plan, emit));
    const planBody = plan.body as ModelBody;
    const toolUses = planBody.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");

    let answer = textOf(planBody.content);
    if (toolUses.length) {
      messages.push({ role: "assistant", content: planBody.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const [i, t] of toolUses.entries()) {
        const mapped = i < 2 ? toolToDataPayload(t.name, t.input as Record<string, unknown>) : null;
        if (!mapped) {
          results.push({ type: "tool_result", tool_use_id: t.id, is_error: true, content: "Not bought: limit of two lookups per question, or unknown tool." });
          continue;
        }
        const r = await s.buy("data", mapped.payload, `Data: ${mapped.label}`);
        results.push(
          r.outcome === "charged"
            ? { type: "tool_result", tool_use_id: t.id, content: JSON.stringify((r.body as { data: unknown }).data).slice(0, 4000) }
            : { type: "tool_result", tool_use_id: t.id, is_error: true, content: `Not bought: ${r.reason}` },
        );
      }
      messages.push({ role: "user", content: results });
      const fin = await s.buy(
        "model",
        { system: ASK_SYSTEM, messages, tools: DATA_TOOLS, tool_choice: { type: "none" }, max_tokens: 400 },
        "Model call 2: final answer",
        "tools off",
      );
      if (fin.outcome !== "charged") return void (final = await giveUp(s, fin, emit));
      answer = textOf((fin.body as ModelBody).content);
    }
    if (!answer) throw new AppError("seller-failed", "The model returned no answer text");
    emit({ type: "answer", text: answer });
    await s.close();
    final = "answered";
  } catch (e) {
    const err = toAppError(e);
    emit({ type: "error", code: err.code, message: err.message, detail: err.detail });
    final = err.code === "relayer-out-of-gas" ? "relayer-out-of-gas" : "error";
    if (opened) {
      try {
        await s.refund();
      } catch (e2) {
        emit({ type: "error", code: "chain", message: `Refund also failed: ${toAppError(e2).message}` });
      }
    }
  } finally {
    emit({
      type: "done",
      requestId: opened ? s.id : undefined,
      ledgerUrl: opened ? `/request/${s.id}?b=${s.openBlock}` : undefined,
      final,
    });
  }
}

/** A purchase didn't go through: refund what's left to the customer. */
async function giveUp(s: RequestSession, r: PurchaseResult, emit: Emit): Promise<UiState> {
  emit({
    type: "status",
    state: r.outcome === "refused" ? "refused" : "error",
    message:
      r.outcome === "refused"
        ? `The vault refused a purchase (${r.reason}). No answer; the unspent budget goes back to the customer.`
        : `A purchase failed (${r.reason}). No answer; the unspent budget goes back to the customer.`,
  });
  await s.refund();
  return r.outcome === "refused" ? "refused" : "error";
}

export function attackerKey(): Hex {
  // a public, fixed key: this is the attacker in our own break test, not a secret
  return keccak256(toBytes("earmark demo attacker v1"));
}

export { generatePrivateKey };
