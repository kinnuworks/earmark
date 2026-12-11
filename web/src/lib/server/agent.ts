import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import {
  getAddress,
  keccak256,
  parseAbiItem,
  toBytes,
  toHex,
  verifyTypedData,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { generatePrivateKey } from "viem/accounts";
import type { Quote, SellerInfo, SellerName, TimelineEvent, UiState, UpstreamEvent } from "../types";
import {
  assertTokenDomain,
  chargeTypes,
  clients,
  closeTypes,
  computeRequestId,
  effectivePrice,
  getRequest,
  latestTimestamp,
  network,
  receiptTypes,
  receiveWithAuthorizationTypes,
  refundTypes,
  remainingBudget,
  researchVault,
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
import { SELLER_TIMEOUT_MS, type SellerResponse } from "./sellers";
import { rememberQuestion } from "./recent";
import { parseWorkOrder, type WorkOrder } from "./workOrder";

const requestOpenedEvent = parseAbiItem(
  "event RequestOpened(bytes32 indexed requestId, address indexed customer, bytes32 promptHash, address[] sellers, bytes32 sellerSetHash, uint256 price, uint256 maxUpstream, uint256 expiry, bytes32 salt)",
);
import { signQuote, verifyQuote } from "./quoteToken";

export const PRICE = 20_000n; // 0.02 tUSD8 per question
export const MAX_UPSTREAM = 12_000n; // at most 0.012 tUSD8 of it may go to sellers
export const TTL_SECONDS = 600n;

export type Emit = (e: TimelineEvent) => void;

// ---------------------------------------------------------------- quotes

export const SELLER_LABELS: Record<SellerName, string> = {
  model: "Model seller (claude-haiku-4-5, priced from real token usage)",
  data: "Data seller (Wikipedia summaries, Frankfurter FX rates)",
  research: "Earmark research desk (another Earmark app with its own vault; buys from the model seller)",
};

export async function sellerInfos(v: Vault = clients().main): Promise<SellerInfo[]> {
  const named: [SellerName, Address][] = [["model", v.modelSeller.address]];
  if (v.dataSeller) named.push(["data", v.dataSeller.address]);
  if (v.researchSeller) named.push(["research", v.researchSeller.address]);
  const prices = await Promise.all(named.map(([, a]) => effectivePrice(a, v.address)));
  const list: SellerInfo[] = named.map(([name, address], i) => {
    // a seller the vault doesn't list would make every charge to it fail; say so now
    if (prices[i] === 0n) throw new AppError("config", `The ${name} seller ${address} is not listed on vault ${v.address}`);
    return { name, label: SELLER_LABELS[name], address, listPrice: prices[i].toString() };
  });
  const order = sortAddresses(list.map((s) => s.address as Address));
  return order.map((a) => list.find((s) => s.address === a)!);
}

export async function makeQuote(
  question: string,
  opts: { price?: bigint; maxUpstream?: bigint; ttl?: bigint; vault?: Vault; customer?: Address } = {},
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
  return quote;
}

/** A quote for the demo customer on the main vault; its quoteId is the signed quote itself. */
export async function makeAskQuote(question: string): Promise<Quote> {
  const quote = await makeQuote(question);
  return { ...quote, quoteId: signQuote(quote, "ask") };
}

/** Checks a quote from /api/quote on any instance: our MAC, not expired, and not yet opened on chain. */
export async function takeQuote(quoteId: string): Promise<Quote> {
  const c = verifyQuote(quoteId, "ask", SELLER_LABELS);
  if (!c.ok) throw new AppError("bad-input", `That quote can't be used (${c.why}). Get a new one.`, 400);
  const q = c.quote;
  if (getAddress(q.customer) !== clients().main.customer.address) throw new AppError("bad-input", "That quote is not for the demo customer. Get a new one.", 400);
  if (q.expiry * 1000 < Date.now()) throw new AppError("quote-expired", "That quote has expired. Get a new one.", 410);
  // one use per quote, read from chain so every instance agrees
  const r = await getRequest(q.requestId as Hex);
  if (r.status !== 0) throw new AppError("quote-expired", "That quote was already used: its request is already open on chain. Get a new one.", 410);
  return q;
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
    // anyone may relay a signed payAndOpen; if someone already did, this request is paid and open: serve it
    if (await this.adoptOpened(customer.address)) return;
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
    let sent;
    try {
      sent = await relay({ functionName: "payAndOpen", args: [params, { validAfter, validBefore, signature }] }, this.v.address);
    } catch (e) {
      // a bystander's copy of the same payAndOpen may have landed first
      if (await this.adoptOpened(customer.address)) return;
      throw e;
    }
    const { hash, receipt } = sent;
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

  /** If this request is already open on chain for this customer with nothing spent, take it as our open. */
  private async adoptOpened(customer: Address): Promise<boolean> {
    const r = await getRequest(this.id, this.v.address);
    if (r.status !== 1 || r.spent !== 0n || getAddress(r.customer) !== getAddress(customer)) return false;
    const { pub } = clients();
    const latest = await pub.getBlockNumber({ cacheTime: 0 });
    const logs = await pub.getLogs({
      address: this.v.address,
      event: requestOpenedEvent,
      args: { requestId: this.id },
      fromBlock: latest > 999n ? latest - 999n : 0n,
      toBlock: latest,
    });
    const log = logs.at(-1);
    if (!log) return false;
    const q = this.quote;
    this.openBlock = Number(log.blockNumber);
    this.emit({
      type: "payment",
      requestId: this.id,
      customer,
      amount: q.price,
      maxUpstream: q.maxUpstream,
      expiry: q.expiry,
      txHash: log.transactionHash!,
      block: this.openBlock,
    });
    return true;
  }

  sellerAddress(name: SellerName): Address {
    return this.quote.sellers.find((s) => s.name === name)!.address as Address;
  }

  listPrice(name: SellerName): bigint {
    return BigInt(this.quote.sellers.find((s) => s.name === name)!.listPrice);
  }

  /** Calls one of our seller services with a time bound. Never throws for a seller's own failure. */
  async callSeller(path: string, payload: Record<string, unknown>, timeoutMs: number): Promise<{ ok: true; json: SellerResponse & Record<string, unknown> } | { ok: false; reason: string; code?: string }> {
    if (this.v.name === "demo") throw new AppError("config", "Seller services don't serve the demo vault");
    const body = JSON.stringify(this.v.name === "main" ? payload : { ...payload, vault: this.v.address });
    let res: Response;
    try {
      res = await fetch(`${this.origin}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...signSellerCall(body) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError" || name === "AbortError") return { ok: false, reason: `seller timed out after ${timeoutMs / 1000} s; not paid` };
      return { ok: false, reason: `seller unreachable: ${(e as Error).message.slice(0, 200)}; not paid` };
    }
    const json = (await res.json().catch(() => ({}))) as SellerResponse & { error?: string; code?: string };
    if (!res.ok) return { ok: false, reason: `${json.error ?? `seller answered ${res.status}`}; not paid`, code: json.code };
    return { ok: true, json: json as SellerResponse & Record<string, unknown> };
  }

  /** Buy one response from a seller service, then pay it through the vault. */
  async buy(name: "model" | "data", payload: Record<string, unknown>, label: string, detail?: string): Promise<PurchaseResult> {
    const index = ++this.purchases;
    const seller = this.sellerAddress(name);
    const listPrice = this.listPrice(name);
    const left = await remainingBudget(this.id, this.v.address);
    if (left < listPrice) {
      const reason = `budget left ${left} is below this seller's max ${listPrice}; agent did not buy`;
      this.emit({ type: "purchase", index, seller: name, sellerAddress: seller, label, detail, amount: "0", outcome: "skipped", reason, remainingBudget: left.toString() });
      return { outcome: "skipped", amount: 0n, reason };
    }
    const chargeNonce = ++this.nonce;
    const failed = (reason: string): PurchaseResult => {
      this.emit({ type: "purchase", index, seller: name, sellerAddress: seller, label, detail, amount: "0", outcome: "failed", reason, chargeNonce });
      return { outcome: "failed", amount: 0n, reason };
    };
    const call = await this.callSeller(`/api/sellers/${name}`, { requestId: this.id, chargeNonce, sellers: this.sellerSet, ...payload }, SELLER_TIMEOUT_MS[name]);
    if (!call.ok) {
      const r = failed(call.reason);
      if (call.code === "model-cap") throw new AppError("model-cap", call.reason, 503);
      return r;
    }
    const json = call.json;
    const bad = await this.receiptProblem(json, seller, BigInt(chargeNonce));
    if (bad) return failed(`receipt does not verify (${bad}); not paid`);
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

  /**
   * Buy a researched answer from the research desk, another Earmark app. The desk quotes a work order
   * (the request its payment will open on its own vault, with a smaller budget); the agent checks it,
   * pays it from this request, and the desk then opens, spends and settles that request.
   */
  async buyResearch(question: string): Promise<PurchaseResult & { answer?: string; upstream?: UpstreamEvent }> {
    const index = ++this.purchases;
    const seller = this.sellerAddress("research");
    const listPrice = this.listPrice("research");
    const label = "Research desk: a researched answer";
    const left = await remainingBudget(this.id, this.v.address);
    if (left < listPrice) {
      const reason = `budget left ${left} is below the desk's price ${listPrice}; agent did not buy`;
      this.emit({ type: "purchase", index, seller: "research", sellerAddress: seller, label, amount: "0", outcome: "skipped", reason, remainingBudget: left.toString() });
      return { outcome: "skipped", amount: 0n, reason };
    }
    const chargeNonce = ++this.nonce;
    const failed = (reason: string): PurchaseResult => {
      this.emit({ type: "purchase", index, seller: "research", sellerAddress: seller, label, amount: "0", outcome: "failed", reason, chargeNonce });
      return { outcome: "failed", amount: 0n, reason };
    };
    const call = await this.callSeller("/api/research/quote", { requestId: this.id, chargeNonce, sellers: this.sellerSet, question }, SELLER_TIMEOUT_MS.research);
    if (!call.ok) return failed(call.reason);
    const json = call.json;
    const bad = await this.receiptProblem(json, seller, BigInt(chargeNonce));
    if (bad) return failed(`receipt does not verify (${bad}); not paid`);
    let wo: WorkOrder;
    try {
      wo = parseWorkOrder(json.response);
      this.checkWorkOrder(wo, seller, BigInt(json.amount), chargeNonce);
    } catch (e) {
      return failed(`work order rejected (${toAppError(e).message}); not paid`);
    }
    const r = await this.charge(seller, BigInt(json.amount), json.responseHash, BigInt(chargeNonce), json.signature);
    const after = await remainingBudget(this.id, this.v.address);
    this.emit({
      type: "purchase",
      index,
      seller: "research",
      sellerAddress: seller,
      label,
      detail: `pays for request ${wo.requestId.slice(0, 10)}… on the desk's vault, which may spend at most ${wo.maxUpstream} units on its own sellers`,
      amount: json.amount,
      outcome: r.outcome,
      reason: r.reason,
      txHash: r.txHash,
      responseHash: json.responseHash,
      chargeNonce,
      remainingBudget: after.toString(),
    });
    if (r.outcome !== "charged") return r;

    // paid: the desk now opens its own request with exactly that payment
    const done = await this.callSeller("/api/research/fulfil", { workOrder: json.response, chargeTx: r.txHash }, SELLER_TIMEOUT_MS.researchFulfil);
    if (!done.ok) {
      const reason = `the desk was paid but did not deliver: ${done.reason.replace(/; not paid$/, "")}`;
      this.emit({ type: "status", state: "working", message: reason });
      return { ...r, reason };
    }
    const upstream = done.json.upstream as unknown as UpstreamEvent;
    this.emit(upstream);
    return { ...r, answer: upstream.answer, upstream, reason: upstream.answer ? undefined : upstream.error ?? "the desk returned no answer" };
  }

  /** The desk's work order must be for this request and this charge, on its own vault, with a smaller budget. */
  checkWorkOrder(wo: WorkOrder, seller: Address, amount: bigint, chargeNonce: number) {
    const rv = researchVault();
    const problems: string[] = [];
    if (wo.forRequest !== this.id) problems.push("it is for another request");
    if (wo.chargeNonce !== chargeNonce) problems.push("it is for another charge");
    if (wo.vault.toLowerCase() !== rv.address.toLowerCase()) problems.push("it opens a request on an unknown vault");
    if (wo.customer.toLowerCase() !== seller.toLowerCase()) problems.push("its customer is not the desk's seller address");
    if (BigInt(wo.price) !== amount) problems.push("its price is not the amount charged");
    if (BigInt(wo.maxUpstream) > amount) problems.push("its budget is above what it is paid");
    if (BigInt(wo.maxUpstream) >= BigInt(this.quote.maxUpstream)) problems.push("its budget is not narrower than this request's");
    if (wo.salt !== this.id) problems.push("its salt does not name this request");
    const id = computeRequestId(
      { customer: wo.customer, promptHash: wo.promptHash, sellers: wo.sellers, price: BigInt(wo.price), maxUpstream: BigInt(wo.maxUpstream), expiry: BigInt(wo.expiry), salt: wo.salt },
      rv.address,
    );
    if (id !== wo.requestId) problems.push("its request id does not match its terms");
    if (problems.length) throw new AppError("seller-failed", problems.join("; "));
  }

  /** Why a seller's receipt can't be used, or null when it verifies. */
  async receiptProblem(r: SellerResponse, seller: Address, chargeNonce: bigint): Promise<string | null> {
    try {
      if (keccak256(toBytes(r.response)) !== r.responseHash) return "response does not match its hash";
      const ok = await verifyTypedData({
        address: seller,
        domain: vaultDomain(this.v.address),
        types: receiptTypes,
        primaryType: "Receipt",
        message: { requestId: this.id, amount: BigInt(r.amount), responseHash: r.responseHash, chargeNonce },
        signature: r.signature,
      });
      return ok ? null : "signature is not the seller's";
    } catch (e) {
      return `malformed receipt: ${(e as Error).message.slice(0, 120)}`;
    }
  }

  async checkReceipt(r: SellerResponse, seller: Address, chargeNonce: bigint) {
    const bad = await this.receiptProblem(r, seller, chargeNonce);
    if (bad) throw new AppError("seller-failed", `Seller's receipt does not verify: ${bad}`);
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
    await this.emitSettlement("closed", hash, receipt);
  }

  async refund() {
    const sig = await this.v.agent.signTypedData({
      domain: vaultDomain(this.v.address),
      types: refundTypes,
      primaryType: "Refund",
      message: { requestId: this.id },
    });
    const { hash, receipt } = await relay({ functionName: "refund", args: [this.id, sig] }, this.v.address);
    await this.emitSettlement("refunded", hash, receipt);
  }

  private async emitSettlement(kind: "closed" | "refunded", hash: Hex, receipt: TransactionReceipt) {
    const ev = vaultEvents(receipt);
    if (kind === "closed") {
      const c = ev.find((e) => e.eventName === "Closed");
      if (!c) throw new AppError("chain", "close mined without a Closed event");
      const a = c.args as { revenue: bigint; upstreamCost: bigint; margin: bigint };
      // the price and the upstream allowance, read back from the vault; left out if the read fails
      const onchain = await getRequest(this.id, this.v.address).catch(() => undefined);
      this.emit({
        type: "close",
        kind,
        txHash: hash,
        revenue: a.revenue.toString(),
        upstream: a.upstreamCost.toString(),
        margin: a.margin.toString(),
        price: onchain?.price.toString(),
        maxUpstream: onchain?.maxUpstream.toString(),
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

export const RESEARCH_TOOL: Anthropic.Tool = {
  name: "ask_research_desk",
  description:
    "Buy a short researched answer from the Earmark research desk, another paid app. Costs the desk's price from this question's budget. Use it at most once, only when an explanation needs more than one quick fact.",
  input_schema: {
    type: "object",
    properties: { question: { type: "string", description: "The question for the desk, self-contained" } },
    required: ["question"],
  },
};

export type AskRoute = "auto" | "research";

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

/** Runs one paid request end to end and streams every step. route "research" makes the agent use the research desk. */
export async function runAsk(quote: Quote, origin: string, emit: Emit, payment?: CustomerPayment, route: AskRoute = "auto"): Promise<void> {
  const s = new RequestSession(quote, origin, emit, clients().main, payment);
  // kept in memory so the home page can show this question once the request closes on chain
  rememberQuestion(quote.requestId, quote.question);
  let final: UiState = "error";
  let opened = false;
  try {
    emit({ type: "status", state: "paying", message: "Customer signs the payment; relayer submits payAndOpen" });
    await s.open();
    opened = true;
    emit({ type: "status", state: "working", message: "Budget open. Agent is buying what it needs." });

    const messages: Anthropic.MessageParam[] = [{ role: "user", content: quote.question }];
    const tools = [...DATA_TOOLS, RESEARCH_TOOL];
    // planner turn: may call data tools or the research desk (made to, on the research route)
    const plan = await s.buy(
      "model",
      { system: ASK_SYSTEM, messages, tools, ...(route === "research" ? { tool_choice: { type: "tool", name: RESEARCH_TOOL.name } } : {}), max_tokens: 400 },
      "Model call 1: plan and draft",
      route === "research" ? "planner, told to use the research desk" : "planner, tools offered",
    );
    if (plan.outcome !== "charged") return void (final = await giveUp(s, plan, emit));
    const planBody = plan.body as ModelBody;
    const toolUses = planBody.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");

    let answer = textOf(planBody.content);
    if (toolUses.length) {
      messages.push({ role: "assistant", content: planBody.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      let researched = false;
      for (const [i, t] of toolUses.entries()) {
        if (t.name === RESEARCH_TOOL.name) {
          const q = String((t.input as { question?: unknown }).question ?? quote.question).slice(0, 2000);
          if (researched) {
            results.push({ type: "tool_result", tool_use_id: t.id, is_error: true, content: "Not bought: the research desk is used at most once per question." });
            continue;
          }
          researched = true;
          const r = await s.buyResearch(q);
          if (r.outcome === "charged" && !r.answer) {
            // paid the desk, but no answer came back: stop here and refund what's left
            return void (final = await giveUp(s, { ...r, outcome: "failed" }, emit));
          }
          results.push(
            r.answer
              ? { type: "tool_result", tool_use_id: t.id, content: r.answer.slice(0, 4000) }
              : { type: "tool_result", tool_use_id: t.id, is_error: true, content: `Not bought: ${r.reason}` },
          );
          continue;
        }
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
        { system: ASK_SYSTEM, messages, tools, tool_choice: { type: "none" }, max_tokens: 400 },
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

/** A purchase didn't go through: refund what's left to the customer on chain. */
async function giveUp(s: RequestSession, r: PurchaseResult, emit: Emit): Promise<UiState> {
  emit({
    type: "status",
    state: r.outcome === "refused" ? "refused" : "working",
    message:
      r.outcome === "refused"
        ? `The vault refused a purchase (${r.reason}). No answer; the unspent budget goes back to the customer.`
        : `A seller failed (${r.reason}). It was not paid. No answer, so the agent refunds the unspent budget to the customer on chain.`,
  });
  await s.refund();
  return r.outcome === "refused" ? "refused" : "refunded";
}

export function attackerKey(): Hex {
  // a public, fixed key: this is the attacker in our own break test, not a secret
  return keccak256(toBytes("earmark demo attacker v1"));
}

export { generatePrivateKey };
