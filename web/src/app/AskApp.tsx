"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { AddrLink, Box, Money, NetworkNote, TxLink } from "@/components/bits";
import { ApiError, postJson, streamPost } from "@/components/stream";
import { Timeline } from "@/components/Timeline";
import { sampleEvents, sampleQuote } from "@/lib/fixtures";
import { UI_STATES, type NetworkInfo, type Quote, type TimelineEvent, type UiState } from "@/lib/types";

const SUGGESTIONS = [
  "What is 100 US dollars in euros today?",
  "Who designed the Sydney Opera House, and when did it open?",
  "In two sentences: why should an AI agent's spending key hold no money?",
];

export function AskApp() {
  const params = useSearchParams();
  const preview = params.get("state") as UiState | null;
  const isPreview = preview !== null && UI_STATES.includes(preview);

  const [state, setState] = useState<UiState>("idle");
  const [question, setQuestion] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [ledgerUrl, setLedgerUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [research, setResearch] = useState(false);

  const view = isPreview
    ? {
        state: preview!,
        quote: ["idle"].includes(preview!) ? null : sampleQuote,
        events: sampleEvents[preview!],
        error:
          preview === "error"
            ? { code: "customer-no-funds", message: "Sample: the demo customer has no tUSD8 left." }
            : preview === "relayer-out-of-gas"
              ? { code: "relayer-out-of-gas", message: "Sample: the relayer has no gas to submit transactions." }
              : preview === "busy"
                ? { code: "busy", message: "Sample: 40 paid questions opened on chain in the last 1,000 blocks (limit 40)." }
                : null,
        question: sampleQuote.question,
      }
    : { state, quote, events, error, question };

  async function getQuote() {
    setBusy(true);
    setError(null);
    setEvents([]);
    setLedgerUrl(null);
    setQuote(null);
    setState("quoting");
    try {
      const { quote } = await postJson<{ quote: Quote }>("/api/quote", { question });
      setQuote(quote);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  function fail(e: unknown) {
    const err = e instanceof ApiError ? e : new ApiError((e as Error).message, "error");
    setError({ code: err.code, message: err.message });
    setState(err.code === "relayer-out-of-gas" ? "relayer-out-of-gas" : err.code === "busy" ? "busy" : "error");
  }

  async function payAndAsk() {
    if (!quote) return;
    setBusy(true);
    setState("paying");
    try {
      await streamPost<TimelineEvent>("/api/ask", { quoteId: quote.quoteId, route: research ? "research" : "auto" }, (e) => {
        setEvents((prev) => [...prev, e]);
        if (e.type === "payment") setState("working");
        if (e.type === "status" && (e.state === "refused" || e.state === "error")) setState(e.state);
        if (e.type === "error") setError({ code: e.code, message: e.message });
        if (e.type === "done") {
          setState(e.final);
          if (e.ledgerUrl) setLedgerUrl(e.ledgerUrl);
        }
      });
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setState("idle");
    setQuote(null);
    setEvents([]);
    setError(null);
    setLedgerUrl(null);
  }

  const s = view.state;
  const q = view.quote;
  return (
    <div className="space-y-6" data-testid="ask-app" data-state={s}>
      {isPreview && (
        <Box tone="warn">
          <span className="text-sm">
            Preview of the <b>{s}</b> state with sample data (from <code>?state={s}</code>). Nothing here happened on chain.{" "}
            <Link href="/" className="underline">Leave preview</Link>
          </span>
        </Box>
      )}

      <section className="space-y-2">
        <h1 className="text-2xl font-semibold">Pay for one answer. Watch where the money goes.</h1>
        <p className="text-sm text-zinc-600">
          Your payment opens a budget for this one question. The app&apos;s agent can only pay the sellers you agreed to,
          at or below their list price, inside that budget, before it expires, and only against each seller&apos;s signed
          receipt. Whatever it doesn&apos;t spend is the app&apos;s margin. The agent&apos;s key holds no money and no gas.
        </p>
      </section>

      <section className="space-y-2">
        <label htmlFor="q" className="text-sm font-medium">Your question</label>
        <textarea
          id="q"
          data-testid="question"
          className="w-full rounded border border-zinc-300 p-2 text-sm"
          rows={3}
          value={isPreview ? view.question : question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={busy || isPreview || (s !== "idle" && s !== "quoting")}
          placeholder="Ask anything. The agent may buy a Wikipedia summary or today's FX rates if it helps."
        />
        {s === "idle" && !isPreview && (
          <div className="flex flex-wrap gap-2 text-xs">
            {SUGGESTIONS.map((t) => (
              <button key={t} type="button" className="rounded border border-zinc-300 px-2 py-1" onClick={() => setQuestion(t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {(s === "idle" || (s === "quoting" && !q)) && (
          <button
            type="button"
            data-testid="get-quote"
            className="rounded bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50"
            onClick={getQuote}
            disabled={busy || isPreview || !question.trim()}
          >
            {s === "quoting" ? "Getting a quote…" : "Get a quote"}
          </button>
        )}
      </section>

      {q && (
        <section className="space-y-2" data-testid="quote">
          <h2 className="text-lg font-semibold">Quote</h2>
          <Box>
            <table className="text-sm">
              <tbody>
                <tr><td className="pr-4">Price</td><td><Money units={q.price} /></td></tr>
                <tr><td className="pr-4">Most the agent may spend on sellers</td><td><Money units={q.maxUpstream} /></td></tr>
                <tr><td className="pr-4">Expires</td><td>{new Date(q.expiry * 1000).toLocaleTimeString()}</td></tr>
                <tr><td className="pr-4 align-top">Allowed sellers</td><td>
                  <ul>
                    {q.sellers.map((x) => (
                      <li key={x.address}>
                        {x.label}, list price <Money units={x.listPrice} /> per call, <AddrLink addr={x.address} network={q.network} />
                      </li>
                    ))}
                  </ul>
                </td></tr>
                <tr><td className="pr-4">Paid by</td><td>demo customer <AddrLink addr={q.customer} network={q.network} /> (no wallet needed: the server signs for this demo customer)</td></tr>
              </tbody>
            </table>
            <p className="mt-2 text-xs text-zinc-500">
              The customer&apos;s signature covers every line above: it is a tUSD8 payment authorization whose nonce is the
              request id, and the id is a hash of the sellers, price, budget and expiry.
            </p>
          </Box>
          {s === "quoting" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" data-testid="route-research" checked={research} onChange={(e) => setResearch(e.target.checked)} disabled={busy || isPreview} />
              Have the agent buy from the Earmark research desk (another Earmark app; its own vault spends part of this payment)
            </label>
          )}
          {s === "quoting" && (
            <div className="flex gap-2">
              <button type="button" data-testid="pay" className="rounded bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50" onClick={payAndAsk} disabled={busy || isPreview}>
                Pay <Money units={q.price} /> and ask
              </button>
              <button type="button" className="rounded border border-zinc-300 px-4 py-2 text-sm" onClick={reset} disabled={busy}>
                Cancel
              </button>
            </div>
          )}
          <NetworkNote network={q.network} />
        </section>
      )}

      {(s === "paying" || s === "working") && (
        <p className="text-sm" data-testid="progress">
          {s === "paying" ? "Paying: the customer's authorization is going on chain…" : "Working: the agent is buying what it needs…"}
        </p>
      )}

      {view.events.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">The money, step by step</h2>
          <Timeline events={view.events} network={q?.network} />
        </section>
      )}

      {view.error && (s === "error" || s === "relayer-out-of-gas") && (
        <Box tone="bad" testId="error-box">
          <div className="font-medium">{s === "relayer-out-of-gas" ? "The relayer is out of gas" : "Something failed"}</div>
          <div className="text-sm">{view.error.message}</div>
          {s === "relayer-out-of-gas" && (
            <div className="mt-1 text-xs">
              The relayer pays gas for every transaction. Until it is topped up, no request can be paid or charged. Nothing
              was taken from the customer.
            </div>
          )}
        </Box>
      )}

      {view.error && s === "busy" && (
        <Box tone="warn" testId="busy-box">
          <div className="font-medium">Busy: please try again in a few minutes</div>
          <div className="text-sm">{view.error.message}</div>
          <div className="mt-1 text-xs">
            This demo pays for every answer, so it caps how many paid questions it opens. The count is read from the
            chain over the last 1,000 blocks (about 17 minutes). Nothing was taken from the customer.
          </div>
        </Box>
      )}

      {s === "refused" && (
        <Box tone="warn" testId="refused-box">
          <div className="text-sm">
            The vault refused one of the agent&apos;s purchases, so there is no answer. The refusal is recorded on chain and
            the unspent budget went back to the customer.
          </div>
        </Box>
      )}

      {s === "refunded" && <RefundBox events={view.events} network={q?.network} />}

      {["answered", "refused", "refunded", "error", "relayer-out-of-gas", "busy"].includes(s) && (
        <div className="flex gap-4 text-sm">
          {ledgerUrl && !isPreview && (
            <Link href={ledgerUrl} className="underline" data-testid="ledger-link">Open this request&apos;s ledger</Link>
          )}
          {!isPreview && <button type="button" className="underline" onClick={reset}>Ask another question</button>}
        </div>
      )}
    </div>
  );
}

/** A seller failed, nothing was paid for its call, and the rest went back to the customer on chain. */
function RefundBox({ events, network }: { events: TimelineEvent[]; network?: NetworkInfo }) {
  const refund = events.find((e): e is Extract<TimelineEvent, { type: "close" }> => e.type === "close" && e.kind === "refunded");
  const failed = events.filter((e) => e.type === "purchase" && e.outcome === "failed");
  return (
    <Box tone="warn" testId="refund-box">
      <div className="font-medium">No answer. The customer was refunded on chain.</div>
      <div className="text-sm">
        {failed.length > 0 ? (
          <>
            A seller failed (an error, a timeout or a receipt that didn&apos;t verify), so the agent didn&apos;t pay for that call and
            could not finish the answer.
          </>
        ) : (
          <>A seller was paid but could not deliver, so the agent could not finish the answer. What the seller handed back is shown above.</>
        )}
        {refund ? (
          <>
            {" "}It refunded <b data-testid="refund-amount"><Money units={refund.margin} /></b>, everything not already paid to sellers
            for work they delivered. <TxLink hash={refund.txHash} network={network} />
          </>
        ) : (
          " The refund transaction did not go through; see the error above."
        )}
      </div>
    </Box>
  );
}
