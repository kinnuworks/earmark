# Deploying to Aevum testnet, and re-checking it

Three steps. Make the keys, fund the deployer, deploy. After that, anyone can re-read every request from the public RPC without a key.

Needs Foundry, node, jq, openssl and `web/node_modules` (`cd web && npm ci`).

```sh
./scripts/deploy-live.sh keys            # once; prints the deployer address to fund
# ask the QDay faucet (Discord) for about 1 tQDAY and 5 tUSD8 to that address
./scripts/deploy-live.sh deploy --yes    # checks the balance, prints the plan, deploys
node evidence/verify.mjs --rpc https://rpc-test.qday.info --deployments deployments/aevum-testnet.json --out evidence/onchain

./scripts/deploy-live.sh --dry-run       # all of the above on a local fork (port 8631), throwaway keys
```

## `keys`

Makes the deployer key and the role keys with `cast wallet new`. The roles are the relayer, three agents, sellers, both demo customers, the research desk, both treasuries and the x402 client. It also makes `SELLER_AUTH_SECRET` and `QUOTE_SECRET`. Everything goes straight into `deployments/.secrets/aevum-testnet.env`, a git-ignored file at mode 600. Keys are never printed or passed as arguments, and a rerun reuses the file. The command prints the number of keys made and reused, the deployer's address, and what to ask the faucet for. The plan needs at least about 0.25 tQDAY and 1.3 tUSD8.

## `deploy`

It prints each step as it runs:

1. **Preflight.** Commit hash, chain id 44005 and gas price. It refuses uncommitted changes under `contracts/` unless you pass `--allow-dirty`.
2. **Addresses**, then the deployer's tQDAY and tUSD8 balances on the live chain. It stops if the deployer holds no tQDAY.
3. **Budget.** For 1 tQDAY and 5 tUSD8 the dry run planned:
   - relayer 0.88 tQDAY (about 733 asks)
   - no gas for agents, sellers or customers (the demo agent must hold none)
   - demo customer 2 tUSD8 (about 100 asks), x402 client 1 tUSD8, demo-vault customer 1 tUSD8
   - the deployer keeps 0.1 tQDAY and 1 tUSD8

   `EARMARK_NATIVE_RESERVE` and `EARMARK_TUSD8_RESERVE` change the reserves. A wallet is only refilled once it falls below half its target. Without `--yes`, it asks before sending.
4. **Deploy.** `forge script --legacy --slow`, signed from a throwaway encrypted keystore. Skipped if `deployments/aevum-testnet.json` already points at live contracts.
5. **Fund.** One line per transfer, each with its tx hash.
6. **Record.** `deployments/aevum-testnet.json` (commit this one): addresses, deploy blocks, commit, roles, funding txs and explorer links, read back from the chain. It holds no keys.
7. **Explorer verification.** Uses blockscout. If it fails, it prints the retry command and carries on.
8. **Web env.** `web/.env.production.local` (mode 600, git-ignored) takes the addresses and the web keys from the secrets file. `ANTHROPIC_API_KEY_BACKUP` comes from `./keys.sh env`.
9. **Vercel lines**, printed but not run. Each secret is piped in with no value shown:
   `grep -E '^AGENT_KEY=' deployments/.secrets/aevum-testnet.env | cut -d= -f2- | tr -d '\n' | vercel env add AGENT_KEY production --cwd web`

`--dry-run` also sends six requests through the fork and then runs `verify.mjs` on them. The requests cover charges, each refusal, close, refund, the research desk hop and a stranger's close after expiry. To test a rerun, run `--dry-run --keep-fork`, then `--dry-run --resume`.

## `evidence/verify.mjs`

From the deploy block onward, in 1,000-block chunks, it reads:
- every vault event;
- every tUSD8 transfer into or out of the vaults;
- every transfer to the attacker.

It prints markdown with explorer links: a PASS or FAIL line, per-vault totals, the attacker's balance and incoming transfers, every refusal with its reason, and one row per request. `--out` also writes `verify.md` and `verify.json`. It exits 0 on PASS.

PASS means:
- price = upstream + margin + refund (+ held while open), to the unit;
- every event matches its transfer;
- `totalHeld()` matches the open requests;
- no vault paid the attacker.

On the fork it passed on 6 requests. After I made a vault send the attacker 30 units, it failed.
