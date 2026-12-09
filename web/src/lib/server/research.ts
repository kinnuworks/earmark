import "server-only";
import type Anthropic from "@anthropic-ai/sdk";
import { isHex, keccak256, parseEventLogs, toBytes, type Hex, type PrivateKeyAccount } from "viem";
import type { Quote, UpstreamEvent } from "../types";
import { RequestSession, textOf } from "./agent";
import {
  APP_NAMES,
  clients,
  computeRequestId,
  effectivePrice,
  getRequest,
  latestTimestamp,
  network,
  researchVault,
  sortAddresses,
  tokenBalance,
  tokenDomain,
  vaultAbi,
} from "./chain";
import { AppError, toAppError } from "./errors";
import { relayTokenTransfer, tokenAuthAbi } from "./relayer";
import { SELLER_TIMEOUT_MS, checkCanBePaid, injectedFailure, parseBase, signReceipt, spoilReceipt, type SellerResponse } from "./sellers";
import { parseWorkOrder, type WorkOrder } from "./workOrder";

// The Earmark research desk: a second Earmark app with its own RequestVault, agent and treasury.
// It is a seller in the main app's set. The main vault's payment to the desk's seller address is
// what opens the desk's own request (the desk's seller address is that request's customer), bound
// to the desk's own seller set and a smaller budget. Every hop is a transaction on chain.

export const RESEARCH_MAX_UPSTREAM = 3_000n; // most the desk spends on its sellers per request
export const RESEARCH_TTL_SECONDS = 300n;
const DESK_SYSTEM =
  "You are a research desk paid per question. Give the key facts and the reasoning behind them in under 90 words, plainly. Say so if you are unsure.";

type ModelBody = { content: Anthropic.ContentBlock[] };

const g = globalThis as unknown as { __earmarkDeskBusy?: Set<string> };
const busy = (g.__earmarkDeskBusy ??= new Set());

function desk(): { me: PrivateKeyAccount } {
  const me = clients().main.researchSeller;
  if (!me) throw new AppError("config", "RESEARCH_SELLER_KEY is not set");
  return { me };
}

/** Step 1, for the main app's agent: a signed work order for the request its payment will open here. */
export async function researchQuote(body: Record<string, unknown>): Promise<SellerResponse> {
  const base = parseBase(body);
  if (base.vault.name !== "main") throw new AppError("bad-input", "The research desk sells only to the main app's vault", 400);
  const question = String(body.question ?? "").trim().slice(0, 2000);
  if (!question) throw new AppError("bad-input", "question required", 400);
  const injected = await injectedFailure("research", SELLER_TIMEOUT_MS.research);
  const { me } = desk();
  const { listPrice } = await checkCanBePaid(me, base);
  const rv = researchVault();
  if (RESEARCH_MAX_UPSTREAM >= listPrice) {
    throw new AppError("config", `The desk's budget ${RESEARCH_MAX_UPSTREAM} must be below its price ${listPrice} on the main vault`);
  }
  if ((await effectivePrice(rv.modelSeller.address, rv.address)) === 0n) {
    throw new AppError("config", `The model seller is not listed on the desk's vault ${rv.address}`);
  }
  const chainNow = await latestTimestamp();
  const wallNow = BigInt(Math.floor(Date.now() / 1000));
  const expiry = (chainNow > wallNow ? chainNow : wallNow) + RESEARCH_TTL_SECONDS;
  const params = {
    customer: me.address,
    promptHash: keccak256(toBytes(question)),
    sellers: sortAddresses([rv.modelSeller.address]),
    price: listPrice,
    maxUpstream: RESEARCH_MAX_UPSTREAM,
    expiry,
    salt: base.requestId,
  };
  const requestId = computeRequestId(params, rv.address);
  const onchainId = await clients().pub.readContract({ address: rv.address, abi: vaultAbi, functionName: "computeRequestId", args: [params] });
  if (onchainId !== requestId) throw new AppError("config", "Local requestId differs from the desk vault's computeRequestId");
  const wo: WorkOrder = {
    kind: "earmark-research-work-order/v1",
    forRequest: base.requestId,
    chargeNonce: base.chargeNonce,
    vault: rv.address,
    requestId,
    customer: me.address,
    price: listPrice.toString(),
    maxUpstream: RESEARCH_MAX_UPSTREAM.toString(),
    sellers: params.sellers,
    expiry: Number(expiry),
    salt: base.requestId,
    promptHash: params.promptHash,
    question,
  };
  const receipt = await signReceipt(
    me,
    base,
    listPrice,
    JSON.stringify(wo),
    `fixed price ${listPrice} units; opens request ${requestId.slice(0, 10)}… on the desk's vault with a budget of ${RESEARCH_MAX_UPSTREAM}`,
  );
  return injected === "bad-receipt" ? spoilReceipt(receipt, base) : receipt;
}

