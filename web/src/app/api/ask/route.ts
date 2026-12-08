import { runAsk, takeQuote } from "@/lib/server/agent";
import { jsonError, ndjson, readJson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import type { TimelineEvent } from "@/lib/types";

export async function POST(req: Request) {
  let quote;
  try {
    rateLimit(req, "ask", 6);
    const body = await readJson(req);
    quote = takeQuote(String(body.quoteId ?? ""));
  } catch (e) {
    return jsonError(e);
  }
  const origin = new URL(req.url).origin;
  return ndjson<TimelineEvent>((emit) => runAsk(quote, origin, emit));
}
