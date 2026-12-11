"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AddrLink, Box, Money, NetworkNote, TokenNote, TxLink, short } from "@/components/bits";
import { ApiError, postJson, streamPost } from "@/components/stream";
import { ProofStrip } from "@/components/ProofStrip";
import { Timeline } from "@/components/Timeline";
import { WalletPay } from "@/components/WalletPay";
import { sampleEvents, sampleNetwork, sampleQuote, sampleRecent } from "@/lib/fixtures";
import { UI_STATES, type NetworkInfo, type Quote, type RecentRequest, type TimelineEvent, type UiState } from "@/lib/types";

const SUGGESTIONS = [
  "What is 100 US dollars in euros today?",
  "Who designed the Sydney Opera House, and when did it open?",
  "In two sentences: why should an AI agent's spending key hold no money?",
];

type Recent = { request: RecentRequest | null; network: NetworkInfo };

/** GET /api/recent; null when the read failed. */
async function fetchRecent(): Promise<Recent | null> {
  try {
    const res = await fetch("/api/recent", { cache: "no-store" });
    return res.ok ? ((await res.json()) as Recent) : null;
  } catch {
    return null;
  }
}

/** The deployment's own config, read on the server: the chain id, whether it is a fork, the price per question. */
export interface AskConfig {
  chainId: number;
  isFork: boolean;
  price: string;
}