/**
 * Step 2, after the main vault has paid the work order: open the desk's request with exactly that
 * payment, buy what it needs, settle. If it can't answer, refund its request and pass the refund on
 * to the main app's customer.
 */
export async function researchFulfil(body: Record<string, unknown>, origin: string): Promise<{ upstream: UpstreamEvent }> {
  const raw = body.workOrder;
  const chargeTx = body.chargeTx;
  if (typeof raw !== "string" || typeof chargeTx !== "string" || !isHex(chargeTx) || chargeTx.length !== 66) {
    throw new AppError("bad-input", "Send {workOrder, chargeTx}", 400);
  }
  let wo: WorkOrder;
  try {
    wo = parseWorkOrder(raw);
  } catch (e) {
    throw new AppError("seller-failed", `Desk declined: ${toAppError(e).message}`, 402);
  }
  const { me } = desk();
  const main = clients().main;
  const rv = researchVault();
  const { pub } = clients();
  const lower = (a: string) => a.toLowerCase();
  if (lower(wo.vault) !== lower(rv.address) || lower(wo.customer) !== lower(me.address) || wo.salt !== wo.forRequest) {
    throw new AppError("seller-failed", "Desk declined: this work order is not one of the desk's", 402);
  }
  const terms = { customer: wo.customer, promptHash: wo.promptHash, sellers: wo.sellers, price: BigInt(wo.price), maxUpstream: BigInt(wo.maxUpstream), expiry: BigInt(wo.expiry), salt: wo.salt };
  if (computeRequestId(terms, rv.address) !== wo.requestId) throw new AppError("seller-failed", "Desk declined: the work order's request id does not match its terms", 402);

  // payment first: the main vault must have paid the desk exactly this work order
  const rc = await pub.getTransactionReceipt({ hash: chargeTx as Hex }).catch(() => null);
  if (!rc || rc.status !== "success") throw new AppError("seller-failed", `Desk declined: no mined transaction ${chargeTx}`, 402);
  const paid = parseEventLogs({ abi: vaultAbi, logs: rc.logs.filter((l) => lower(l.address) === lower(main.address)) }).find((e) => {
    if (e.eventName !== "Charged") return false;
    const a = e.args as { requestId: Hex; seller: string; amount: bigint; responseHash: Hex; chargeNonce: bigint };
    return a.requestId === wo.forRequest && lower(a.seller) === lower(me.address) && a.amount === BigInt(wo.price) && a.responseHash === keccak256(toBytes(raw)) && a.chargeNonce === BigInt(wo.chargeNonce);
  });
  if (!paid) throw new AppError("seller-failed", "Desk declined: that transaction does not pay this work order on the main vault", 402);

  // one request per work order
  if (busy.has(wo.requestId) || (await getRequest(wo.requestId, rv.address)).status !== 0) {
    throw new AppError("seller-failed", "Desk declined: this work order was already fulfilled", 409);
  }
  busy.add(wo.requestId);

  const upstream: UpstreamEvent = {
    type: "upstream",
    app: APP_NAMES.research,
    vault: rv.address,
    requestId: wo.requestId,
    customer: me.address,
    price: wo.price,
    maxUpstream: wo.maxUpstream,
    fundedByTx: chargeTx,
    charges: [],
    status: "Not opened",
    ledgerUrl: `/request/${wo.requestId}?b=${rc.blockNumber}`,
  };
  const modelPrice = await effectivePrice(rv.modelSeller.address, rv.address);
  const quote: Quote = {
    quoteId: `desk:${wo.requestId}`,
    question: wo.question,
    customer: me.address,
    promptHash: wo.promptHash,
    sellers: [{ name: "model", label: "Model seller", address: rv.modelSeller.address, listPrice: modelPrice.toString() }],
    price: wo.price,
    maxUpstream: wo.maxUpstream,
    expiry: wo.expiry,
    salt: wo.salt,
    requestId: wo.requestId,
    network: network(rv.address),
  };
  const s = new RequestSession(quote, origin, (e) => {
    if (e.type === "payment") {
      upstream.openTx = e.txHash;
      upstream.status = "Open";
    }
    if (e.type === "purchase") upstream.charges.push({ label: e.label, seller: e.sellerAddress, amount: e.amount, outcome: e.outcome, reason: e.reason, txHash: e.txHash });
    if (e.type === "close") upstream.settle = { kind: e.kind, txHash: e.txHash, revenue: e.revenue, upstream: e.upstream, margin: e.margin };
  }, rv);

  let opened = false;
  try {
    await s.open(); // the desk's seller signs a payment of exactly what it was paid, to the desk's vault
    opened = true;
    const r = await s.buy("model", { system: DESK_SYSTEM, messages: [{ role: "user", content: wo.question }], max_tokens: 300 }, "Desk model call", "on the desk's own request");
    if (r.outcome !== "charged") throw new AppError("seller-failed", `the desk's model call was ${r.outcome}: ${r.reason}`);
    const text = textOf((r.body as ModelBody).content);
    if (!text) throw new AppError("seller-failed", "the desk's model call returned no text");
    await s.close();
    upstream.answer = text;
    upstream.status = "Closed";
  } catch (e) {
    upstream.error = toAppError(e).message;
    let back = BigInt(wo.price); // what the desk holds of this payment
    if (opened) {
      try {
        await s.refund();
        upstream.status = "Refunded";
        back = BigInt(upstream.settle!.margin); // a refund's "margin" is what came back to the desk
      } catch (e2) {
        upstream.error += `; refund failed: ${toAppError(e2).message}`;
        back = 0n;
      }
    }
    if (back > 0n) {
      try {
        upstream.forward = await returnToCustomer(me, wo, back);
      } catch (e3) {
        upstream.error += `; returning ${back} units to the customer failed: ${toAppError(e3).message}`;
      }
    }
  } finally {
    busy.delete(wo.requestId);
  }
  return { upstream };
}

