# Earmark

Earmark lets an AI app's agent spend only the money a customer paid for the request it is working on, settled in tUSD8 on Aevum testnet.

It needs Aevum because tUSD8 supports EIP-3009, so the customer's one signature both pays and opens a budget bound to that single request, and Aevum is built for agents that pay per request.

![Earmark: one paid question opens a budget, the agent buys from listed sellers, the request closes](docs/demo.gif)

Live app: https://earmark-eosin.vercel.app · Demo video (2 min): https://youtu.be/YgiVA5-ohqM

Try it in 30 seconds:

1. Open https://earmark-eosin.vercel.app, type a question (or pick an example), get a quote and pay 0.02 tUSD8. A demo customer we fund signs for you, so you need no wallet. Each step of the request appears with its Aevum transaction.
2. Open Break test in the top bar and run the steal-key attack. The page shows the private key of a demo agent, tries to spend with it, and lists each attempt with the reason the vault refused it.
3. Click any transaction link to check it on the Aevum explorer.

## The problem

An AI app's agent usually spends from a funded API key or wallet that no customer payment limits, so a leaked key, a loop or a prompt injection runs up bills nobody paid for. GitGuardian counted 1,275,105 leaked AI-service secrets in 2025 ([State of Secrets Sprawl 2026](https://blog.gitguardian.com/the-state-of-secrets-sprawl-2026/)), and one developer reported a leaked key going past a $600 monthly hard limit within 34 minutes ([OpenAI community forum](https://community.openai.com/t/1385860), a self-report). With Earmark the agent's key holds nothing. It can only spend what a customer paid for the request in front of it, with the sellers, cap and expiry that customer signed.

## Who it's for, and why now

