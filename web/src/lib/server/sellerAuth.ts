import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "./env";
import { AppError } from "./errors";

// Our agent signs every seller call: HMAC-SHA256(SELLER_AUTH_SECRET, "<ts>.<body>"), ts in unix ms.
export const SELLER_TS_HEADER = "x-earmark-ts";
export const SELLER_SIG_HEADER = "x-earmark-sig";
export const SELLER_AUTH_MAX_AGE_MS = 60_000;

function mac(ts: string, body: string): Buffer {
  return createHmac("sha256", env.sellerAuthSecret()).update(`${ts}.${body}`).digest();
}

export function signSellerCall(body: string, now = Date.now()): Record<string, string> {
  const ts = String(now);
  return { [SELLER_TS_HEADER]: ts, [SELLER_SIG_HEADER]: mac(ts, body).toString("hex") };
}

/** Throws 401 unless the call carries our agent's fresh HMAC over this exact body. */
export function verifySellerCall(req: Request, body: string, now = Date.now()) {
  const ts = req.headers.get(SELLER_TS_HEADER) ?? "";
  const sig = req.headers.get(SELLER_SIG_HEADER) ?? "";
  if (!/^\d{1,16}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) {
    throw new AppError("unauthorized", "Seller call is not signed by the agent", 401);
  }
  const expected = mac(ts, body);
  // compare first, then check age, so timing says nothing about the signature
  const ok = timingSafeEqual(expected, Buffer.from(sig, "hex"));
  const age = now - Number(ts);
  if (!ok) throw new AppError("unauthorized", "Seller call signature is invalid", 401);
  if (age > SELLER_AUTH_MAX_AGE_MS || age < -SELLER_AUTH_MAX_AGE_MS) {
    throw new AppError("unauthorized", "Seller call is too old (signed more than 60 s ago)", 401);
  }
}
