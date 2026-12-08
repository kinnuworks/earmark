import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { isAddress, isHex, keccak256, toBytes, type Address, type Hex, type PrivateKeyAccount } from "viem";
import {
  clients,
  effectivePrice,
  getRequest,
  latestTimestamp,
  receiptTypes,
  remainingBudget,
  sellerSetHash,
  vaultDomain,
} from "./chain";
import { env } from "./env";
import { AppError } from "./errors";
import { assertModelBudget, recordModelSpend } from "./limits";

export const MODEL = "claude-haiku-4-5";
// List rates for claude-haiku-4-5: $1 per million input tokens, $5 per million output tokens.
// 1 tUSD8 base unit = 0.000001 tUSD8, priced 1:1 with USD here, so 1 unit per input token.
const UNITS_PER_INPUT_TOKEN = 1n;
const UNITS_PER_OUTPUT_TOKEN = 5n;
const MAX_TOKENS_CAP = 600;
const MIN_OUTPUT_TOKENS = 64n;

export interface SellerResponse {
  seller: Address;
  response: string; // the exact bytes the seller hashed
  responseHash: Hex;
  amount: string;
  signature: Hex;
  pricing: string;
}

export interface SellerBase {
  requestId: Hex;
  chargeNonce: number;
  sellers: Address[]; // the request's seller set, sorted
}

const g = globalThis as unknown as { __earmarkServed?: Set<string> };
const served = (g.__earmarkServed ??= new Set());

function parseBase(body: Record<string, unknown>): SellerBase {
  const { requestId, chargeNonce, sellers } = body;
  if (typeof requestId !== "string" || !isHex(requestId) || requestId.length !== 66) {
    throw new AppError("bad-input", "requestId must be a bytes32 hex string", 400);
  }
  if (typeof chargeNonce !== "number" || !Number.isSafeInteger(chargeNonce) || chargeNonce < 1) {
    throw new AppError("bad-input", "chargeNonce must be a positive integer", 400);
  }
  if (!Array.isArray(sellers) || sellers.length === 0 || !sellers.every((s) => typeof s === "string" && isAddress(s))) {
    throw new AppError("bad-input", "sellers must be the request's seller set", 400);
  }
  return { requestId: requestId as Hex, chargeNonce, sellers: sellers as Address[] };
}

/** A seller only works for an open, unexpired request it is in, with room left for its list price. */
async function checkCanBePaid(me: PrivateKeyAccount, base: SellerBase): Promise<{ listPrice: bigint; left: bigint }> {
  const [req, now, listPrice, left] = await Promise.all([
    getRequest(base.requestId),
    latestTimestamp(),
    effectivePrice(me.address),
    remainingBudget(base.requestId),
  ]);
  if (req.status !== 1) throw new AppError("seller-failed", "Seller declined: the request is not open on chain", 402);
  if (BigInt(req.expiry) <= now) throw new AppError("seller-failed", "Seller declined: the request has expired", 402);
  if (sellerSetHash(base.sellers) !== req.sellerSetHash) {
    throw new AppError("seller-failed", "Seller declined: seller set does not match the request", 402);
  }
  if (!base.sellers.some((s) => s.toLowerCase() === me.address.toLowerCase())) {
    throw new AppError("seller-failed", "Seller declined: this seller is not in the request's set", 402);
  }
  if (left < listPrice) {
    throw new AppError("seller-failed", `Seller declined: budget left ${left} is below its list price ${listPrice}`, 402);
  }
  const key = `${me.address}:${base.requestId}:${base.chargeNonce}`;
  if (served.has(key)) throw new AppError("seller-failed", "Seller declined: this charge nonce was already served", 409);
  served.add(key);
  return { listPrice, left };
}

async function signReceipt(me: PrivateKeyAccount, base: SellerBase, amount: bigint, response: string, pricing: string): Promise<SellerResponse> {
  const responseHash = keccak256(toBytes(response));
  const signature = await me.signTypedData({
    domain: vaultDomain(),
    types: receiptTypes,
    primaryType: "Receipt",
    message: { requestId: base.requestId, amount, responseHash, chargeNonce: BigInt(base.chargeNonce) },
  });
  return { seller: me.address, response, responseHash, amount: amount.toString(), signature, pricing };
}

// ---------------------------------------------------------------- model seller

let anthropic: Anthropic | null = null;
function client() {
  return (anthropic ??= new Anthropic({ apiKey: env.anthropicKey(), maxRetries: 1, timeout: 45_000 }));
}