export function AskApp({ config }: { config: AskConfig }) {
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
  const [recent, setRecent] = useState<Recent | null>(null);
  const [recentStatus, setRecentStatus] = useState<"loading" | "none" | "shown" | "error">("loading");

  // the newest closed request on chain, for the first screen; nothing is shown if there is none
  const showRecent = useCallback((r: Recent | null) => {
    setRecent(r);
    setRecentStatus(r === null ? "error" : r.request ? "shown" : "none");
  }, []);
  useEffect(() => {
    if (isPreview) return;
    let live = true;
    fetchRecent().then((r) => live && showRecent(r));
    return () => {
      live = false;
    };
  }, [isPreview, showRecent]);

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
    void fetchRecent().then(showRecent);
  }

  const s = view.state;
  const q = view.quote;
  const shownRecent: Recent | null = isPreview ? { request: sampleRecent, network: sampleNetwork } : recent;
  return (
    <div data-testid="ask-app" data-state={s} data-recent={isPreview ? "preview" : recentStatus}>
      {isPreview && (
        <div className="em-page" style={{ paddingTop: 16 }}>
          <Box tone="warn">
            <span className="text-sm">
              Preview of the <b>{s}</b> state with sample data (from <code>?state={s}</code>). Nothing here happened on chain.{" "}
              <Link href="/" className="underline">Leave preview</Link>
            </span>
          </Box>
        </div>
      )}

      <div className="em-hero-wrap">
        <section className="em-hero em-page">
          <div className="em-hero__copy">
            <h1>Pay for one answer. <span>Watch where the money goes.</span></h1>
            <p className="em-hero__deck" data-testid="problem">
              Most AI apps let their agent spend from a funded API key or wallet, so a leaked key, a loop or a prompt injection
              can spend money no customer paid for.
            </p>
            <p className="em-hero__why" data-testid="mechanism">
              Here, your payment opens a budget for this one question. The agent&apos;s key holds no money and no gas.
            </p>
            <div className="em-hero__actions">
              <a href="#ask" className="ui-btn">Ask a question</a>
              <Link href="/attack" className="ui-btn ui-btn--ghost em-hero__second">Try to steal the key</Link>
            </div>
          </div>
        </section>
        <div className="em-poster" aria-hidden="true" />
        <div className="em-stage em-page">
          <RecentWindow recent={shownRecent} status={isPreview ? "shown" : recentStatus} />
        </div>
      </div>

      <div className="em-page em-proof-wrap">
        <ProofStrip />
      </div>

      <div className="em-page">
        <div className="em-col space-y-6" style={{ paddingTop: 40 }}>
      <p className="em-rules">
        The agent can pay only the sellers you agreed to, at or below list price, inside that budget and before it expires,
        against each seller&apos;s signed receipt. What it doesn&apos;t spend is the app&apos;s margin.
      </p>
      <section id="ask" className="em-ask" style={{ scrollMarginTop: 24 }}>
        <label htmlFor="q" className="em-label">Your question</label>
        <textarea
          id="q"
          data-testid="question"
          className="em-textarea"
          rows={3}
          value={isPreview ? view.question : question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={busy || isPreview || (s !== "idle" && s !== "quoting")}
          placeholder="Ask anything. The agent may buy a Wikipedia summary or today's FX rates if it helps."
        />
        {s === "idle" && !isPreview && (
          <div className="em-chips">
            {SUGGESTIONS.map((t) => (
              <button key={t} type="button" className="em-chip" onClick={() => setQuestion(t)}>
                {t}
              </button>
            ))}
          </div>
        )}
        {(s === "idle" || (s === "quoting" && !q)) && (
          <button
            type="button"
            data-testid="get-quote"
            className="ui-btn"
            style={{ marginTop: 12 }}
            onClick={getQuote}
            disabled={busy || isPreview || !question.trim()}
          >
            {s === "quoting" ? "Getting a quote…" : "Get a quote"}
          </button>
        )}
        {s === "idle" && (
          <div data-testid="price-note" className="em-note">
            <p className="text-xs text-zinc-500">
              Each question costs <Money units={config.price} />.
            </p>
            <TokenNote chainId={config.chainId} isFork={config.isFork} />
          </div>
        )}
      </section>
      {s === "idle" && !isPreview && <WalletPay question={question} price={config.price} />}

      {q && (
        <section className="space-y-3" data-testid="quote">
          <h2 className="em-h3">Quote</h2>
          <Box>
            <table className="em-ledger">
              <tbody>
                <tr><td>Price</td><td><Money units={q.price} /></td></tr>
                <tr><td>Most the agent may spend on sellers</td><td><Money units={q.maxUpstream} /></td></tr>
                <tr><td>Expires</td><td>{new Date(q.expiry * 1000).toLocaleTimeString()}</td></tr>
                <tr><td>Allowed sellers</td><td>
                  <ul>
                    {q.sellers.map((x) => (
                      <li key={x.address}>
                        {x.label}, list price <Money units={x.listPrice} /> per call, <AddrLink addr={x.address} network={q.network} />
                      </li>
                    ))}
                  </ul>
                </td></tr>
                <tr><td>Paid by</td><td>demo customer <AddrLink addr={q.customer} network={q.network} />, a test wallet this app funds</td></tr>
              </tbody>
            </table>
            <p className="mt-2 text-xs text-zinc-500">
              The customer&apos;s signature covers every line above: it is a tUSD8 payment authorization (EIP-3009: pay by signature, no gas) whose nonce is the
              request id, and the id is a hash of the sellers, price, budget and expiry.
            </p>
            <div className="mt-1">
              <TokenNote chainId={q.network.chainId} isFork={q.network.isFork} />
            </div>
          </Box>
          {s === "quoting" && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" data-testid="route-research" checked={research} onChange={(e) => setResearch(e.target.checked)} disabled={busy || isPreview} />
              Have the agent buy from the Earmark research desk (another Earmark app; its own vault spends part of this payment)
            </label>
          )}
          {s === "quoting" && (
            <div className="flex gap-2">
              <button type="button" data-testid="pay" className="ui-btn" onClick={payAndAsk} disabled={busy || isPreview}>
                Pay <Money units={q.price} /> and ask
              </button>
              <button type="button" className="ui-btn ui-btn--ghost" onClick={reset} disabled={busy}>
                Cancel
              </button>
            </div>
          )}
          {s === "quoting" && (
            <p className="text-sm" data-testid="who-signs">
              Demo mode: a test wallet we fund signs the payment for you. With your own wallet you would sign this one
              authorization, and agents do the same over HTTP 402 (below).
            </p>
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
        <section className="space-y-3">
          <h2 className="em-h2" style={{ fontSize: "var(--fs-h3)" }}>The money, step by step</h2>
          <Timeline events={view.events} network={q?.network} />
        </section>
      )}

      {view.error && (s === "error" || s === "relayer-out-of-gas") && (
        <Box tone="bad" testId="error-box">
          <div className="font-medium">{s === "relayer-out-of-gas" ? "The relayer is out of gas" : "Something failed"}</div>
          <div className="text-sm">{view.error.message}</div>
          {s === "relayer-out-of-gas" && (
            <div className="mt-1 text-xs">
              The relayer is our server that pays the gas for every transaction. Until it is topped up, no request can be paid or charged. Nothing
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
        <div className="flex gap-4 text-sm" style={{ paddingBottom: 8 }}>
          {ledgerUrl && !isPreview && (
            <Link href={ledgerUrl} className="underline" data-testid="ledger-link">Open this request&apos;s ledger</Link>
          )}
          {!isPreview && <button type="button" className="underline" onClick={reset}>Ask another question</button>}
        </div>
      )}
        </div>
      </div>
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

/** The newest request closed on the main vault, read from its on-chain events, shown as the hero's product window. */
function RecentWindow({ recent, status }: { recent: Recent | null; status: "loading" | "none" | "shown" | "error" }) {
  const r = recent?.request;
  return (
    <section className="em-window" data-testid={r ? "recent" : "recent-empty"} data-request-id={r?.requestId}>
      <div className="em-window__bar">
        <span className="em-window__dots" aria-hidden="true"><i /><i /><i /></span>
        <b>Last paid question</b>
        <span style={{ marginLeft: "auto" }}>read from Aevum, in tUSD8 (Aevum&apos;s test dollar)</span>
      </div>
      {r && recent ? (
        <RecentBody r={r} network={recent.network} />
      ) : (
        <div className="em-window__body">
          <p className="text-sm text-zinc-600">
            {status === "loading"
              ? "Reading the last paid question from Aevum…"
              : status === "error"
                ? "Couldn't read the last request from the chain. Ask one below."
                : "No requests yet. Ask one below."}
          </p>
        </div>
      )}
    </section>
  );
}

function RecentBody({ r, network }: { r: RecentRequest; network: NetworkInfo }) {
  const ledger = `/request/${r.requestId}${r.openBlock !== undefined ? `?b=${r.openBlock}` : ""}`;
  const text = r.question && r.question.length > 240 ? `${r.question.slice(0, 240)}…` : r.question;
  return (
    <>
      <div className="em-window__body">
        <p className="em-question" data-testid="recent-question">
          {text ? (
            <>&ldquo;{text}&rdquo;</>
          ) : (
            <span className="text-zinc-600">
              Question text not stored
              {r.promptHash && (
                <>
                  ; prompt hash <span className="mono text-xs" title={r.promptHash}>{short(r.promptHash)}</span>
                </>
              )}
            </span>
          )}
        </p>
        <table className="em-ledger">
          <tbody>
            <tr><td>Revenue (customer paid)</td><td data-testid="recent-revenue"><Money units={r.revenue} /></td></tr>
            <tr><td>Upstream cost (paid to sellers)</td><td data-testid="recent-upstream"><Money units={r.upstream} /></td></tr>
            <tr className="em-ledger__total"><td>Margin (to the app)</td><td data-testid="recent-margin"><Money units={r.margin} /></td></tr>
          </tbody>
        </table>
      </div>
      <div className="em-window__foot">
        {r.openTx && <span>Paid: <TxLink hash={r.openTx} network={network} /></span>}
        <span>Closed: <TxLink hash={r.closeTx} network={network} /></span>
        <Link href={ledger} className="underline" data-testid="recent-ledger-link">Open its ledger</Link>
      </div>
    </>
  );
}
