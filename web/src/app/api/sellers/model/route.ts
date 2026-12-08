import { jsonError, parseJsonObject } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { verifySellerCall } from "@/lib/server/sellerAuth";
import { serveModel } from "@/lib/server/sellers";

// The model seller: runs one model call, prices it from real token usage, signs a receipt.
// Only our agent may call it (HMAC), and only for an open request it is in.
export async function POST(req: Request) {
  try {
    rateLimit(req, "model-seller", 60);
    const raw = await req.text();
    verifySellerCall(req, raw);
    return Response.json(await serveModel(parseJsonObject(raw)));
  } catch (e) {
    return jsonError(e);
  }
}
