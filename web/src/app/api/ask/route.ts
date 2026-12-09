import { runAsk, takeQuote, type AskRoute } from "@/lib/server/agent";
import { jsonError, ndjson, readJson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import type { TimelineEvent } from "@/lib/types";

export async function POST(req: Request) {
  let quote;
  let route: AskRoute = "auto";
  try {
    rateLimit(req, "ask", 6);
    const body = await readJson(req);
    if (body.route === "research") route = "research";
    quote = takeQuote(String(body.quoteId ?? ""));
  } catch (e) {
    return jsonError(e);
  }
  const origin = new URL(req.url).origin;
  return ndjson<TimelineEvent>((emit) => runAsk(quote, origin, emit, undefined, route));
}
