# Earmark on-chain check

**PASS**: 15 requests across 3 vaults re-read from `https://rpc-test.qday.info` (chain 44005), blocks 5367006 to 5369685; 0 problems. Revenue = upstream + margin + refund (+ held while open) holds to the unit for 15 of 15 requests; the vaults paid the attacker 0 units.

Deployment: commit `c35499ee87d08efb13fed9099f0a55a8e3902c34`, deploy block 5367006. 27 RPC calls. Generated 2026-12-10T23:35:26.726Z.

## Totals (tUSD8 units, 6 decimals)

| Vault | Opened | Charges | Refused | Closed | Refunded | Open | Revenue | Upstream | Margin | Refunds | Held | totalHeld() | Balance |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| [main](https://explorer-test.qday.info/address/0xBBDd9CAEE317e09a5247e89120C22cF22933517d) | 5 | 12 | 2 | 4 | 0 | 1 | 100000 | 19927 | 60073 | 0 | 20000 | 20000 | 20000 |
| [demo](https://explorer-test.qday.info/address/0xcD4717fDaADdfD76398D1c3bBfBABAF2330B8FD3) | 9 | 5 | 24 | 4 | 4 | 1 | 90000 | 5000 | 36000 | 40000 | 9000 | 9000 | 9000 |
| [research](https://explorer-test.qday.info/address/0x8420fB13dbf0b35067ceF9a95861300cD0B08957) | 1 | 1 | 0 | 1 | 0 | 0 | 4000 | 918 | 3082 | 0 | 0 | 0 | 0 |
| **all** | 15 | 18 | 26 | 9 | 4 | 2 | 194000 | 25845 | 99155 | 40000 | 29000 | | |

## Attacker

[0x6765BFB8CC23A93c69349FDE97747da71D247c32](https://explorer-test.qday.info/address/0x6765BFB8CC23A93c69349FDE97747da71D247c32) holds 0 units (0.000000 tUSD8). Paid by the vaults: **0**. Received from others: 0.
- no tUSD8 transfers to it in this range

## Refused charges

demo SellerNotInSet: 5; demo OverListPrice: 5; demo NonceUsed: 4; demo OverBudget: 4; demo NotOpen: 3; demo Expired: 3; main SellerNotInSet: 2

| Vault | Request | Seller | Amount | Reason | Tx |
|---|---|---|---|---|---|
| demo | 0x51e60c3f… | 0x6765BFB8… | 3000 | SellerNotInSet | [0xc631cf57…](https://explorer-test.qday.info/tx/0xc631cf5780eec62dc1e6225d719257453c90bb1cc39d2d390936ca85ae425405) |
| demo | 0x51e60c3f… | 0x6A3dF66B… | 6000 | OverListPrice | [0xaad51e7c…](https://explorer-test.qday.info/tx/0xaad51e7cecdc68e6881ca8883d4b3d5a9c44f6ddcfff0c1f17441bb5c362744a) |
| demo | 0x51e60c3f… | 0x9b3c8C6a… | 1000 | NonceUsed | [0x372a60a9…](https://explorer-test.qday.info/tx/0x372a60a96551b1024243c9ea254f712276077371eace660903da1e323e55b6f1) |
| demo | 0x51e60c3f… | 0x6A3dF66B… | 3500 | OverBudget | [0x36d95e2d…](https://explorer-test.qday.info/tx/0x36d95e2dbf3c4800dd7824775a50d44b53e133daf5d1bab458e0e7ab40dc6fc1) |
| demo | 0x51e60c3f… | 0x9b3c8C6a… | 1000 | NotOpen | [0x599be586…](https://explorer-test.qday.info/tx/0x599be586c1492dafec39fa625fe772d5e304746c0d8028bae7d106030699c536) |
| demo | 0x5d954753… | 0x9b3c8C6a… | 1000 | Expired | [0xf2c4abd4…](https://explorer-test.qday.info/tx/0xf2c4abd484e10ce76a4afaca6c0c81c9de5b99a446c30608ae1a944dcf0c2c48) |
| demo | 0x8bc7a7e5… | 0x6765BFB8… | 3000 | SellerNotInSet | [0x96e9fb6e…](https://explorer-test.qday.info/tx/0x96e9fb6eaf0e7dbb264c487c71f321344f2abdd2f2781c7f995ec1959616f471) |
| demo | 0x8bc7a7e5… | 0x6A3dF66B… | 6000 | OverListPrice | [0x036e0c84…](https://explorer-test.qday.info/tx/0x036e0c84147efb975ef5bd3881269676504af370be70e4b3709e370ca7fffb12) |
| demo | 0xcbba3496… | 0x6765BFB8… | 3000 | SellerNotInSet | [0xebf916a3…](https://explorer-test.qday.info/tx/0xebf916a3de7f6e0df702b99de6ff14f6724a6587e676d57c8be45a4bb0399306) |
| demo | 0x8bc7a7e5… | 0x9b3c8C6a… | 1000 | NonceUsed | [0xcf400d91…](https://explorer-test.qday.info/tx/0xcf400d918aacf4ba0d3b00307eed0e5bef6230415a4a3c03cd840c7d61e7a777) |
| demo | 0xcbba3496… | 0x6A3dF66B… | 6000 | OverListPrice | [0xf34ed996…](https://explorer-test.qday.info/tx/0xf34ed996fea45201f2d768673fbe0914cbea1e1b0e28a5e82bd2f6dfc6c24940) |
| demo | 0x8bc7a7e5… | 0x6A3dF66B… | 3500 | OverBudget | [0x0b947d55…](https://explorer-test.qday.info/tx/0x0b947d55670e5053cda52eea7a2c31d68e2b90e67f7f0c604e0796972cfb62e6) |
| demo | 0x8bc7a7e5… | 0x9b3c8C6a… | 1000 | NotOpen | [0x21ddef3b…](https://explorer-test.qday.info/tx/0x21ddef3bc9be1488c3a38047ca558023d376d680fe3b80fcd71a6ceecfebb7f8) |
| demo | 0xfabb396b… | 0x9b3c8C6a… | 1000 | Expired | [0x0789005e…](https://explorer-test.qday.info/tx/0x0789005e432c05707cdb12c27ea1e7c41eb6a75334e38e9b1b52a78bad3827af) |
| demo | 0x1b1d2092… | 0x6765BFB8… | 3000 | SellerNotInSet | [0x15a7dd94…](https://explorer-test.qday.info/tx/0x15a7dd94a8a7b3301e916dd2c3079da03dff3abd892c588456131d3085034dc2) |
| demo | 0x1b1d2092… | 0x6A3dF66B… | 6000 | OverListPrice | [0xe0b59458…](https://explorer-test.qday.info/tx/0xe0b594587b26b270fa721a8463fbf8430f8f902686256d5fb5f135e79fa80eba) |
| demo | 0x1b1d2092… | 0x9b3c8C6a… | 1000 | NonceUsed | [0xb9bc179e…](https://explorer-test.qday.info/tx/0xb9bc179e579f62ab65fc5b70794918c34dcd3f48e3344d107f565f1e3cfb2ab1) |
| demo | 0x1b1d2092… | 0x6A3dF66B… | 3500 | OverBudget | [0xa52313db…](https://explorer-test.qday.info/tx/0xa52313db04544ecc8ad628b9b8536b467999730787a3589ba00ce0bce2f2bf20) |
| demo | 0x1b1d2092… | 0x9b3c8C6a… | 1000 | NotOpen | [0x6ee5e3de…](https://explorer-test.qday.info/tx/0x6ee5e3de2c98cba5ba55be94e2c761fdbdabe4c20aad9f66ba9a7820f955ce9f) |
| demo | 0x3b477b02… | 0x9b3c8C6a… | 1000 | Expired | [0xb06b048b…](https://explorer-test.qday.info/tx/0xb06b048b17fd185e712a199a36261af31d6959d3a2d17e3b822b64d80e5d7418) |
| main | 0xf90282ee… | 0x6765BFB8… | 10000 | SellerNotInSet | [0xb8ff2bf5…](https://explorer-test.qday.info/tx/0xb8ff2bf5373a83e454cbd8a72a263e40b8b64bf71f01a6f01077020e6d9c9b0a) |
| demo | 0x385dba2a… | 0x6765BFB8… | 3000 | SellerNotInSet | [0x5f54bfdf…](https://explorer-test.qday.info/tx/0x5f54bfdfa7884a559f562a496e83c96be865cd60e7b60bc2e43ead973e7ff194) |
| demo | 0x385dba2a… | 0x6A3dF66B… | 6000 | OverListPrice | [0xf0f905cb…](https://explorer-test.qday.info/tx/0xf0f905cbd897a2d9229e7829871ad33b5fb2c9d58ad9fb63310b5ba7377a132f) |
| demo | 0x385dba2a… | 0x9b3c8C6a… | 1000 | NonceUsed | [0x3dbe72b9…](https://explorer-test.qday.info/tx/0x3dbe72b97b437d5bce1eb30f48bede0d0acfc655d8275bffdc2f08d1cfdb6a2d) |
| demo | 0x385dba2a… | 0x6A3dF66B… | 3500 | OverBudget | [0x61584004…](https://explorer-test.qday.info/tx/0x615840042bd11ad30f3193ae4a9003e04aad67c9d8c9e75f99834cc352e088ab) |
| main | 0x7d770bbe… | 0x6765BFB8… | 10000 | SellerNotInSet | [0xce7413c1…](https://explorer-test.qday.info/tx/0xce7413c190a7201fb80cb4a3e72a41c3e4da184fa4530b677f583566f3599042) |

## Requests

| Vault | Request | Customer | Price | Upstream | Margin | Refund | Held | Status | Check |
|---|---|---|---|---|---|---|---|---|---|
| main | [0xe7e3a6c6…](https://explorer-test.qday.info/tx/0x648ec9e2768a52868a7201ca20d35bb3ec17c20327cfc3f170e484f87eadfeb7) | 0x2705b670… | 20000 | 7361 | 12639 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0xc25637e74283067854ef51ce46ab2e4b40b7d0f3724a1b98d65796656ce7c439) | ok |
| research | [0xec326a68…](https://explorer-test.qday.info/tx/0x9b545adf9fa00cf00a45a083624cfbe2fcc6fe252a15749fc8d70cfaf8ca8db9) | 0xc46FC89D… | 4000 | 918 | 3082 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0x2a19729872533077963c004f5ec82e9c397eed7f9a073ec3e662ebe51473984d) | ok |
| demo | [0x51e60c3f…](https://explorer-test.qday.info/tx/0x521e5cf99f26cfb606c3637af1df2baf296b51c8ff07b1f46f0ee272fc43d1ed) | 0xE92aBE24… | 10000 | 1000 | 9000 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0xc03c4c421bbe70a971effb440bd75f85cfcf92d8b733bf18b9ff30fb22c9d2b4) | ok |
| demo | [0x5d954753…](https://explorer-test.qday.info/tx/0xb5167279d79e8195cb787cec751930807684aff1be893458bf4607b7385f4b40) | 0xE92aBE24… | 10000 | 0 | 0 | 10000 | 0 | [Refunded](https://explorer-test.qday.info/tx/0x1a7d629f40b76a58612e4c72afc0958be0428c14d26c64704f1d2ccd627c2d00) | ok |
| demo | [0x8bc7a7e5…](https://explorer-test.qday.info/tx/0x67420c62bda4ae234b5f2cca5745d2f0cfffb43ea02a5e9247769a2f0122fa2c) | 0xE92aBE24… | 10000 | 1000 | 9000 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0xe4efe5b5291274c70907f4a5d0a9cc7ef947ab91ee05af6df4fc203741a3a20f) | ok |
| demo | [0xcbba3496…](https://explorer-test.qday.info/tx/0xb226fcdb13c2ea2f7a822fc4d6ff85eb0a1e87939155b678d75392758a39093f) | 0xE92aBE24… | 10000 | 1000 | 0 | 0 | 9000 | Open | ok |
| demo | [0xfabb396b…](https://explorer-test.qday.info/tx/0x519aab9351d2fefc684fcf7a38969fcaf70208deea92fc4b987277889d93c584) | 0xE92aBE24… | 10000 | 0 | 0 | 10000 | 0 | [Refunded](https://explorer-test.qday.info/tx/0x0f42beb623b93f2d1e21abe133960552bd06fa8187a2445b3aee0c56ddc19532) | ok |
| demo | [0x1b1d2092…](https://explorer-test.qday.info/tx/0x1585f31a8de630216ac021568d58dd577e60b8bb15bb61b99b705a4278e8f863) | 0xE92aBE24… | 10000 | 1000 | 9000 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0xcf3539e6d7d55e0b3e2f269fca5814b23d56d7a381486f3a7a94f86c869530bc) | ok |
| demo | [0x3b477b02…](https://explorer-test.qday.info/tx/0xb87d7ad412292a59b58d9d8b922b905ad234f4d689521e27e4dbc6403241ea69) | 0xE92aBE24… | 10000 | 0 | 0 | 10000 | 0 | [Refunded](https://explorer-test.qday.info/tx/0x46486cbdcfec4d20ffd3385c65b0592f9e511fa221441cfab61cb9e13cab61f6) | ok |
| main | [0xf90282ee…](https://explorer-test.qday.info/tx/0x1844dd414449dc35a0f6f8104c0e7039caeef5da5330441697dfbfcf8b0f83eb) | 0x2705b670… | 20000 | 4517 | 15483 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0x7234986a517e7194bc9b979ba256fa8a8c8a71988eac3bcf0a88793af6b41d8a) | ok |
| demo | [0x5db023df…](https://explorer-test.qday.info/tx/0x2382dbaaa1e76d93a586829d0913ce1773165a488c875ca316cea81c4b3541d4) | 0xE92aBE24… | 10000 | 0 | 0 | 10000 | 0 | [Refunded](https://explorer-test.qday.info/tx/0xeb1c43afc23f7f060022a8fe07b7cc1e7a3846931d7739d55b41885e6a17447a) | ok |
| main | [0x68c3ec44…](https://explorer-test.qday.info/tx/0xff32b70fcbeee88355c996c543c6756a13f9d57ee426248f6248c3dc8d2543d5) | 0x2705b670… | 20000 | 3521 | 16479 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0x00590f1424f63bd23466f844910678ed6ec9bf459145806c0a16e1d81cc9a2d4) | ok |
| demo | [0x385dba2a…](https://explorer-test.qday.info/tx/0x33775ecd913846e81674051fd0ddefa58b5d0392dacd4c9c4fc7a40b9b68eddc) | 0xE92aBE24… | 10000 | 1000 | 9000 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0xba6d5a8cea541b5ce4398cf0454b2ff404b8085eeeec54b9043dcfa9ff597038) | ok |
| main | [0x7d770bbe…](https://explorer-test.qday.info/tx/0xc6308dd9471a7056eea1f2f7ea4d9d998e78816e02913b09348b3b71a09e92d3) | 0x2705b670… | 20000 | 4528 | 15472 | 0 | 0 | [Closed](https://explorer-test.qday.info/tx/0x7bf400a034db598169fb74a0be8fb0d5ff705f113f57866aa60f98cfd31fee7f) | ok |
| main | [0x44ed37b1…](https://explorer-test.qday.info/tx/0x8f2dbbfe14b3c574de49bac4b3f6d6c59a976de529f314e7a463c74c529a77e3) | 0x2705b670… | 20000 | 0 | 0 | 0 | 20000 | Open | ok |

## Problems

None.

Rerun: `node evidence/verify.mjs --rpc https://rpc-test.qday.info --deployments deployments/aevum-testnet.json --to-block 5369685`
