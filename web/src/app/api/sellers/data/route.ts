import { jsonError, parseJsonObject } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import { verifySellerCall } from "@/lib/server/sellerAuth";
import { serveData } from "@/lib/server/sellers";

// The data seller: fetches public data (no key), fixed price, signs a receipt.
// Only our agent may call it (HMAC), and only for an open request it is in.
export async function POST(req: Request) {
  try {
    rateLimit(req, "data-seller", 60);
    const raw = await req.text();
    verifySellerCall(req, raw);
    return Response.json(await serveData(parseJsonObject(raw)));
  } catch (e) {
    return jsonError(e);
  }
}
