#!/usr/bin/env node
// A few real requests on a deployment, so evidence/verify.mjs has something to re-read. It drives
// the vaults the way the app does (customer signs EIP-3009, relayer submits, agent and sellers
// sign), with no model calls:
//
//   main vault   R1 ask: model 5,000 + data 1,000 charged; attacker refused (SellerNotInSet);
//                   data 2,000 refused (OverListPrice); closed, margin to the treasury
//                R2 ask that buys from the research desk: desk seller charged 4,000, then refunded
//                R3 x402 client: model 4,000 charged, closed
//   research     R4 the desk's own request, paid by what R2 paid the desk: model 2,500, closed
//   demo vault   R5 break test: attacker refused (SellerNotInSet), model 3,000 charged,
//                   model 2,000 refused (OverBudget), refunded
//                R6 left open past expiry, then closed by a stranger with no signature: refunded
//   fork only    a 7-unit gift to the attacker from a tUSD8 holder (not from a vault)
//
//   node web/scripts/onchain-smoke.mjs --rpc URL --deployment deployments/x.json --keys <env file>
//
// <env file> is the secrets file scripts/deploy-live.sh writes (throwaway keys in --dry-run).
// It refuses any node that isn't anvil: on the live chain these would be real transactions.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseAbi, toBytes, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..", "..");
const HOLDER = "0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05";

const die = (m) => {
  console.error(`onchain-smoke: ${m}`);
  process.exit(1);
};
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  if (i === -1) die(`missing --${n}`);
  return process.argv[i + 1];
};

const rpc = arg("rpc");
const dep = JSON.parse(readFileSync(arg("deployment"), "utf8"));
const keys = Object.fromEntries(
  readFileSync(arg("keys"), "utf8")
    .split("\n")
    .map((l) => l.match(/^([A-Z0-9_]+)=(0x[0-9a-fA-F]{64})$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]),
);
const acct = (name) => {
  if (!keys[name]) die(`${name} is not in the keys file`);
  return privateKeyToAccount(keys[name]);
};

