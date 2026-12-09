#!/usr/bin/env node
// An outside AI agent buying one answer from Earmark over HTTP 402 (x402 v1, "exact" scheme).
// No account and no API key: its own wallet signs one tUSD8 authorization per question.
//
//   node scripts/agent-client.mjs "What is 100 US dollars in euros today?"
//
// Env: CLIENT_KEY (the agent's own key; on the local fork, dev-fork saves one to .dev/client.key),
//      EARMARK_URL (default http://localhost:3000), MAX_PRICE (refuse quotes above this, tUSD8 units).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, getAddress, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.EARMARK_URL || "http://localhost:3000").replace(/\/$/, "");
const MAX_PRICE = BigInt(process.env.MAX_PRICE || "100000"); // 0.1 tUSD8
const question = process.argv.slice(2).join(" ").trim() || "What is 100 US dollars in euros today?";

function loadKey() {
  const k = process.env.CLIENT_KEY?.trim() || (existsSync(join(here, "..", ".dev", "client.key")) ? readFileSync(join(here, "..", ".dev", "client.key"), "utf8").trim() : "");
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error("set CLIENT_KEY to the agent's own key (on the local fork, run `npm run fork` first)");
  return k;
}

const fmt = (u) => `${(Number(u) / 1e6).toFixed(6)} tUSD8`;
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

// Same id the vault computes, so the agent knows exactly what its signature opens.
function requestIdOf(req, payer) {
  const x = req.extra;
  const sorted = x.sellerSet.map((a) => getAddress(a));
  const setHash = keccak256(encodeAbiParameters([{ type: "address[]" }], [sorted]));
  return keccak256(
    encodeAbiParameters(
      ["address", "uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "bytes32"].map((type) => ({ type })),
      [getAddress(req.payTo), BigInt(x.chainId), payer, x.promptHash, setHash, BigInt(req.maxAmountRequired), BigInt(x.maxUpstream), BigInt(x.expiry), x.salt],
    ),
  );
}

async function post(headers = {}) {
  const res = await fetch(`${BASE}/api/x402/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ question, payer: account.address }),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

const account = privateKeyToAccount(loadKey());

async function main() {
  console.log(`agent ${account.address} asks ${BASE}: "${question}"`);
  const first = await post();
  if (first.res.status !== 402) throw new Error(`expected 402, got ${first.res.status}: ${JSON.stringify(first.body)}`);
  const req = first.body.accepts?.find((a) => a.scheme === "exact" && a.network === "aevum-testnet");
  if (!req) throw new Error(`no exact/aevum-testnet option in ${JSON.stringify(first.body)}`);
  const x = req.extra;
  console.log(`402 Payment Required: ${fmt(req.maxAmountRequired)} to vault ${req.payTo}, at most ${fmt(x.maxUpstream)} of it for ${x.sellerSet.length} listed sellers, expires ${new Date(x.expiry * 1000).toISOString()}`);

  // check the quote before signing anything
  if (BigInt(req.maxAmountRequired) > MAX_PRICE) throw new Error(`price ${fmt(req.maxAmountRequired)} is above MAX_PRICE ${fmt(MAX_PRICE)}`);
  if (keccak256(toBytes(question)) !== x.promptHash) throw new Error("the quote is for a different question");
  if (requestIdOf(req, account.address) !== x.requestId) throw new Error("extra.requestId does not match the quoted terms");

  const authorization = {
    from: account.address,
    to: getAddress(req.payTo),
    value: req.maxAmountRequired,
    validAfter: "0",
    validBefore: String(x.expiry),
    nonce: x.requestId, // the nonce is the requestId: this signature can open only this request
  };
  const signature = await account.signTypedData({
    domain: { name: x.name, version: x.version, chainId: x.chainId, verifyingContract: getAddress(req.asset) },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore) },
  });
  console.log(`signed ReceiveWithAuthorization, nonce = requestId ${x.requestId}; retrying with X-PAYMENT (the agent loop takes up to a minute)`);

  // payload.quote: the server's signed quote, sent back unchanged so any server instance can check it
  const paid = await post({ "X-PAYMENT": b64({ x402Version: 1, scheme: "exact", network: req.network, payload: { signature, authorization, quote: x.quote } }) });
  const settle = paid.res.headers.get("x-payment-response");
  if (settle) console.log(`X-PAYMENT-RESPONSE: ${JSON.stringify(unb64(settle))}`);
  if (paid.res.status !== 200) throw new Error(`paid request answered ${paid.res.status}: ${JSON.stringify(paid.body)}`);

  const r = paid.body;
  console.log(`\nAnswer:\n${r.answer}\n`);
  for (const c of r.transactions.charges) console.log(`  ${c.outcome.padEnd(8)} ${fmt(c.amount)}  ${c.label}`);
  if (r.pnl) console.log(`P&L: revenue ${fmt(r.pnl.revenue)} = upstream ${fmt(r.pnl.upstream)} + margin ${fmt(r.pnl.margin)} (balanced: ${r.pnl.balanced})`);
  console.log(`\nOn chain (${r.network.label}, chain ${r.network.chainId}):`);
  console.log(`  payAndOpen  ${r.links.payAndOpen}`);
  for (const l of r.links.charges) console.log(`  charge      ${l}`);
  if (r.links.settle) console.log(`  ${r.transactions.settle.kind.padEnd(11)} ${r.links.settle}`);
  if (r.ledgerUrl) console.log(`  ledger      ${r.ledgerUrl}`);
  if (r.network.isFork) console.log("  (local fork: these transactions are not on the public explorer)");
}

main().catch((e) => {
  console.error(`agent-client: ${e.message}`);
  process.exit(1);
});
