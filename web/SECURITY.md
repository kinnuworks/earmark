# Limits, spend and shared state

The app runs on Vercel, where each instance has its own memory. Anything kept in memory (the per-IP rate limits, `DAILY_MODEL_CAP_USD`) resets per instance and doesn't add up across instances. So the limits that matter are read from the chain, which every instance shares, and quotes are signed instead of stored. No other service is involved.

## Global limits, read from chain

Before a run opens a request, the server counts `RequestOpened` events over the last 1,000 blocks with one `eth_getLogs` (Aevum caps a query at 1,000 blocks, so one query covers the window). At or above the limit, it refuses with the `busy` state ("try again in a few minutes"), HTTP 503 and a `Retry-After` header, before anything is signed or sent.

| Run | Counted | Limit (env, default) |
|---|---|---|
| `/api/ask` | main vault, customer = the demo customer (includes injection runs) | `ASK_LIMIT_PER_1000_BLOCKS`, 40 |
| `/api/attack/inject` | main vault, demo customer, prompt hash of the injected question | `ATTACK_LIMIT_PER_1000_BLOCKS`, 20 |
| `/api/attack/steal-key` | demo vault, its customer | `ATTACK_LIMIT_PER_1000_BLOCKS`, 20 |
| `/api/x402/ask` (paid) | main vault, any customer except the demo customer | `X402_LIMIT_PER_1000_BLOCKS`, 60 |

The per-IP in-memory limits stay as a first layer. `/api/status` shows each count, its limit and its window.

### Balance floors

Before a run, and before `/api/quote`, the server checks:
- the relayer holds at least 0.05 tQDAY, or it answers `relayer-out-of-gas`;
- the paying demo customer holds at least 10 requests' worth of tUSD8 (200,000 units for ask and inject, 100,000 for the demo vault's steal-key customer), or it answers `customer-no-funds`.

`/api/status` shows the balances, the floors and whether each is met (`guards`).

## Worst-case model spend per hour

The model seller is the only thing that costs us real money per request. It prices 1 unit per input token and 5 units per output token, which is the model's list rate ($1 and $5 per million tokens), so 1 tUSD8 unit is $0.000001 of model spend. Before each call it counts the input tokens (plus 5% and 16 tokens of margin) and sets `max_tokens` so the call's worst case fits in what is left of the request's budget on chain and under its own list price. Charged calls reduce that budget, and a call that is not charged ends the request. The research desk's model call is paid from the 4,000 units the main request pays the desk. So one request's model spend is at most its `maxUpstream`, the cap the customer signs and the vault enforces: 12,000 units, $0.012.

Per 1,000-block window:
- demo customer requests on the main vault: at most 40 asks (the ask count includes injection runs) plus at most 20 injection runs, so 60;
- x402 requests from outside payers: 60;
- steal-key runs make no model calls.

At about 1 s per block an hour is about 3,600 blocks, which is at most 4 windows, so at most 4 × (60 + 60) = 480 requests an hour. Worst case: 480 × $0.012 = **$5.76 of model spend per hour**.

What this figure assumes:
- About one block a second. With faster blocks it scales with blocks per hour: (blocks per hour / 1,000, rounded up) × 120 × $0.012.
- The check and the open are not atomic. Runs that pass the check in the same few seconds, before any of their opens land, can go past the limit by that many runs.
- The token count is an estimate; the seller adds a 5% margin.
- x402 payers pay for their requests in tUSD8 (testnet), but the model spend behind them is real money, so they are counted.

`DAILY_MODEL_CAP_USD` still stops the model seller on one instance once that instance's spend for the day reaches it. It is a second guard, per instance; the chain limits above are the global one.

## Quotes

Quotes are signed, not stored: `<base64url JSON>.<HMAC-SHA256 under QUOTE_SECRET>`. Any instance can check one.
- `/api/quote` returns the signed quote as `quoteId`; `/api/ask` checks the MAC, that it is for the demo customer on the main vault, that it hasn't expired, and, on chain, that its request was never opened. A quote is used up once its request is open on chain.
- x402: the 402 reply carries the signed quote in `accepts[0].extra.quote`; the payer sends it back as `payload.quote` in `X-PAYMENT`. The server checks the MAC, that the authorization's nonce is the quote's requestId, that the question hashes to the quote's prompt hash, and on chain that the request was never opened. It refuses a payment whose quote has less than 300 s left. Quotes live 600 s.

## Sellers: "already served"

The vault burns a charge nonce once it pays or refuses a charge (`chargeNonceUsed`). Each seller reads that on chain and declines a nonce already used, on any instance. Between serving a response and the agent's charge landing, the nonce isn't used on chain yet; for that gap each instance still keeps the nonces it served in memory. Only our agent can call the sellers (HMAC under `SELLER_AUTH_SECRET`), so that gap is open to our own agent only.

## The published demo key

The steal-key test publishes the demo vault's agent key, so anyone can act on that vault's requests. Each run opens its own fresh requests (random salt) and signs every charge with a random 256-bit nonce, so nobody can burn a run's nonces ahead of time. When a result differs from the design and another party's transactions touched that request (read from the vault's events and the transactions' senders), the attempt is reported as "interfered by a third party (tx …)": not blocked, not leaked, and not counted against the rules. A charge to the attacker that went through is always a leak. The summary measures what the vault itself paid the attacker during the run, from tUSD8 `Transfer` events, so a gift to the public attacker address doesn't read as a leak.