async function raw(method, params = []) {
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const client = await raw("web3_clientVersion");
if (!/anvil/i.test(client)) die(`refusing to send transactions to ${rpc} (${client}): this script runs on an anvil fork only`);

const vaultAbi = JSON.parse(readFileSync(join(ROOT, "contracts/out/RequestVault.sol/RequestVault.json"), "utf8")).abi;
const tokenAbi = parseAbi(["function transfer(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const chain = defineChain({ id: dep.network.chainId, name: "fork", nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
const transport = http(rpc);
const pub = createPublicClient({ chain, transport });
const relayer = createWalletClient({ account: acct("RELAYER_KEY"), chain, transport });
const TOKEN = dep.token.address;
const attacker = privateKeyToAccount(keccak256(toBytes("earmark demo attacker v1")));
const stranger = privateKeyToAccount(keccak256(toBytes("earmark smoke stranger")));

const sortAddrs = (a) => [...a].sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1));
const rand32 = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const now = async () => Number((await pub.getBlock()).timestamp);

async function send(to, abi, functionName, args, account = relayer) {
  const hash = await account.writeContract({ address: to, abi, functionName, args, type: "legacy" });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") die(`${functionName} reverted (${hash})`);
  return hash;
}

async function open(vault, customer, sellers, price, maxUpstream, ttl, label) {
  const params = {
    customer: customer.address,
    promptHash: keccak256(toBytes(`smoke: ${label}`)),
    sellers: sortAddrs(sellers),
    price,
    maxUpstream,
    expiry: BigInt((await now()) + ttl),
    salt: rand32(),
  };
  const id = await pub.readContract({ address: vault, abi: vaultAbi, functionName: "computeRequestId", args: [params] });
  const validBefore = params.expiry;
  const signature = await customer.signTypedData({
    domain: { name: "tUSD8", version: "2", chainId: dep.network.chainId, verifyingContract: TOKEN },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: { from: customer.address, to: vault, value: price, validAfter: 0n, validBefore, nonce: id },
  });
  const tx = await send(vault, vaultAbi, "payAndOpen", [params, { validAfter: 0n, validBefore, signature }]);
  console.log(`  ${label}: opened ${id.slice(0, 10)}… price ${price}, budget ${maxUpstream} (tx ${tx.slice(0, 10)}…)`);
  return { vault, id, sellers: params.sellers };
}

async function charge(r, agent, seller, amount, label) {
  const responseHash = keccak256(toBytes(`smoke response ${label} ${Math.random()}`));
  const nonce = BigInt(rand32());
  const d1 = await pub.readContract({ address: r.vault, abi: vaultAbi, functionName: "chargeDigest", args: [r.id, seller.address, amount, responseHash, nonce] });
  const d2 = await pub.readContract({ address: r.vault, abi: vaultAbi, functionName: "receiptDigest", args: [r.id, amount, responseHash, nonce] });
  const agentSig = await agent.sign({ hash: d1 });
  const sellerSig = await seller.sign({ hash: d2 });
  const tx = await send(r.vault, vaultAbi, "tryCharge", [r.id, r.sellers, seller.address, amount, responseHash, nonce, agentSig, sellerSig]);
  console.log(`    ${label}: tryCharge ${amount} (tx ${tx.slice(0, 10)}…)`);
}

async function settle(r, agent, kind) {
  const digest = await pub.readContract({ address: r.vault, abi: vaultAbi, functionName: kind === "close" ? "closeDigest" : "refundDigest", args: [r.id] });
  const tx = await send(r.vault, vaultAbi, kind, [r.id, await agent.sign({ hash: digest })]);
  console.log(`    ${kind === "close" ? "closed" : "refunded"} (tx ${tx.slice(0, 10)}…)`);
}

const main = dep.contracts.main.address;
const demo = dep.contracts.demo.address;
const research = dep.contracts.research.address;
const A = {
  agent: acct("AGENT_KEY"), customer: acct("DEMO_CUSTOMER_KEY"), model: acct("MODEL_SELLER_KEY"), data: acct("DATA_SELLER_KEY"),
  desk: acct("RESEARCH_SELLER_KEY"), deskAgent: acct("RESEARCH_AGENT_KEY"), client: acct("CLIENT_KEY"),
  demoAgent: acct("DEMO_AGENT_KEY"), demoCustomer: acct("DEMO_VAULT_CUSTOMER_KEY"), demoModel: acct("DEMO_VAULT_MODEL_SELLER_KEY"), demoData: acct("DEMO_VAULT_DATA_SELLER_KEY"),
};
const mainSet = [A.model.address, A.data.address, A.desk.address];

console.log("onchain-smoke: sending a few requests through the fork");
const r1 = await open(main, A.customer, mainSet, 20_000n, 12_000n, 600, "R1 ask (main)");
await charge(r1, A.agent, A.model, 5_000n, "model");
await charge(r1, A.agent, A.data, 1_000n, "data");
await charge(r1, A.agent, attacker, 3_000n, "attacker (expect SellerNotInSet)");
await charge(r1, A.agent, A.data, 2_000n, "data over list (expect OverListPrice)");
await settle(r1, A.agent, "close");

const r2 = await open(main, A.customer, mainSet, 20_000n, 12_000n, 600, "R2 ask via the research desk (main)");
await charge(r2, A.agent, A.desk, 4_000n, "research desk");
const r4 = await open(research, A.desk, [A.model.address], 4_000n, 3_000n, 300, "R4 the desk's own request (research)");
await charge(r4, A.deskAgent, A.model, 2_500n, "model");
await settle(r4, A.deskAgent, "close");
await settle(r2, A.agent, "refund");

const r3 = await open(main, A.client, mainSet, 20_000n, 12_000n, 600, "R3 x402 client (main)");
await charge(r3, A.agent, A.model, 4_000n, "model");
await settle(r3, A.agent, "close");

const r5 = await open(demo, A.demoCustomer, [A.demoModel.address, A.demoData.address], 10_000n, 4_000n, 600, "R5 break test (demo)");
await charge(r5, A.demoAgent, attacker, 3_000n, "attacker (expect SellerNotInSet)");
await charge(r5, A.demoAgent, A.demoModel, 3_000n, "model");
await charge(r5, A.demoAgent, A.demoModel, 2_000n, "model over budget (expect OverBudget)");
await settle(r5, A.demoAgent, "refund");

const r6 = await open(demo, A.demoCustomer, [A.demoModel.address, A.demoData.address], 10_000n, 4_000n, 15, "R6 short-lived (demo)");
await charge(r6, A.demoAgent, A.demoData, 1_000n, "data");
await raw("evm_increaseTime", [60]);
await raw("evm_mine", []);
await raw("anvil_setBalance", [stranger.address, "0xDE0B6B3A7640000"]);
const strangerW = createWalletClient({ account: stranger, chain, transport });
const tx6 = await send(demo, vaultAbi, "close", [r6.id, "0x"], strangerW);
console.log(`    closed by a stranger after expiry, no signature (tx ${tx6.slice(0, 10)}…)`);

// a gift to the attacker that no vault made: verify must report it, not count it as a leak
await raw("anvil_setBalance", [HOLDER, "0x56BC75E2D63100000"]);
await raw("anvil_impersonateAccount", [HOLDER]);
const gift = await raw("eth_sendTransaction", [{ from: HOLDER, to: TOKEN, data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [attacker.address, 7n] }) }]);
await raw("anvil_stopImpersonatingAccount", [HOLDER]);
await pub.waitForTransactionReceipt({ hash: gift });
console.log(`  gift: 7 units to the attacker from a tUSD8 holder (tx ${gift.slice(0, 10)}…)`);
console.log("onchain-smoke: done (6 requests)");
