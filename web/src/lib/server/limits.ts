import "server-only";
import { env } from "./env";
import { AppError } from "./errors";

type Store = {
  hits: Map<string, number[]>;
  modelSpend: { day: string; usd: number };
};
const g = globalThis as unknown as { __earmarkLimits?: Store };
const store: Store = (g.__earmarkLimits ??= { hits: new Map(), modelSpend: { day: "", usd: 0 } });

export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip") ?? "local";
}

/** Sliding-window limit per key. Throws rate-limited. */
export function rateLimit(req: Request, bucket: string, limit: number, windowMs = 60_000) {
  const key = `${bucket}:${clientIp(req)}`;
  const now = Date.now();
  const recent = (store.hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= limit) {
    store.hits.set(key, recent);
    const wait = Math.ceil((windowMs - (now - recent[0])) / 1000);
    throw new AppError("rate-limited", `Too many ${bucket} requests from this address. Try again in ${wait}s.`, 429);
  }
  recent.push(now);
  store.hits.set(key, recent);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Throws model-cap once today's real model spend reaches DAILY_MODEL_CAP_USD. */
export function assertModelBudget() {
  const cap = env.dailyModelCapUsd();
  if (store.modelSpend.day !== today()) store.modelSpend = { day: today(), usd: 0 };
  if (store.modelSpend.usd >= cap) {
    throw new AppError(
      "model-cap",
      `Daily model spend cap reached: $${store.modelSpend.usd.toFixed(4)} of $${cap} used today (UTC). The model seller stops until tomorrow.`,
      503,
    );
  }
}

export function recordModelSpend(usd: number) {
  if (store.modelSpend.day !== today()) store.modelSpend = { day: today(), usd: 0 };
  store.modelSpend.usd += usd;
}

export function modelSpendToday() {
  return store.modelSpend.day === today() ? store.modelSpend.usd : 0;
}
