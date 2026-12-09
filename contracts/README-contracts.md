# RequestVault (v2)

One contract, `src/RequestVault.sol`, for an app that sells answers per request on Aevum (chain 44005), paid in tUSD8.

A customer pays for one request. That payment opens a budget for that request only. The app's agent key holds no tokens: it signs charges, and the vault pays listed sellers from that request's budget. A seller is only paid with its own signed receipt for the response it delivered. Anyone can relay the transactions and pay the gas.

Solidity 0.8.24, `evm_version = "shanghai"` (no transient storage), `via_ir = true`, no external libraries.

## Roles

| Role | Can do |
|---|---|
| owner | `setSeller`, `setSellerActive`, `setAgent` (rotate or revoke in one tx), `setTreasury`, `pause`/`unpause`, two-step `transferOwnership`/`acceptOwnership`, `close` and `refund` any open request |
| agent | signs `Charge`, `Close` and `Refund` messages (EIP-712). Holds nothing. |
| seller | signs a `Receipt` for each charge (EOA or ERC-1271 contract) |
| customer | signs one EIP-3009 `ReceiveWithAuthorization`; may `close` its own request |
| anyone | relays every call; `close` after expiry (the unspent rest then goes back to the customer); `skim` |

## Flow

1. **Open.** The customer signs tUSD8's `ReceiveWithAuthorization(from=customer, to=vault, value=price, validAfter, validBefore, nonce=requestId)`, where

   ```
   sellerSetHash = keccak256(abi.encode(sortedSellers))          // address[], strictly ascending
   requestId     = keccak256(abi.encode(vault, chainId, customer, promptHash, sellerSetHash,
                                        price, maxUpstream, expiry, salt))
   ```
   `payAndOpen(OpenParams, PaymentAuth)` recomputes the requestId, so the signature fixes the seller set, price, upstream cap and expiry. It pulls `price` and opens the request. `maxUpstream <= price`, 1 to 16 sellers, `expiry` in unix seconds.
2. **Charge.** `charge(requestId, sellers[], seller, amount, responseHash, chargeNonce, agentSig, sellerSig)`. `tryCharge` takes the same inputs.
3. **Settle.** `close(requestId, agentSig)` sends `price - spent` to the treasury as margin. `refund(requestId, agentSig)` sends `price - spent` back to the customer.

## Who can close, and where the rest goes

| Caller | Before expiry | After expiry |
|---|---|---|
| owner | `Closed`, rest to the treasury | `Closed`, rest to the treasury |
| anyone with the agent's `Close` signature | `Closed`, rest to the treasury | `Closed`, rest to the treasury |
| the customer | `Closed`, rest to the treasury | `Refunded`, rest to the customer |
| anyone else | reverts `NotAuthorized` | `Refunded`, rest to the customer |

After expiry, anyone can end a request that the agent left open, so money never sits in the vault. When that someone is not the owner or the agent, the unspent rest (`price - spent`) goes back to the customer, not to the treasury: an app that never closed a request doesn't earn its margin, and a stranger can't push it there. What sellers were already paid stays paid. The agent's normal close is unchanged. The post-expiry path emits `Refunded(requestId, customer, price - spent, spent)` and sets the status to `Refunded`. A customer that tUSD8 has blacklisted can't receive it, so that path reverts; the owner can close instead.

## EIP-712

Domain: `name "RequestVault"`, `version "2"`, `chainId`, `verifyingContract` (also exposed through EIP-5267 `eip712Domain()`).

```
Charge(bytes32 requestId,address seller,uint256 amount,bytes32 responseHash,uint256 chargeNonce)   // agent
Receipt(bytes32 requestId,uint256 amount,bytes32 responseHash,uint256 chargeNonce)                 // seller
Close(bytes32 requestId)                                                                            // agent
Refund(bytes32 requestId)                                                                           // agent
```
Signatures are 65-byte `r,s,v` (low `s` only, `v` 27 or 28) for EOAs, or ERC-1271 for contracts. Helpers: `chargeDigest`, `receiptDigest`, `closeDigest`, `refundDigest`, `computeRequestId`, `sellerSetHash`.

## Charge rules

