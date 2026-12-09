import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getAddress, isAddress, isHex, keccak256, toBytes, type Address, type Hex } from "viem";
import type { Quote, SellerInfo, SellerName } from "../types";
import { computeRequestId, network } from "./chain";
import { env } from "./env";

// A quote is "<base64url JSON>.<hex HMAC-SHA256 under QUOTE_SECRET>". The server keeps no copy,
// so any instance can check one. Whether it was already used is read from chain, not memory.

export type QuoteKind = "ask" | "x402";

interface Signed {
  kind: QuoteKind;
  vault: Address;
  question: string; // "" for x402: the payer sends the question again and it must hash to promptHash
  customer: Address;
  promptHash: Hex;
  sellers: { name: SellerName; address: Address; listPrice: string }[];
  price: string;
  maxUpstream: string;
  expiry: number; // unix seconds; the token dies with the request it would open
  salt: Hex;
  requestId: Hex;
}

const NAMES: SellerName[] = ["model", "data", "research"];

function mac(body: string): Buffer {
  return createHmac("sha256", env.quoteSecret()).update(`earmark-quote/v1.${body}`).digest();
}

export function signQuote(q: Quote, kind: QuoteKind): string {
  const s: Signed = {
    kind,
    vault: getAddress(q.network.vault),
    question: kind === "ask" ? q.question : "",
    customer: getAddress(q.customer),
    promptHash: q.promptHash as Hex,
    sellers: q.sellers.map((x) => ({ name: x.name, address: getAddress(x.address), listPrice: x.listPrice })),
    price: q.price,
    maxUpstream: q.maxUpstream,
    expiry: q.expiry,
    salt: q.salt as Hex,
    requestId: q.requestId as Hex,
  };
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  return `${body}.${mac(body).toString("hex")}`;
}

export type QuoteCheck = { ok: true; quote: Quote; token: string } | { ok: false; why: string };

/** Checks the MAC and the fields. Says nothing about expiry or use; callers check those. */
export function verifyQuote(token: string, kind: QuoteKind, labels: Record<SellerName, string>): QuoteCheck {
  if (typeof token !== "string" || token.length > 20_000) return { ok: false, why: "not a quote" };
  const m = token.match(/^([A-Za-z0-9_-]+)\.([0-9a-f]{64})$/);
  if (!m) return { ok: false, why: "not a quote" };
  // compare first, then parse, so a bad MAC never reaches the parser
  if (!timingSafeEqual(mac(m[1]), Buffer.from(m[2], "hex"))) return { ok: false, why: "not signed by this server, or changed" };
  let s: Signed;
  try {
    s = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, why: "unreadable" };
  }
  if (s.kind !== kind) return { ok: false, why: `it is an ${s.kind} quote, not an ${kind} quote` };
  if (!isAddress(s.vault) || getAddress(s.vault) !== env.vault()) return { ok: false, why: "it is for another vault" };
  const sellers: SellerInfo[] = s.sellers.map((x) => ({ name: x.name, label: labels[x.name], address: x.address, listPrice: x.listPrice }));
  if (!sellers.every((x) => NAMES.includes(x.name) && isAddress(x.address)) || !isHex(s.salt) || !isHex(s.promptHash)) {
    return { ok: false, why: "malformed" };
  }
  if (kind === "ask" && keccak256(toBytes(s.question)) !== s.promptHash) return { ok: false, why: "malformed" };
  const id = computeRequestId(
    {
      customer: s.customer,
      promptHash: s.promptHash,
      sellers: sellers.map((x) => x.address as Address),
      price: BigInt(s.price),
      maxUpstream: BigInt(s.maxUpstream),
      expiry: BigInt(s.expiry),
      salt: s.salt,
    },
    s.vault,
  );
  if (id !== s.requestId) return { ok: false, why: "its request id does not match its terms" };
  const quote: Quote = {
    quoteId: token,
    question: s.question,
    customer: s.customer,
    promptHash: s.promptHash,
    sellers,
    price: s.price,
    maxUpstream: s.maxUpstream,
    expiry: s.expiry,
    salt: s.salt,
    requestId: s.requestId,
    network: network(s.vault),
  };
  return { ok: true, quote, token };
}