export async function serveModel(body: Record<string, unknown>): Promise<SellerResponse> {
  const base = parseBase(body);
  const { system, messages, tools, tool_choice } = body as {
    system?: string;
    messages?: Anthropic.MessageParam[];
    tools?: Anthropic.Tool[];
    tool_choice?: Anthropic.ToolChoice;
  };
  if (!Array.isArray(messages) || messages.length === 0) throw new AppError("bad-input", "messages required", 400);
  const requested = BigInt(Math.min(Math.floor(Number(body.max_tokens ?? 400)) || 400, MAX_TOKENS_CAP));

  assertModelBudget(); // per-instance daily guard
  const me = clients().accounts.modelSeller;
  const { listPrice, left } = await checkCanBePaid(me, base);
  const params = {
    model: MODEL,
    ...(system ? { system } : {}),
    messages,
    ...(tools?.length ? { tools } : {}),
    ...(tool_choice ? { tool_choice } : {}),
  };

  // Durable bound: never start a call whose worst-case price (counted input tokens plus max_tokens
  // of output, at list rates) is above the budget left on chain or the seller's list price. So the
  // model spend for a request never exceeds what the customer locked in the vault for it.
  let counted: number;
  try {
    counted = (await client().messages.countTokens(params)).input_tokens;
  } catch (e) {
    throw providerError(e);
  }
  const inBound = BigInt(Math.ceil(counted * 1.05) + 16); // the count is an estimate; leave a margin
  const ceiling = left < listPrice ? left : listPrice;
  const room = (ceiling - inBound * UNITS_PER_INPUT_TOKEN) / UNITS_PER_OUTPUT_TOKEN;
  const maxTokens = requested < room ? requested : room;
  const worstCase = inBound * UNITS_PER_INPUT_TOKEN + maxTokens * UNITS_PER_OUTPUT_TOKEN;
  if (maxTokens < MIN_OUTPUT_TOKENS) {
    throw new AppError(
      "seller-failed",
      `Seller declined: worst-case price ${inBound * UNITS_PER_INPUT_TOKEN + MIN_OUTPUT_TOKENS * UNITS_PER_OUTPUT_TOKEN} is above the budget left ${left} (list price ${listPrice})`,
      402,
    );
  }

  let msg: Anthropic.Message;
  try {
    msg = await client().messages.create({ ...params, max_tokens: Number(maxTokens) });
  } catch (e) {
    throw providerError(e);
  }

  const inTok = BigInt(msg.usage.input_tokens);
  const outTok = BigInt(msg.usage.output_tokens);
  recordModelSpend(Number(inTok) * 1e-6 + Number(outTok) * 5e-6);
  const cost = inTok * UNITS_PER_INPUT_TOKEN + outTok * UNITS_PER_OUTPUT_TOKEN;
  const amount = cost < listPrice ? cost : listPrice;
  const pricing = `${inTok} in x ${UNITS_PER_INPUT_TOKEN} + ${outTok} out x ${UNITS_PER_OUTPUT_TOKEN} = ${cost} units${cost > listPrice ? `, capped at list price ${listPrice}` : ""} (worst case ${worstCase})`;
  const response = JSON.stringify({
    model: msg.model,
    content: msg.content,
    stop_reason: msg.stop_reason,
    usage: { input_tokens: msg.usage.input_tokens, output_tokens: msg.usage.output_tokens },
  });
  return signReceipt(me, base, amount > 0n ? amount : 1n, response, pricing);
}

function providerError(e: unknown): AppError {
  if (e instanceof Anthropic.RateLimitError) return new AppError("seller-failed", "Model provider rate limited the seller", 502);
  if (e instanceof Anthropic.AuthenticationError) return new AppError("config", "Model seller's API key was rejected", 502);
  if (e instanceof Anthropic.APIError) return new AppError("seller-failed", `Model provider error ${e.status}: ${e.message.slice(0, 200)}`, 502);
  return new AppError("seller-failed", `Model provider unreachable: ${(e as Error).message.slice(0, 200)}`, 502);
}

// ---------------------------------------------------------------- data seller

const UA = "Earmark-demo/0.1 (data seller)";

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new AppError("seller-failed", `Data source answered ${r.status} for ${url}`, 502);
  return r.json();
}

export async function serveData(body: Record<string, unknown>): Promise<SellerResponse> {
  const base = parseBase(body);
  const source = body.source;
  let url: string;
  if (source === "wikipedia") {
    const title = String(body.title ?? "").trim().slice(0, 200);
    if (!title) throw new AppError("bad-input", "title required", 400);
    url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`;
  } else if (source === "fx") {
    const from = String(body.base ?? "USD").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 3) || "USD";
    const to = String(body.symbols ?? "").toUpperCase().replace(/[^A-Z,]/g, "").slice(0, 40);
    url = `https://api.frankfurter.app/latest?from=${from}${to ? `&to=${to}` : ""}`;
  } else {
    throw new AppError("bad-input", "source must be wikipedia or fx", 400);
  }

  const me = clients().accounts.dataSeller;
  const { listPrice } = await checkCanBePaid(me, base);
  const raw = (await getJson(url)) as Record<string, unknown>;
  const data =
    source === "wikipedia"
      ? {
          title: raw.title,
          description: raw.description,
          extract: raw.extract,
          page: (raw.content_urls as { desktop?: { page?: string } })?.desktop?.page,
        }
      : raw;
  const response = JSON.stringify({ source, url, data });
  return signReceipt(me, base, listPrice, response, `fixed list price ${listPrice} units`);
}
