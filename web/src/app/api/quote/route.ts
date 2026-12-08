import { makeQuote } from "@/lib/server/agent";
import { jsonError, readJson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";

export async function POST(req: Request) {
  try {
    rateLimit(req, "quote", 20);
    const body = await readJson(req);
    const quote = await makeQuote(String(body.question ?? ""));
    return Response.json({ quote });
  } catch (e) {
    return jsonError(e);
  }
}
