import { runAsk, takeQuote, type AskRoute } from "@/lib/server/agent";
import { assertCanStart } from "@/lib/server/guards";
import { jsonError, ndjson, readJson } from "@/lib/server/http";
import { rateLimit } from "@/lib/server/limits";
import type { TimelineEvent } from "@/lib/types";

export async function POST(req: Request) {
  let quote;
  let route: AskRoute = "auto";
  try {
    rateLimit(req, "ask", 6); // per instance, first layer
    const body = await readJson(req);
    if (body.route === "research") route = "research";
    quote = await takeQuote(String(body.quoteId ?? ""));
    // balances, then the count of paid questions on chain over the last 1,000 blocks
    await assertCanStart("ask");
  } catch (e) {
    return jsonError(e);
  }
  const origin = new URL(req.url).origin;
  return ndjson<TimelineEvent>((emit) => runAsk(quote, origin, emit, undefined, route));
}
