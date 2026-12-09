import { jsonError } from "@/lib/server/http";
import { readLedger } from "@/lib/server/ledger";
import { rateLimit } from "@/lib/server/limits";
import { pnlCsv, pnlFocus } from "@/lib/server/pnl";

// Per-request P&L as a download, built only from the vault's events: ?format=csv or ?format=focus.
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    rateLimit(req, "ledger", 60);
    const { id } = await ctx.params;
    const url = new URL(req.url);
    const format = url.searchParams.get("format");
    const ledger = await readLedger(id, url.searchParams.get("b"));
    const short = id.slice(0, 10);
    if (format === "csv") {
      return new Response(pnlCsv(ledger), {
        headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="earmark-pnl-${short}.csv"` },
      });
    }
    if (format === "focus") {
      return new Response(JSON.stringify(pnlFocus(ledger), null, 2), {
        headers: { "content-type": "application/json; charset=utf-8", "content-disposition": `attachment; filename="earmark-focus-${short}.json"` },
      });
    }
    return Response.json({ error: "format must be csv or focus", code: "bad-input" }, { status: 400 });
  } catch (e) {
    return jsonError(e);
  }
}
