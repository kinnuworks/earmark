import {
  DEV_ONLY_clearSellerFailures,
  DEV_ONLY_injectSellerFailure,
  FAILURE_MODES,
  FAILURE_TARGETS,
  devFailureInjectionEnabled,
  type FailureMode,
  type FailureTarget,
} from "@/lib/server/devFailureInjection";
import { readJson } from "@/lib/server/http";

// DEV ONLY: queue one seller failure for the e2e tests. 404 when NODE_ENV is production.
export async function POST(req: Request) {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  const body = await readJson(req);
  const target = body.target as FailureTarget;
  const mode = body.mode as FailureMode;
  const skip = Number(body.skip ?? 0);
  if (!FAILURE_TARGETS.includes(target) || !FAILURE_MODES.includes(mode) || !Number.isSafeInteger(skip) || skip < 0) {
    return Response.json({ error: `target must be one of ${FAILURE_TARGETS.join(", ")}; mode one of ${FAILURE_MODES.join(", ")}; skip >= 0` }, { status: 400 });
  }
  DEV_ONLY_injectSellerFailure(target, mode, skip);
  return Response.json({ queued: { target, mode, skip }, devOnly: true });
}

export async function DELETE() {
  if (!devFailureInjectionEnabled()) return new Response("Not found", { status: 404 });
  DEV_ONLY_clearSellerFailures();
  return Response.json({ cleared: true });
}
