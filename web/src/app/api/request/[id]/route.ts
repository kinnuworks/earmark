import { jsonError } from "@/lib/server/http";
import { readLedger } from "@/lib/server/ledger";
import { rateLimit } from "@/lib/server/limits";

export async function GET(req: Request, ctx: RouteContext<"/api/request/[id]">) {
  try {
    rateLimit(req, "ledger", 60);
    const { id } = await ctx.params;
    const b = new URL(req.url).searchParams.get("b");
    return Response.json(await readLedger(id, b));
  } catch (e) {
    return jsonError(e);
  }
}
