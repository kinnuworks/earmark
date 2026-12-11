import "server-only";
// x402 v1, "exact" scheme on EVM, with one difference: the payer signs tUSD8's
// ReceiveWithAuthorization (only the vault can redeem it) and the nonce must be the requestId,
// so the signature can only open the one request it was quoted for.
import { getAddress, isAddress, isHex, keccak256, toBytes, type Address, type Hex } from "viem";
import type { Quote } from "../types";
import { SELLER_LABELS, TTL_SECONDS, makeQuote, type CustomerPayment } from "./agent";
import { assertTokenDomain, clients, getRequest, latestTimestamp, receiveWithAuthorizationTypes, tokenBalance, tokenDomain } from "./chain";
import { env } from "./env";
import { signQuote, verifyQuote } from "./quoteToken";

export const X402_VERSION = 1;
export const X402_NETWORK = "aevum-testnet";
// leave the relayer time to get payAndOpen mined before the authorization runs out
const MIN_VALID_SECONDS = 15n;

/** Spec error codes (x402 v1, section 9), plus one for a nonce that isn't an open quote. */
export type X402ErrorCode =
  | "insufficient_funds"
  | "invalid_exact_evm_payload_authorization_valid_after"
  | "invalid_exact_evm_payload_authorization_valid_before"
  | "invalid_exact_evm_payload_authorization_value"
  | "invalid_exact_evm_payload_authorization_nonce"
  | "invalid_exact_evm_payload_signature"
  | "invalid_exact_evm_payload_recipient_mismatch"
  | "invalid_network"
  | "invalid_payload"
  | "invalid_scheme"
  | "invalid_x402_version"
  | "invalid_transaction_state";

export class X402Error extends Error {
  constructor(
    public code: X402ErrorCode,
    message: string,
    public quote?: Quote,
  ) {
    super(message);
  }
}

export interface PaymentRequirements {
  scheme: "exact";
  network: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  outputSchema: null;
  payTo: Address;
  maxTimeoutSeconds: number;
  asset: Address;
  extra: {
    name: string;
    version: string;
    chainId: number;
    primaryType: "ReceiveWithAuthorization";
    requestId: string;
    sellerSet: string[];
    maxUpstream: string;
    expiry: number;
    salt: string;
    promptHash: string;
    quote: string;
  };
}

// ---------------------------------------------------------------- quotes, signed (no server state)

// A payment with less than this left on its quote is refused: the run can take a few minutes.
export const MIN_QUOTE_LEFT_SECONDS = 300n;

/** Quotes one question for an outside payer. The quote is signed; the server keeps nothing. */
export async function issue(question: string, payer: Address): Promise<Quote> {
  return makeQuote(question, { customer: payer });
}

export function requirements(quote: Quote, resource: string): PaymentRequirements {
  return {
    scheme: "exact",
    network: X402_NETWORK,
    maxAmountRequired: quote.price,
    resource,
    description: "One answer to your question. The payment opens a budget for this request only; unspent budget is the seller's margin.",
    mimeType: "application/json",
    outputSchema: null,
    payTo: env.vault(),
    maxTimeoutSeconds: Number(TTL_SECONDS),
    asset: env.token(),
    extra: {
      name: "tUSD8",
      version: "2",
      chainId: env.chainId(),
      primaryType: "ReceiveWithAuthorization",
      requestId: quote.requestId,
      sellerSet: quote.sellers.map((s) => s.address),
      maxUpstream: quote.maxUpstream,
      expiry: quote.expiry,
      salt: quote.salt,
      promptHash: quote.promptHash,
      // send this back as payload.quote: any server instance can check it
      quote: signQuote(quote, "x402"),
    },
  };
}

export function paymentRequired(error: string, accepts: PaymentRequirements[], errorDetail?: string, headers?: HeadersInit): Response {
  return Response.json({ x402Version: X402_VERSION, error, ...(errorDetail ? { errorDetail } : {}), accepts }, { status: 402, headers });
}

export function encodeHeader(v: unknown): string {
  return Buffer.from(JSON.stringify(v)).toString("base64");
}

export function parsePayer(v: unknown): Address | null {
  return typeof v === "string" && isAddress(v.trim()) ? getAddress(v.trim()) : null;
}

// ---------------------------------------------------------------- verify an X-PAYMENT header

const uint = (v: unknown) => (typeof v === "string" && /^\d{1,78}$/.test(v) ? BigInt(v) : null);