export const transferWithAuthorizationTypes = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** The token nonce for the desk returning a failed request's money: one return per desk request. */
export function returnNonce(deskRequestId: Hex): Hex {
  return keccak256(toBytes(`earmark research desk return ${deskRequestId}`));
}

/** The desk's seller signs a tUSD8 transfer to the main app's customer; the relayer submits it. */
async function returnToCustomer(me: PrivateKeyAccount, wo: WorkOrder, value: bigint) {
  const main = clients().main;
  const to = (await getRequest(wo.forRequest, main.address)).customer;
  const have = await tokenBalance(me.address);
  if (have < value) throw new AppError("chain", `the desk's seller holds ${have} units, less than the ${value} it owes back`);
  const validBefore = (await latestTimestamp()) + 600n;
  const nonce = returnNonce(wo.requestId);
  const signature = await me.signTypedData({
    domain: tokenDomain(),
    types: transferWithAuthorizationTypes,
    primaryType: "TransferWithAuthorization",
    message: { from: me.address, to, value, validAfter: 0n, validBefore, nonce },
  });
  const { hash, receipt } = await relayTokenTransfer([me.address, to, value, 0n, validBefore, nonce, signature]);
  const moved = parseEventLogs({ abi: tokenAuthAbi, logs: receipt.logs }).some((e) => {
    if (e.eventName !== "Transfer") return false;
    const a = e.args as { from: string; to: string; value: bigint };
    return a.from.toLowerCase() === me.address.toLowerCase() && a.to.toLowerCase() === to.toLowerCase() && a.value === value;
  });
  if (!moved) throw new AppError("chain", `transferWithAuthorization mined without the expected Transfer (tx ${hash})`);
  return { txHash: hash, to, amount: value.toString() };
}
