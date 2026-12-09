import { jsonError, parseJsonObject } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { researchFulfil } from "@/lib/server/research";
import { verifySellerCall } from "@/lib/server/sellerAuth";

// The research desk opens its own request with the main vault's payment, answers, and settles.
// Only our agent may call it (HMAC), and only with a mined charge that pays the work order.
export const maxDuration = 300;

export async function POST(req: Request) {
  try {
    rateLimit(req, "research-fulfil", 30);
    const raw = await req.text();
    verifySellerCall(req, raw);
    return Response.json(await researchFulfil(parseJsonObject(raw), new URL(req.url).origin));
  } catch (e) {
    return jsonError(e);
  }
}