Signatures are checked first and a bad one always reverts (`BadAgentSig`, `BadSellerSig`), so nobody can make the vault log refusals without the agent's and the seller's signatures. Zero amount reverts `ZeroAmount`. A `sellers[]` that doesn't hash to the stored set reverts `SellerSetMismatch`. Then the policy checks run in this order:

| Code | Reason | Meaning |
|---|---|---|
| 2 | `Paused` | owner paused the vault |
| 0 | `NotOpen` | never opened, closed or refunded |
| 1 | `Expired` | `block.timestamp > expiry` |
| 7 | `NonceUsed` | this `chargeNonce` was already used (or refused) for this request |
| 3 | `SellerNotInSet` | seller not in the set the customer signed |
| 4 | `SellerInactive` | seller not listed, or deactivated |
| 5 | `OverListPrice` | `amount` above the seller's effective `maxPricePerCall` |
| 6 | `OverBudget` | `spent + amount > maxUpstream` |

`charge` reverts with `ChargeRefused(reason)`. `tryCharge` emits `Refused` and returns `false`. It also burns the nonce, so one signed charge gets one outcome on chain. Nonces are per request and unordered.

## Seller registry

`setSeller(seller, maxPricePerCall)`: a new seller is listed and active at once. A lower or equal price applies at once and cancels any pending increase. A higher price is queued and applies `priceDelayBlocks` blocks later (1,800 by default in the deploy script and in `web/scripts/dev-fork.mjs`). `effectivePrice(seller)` returns the price in force for the current block. `setSellerActive` turns a listed seller on or off. Turning a seller back on does not skip a pending increase.

### Price increases and open requests

