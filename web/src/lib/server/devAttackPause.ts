import "server-only";
import { AppError } from "./errors";
import { devFailureInjectionEnabled } from "./devFailureInjection";

// DEV ONLY. Lets the e2e test hold a steal-key run right after it opens its target request, so a
// third party can act on that request first. Does nothing when NODE_ENV is "production".

type State = { armed: boolean; release?: () => void };
const g = globalThis as unknown as { __earmarkAttackPause?: State };
const state = (g.__earmarkAttackPause ??= { armed: false });

export function DEV_ONLY_armAttackPause() {
  if (!devFailureInjectionEnabled()) throw new AppError("bad-input", "Not found", 404);
  state.armed = true;
}

export function DEV_ONLY_releaseAttackPause() {
  state.armed = false;
  state.release?.();
  state.release = undefined;
}

/** Waits here while armed, until released or `maxMs` passes. Returns at once otherwise. */
export async function DEV_ONLY_attackPausePoint(maxMs = 90_000) {
  if (!devFailureInjectionEnabled() || !state.armed) return;
  console.warn("[dev attack pause] steal-key run held after opening its target request");
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, maxMs);
    state.release = () => {
      clearTimeout(t);
      resolve();
    };
  });
  state.armed = false;
}
