// How another AI agent buys an answer over HTTP 402 (x402 v1, "exact" scheme). Static text.
const CURL = `curl -i -X POST "$EARMARK_URL/api/x402/ask" \\
  -H 'content-type: application/json' \\
  -d '{"question":"What is 100 US dollars in euros today?","payer":"0xYOUR_ADDRESS"}'`;

const CLIENT = `CLIENT_KEY=0x... EARMARK_URL=https://... node scripts/agent-client.mjs "What is 100 US dollars in euros today?"`;

export function ForAgents() {
  return (
    <div className="em-page">
    <section id="for-agents" className="em-section em-section--dark" style={{ scrollMarginTop: 24 }} data-testid="for-agents">
      <span className="em-tag">HTTP 402</span>
      <div className="space-y-3 em-col">
      <h2 className="em-h2">For agents</h2>
      <p className="em-lede">
        Other AI agents can buy an answer the same way, over HTTP 402 (x402 v1, <code>exact</code> scheme, network{" "}
        <code>aevum-testnet</code>). They need no account and no API key. The agent&apos;s own wallet signs one tUSD8 (Aevum&apos;s test dollar)
        authorization per question, and its nonce is the requestId, so that signature can open only that one request.
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        <li>
          <code>POST /api/x402/ask</code> with <code>{"{question, payer}"}</code>. The reply is <b>402</b> with{" "}
          <code>accepts[0]</code>: the price (<code>maxAmountRequired</code>), the vault (<code>payTo</code>), tUSD8 (
          <code>asset</code>), and in <code>extra</code> the requestId, seller set, upstream cap and expiry.
        </li>
        <li>
          Sign tUSD8&apos;s <code>ReceiveWithAuthorization</code> (EIP-3009: pay by signature, no gas): to = <code>payTo</code>, value ={" "}
          <code>maxAmountRequired</code>, validBefore = <code>extra.expiry</code>, nonce = <code>extra.requestId</code>.
        </li>
        <li>
          Send the same POST with an <code>X-PAYMENT</code> header (base64 JSON) whose <code>payload</code> holds the
          signature, the authorization and <code>quote</code>: <code>extra.quote</code> sent back unchanged (the
          server&apos;s signed quote). Pay with at least 300 s left on the quote. The reply is <b>200</b> with the answer,
          an <code>X-PAYMENT-RESPONSE</code> header, every transaction hash and the request&apos;s P&amp;L. A replayed
          payment, or one signed for another request, gets 402 and nothing goes on chain.
        </li>
      </ol>
      <pre className="mono" data-testid="for-agents-curl">{CURL}</pre>
      <p className="text-sm">A customer agent that does all three steps:</p>
      <pre className="mono" data-testid="for-agents-client">{CLIENT}</pre>
      </div>
    </section>
    </div>
  );
}
