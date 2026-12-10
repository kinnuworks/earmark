import { runAsk } from "@/lib/server/agent";
import { network } from "@/lib/server/chain";
import { AppError } from "@/lib/server/errors";
import { jsonError, readJson } from "@/lib/server/http";
import { assertChainLive, assertNotBusy, assertRelayerFloor } from "@/lib/server/guards";
import { assertModelBudget, rateLimit } from "@/lib/server/limits";
import {
  X402Error,
  X402_NETWORK,
  encodeHeader,
  issue,
  parsePayer,
  paymentRequired,
  requirements,
  verifyPayment,
  type PaymentRequirements,
} from "@/lib/server/x402";
import type { TimelineEvent } from "@/lib/types";

// Another agent buys one answer: POST {question, payer} -> 402 with the quote,
// then the same POST with an X-PAYMENT header -> 200 with the answer and the receipts.
export const maxDuration = 300;

const EXPOSE = { "access-control-expose-headers": "X-PAYMENT-RESPONSE" };

export async function POST(req: Request) {
  try {
    rateLimit(req, "x402", 20); // per instance, first layer
  } catch (e) {
    return jsonError(e);
  }
  const url = new URL(req.url);
  const origin = url.origin;
  const resource = `${origin}${url.pathname}`;
  const body = await readJson(req);
  const question = String(body.question ?? "");
  const payerHint = parsePayer(body.payer ?? req.headers.get("x-payer"));
  const header = req.headers.get("x-payment");

  // fresh requirements for an error reply, when we can quote one
  const acceptsFor = async (quoteFromError?: PaymentRequirements): Promise<PaymentRequirements[]> => {
    if (quoteFromError) return [quoteFromError];
    if (!question.trim() || !payerHint) return [];
    try {
      return [requirements(await issue(question, payerHint), resource)];
    } catch {
      return [];
    }
  };

  if (!header) {
    try {
      if (!payerHint) {
        throw new AppError("bad-input", "Send {question, payer}: payer is the address that will sign the payment (the requestId, and so the nonce, depends on it)", 400);
      }
      const quote = await issue(question, payerHint);
      return paymentRequired("X-PAYMENT header is required", [requirements(quote, resource)]);
    } catch (e) {
      return jsonError(e);
    }
  }

  let verified;
  try {
    // checks our signed quote, the payment and, on chain, that this requestId was never opened
    verified = await verifyPayment(header, question);
  } catch (e) {
    if (e instanceof X402Error) {
      return paymentRequired(e.code, await acceptsFor(e.quote && requirements(e.quote, resource)), e.message);
    }
    return jsonError(e);
  }

  const { quote, payment, from } = verified;
  try {
    assertModelBudget(); // per instance
    await assertRelayerFloor();
    // x402 opens by outside payers on chain over the last 1,000 blocks, shared by every instance
    await assertChainLive();
    await assertNotBusy("x402");
  } catch (e) {
    return jsonError(e);
  }

  const events: TimelineEvent[] = [];
  await runAsk(quote, origin, (e) => events.push(e), payment);

  const paid = events.find((e) => e.type === "payment");
  const errors = events.filter((e) => e.type === "error");
  if (!paid) {
    // payAndOpen never mined: nothing moved, so the same payment can be sent again
    const first = errors[0];
    if (first?.code === "relayer-out-of-gas" || first?.code === "model-cap" || first?.code === "config") {
      return Response.json({ error: first.message, code: first.code, detail: first.detail }, { status: 503 });
    }
    const reason = first?.code === "customer-no-funds" ? "insufficient_funds" : "invalid_transaction_state";
    const settle = { success: false, errorReason: reason, transaction: "", network: X402_NETWORK, payer: from };
    return paymentRequired(reason, [requirements(quote, resource)], first?.message ?? "payAndOpen did not go through", {
      "X-PAYMENT-RESPONSE": encodeHeader(settle),
      ...EXPOSE,
    });
  }

  const net = network();
  const done = events.find((e) => e.type === "done");
  const close = events.find((e) => e.type === "close");
  const answer = events.find((e) => e.type === "answer");
  const purchases = events.filter((e) => e.type === "purchase");
  const settle = { success: true, transaction: paid.txHash, network: X402_NETWORK, payer: from };
  const tx = (h?: string) => (h ? `${net.explorer}/tx/${h}` : undefined);

  const result = {
    requestId: quote.requestId,
    payer: from,
    final: done?.final ?? "error",
    answer: answer?.text ?? null,
    transactions: {
      payAndOpen: paid.txHash,
      charges: purchases.map((p) => ({
        seller: p.seller,
        label: p.label,
        amount: p.amount,
        outcome: p.outcome,
        reason: p.reason,
        txHash: p.txHash,
      })),
      settle: close ? { kind: close.kind, txHash: close.txHash } : null,
    },
    pnl: close
      ? { revenue: close.revenue, upstream: close.upstream, margin: close.margin, chargedSum: close.chargedSum, balanced: close.balanced }
      : null,
    ledgerUrl: done?.ledgerUrl ? `${origin}${done.ledgerUrl}` : undefined,
    links: {
      payAndOpen: tx(paid.txHash),
      charges: purchases.map((p) => tx(p.txHash)).filter(Boolean),
      settle: tx(close?.txHash),
    },
    network: net,
    errors: errors.length ? errors.map((e) => ({ code: e.code, message: e.message })) : undefined,
  };
  // paid, but no answer: the unspent budget was refunded on chain
  const status = result.final === "answered" ? 200 : 502;
  return Response.json(result, { status, headers: { "X-PAYMENT-RESPONSE": encodeHeader(settle), ...EXPOSE } });
}