The longest request the app opens lives 600 s (ask, x402 and the injection run; the research desk's live 300 s). Aevum makes about one block a second, so 600 s is about 600 blocks. The default delay of 1,800 blocks is three times that: an increase queued after a request opens matures about 1,200 blocks after that request has expired. We chose the delay alone over a per-request price snapshot. A snapshot needs the block each request opened at, and `Request` has only 8 spare bits across its three slots, so it would cost a new storage slot (about 20,000 gas) on every open. It would also need each seller's price history, because `setSeller` folds a matured increase into the base price when it queues the next one. The delay depends on blocks staying near one a second: if Aevum ever made more than three blocks a second, raise `PRICE_DELAY_BLOCKS` before deploying.

## Events

```
RequestOpened(bytes32 indexed requestId, address indexed customer, bytes32 promptHash, address[] sellers,
              bytes32 sellerSetHash, uint256 price, uint256 maxUpstream, uint256 expiry, bytes32 salt)
Charged(bytes32 indexed requestId, address indexed seller, uint256 amount, bytes32 responseHash, uint256 chargeNonce)
Refused(bytes32 indexed requestId, address indexed seller, uint256 amount, uint256 chargeNonce, Reason reason)
Closed(bytes32 indexed requestId, uint256 revenue, uint256 upstreamCost, uint256 margin)
Refunded(bytes32 indexed requestId, address indexed customer, uint256 amount, uint256 upstreamCost)
SellerListed, SellerPriceSet, SellerPriceIncreaseQueued(seller, price, effectiveBlock), SellerActiveSet,
AgentRotated, TreasurySet, PausedSet, OwnershipTransferStarted, OwnershipTransferred, Skimmed
```

## Views

`getRequest(id)` (customer, price, sellerSetHash, maxUpstream, spent, expiry, status), `remainingBudget(id)` (0 unless open and unexpired), `effectivePrice(seller)`, `getSeller(seller)`, `chargeNonceUsed(id, nonce)`, `totalHeld()`.

## Money rule

`totalHeld` is the sum of `price - spent` over open requests, and the vault's tUSD8 balance equals it. Tokens sent straight to the vault (outside `payAndOpen`) can be moved to the treasury by anyone with `skim()`. Pausing stops `payAndOpen` and every charge. `close` and `refund` still work while paused, so money can always leave. A refund to a customer that tUSD8 has blacklisted reverts; the owner can close the request instead.

## Tests (fork of Aevum testnet, real tUSD8)

```sh
anvil --fork-url https://rpc-test.qday.info --port 8611 --chain-id 44005 --hardfork shanghai &
forge test --fork-url http://127.0.0.1:8611          # or plain `forge test`: setUp selects the fork at :8611
forge test --fork-url http://127.0.0.1:8611 --gas-report
```
`AEVUM_FORK_URL` overrides the fork URL. The default invariant campaign is 16 runs of 40 calls (about a minute on the fork). `FOUNDRY_PROFILE=deep` runs 128 runs of 60 calls and 2,000 fuzz runs. Tests never keep a local copy of `block.number` across `vm.roll`, because under via-ir the compiler can re-read it. Test accounts are funded by impersonating the tUSD8 holder `0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05` on the fork.

- `test/RequestVault.t.sol`: success paths, each refusal both as a revert and as a `Refused` event, signature binding (every open param, other vault, other chain, malleable `s`), leaked agent key with and without open requests, key rotation and revocation, prompt injection to an attacker, the price timelock, close and refund accounting to the unit, ERC-1271 customer and seller, and a fuzz test of spend bounds.
- Closing: a third party's close after expiry refunds the customer (sellers already paid stay paid); the customer's own close after expiry refunds it too; the agent's close before expiry, and the agent's or owner's close after it, still send the margin to the treasury; a third party's close before expiry is still refused.
- `test/RequestVault.invariant.t.sol`: random opens, charges to any payee, closes (owner, customer, agent signature, and a stranger with no signature, refused before expiry and refunding the customer after it), refunds, price changes, pauses, key rotations, donations and time. It checks that the vault balance equals the sum of `price - spent` over open requests, that every unit is conserved, and that the attacker and the agent key never hold tokens.
- `test/Deploy.t.sol`: checks the default price delay (1,800 blocks) outlasts the longest request; runs the deploy script against the fork with env vars set, deploys both vaults with separate agents, sellers and funded customers, and deploys the research desk vault (own agent, treasury and seller set; refuses a shared agent, an unlisted desk seller, or a desk that lists itself).

## Deploy

To deploy all three vaults to Aevum testnet with keys, funding, explorer verification and the web env, use `./scripts/deploy-live.sh`. To re-check the results from the public RPC, use `node evidence/verify.mjs`. Both are described in `../DEPLOY.md`. The commands below run the script by hand.

```sh
OWNER=0x... AGENT=0x... TREASURY=0x... SELLERS=0xA,0xB SELLER_PRICES=5000,1200 \
  forge script script/Deploy.s.sol --fork-url http://127.0.0.1:8611     # dry run on the fork
```
Add `--rpc-url aevum --broadcast` plus a signer only when you mean to deploy to the testnet.

The same script can deploy a second, separate vault for the public leaked-key test (the app publishes that vault's agent key on /attack) and fund each vault's customer from the broadcaster's tUSD8:

```sh
CUSTOMER=0x... CUSTOMER_FUNDING=5000000 \
DEMO_AGENT=0x... DEMO_SELLERS=0xC,0xD DEMO_SELLER_PRICES=5000,1000 DEMO_CUSTOMER=0x... DEMO_CUSTOMER_FUNDING=1000000 \
  forge script script/Deploy.s.sol ...
```
The script refuses a demo vault that shares the main vault's agent, any seller, or its customer.

It can also deploy the research desk's vault: a second Earmark app whose seller address is in the main vault's seller set. What the main vault pays that address funds the desk's own request on its own vault (the desk's seller address is that request's customer), bound to the desk's seller set and a smaller `maxUpstream`. No contract change is involved: each hop is an ordinary `charge`, `payAndOpen`, `charge` and `close`.

```sh
RESEARCH_AGENT=0x... RESEARCH_SELLERS=0xModel RESEARCH_SELLER_PRICES=3000 \
RESEARCH_TREASURY=0x... RESEARCH_SELLER=0xDesk \
  forge script script/Deploy.s.sol ...
```
`RESEARCH_SELLER` must be one of `SELLERS`, must not be in `RESEARCH_SELLERS`, and the desk's agent must differ from the main and demo agents. `web/scripts/dev-fork.mjs` runs it this way on the local fork.
