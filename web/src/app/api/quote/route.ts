import { PRICE, makeAskQuote } from "@/lib/server/agent";
import { clients } from "@/lib/server/chain";
import { assertCustomerFloor, assertRelayerFloor } from "@/lib/server/guards";
import { jsonError, readJson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";

export async function POST(req: Request) {
  try {
    rateLimit(req, "quote", 20);
    // say so before the visitor reads a quote that can't be paid
    await assertRelayerFloor();
    await assertCustomerFloor(clients().main.customer.address, PRICE, "The demo customer");
    const body = await readJson(req);
    const quote = await makeAskQuote(String(body.question ?? ""));
    return Response.json({ quote });
  } catch (e) {
    return jsonError(e);
  }
}
