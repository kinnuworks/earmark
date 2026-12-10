import { jsonError } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { network } from "@/lib/server/chain";
import { readStats } from "@/lib/server/stats";

// Everything the app's three vaults have done on chain since they were deployed, and what they paid the attacker.
export async function GET(req: Request) {
  try {
    rateLimit(req, "stats", 60);
    return Response.json({ stats: await readStats(), network: network() });
  } catch (e) {
    return jsonError(e);
  }
}
