import { jsonError, parseJsonObject } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { researchQuote } from "@/lib/server/research";
import { verifySellerCall } from "@/lib/server/sellerAuth";

// The research desk, as a seller to the main app: quotes a signed work order for one question.
// Only our agent may call it (HMAC), and only for an open request the desk is in.
export async function POST(req: Request) {
  try {
    rateLimit(req, "research-quote", 30);
    const raw = await req.text();
    verifySellerCall(req, raw);
    return Response.json(await researchQuote(parseJsonObject(raw)));
  } catch (e) {
    return jsonError(e);
  }
}