/** Checks the payment against its open quote. Throws X402Error; never submits anything. */
export async function verifyPayment(header: string, question: string): Promise<{ quote: Quote; payment: CustomerPayment; from: Address }> {
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    if (!p || typeof p !== "object") throw new Error();
  } catch {
    throw new X402Error("invalid_payload", "X-PAYMENT is not base64-encoded JSON");
  }
  if (p.x402Version !== X402_VERSION) throw new X402Error("invalid_x402_version", `Only x402Version ${X402_VERSION} is supported`);
  if (p.scheme !== "exact") throw new X402Error("invalid_scheme", 'Only the "exact" scheme is supported');
  if (p.network !== X402_NETWORK) throw new X402Error("invalid_network", `Only ${X402_NETWORK} is supported`);

  const payload = (p.payload ?? {}) as { signature?: unknown; authorization?: Record<string, unknown>; quote?: unknown };
  const a = payload.authorization ?? {};
  const value = uint(a.value), validAfter = uint(a.validAfter), validBefore = uint(a.validBefore);
  if (
    !isHex(payload.signature) ||
    typeof a.from !== "string" || !isAddress(a.from) ||
    typeof a.to !== "string" || !isAddress(a.to) ||
    value === null || validAfter === null || validBefore === null ||
    !isHex(a.nonce) || a.nonce.length !== 66
  ) {
    throw new X402Error("invalid_payload", "payload needs signature and authorization {from, to, value, validAfter, validBefore, nonce}");
  }
  const from = getAddress(a.from);
  const nonce = a.nonce as Hex;
  const signature = payload.signature as Hex;

  if (typeof payload.quote !== "string" || !payload.quote) {
    throw new X402Error("invalid_payload", "payload.quote is required: send back accepts[0].extra.quote unchanged");
  }
  const checked = verifyQuote(payload.quote, "x402", SELLER_LABELS);
  if (!checked.ok) throw new X402Error("invalid_payload", `payload.quote can't be used: ${checked.why}`);
  const quote: Quote = { ...checked.quote, question: question.trim() };
  if (nonce.toLowerCase() !== quote.requestId.toLowerCase()) {
    throw new X402Error("invalid_exact_evm_payload_authorization_nonce", "The nonce is not the requestId of this quote", quote);
  }
  if (keccak256(toBytes(question.trim())) !== quote.promptHash) {
    throw new X402Error("invalid_exact_evm_payload_authorization_nonce", "The nonce is the requestId of a different question", quote);
  }
  if (from !== getAddress(quote.customer)) throw new X402Error("invalid_payload", "authorization.from is not the payer this requestId was quoted for", quote);
  if (getAddress(a.to) !== env.vault()) throw new X402Error("invalid_exact_evm_payload_recipient_mismatch", `authorization.to must be the vault ${env.vault()}`, quote);
  if (value !== BigInt(quote.price)) throw new X402Error("invalid_exact_evm_payload_authorization_value", `authorization.value must be exactly ${quote.price}`, quote);

  const now = await latestTimestamp();
  if (BigInt(quote.expiry) < now + MIN_QUOTE_LEFT_SECONDS) {
    throw new X402Error("invalid_exact_evm_payload_authorization_nonce", `This quote has less than ${MIN_QUOTE_LEFT_SECONDS} s left (expiry ${quote.expiry}, chain time ${now}); ask again for a new one`);
  }
  // one payment per quote, read from chain so every instance agrees. Anyone may relay the payer's signed payAndOpen,
  // so a request that is open with nothing spent yet was paid by this payer but not served: serve it. Closed,
  // refunded or already spending means it was served.
  const onchain = await getRequest(quote.requestId as Hex);
  const openUnserved = onchain.status === 1 && onchain.spent === 0n && getAddress(onchain.customer) === from;
  if (onchain.status !== 0 && !openUnserved) throw new X402Error("invalid_exact_evm_payload_authorization_nonce", "This requestId was already paid");
  if (validAfter >= now) throw new X402Error("invalid_exact_evm_payload_authorization_valid_after", `authorization.validAfter ${validAfter} is not before chain time ${now}`, quote);
  if (validBefore <= now + MIN_VALID_SECONDS) {
    throw new X402Error("invalid_exact_evm_payload_authorization_valid_before", `authorization.validBefore ${validBefore} has passed or ends within ${MIN_VALID_SECONDS}s (chain time ${now})`, quote);
  }

  await assertTokenDomain();
  const ok = await clients().pub.verifyTypedData({
    address: from,
    domain: tokenDomain(),
    types: receiveWithAuthorizationTypes,
    primaryType: "ReceiveWithAuthorization",
    message: { from, to: env.vault(), value, validAfter, validBefore, nonce },
    signature,
  });
  if (!ok) throw new X402Error("invalid_exact_evm_payload_signature", "The signature does not recover to authorization.from for tUSD8's ReceiveWithAuthorization", quote);

  const balance = openUnserved ? value : await tokenBalance(from);
  if (balance < value) throw new X402Error("insufficient_funds", `${from} holds ${balance} tUSD8 units; this request costs ${quote.price}`, quote);

  return { quote, from, payment: { from, validAfter, validBefore, signature } };
}