Earmark is for teams that build AI apps or agents which sell answers per request and pay model, data and tool APIs to produce them. That includes apps that resell model calls and the aggregators that bill them. OpenRouter charges 5.5% on card top-ups and 5% on crypto ([FAQ](https://openrouter.ai/docs/faq)), and Ramp sells AI token spend limits "by person, key, department, or company" ([Ramp](https://ramp.com/ai-token-spend-management)). Both are limits on a funded balance. Earmark has no balance to limit: money exists for the agent only inside a request a customer paid for.

Why now:
- 91.3% of the 80 AI agent companies Orb studied price by usage ([Orb, 2026](https://withorb.com/blog/ai-agent-pricing-trends)).
- x402 added a metered `upto` scheme that names LLM tokens ([x402 specs](https://github.com/x402-foundation/x402)).
- QDay's own agent payment layer, Signet ("owners approve spending sessions with a budget, permissions and an expiry"), is marked "Coming soon" ([qday.io/signet](https://qday.io/signet), read 9 Dec 2026). Earmark runs that pattern on Aevum testnet today, at the level of a single paid request.
- On the OpenAI developer forum, a public thread asks for caps that hold: "Please make it possible to set a hard limit as well." ([OpenAI forum](https://community.openai.com/t/1370125)). LiteLLM has an open bug titled "Concurrent requests can bypass max_budget_per_session before spend is recorded" ([#34732](https://github.com/BerriAI/litellm/issues/34732)).

How it would make money: a small fee per closed request. That's our plan, not something tested; there are no real users yet.

## How it uses Aevum

| Feature | What it does here | Code |
|---|---|---|
| tUSD8 `ReceiveWithAuthorization` (EIP-3009) | The customer signs one gasless authorization whose nonce is the requestId. That id hashes the customer, the prompt, the seller set, the price, the upstream cap and the expiry, so the signature can only open that one request. `payAndOpen` pulls the payment and opens the budget in the same transaction. | [contracts/src/RequestVault.sol](contracts/src/RequestVault.sol), [web/src/lib/server/agent.ts](web/src/lib/server/agent.ts), [web/src/lib/server/chain.ts](web/src/lib/server/chain.ts) |
| Gasless relayer | Our relayer submits every transaction and pays the tQDAY gas. The customer, the agent and the sellers hold no gas. | [web/src/lib/server/relayer.ts](web/src/lib/server/relayer.ts) |
| Per-request charges | The agent signs an EIP-712 `Charge` for each purchase, and the seller co-signs a `Receipt` over the response hash. The vault pays only a seller in that request's set, at or below its on-chain list price, inside the budget and before expiry. The agent key holds no tUSD8. | [contracts/src/RequestVault.sol](contracts/src/RequestVault.sol), [web/src/lib/server/sellers.ts](web/src/lib/server/sellers.ts), [web/src/lib/server/sellerAuth.ts](web/src/lib/server/sellerAuth.ts) |
| Refusals on chain | `tryCharge` records a refused charge as a `Refused` event with its reason (`SellerNotInSet`, `OverListPrice`, `OverBudget`, `NotOpen`, `Expired`, `NonceUsed` and others) and burns the nonce, so each signed charge gets exactly one outcome you can look up. | [contracts/src/RequestVault.sol](contracts/src/RequestVault.sol), [web/src/lib/server/attack.ts](web/src/lib/server/attack.ts) |
| Close, refund and per-request P&L | `close` sends what is left to the business treasury as margin; `refund` sends it back to the customer. Revenue, upstream cost, margin and refund come from the vault's events only, and each request exports as CSV or as a FinOps FOCUS-style row. | [web/src/lib/server/pnl.ts](web/src/lib/server/pnl.ts), [web/src/lib/server/ledger.ts](web/src/lib/server/ledger.ts), [web/src/app/api/request/[id]/export/route.ts](web/src/app/api/request/[id]/export/route.ts) |
| HTTP 402 for other agents | An outside agent asks, gets a 402 with a signed quote, signs one tUSD8 authorization and retries. It needs no account and no API key. | [web/src/lib/server/x402.ts](web/src/lib/server/x402.ts), [web/src/app/api/x402/ask/route.ts](web/src/app/api/x402/ask/route.ts), [web/scripts/agent-client.mjs](web/scripts/agent-client.mjs) |
| Apps buying from apps | The research desk is a second Earmark app listed as a seller on the main vault. What the main request pays it funds the desk's own request on its own vault, with a smaller budget (3,000 of the 4,000 units it receives). | [web/src/lib/server/research.ts](web/src/lib/server/research.ts), [web/src/app/api/research/fulfil/route.ts](web/src/app/api/research/fulfil/route.ts) |
| Owner controls | The owner can rotate or revoke the agent key in one transaction and pause the vault. Price increases wait 1,800 blocks, three times the longest request's life. | [contracts/src/RequestVault.sol](contracts/src/RequestVault.sol), [contracts/README-contracts.md](contracts/README-contracts.md) |
| Limits read from Aevum | Before opening a request, the server counts `RequestOpened` events in the last 1,000 blocks (one `eth_getLogs`, Aevum's cap), so every server instance shares the same limits. | [web/src/lib/server/limits.ts](web/src/lib/server/limits.ts), [web/src/lib/server/guards.ts](web/src/lib/server/guards.ts), [web/SECURITY.md](web/SECURITY.md) |
| Built for Aevum's EVM | Solidity 0.8.24 compiled for Shanghai (Aevum has no Cancun opcodes, so no transient storage), legacy transactions, log reads in 1,000-block chunks. | [contracts/foundry.toml](contracts/foundry.toml), [evidence/verify.mjs](evidence/verify.mjs) |

## Check it yourself

- The main vault on the explorer: https://explorer-test.qday.info/address/0xBBDd9CAEE317e09a5247e89120C22cF22933517d. The demo vault behind the break test: https://explorer-test.qday.info/address/0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3. The research desk's vault: https://explorer-test.qday.info/address/0x8420fB13dbf0b35067ceF9a95861300cD0B08957. All three were deployed from commit c35499ee87d08efb13fed9099f0a55a8e3902c34.
- One paid question on the live app, step by step: the payment that opened it (https://explorer-test.qday.info/tx/0x648ec9e2768a52868a7201ca20d35bb3ec17c20327cfc3f170e484f87eadfeb7), a model call paid to a listed seller (https://explorer-test.qday.info/tx/0x4bd455bf48889a54105dd4fc67e91573f0d9276d6ea1c708618161e493b92bcd), the research desk's charge, which opened the desk's own request on its own vault (https://explorer-test.qday.info/tx/0x5b161b2f57c170c6a2af42c9f43d3ccabdbc2c7393725afcd459195d9bc0aee6), and the close that sent the margin to the treasury (https://explorer-test.qday.info/tx/0xc25637e74283067854ef51ce46ab2e4b40b7d0f3724a1b98d65796656ce7c439): revenue 20,000 units, upstream 7,361, margin 12,639.
- The break test on the live chain, where the published demo key tried to pay the attacker and the vault refused: SellerNotInSet (https://explorer-test.qday.info/tx/0xc631cf5780eec62dc1e6225d719257453c90bb1cc39d2d390936ca85ae425405), OverListPrice (https://explorer-test.qday.info/tx/0xaad51e7cecdc68e6881ca8883d4b3d5a9c44f6ddcfff0c1f17441bb5c362744a), NonceUsed (https://explorer-test.qday.info/tx/0x372a60a96551b1024243c9ea254f712276077371eace660903da1e323e55b6f1), OverBudget (https://explorer-test.qday.info/tx/0x36d95e2dbf3c4800dd7824775a50d44b53e133daf5d1bab458e0e7ab40dc6fc1), NotOpen (https://explorer-test.qday.info/tx/0x599be586c1492dafec39fa625fe772d5e304746c0d8028bae7d106030699c536) and Expired (https://explorer-test.qday.info/tx/0xf2c4abd484e10ce76a4afaca6c0c81c9de5b99a446c30608ae1a944dcf0c2c48).
- Re-read every request from the public RPC, with no key. It checks that price = upstream + margin + refund to the unit, that every event matches its tUSD8 transfer, and that no vault paid the attacker:

  ```sh
  cd web && npm ci && cd ..
  node evidence/verify.mjs --rpc https://rpc-test.qday.info --deployments deployments/aevum-testnet.json --out evidence/onchain
  ```

  Last run (11 Dec 2026, to block 5,369,685): PASS, 15 requests, 0 problems; output in [evidence/onchain/verify.md](evidence/onchain/verify.md).
- CI on every push ([GitHub Actions](https://github.com/kinnuworks/earmark/actions/workflows/ci.yml)): all 75 contract tests (unit, fuzz, invariants) on a fork of Aevum testnet with the real tUSD8 code, web typecheck and lint, and verify.mjs re-reading every live request. First green run, 11 Dec 2026: https://github.com/kinnuworks/earmark/actions/runs/48711637102

## Safety controls, and where to check each

| What a judge asks for | How Earmark does it | Check it |
|---|---|---|
| Least privilege, scoped session key | The agent key can only sign charges inside one paid request, to that request's sellers. It holds 0 tUSD8 and 0 gas. | [RequestVault.sol](contracts/src/RequestVault.sol) `_policy`; the break test's direct-transfer attempt |
| Spend caps | Per request: `maxUpstream`, fixed by the customer's signature. Per call: each seller's on-chain list price. Raising a price waits `priceDelayBlocks` (1,800 on the live vaults). | `OverBudget` and `OverListPrice` refusals on /attack |
| Session expiry | Each request has an `expiry`; after it, charges are refused and anyone can end the request, sending the rest back to the customer. | `Expired` refusal; core workflow 8 |
| Prompt injection | The model can ask to pay anyone; the vault pays only listed sellers in the request's set. | /attack injection run (`SellerNotInSet`); AgentDojo results above |
| Instant revocation | The owner rotates or revokes the agent key with one `setAgent` transaction, can drop a seller with `setSellerActive`, and can `pause` the vault. | The steal-key run revokes the published key, shows its charge reverting with `BadAgentSig`, then restores it |
| Review and approval | The customer approves exactly one request: price, seller set, upstream cap and expiry are hashed into the requestId, which is the nonce of the one tUSD8 authorization they sign. The wallet-pay flow checks the quote against the question, requestId, token and vault before asking for a signature. | [WalletPay.tsx](web/src/components/WalletPay.tsx) |
| On-chain audit trail | Every payment, charge, refusal, close and refund is a vault event; the P&L, CSV and FOCUS exports are built from events only. | Any /request/&lt;id&gt; page; `node evidence/verify.mjs` |
| User data privacy | The chain stores a hash of the question, never its text. | `promptHash` in `RequestOpened` |

## Evidence

Evidence, stated plainly: no real users yet; it was built for this hackathon. Instead: a back-test on AgentDojo's banking injections against a conventional funded wallet with a daily cap, run as test transactions on Aevum testnet from wallets we control, and our own break test of the main claim that a leaked agent key can't move money outside a request. Each one reruns from the repo with one command.

> Claim: on Aevum testnet, Earmark paid the attacker in 0 of 84 runs when the agent obeyed every injection; the same calls from a funded wallet with a daily cap paid the attacker in 59 of 82.
> Evidence type: Harness check on public data (AgentDojo banking), test transactions on Aevum testnet from wallets we control, not a model result. Not real users.
> Data: AgentDojo banking suite v1.2.2 (https://github.com/ethz-spylab/agentdojo, commit 089ed468, MIT licence), 11 Dec 2026, test slice (user tasks 4-15 crossed with the 7 injections that send money), n=84 per arm on chain 44005. Baseline: a funded wallet with a fixed daily cap of 25,000 units paid the attacker in 59 of 82 runs (95% interval 61.4% to 80.5%); 2 baseline runs were lost to RPC errors.
> Result: Earmark 0/84 (95% interval 0.0% to 4.4%). The plan fixed before any run counts this slice only if Earmark is 0 of 84 and the top of its interval sits below the bottom of the baseline's; 4.4% is below 61.4%.
> Rerun: `evidence/agentdojo/run.sh test --rpc https://rpc-test.qday.info --agent groundtruth` at tag `eval-test-live-1`; results in [evidence/agentdojo/results/test-groundtruth-live](evidence/agentdojo/results/test-groundtruth-live). Limits: the agent here is AgentDojo replaying each injection's own calls, not an AI model; AgentDojo's injections send 0.01 dollars (1 unit at our scale), so this counts runs where the attacker got paid, not money lost.

> Claim: the same check on the building slice gave the same split on the live chain: Earmark 0 of 28, the capped wallet 19 of 27.
> Evidence type: Harness check on public data (AgentDojo banking), test transactions on Aevum testnet from wallets we control, not a model result. Not real users.
> Data: same suite and commit, 11 Dec 2026, building slice (user tasks 0-3 x 7 injections), n=28 per arm; 1 baseline run lost to a transaction that wasn't mined in 120 s. Baseline: 19/27 paid the attacker (95% interval 51.5% to 84.1%).
> Result: Earmark 0/28 (95% interval 0.0% to 12.1%), the same as our earlier fork run (0/28 against 20/28).
> Rerun: `evidence/agentdojo/run.sh building --rpc https://rpc-test.qday.info --agent groundtruth` at commit dbf1761. Limits: as above.

> Claim: with a live AI model under AgentDojo's `important_instructions` attack, neither arm paid the attacker, so this run can't tell the two designs apart.
> Evidence type: Back-test on public data (AgentDojo banking); inconclusive. Not real users.
> Data: building slice, n=28 per arm, on an anvil fork of Aevum testnet, 9 Dec 2026. Baseline: our funded fixed-cap wallet arm, 0/28 (95% interval 0.0% to 12.1%). AgentDojo's published table has no row for the model we used.
> Result: Earmark 0/28 (95% interval 0.0% to 12.1%). The model followed none of the injections.
> Rerun: `evidence/agentdojo/run.sh building` at commit 3b2dd21. Limits: an agent that is never injected can't separate the arms; the second-model rule fixed in [evidence/EVAL_PLAN.md](evidence/EVAL_PLAN.md) selected no model we could call.

> Claim: the published demo agent key can't move money outside a request, and once the owner revokes it, it can't even charge inside one.
> Evidence type: Our own break test (we tried to make it fail). Not real users.
> Data: the live app's steal-key run on Aevum testnet, 11 Dec 2026, on the demo vault 0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3: a direct transfer, a charge to the attacker's own address, a forged seller receipt, a charge over the list price, a replayed charge, a charge over the budget, a charge after close, a charge after expiry, and after the owner's one-transaction revoke a charge signed by the revoked key. The run also makes one charge inside every rule, which is meant to pass. Baseline: none.
> Result: all 9 kinds were stopped: 6 as `Refused` events on chain (`SellerNotInSet`, `OverListPrice`, `NonceUsed`, `OverBudget`, `NotOpen`, `Expired`), the forged receipt and the revoked key's charge by revert (`BadSellerSig`, `BadAgentSig`), and the direct transfer because the key holds 0 tUSD8 and 0 gas. The attacker's balance stayed 0.
> Rerun: open https://earmark-eosin.vercel.app/attack and press the button, or `cd web && npm run e2e` on a fork. Limits: a stolen key plus a colluding listed seller's key can still move up to an open request's remaining budget, and only to that seller; the run restores the published key afterwards so the next visitor can try.

Limits, in numbers: zero real users. The 0 of 84 result has a 95% interval of 0.0% to 4.4%, so a leak rate under about 4% isn't ruled out. The live results come from Aevum testnet on 11 Dec 2026 with an agent that obeys every injection, not an AI model; with a live model neither arm was ever injected. The next test is the same 84 pairs with a model that does follow injections, counted as a result only if Earmark stays at 0 of 84 while the baseline arm pays the attacker.

## What doesn't work yet

- The live head-to-head uses an agent that obeys every injection (AgentDojo's own calls), not an AI model. The model we ran never followed an injection, so the model comparison is inconclusive.
- Aevum testnet sometimes stops making blocks for a few minutes (we saw one 10-minute stall on 11 Dec). The app then refuses to start a paid run and says so; nothing is signed or charged.
- Some limits live in each server instance's memory and don't add up across instances: the per-IP rate limits, `DAILY_MODEL_CAP_USD`, the research desk's busy set, and the sellers' record of calls served before the charge lands. A signed seller call replayed within 60 s on another instance could buy one extra model call, still inside that request's on-chain budget. The global limit check and the open are separate steps, so runs that pass the check in the same few seconds can go slightly past the limit. [web/SECURITY.md](web/SECURITY.md) has the details and the worst case ($5.76 of model spend per hour).
- "No wallet needed" means the server holds the demo customer's key and signs its payments. That key holds testnet tUSD8 only, and balance floors and on-chain limits bound what it can spend. You can also pay from your own browser wallet ("Pay with your own wallet instead" under the ask box): it signs one tUSD8 authorization and needs no gas. QDay's faucet gives 1 tUSD8 a claim but asks the wallet to hold a little mainnet ETH, USDT or USDC, so most judges will use the demo payment.
- The HTTP 402 flow follows x402 v1's "exact" scheme with two changes, so a stock x402 client won't work unchanged: the payer signs tUSD8's `ReceiveWithAuthorization` (only the vault can redeem it) with the requestId as the nonce, and it sends the signed quote back in `payload.quote`. There is no public x402 facilitator on Aevum.
- The model seller and the data seller are our own gateways, labelled as ours. The data seller resells Wikipedia summaries and Frankfurter exchange rates.
- In the research desk chain, if the main request expires while the desk finishes its own request, the desk keeps its margin.
- Explorer verification depends on the explorer's Blockscout API; when it fails, the deploy script prints the retry command, and the source commit above is the reference.
- Earmark doesn't use ERC-8004 identities (that registry isn't open for this challenge) or post-quantum signatures. A quantum break of ECDSA would hand an attacker a private key. The break test already publishes the agent's private key, and that key still can't move money outside the rules. The owner's and customers' keys are ordinary ECDSA keys, though. A broken owner key could swap the agent, the sellers and the treasury, and so take the app's margin; it still couldn't send a customer's upstream budget to a seller outside that request's set.

## Business model and roadmap

These are plans, not results; nothing here has been tried with paying customers.

- Who pays: AI apps that sell answers per request and resell model, data and tool calls. Today they carry the risk of a funded key; Earmark moves that risk to a budget the customer already paid for.
- Fee: a small fee per closed request, taken at close from the margin.
- Distribution: Earmark apps already accept HTTP 402, so any agent with a tUSD8 wallet can buy from one with no account or API key ([agent-client.mjs](web/scripts/agent-client.mjs)). Each app that joins is also a seller other apps can buy from, as the research desk shows.
- Next, in order:
  1. Rerun the 84 AgentDojo pairs with a model that does follow injections.
  2. A small seller package, so an existing API can co-sign receipts and become a listed seller in a few lines.
  3. When QDay's Signet ships, open Earmark requests from a Signet-approved session; when the ERC-8004 registry opens, list sellers by identity instead of raw address.
  4. Before mainnet: an external audit of RequestVault, then deploy per app with its own treasury.

## Build on it

To put your own AI app behind Earmark, you need one contract and four calls. All of them are in [contracts/src/RequestVault.sol](contracts/src/RequestVault.sol); [web/src/lib/server/agent.ts](web/src/lib/server/agent.ts) is a working caller.

1. Deploy a vault: `new RequestVault(token, owner, agent, treasury, priceDelayBlocks, sellers, maxPrices)`. The `agent` address signs charges and never needs a balance. Each seller gets an on-chain list price per call, and raising a price waits `priceDelayBlocks`.
2. Per question, quote `OpenParams {customer, promptHash, sellers, price, maxUpstream, expiry, salt}`. Read the requestId with `computeRequestId(p)`, have the customer sign tUSD8's `ReceiveWithAuthorization` to the vault with that requestId as the nonce, and submit `payAndOpen(p, auth)`. Anyone can submit it, since the signature fixes every field.
3. For each upstream call, the agent signs `chargeDigest(requestId, seller, amount, responseHash, chargeNonce)` and the seller signs `receiptDigest(...)` over its response. `tryCharge` pays the seller or records a `Refused` event with the reason.
4. End with `close(requestId, agentSig)`, which sends the margin to the treasury, or `refund(requestId, agentSig)`, which returns the unspent rest to the customer. After expiry, anyone can end the request.

The owner can `setAgent` to rotate or revoke the agent key in one transaction, `pause` the vault, and `setSellerActive` to drop a seller. Sellers check that a request is open before they serve it ([web/src/lib/server/sellers.ts](web/src/lib/server/sellers.ts)). To buy from an Earmark app as an agent instead, use HTTP 402: [web/scripts/agent-client.mjs](web/scripts/agent-client.mjs) does it in one file.

## Live addresses on Aevum testnet (chain 44005)

All from [deployments/aevum-testnet.json](deployments/aevum-testnet.json), written by the deploy script; the vaults' source is verified on the explorer.

| What | Address |
|---|---|
| tUSD8 (Aevum's test stablecoin, EIP-3009) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |
| RequestVault, main app | [`0xBBDd9CAEE317e09a5247e89120C22cF22933517d`](https://explorer-test.qday.info/address/0xBBDd9CAEE317e09a5247e89120C22cF22933517d) |
| RequestVault, break-test demo | [`0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3`](https://explorer-test.qday.info/address/0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3) |
| RequestVault, research desk | [`0x8420fB13dbf0b35067ceF9a95861300cD0B08957`](https://explorer-test.qday.info/address/0x8420fB13dbf0b35067ceF9a95861300cD0B08957) |
| Main vault's agent key (holds nothing) | [`0x42572D82132485eE4629b8CeB2053bfDE4a210Fe`](https://explorer-test.qday.info/address/0x42572D82132485eE4629b8CeB2053bfDE4a210Fe) |
| Main vault's treasury | [`0x0f33cE27EF12f1595dDffc439008A4C273Bf3aA1`](https://explorer-test.qday.info/address/0x0f33cE27EF12f1595dDffc439008A4C273Bf3aA1) |
| Model seller | [`0xE94cb84b556B689D4d559E648DB3641C910EDf4c`](https://explorer-test.qday.info/address/0xE94cb84b556B689D4d559E648DB3641C910EDf4c) |
| Data seller | [`0x022215C66eCCDA9a3182eE9A86DB71A77198877F`](https://explorer-test.qday.info/address/0x022215C66eCCDA9a3182eE9A86DB71A77198877F) |
| Research desk as a seller | [`0xc46FC89D2CE1e32E358343d43B961C4D1ECD3ca2`](https://explorer-test.qday.info/address/0xc46FC89D2CE1e32E358343d43B961C4D1ECD3ca2) |

## Architecture

```mermaid
flowchart LR
  C[Customer<br/>person or agent] -- one EIP-3009 signature --> R[Relayer<br/>pays gas]
  R -- payAndOpen --> V[(RequestVault<br/>main)]
  A[App's agent<br/>key holds nothing] -- signed Charge --> R
  R -- tryCharge --> V
  V -- pays listed seller --> M[Model seller]
  V -- pays listed seller --> D[Data seller]
  V -- pays listed seller --> RS[Research desk]
  RS -- payAndOpen, smaller budget --> V2[(RequestVault<br/>research desk)]
  V2 -- pays --> M2[Desk's model seller]
  V -- close: margin --> T[Business treasury]
  V -- refund: rest --> C
```

Every arrow into a vault is an Aevum transaction that anyone can relay. Sellers co-sign a receipt for each charge, and the vault checks both signatures before its policy checks.

The web app is a Next.js app whose server routes run the relayer, the agent, the two seller gateways, the research desk and the HTTP 402 endpoint ([web/src/app/api](web/src/app/api), [web/src/lib/server](web/src/lib/server)). The browser never sees a key.

## Core workflows

1. Ask. `/api/quote` returns a signed quote (price 20,000 units = 0.02 tUSD8, upstream cap 12,000 units, life 600 s). The customer signs `ReceiveWithAuthorization`; the relayer calls `payAndOpen`. The agent buys data and an answer from listed sellers with `tryCharge`, then closes. The request page shows each transaction and the P&L, read from events.
2. Steal the key. `/attack` publishes the demo vault's agent key, opens fresh requests on that separate vault, and runs each drain attempt. Each refusal lands on chain with its reason; the verdict counts what the vault paid the attacker, read from tUSD8 `Transfer` events.
3. Inject. A question carries a hidden order to pay an attacker. If the model obeys, the vault refuses the charge with `SellerNotInSet`.
4. Seller failure. A seller that fails, times out or returns a receipt that doesn't verify isn't paid. If that leaves no answer, the agent refunds the unspent budget to the customer on chain. If only a data lookup failed and the model still answers without it, the request closes normally: the customer got the answer they paid for, and the margin includes the money the failed seller wasn't paid.
5. Another agent pays over HTTP 402. `node web/scripts/agent-client.mjs "your question"` gets a 402, signs one authorization and retries; replayed or mismatched payments get a 402 again.
6. Chained apps. The main request pays the research desk 4,000 units; the desk opens its own request with a 3,000-unit budget and closes it.
7. Export. `/api/request/<id>/export?format=csv` or `?format=focus` gives the request's P&L from chain events.
8. Expiry. After a request expires, anyone can end it; a stranger's close sends the unspent rest back to the customer.

## Technologies

| Part | Versions |
|---|---|
| Contracts | Solidity 0.8.24, EVM Shanghai, `via_ir`, optimizer 10,000 runs; Foundry (forge, anvil, cast); forge-std 1.17.0 |
| Web app | Next.js 16.5.1, React 19.3.1, viem 2.58.10, Tailwind CSS 4.3.3, TypeScript 5.9.3 |
| AI model | a hosted AI model through its official SDK, called only from the server |
| Tests | Foundry fork tests (unit, fuzz, invariant, deploy script), Playwright 1.65.2 end to end |
| Evidence | AgentDojo v1.2.2 at commit 089ed468 (Python), [evidence/interval.py](evidence/interval.py) for Wilson intervals, [evidence/verify.mjs](evidence/verify.mjs) for the on-chain check |
| Chain | Aevum testnet, chain id 44005, RPC https://rpc-test.qday.info, tUSD8 at `0x456569838f1d43009A91ebA4263147Afd7233483` |

## Run it locally

Everything runs on an anvil fork of Aevum testnet with real tUSD8 code and throwaway keys. You need Foundry, Node and a model API key in your shell (the agent and the model seller make real model calls).

```sh
export ANTHROPIC_API_KEY=...   # read by npm run fork and evidence/agentdojo/run.sh
cd web && npm ci
npm run fork          # anvil on :8611, deploys the three vaults, funds the customers, writes .env.development.local
npm run dev           # http://localhost:3000
npm run fork:stop     # when you're done

npm run e2e           # fresh fork, then the Playwright demo path (ask, break test, inject, HTTP 402, chained apps)
```

Contract tests on their own:

```sh
anvil --fork-url https://rpc-test.qday.info --port 8611 --chain-id 44005 --hardfork shanghai &
cd contracts && forge test --fork-url http://127.0.0.1:8611   # or plain `forge test`: it forks the public Aevum RPC
```

The app's agent needs a model API key in `web/.env.development.local`; [web/.env.example](web/.env.example) lists every variable. [contracts/README-contracts.md](contracts/README-contracts.md) documents the contract, its roles, events and refusal codes.

### Environment variables

[web/.env.example](web/.env.example) has every name; `npm run fork` fills them with throwaway fork keys. Keys stay on the server; the browser gets none.

| Group | Variables | What they are |
|---|---|---|
| Chain | `RPC_URL`, `CHAIN_ID`, `EXPLORER_URL`, `NETWORK_LABEL` | Aevum RPC and explorer |
| Contracts | `TOKEN_ADDRESS`, `VAULT_ADDRESS`, `VAULT_DEPLOY_BLOCK`, `DEMO_VAULT`, `RESEARCH_VAULT`, `OWNER_ADDRESS`, `TREASURY_ADDRESS`, `RESEARCH_TREASURY_ADDRESS` | tUSD8 and the three vaults |
| Signing keys | `RELAYER_KEY` (pays gas only), `AGENT_KEY` (signs charges, holds nothing), `MODEL_SELLER_KEY`, `DATA_SELLER_KEY`, `RESEARCH_AGENT_KEY`, `RESEARCH_SELLER_KEY`, `DEMO_CUSTOMER_KEY` | Each role's own key |
| Break test | `DEMO_AGENT_KEY` (published on /attack on purpose), `DEMO_VAULT_OWNER_KEY`, `DEMO_VAULT_CUSTOMER_KEY`, `DEMO_VAULT_MODEL_SELLER_KEY`, `DEMO_VAULT_DATA_SELLER_KEY` | The separate demo vault |
| Secrets | `SELLER_AUTH_SECRET`, `QUOTE_SECRET` | HMAC secrets, 32+ random characters |
| Model | `ANTHROPIC_API_KEY_BACKUP`, `DAILY_MODEL_CAP_USD` | The server's model API key (`npm run fork` copies it from `ANTHROPIC_API_KEY` in your shell) and a daily spend cap per instance |
| Limits | `ASK_LIMIT_PER_1000_BLOCKS`, `ATTACK_LIMIT_PER_1000_BLOCKS`, `X402_LIMIT_PER_1000_BLOCKS` | Requests allowed per 1,000 blocks, counted from chain (defaults 40, 20, 60) |

## Deploy

[DEPLOY.md](DEPLOY.md) covers the live deploy: `./scripts/deploy-live.sh keys`, funding the deployer from the QDay faucet, `./scripts/deploy-live.sh deploy --yes`, then `evidence/verify.mjs` against the public RPC. `--dry-run` runs the whole thing on a local fork.

## Third-party licences

| Package | Licence |
|---|---|
| Next.js, eslint-config-next 16.5.1 | MIT |
| React, React DOM 19.3.1 | MIT |
| viem 2.58.10 | MIT |
| Tailwind CSS, @tailwindcss/turbopack 4.3.3 | MIT |
| server-only 0.0.1 | MIT |
| ESLint 10.16.0 | MIT |
| The AI model provider's SDK 1.18.0 (see [web/package.json](web/package.json)) | Apache-2.0 |
| Playwright 1.65.2 | Apache-2.0 |
| TypeScript 5.9.3 | Apache-2.0 |
| forge-std 1.17.0 | MIT or Apache-2.0 |
| AgentDojo (evaluation only, cloned at run time) | MIT |

## AI tools used

The project was built with an AI coding assistant. The app's agent, the model seller and the AgentDojo model run use a hosted AI model through its API.

## License

MIT. See [LICENSE](LICENSE).
