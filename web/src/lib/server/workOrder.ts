import "server-only";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { AppError } from "./errors";

/**
 * What the research desk sells the main app: the exact request that the main app's payment will
 * open on the desk's own vault. Its hash is the responseHash in the desk's receipt, so the main
 * vault's Charged event commits to it.
 */
export interface WorkOrder {
  kind: "earmark-research-work-order/v1";
  forRequest: Hex; // the main app's request that pays for this
  chargeNonce: number;
  vault: Address; // the desk's vault
  requestId: Hex; // the request the payment opens there
  customer: Address; // the desk's seller address, which the main vault pays
  price: string; // = the main vault's charge to the desk
  maxUpstream: string; // most the desk may spend on its own sellers; below the price
  sellers: Address[]; // the desk's seller set, sorted
  expiry: number;
  salt: Hex; // = forRequest, so the desk's request names the one that paid for it on chain
  promptHash: Hex;
  question: string;
}

const bytes32 = (v: unknown): v is Hex => typeof v === "string" && isHex(v) && v.length === 66;
const units = (v: unknown): v is string => typeof v === "string" && /^\d{1,30}$/.test(v);

export function parseWorkOrder(raw: string): WorkOrder {
  let w: Record<string, unknown>;
  try {
    w = JSON.parse(raw);
  } catch {
    throw new AppError("bad-input", "work order is not JSON", 400);
  }
  const ok =
    w &&
    w.kind === "earmark-research-work-order/v1" &&
    bytes32(w.forRequest) &&
    typeof w.chargeNonce === "number" &&
    Number.isSafeInteger(w.chargeNonce) &&
    typeof w.vault === "string" &&
    isAddress(w.vault) &&
    bytes32(w.requestId) &&
    typeof w.customer === "string" &&
    isAddress(w.customer) &&
    units(w.price) &&
    units(w.maxUpstream) &&
    Array.isArray(w.sellers) &&
    w.sellers.length > 0 &&
    w.sellers.every((a) => typeof a === "string" && isAddress(a)) &&
    typeof w.expiry === "number" &&
    bytes32(w.salt) &&
    bytes32(w.promptHash) &&
    typeof w.question === "string";
  if (!ok) throw new AppError("bad-input", "work order is missing fields or has malformed ones", 400);
  return {
    ...(w as unknown as WorkOrder),
    vault: getAddress(w.vault as string),
    customer: getAddress(w.customer as string),
    sellers: (w.sellers as string[]).map((a) => getAddress(a)),
  };
}
