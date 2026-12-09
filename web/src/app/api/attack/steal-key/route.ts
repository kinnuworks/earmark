import { runStealKey } from "@/lib/server/attack";
import { assertCanStart } from "@/lib/server/guards";
import { jsonError, ndjson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import type { AttackEvent } from "@/lib/types";

export async function POST(req: Request) {
  try {
    rateLimit(req, "attack", 3); // per instance, first layer
    // balances, then this run's count on its vault over the last 1,000 blocks
    await assertCanStart("stealKey");
  } catch (e) {
    return jsonError(e);
  }
  const origin = new URL(req.url).origin;
  return ndjson<AttackEvent>((emit) => runStealKey(origin, emit));
}
