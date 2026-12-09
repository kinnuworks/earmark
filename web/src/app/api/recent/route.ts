import { network } from "@/lib/server/chain";
import { jsonError } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { latestClosed } from "@/lib/server/recent";

// The newest request closed on the main vault in the last 1,000 blocks, or null. Read from chain.
export async function GET(req: Request) {
  try {
    rateLimit(req, "recent", 60);
    return Response.json({ request: await latestClosed(), network: network() });
  } catch (e) {
    return jsonError(e);
  }
}
