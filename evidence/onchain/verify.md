# Earmark on-chain check

**PASS**: 0 requests across 3 vaults re-read from `https://rpc-test.qday.info` (chain 44005), blocks 5367006 to 5367295; 0 problems. Revenue = upstream + margin + refund (+ held while open) holds to the unit for 0 of 0 requests; the vaults paid the attacker 0 units.

Deployment: commit `c35499ee87d08efb13fed9099f0a55a8e3902c34`, deploy block 5367006. 4 RPC calls. Generated 2026-12-10T22:37:20.399Z.

## Totals (tUSD8 units, 6 decimals)

| Vault | Opened | Charges | Refused | Closed | Refunded | Open | Revenue | Upstream | Margin | Refunds | Held | totalHeld() | Balance |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| [main](https://explorer-test.qday.info/address/0xBBDd9CAEE317e09a5247e89120C22cF22933517d) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| [demo](https://explorer-test.qday.info/address/0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| [research](https://explorer-test.qday.info/address/0x8420fB13dbf0b35067ceF9a95861300cD0B08957) | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| **all** | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | | |

## Attacker

[0x6765BFB8CC23A93c69349FDE97747da71D247c32](https://explorer-test.qday.info/address/0x6765BFB8CC23A93c69349FDE97747da71D247c32) holds 0 units (0.000000 tUSD8). Paid by the vaults: **0**. Received from others: 0.
- no tUSD8 transfers to it in this range

## Refused charges

None.

## Requests

| Vault | Request | Customer | Price | Upstream | Margin | Refund | Held | Status | Check |
|---|---|---|---|---|---|---|---|---|---|

## Problems

None.

Rerun: `node evidence/verify.mjs --rpc https://rpc-test.qday.info --deployments deployments/aevum-testnet.json --to-block 5367295`
