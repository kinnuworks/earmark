import "server-only";
import { AppError } from "./errors";

// DEV ONLY. Lets the e2e tests make a seller fail on purpose, so the refund path runs for real.
// It does nothing when NODE_ENV is "production": the route answers 404 and nothing is ever queued.

export type FailureTarget = "model" | "data" | "research" | "research-model";
export type FailureMode = "error" | "timeout" | "bad-receipt";

export const FAILURE_TARGETS: FailureTarget[] = ["model", "data", "research", "research-model"];
export const FAILURE_MODES: FailureMode[] = ["error", "timeout", "bad-receipt"];

type Pending = { mode: FailureMode; skip: number };
const g = globalThis as unknown as { __earmarkDevFailures?: Map<FailureTarget, Pending> };
const pending = (g.__earmarkDevFailures ??= new Map());

export function devFailureInjectionEnabled(): boolean {
  return process.env.NODE_ENV !== "production";
}

/** Queues one failure: the target's next call after `skip` good ones fails in `mode`. Replaces anything queued. */
export function DEV_ONLY_injectSellerFailure(target: FailureTarget, mode: FailureMode, skip: number) {
  if (!devFailureInjectionEnabled()) throw new AppError("bad-input", "Not found", 404);
  pending.clear();
  pending.set(target, { mode, skip });
}

export function DEV_ONLY_clearSellerFailures() {
  pending.clear();
}

/** Called by each seller on every call. Returns the mode to fail in this time, once; null otherwise. */
export function DEV_ONLY_takeSellerFailure(target: FailureTarget): FailureMode | null {
  if (!devFailureInjectionEnabled()) return null;
  const p = pending.get(target);
  if (!p) return null;
  if (p.skip > 0) {
    p.skip -= 1;
    return null;
  }
  pending.delete(target);
  console.warn(`[dev failure injection] ${target} seller fails this call: ${p.mode}`);
  return p.mode;
}

// DEV ONLY. RPC flakes for the relayer's sends, so the resend path runs for real in the e2e tests.
// "after-broadcast": the signed tx goes out, then the send reports an error (the case a naive retry would double).
// "before-broadcast": the send fails without anything going out.
export type RpcFlake = "after-broadcast" | "before-broadcast";
export const RPC_FLAKES: RpcFlake[] = ["after-broadcast", "before-broadcast"];
const gf = globalThis as unknown as { __earmarkRpcFlakes?: RpcFlake[] };
const flakes = (gf.__earmarkRpcFlakes ??= []);

export function DEV_ONLY_queueRpcFlakes(modes: RpcFlake[]) {
  if (!devFailureInjectionEnabled()) throw new AppError("bad-input", "Not found", 404);
  flakes.splice(0, flakes.length, ...modes);
}

export function DEV_ONLY_pendingRpcFlakes(): RpcFlake[] {
  return [...flakes];
}

/** Called by the relayer before each raw send. Returns the flake for this send, once; null otherwise. */
export function DEV_ONLY_takeRpcFlake(): RpcFlake | null {
  if (!devFailureInjectionEnabled() || !flakes.length) return null;
  const f = flakes.shift()!;
  console.warn(`[dev failure injection] relayer send flakes: ${f}`);
  return f;
}
