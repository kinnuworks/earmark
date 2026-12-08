import { runStealKey } from "@/lib/server/attack";
import { jsonError, ndjson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import type { AttackEvent } from "@/lib/types";

export async function POST(req: Request) {
  try {
    rateLimit(req, "attack", 3);
  } catch (e) {
    return jsonError(e);
  }
  const origin = new URL(req.url).origin;
  return ndjson<AttackEvent>((emit) => runStealKey(origin, emit));
}
