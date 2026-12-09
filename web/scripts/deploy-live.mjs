#!/usr/bin/env node
// Helper for ../../scripts/deploy-live.sh: the parts that need viem (addresses, the funding plan,
// funding transactions, the deployment record). The shell script owns the keys: a key only ever
// reaches this file on stdin, piped from deployments/.secrets/, and nothing here prints one.
//
//   node web/scripts/deploy-live.mjs address                       key on stdin; prints its address
//   node web/scripts/deploy-live.mjs keystore <dir>                key on stdin; writes an encrypted
//                                                                  keystore + password file for forge
//   node web/scripts/deploy-live.mjs plan --rpc URL --roles F --out F [--deployed F]
//   node web/scripts/deploy-live.mjs fund --rpc URL --plan F       deployer key on stdin
//   node web/scripts/deploy-live.mjs fork-fund --rpc URL --to ADDR --native WEI --tusd8 UNITS   (anvil only)
//   node web/scripts/deploy-live.mjs record --rpc URL --roles F --plan F --broadcast F --out F [--previous F]
//   node web/scripts/deploy-live.mjs set-verified --out F --name main|demo|research --status S [--command C]
//   node web/scripts/deploy-live.mjs env-lines --deployment F      the non-secret env lines for the web app
//   node web/scripts/deploy-live.mjs vercel --deployment F --secrets F   the Vercel commands to run by hand
import { createCipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  formatEther,
  formatUnits,
  getAddress,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toBytes,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const TOKEN = "0x456569838f1d43009A91ebA4263147Afd7233483";
const HOLDER = "0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05"; // real tUSD8 holder, impersonated on a fork only
const CHAIN_ID = 44005;

// What the app spends, from web/src/lib/server (agent.ts PRICE, attack.ts STEAL_KEY_PRICE, relayer.ts GAS_PER_ASK)
const ASK_PRICE = 20_000n; // one demo ask or one x402 question, tUSD8 units
const STEAL_KEY_RUN = 20_000n; // one steal-key run opens two requests at 10,000
const MIN_REQUESTS_FUNDED = 10n; // guards.ts: the server refuses below 10 requests' worth
const GAS_PER_ASK = 1_200_000n; // relayer.ts: open + up to 4 charges + close
const RELAYER_FLOOR = parseEther("0.05"); // guards: relayer-out-of-gas below this

// Deploy gas: three RequestVaults (measured on the fork, see DEPLOY.md) plus a 2x margin below.
const DEPLOY_GAS_ESTIMATE = 3n * 3_100_000n;
const TRANSFER_GAS_ESTIMATE = 80_000n;

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
]);

const die = (msg) => {
  console.error(`deploy-live: ${msg}`);
  process.exit(1);
};

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) {
    if (fallback === undefined) die(`missing --${name}`);
    return fallback;
  }
  return process.argv[i + 1];
}

async function readKeyFromStdin() {
  if (process.stdin.isTTY) die("the key comes on stdin, piped from the secrets file");
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  s = s.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(s)) die("stdin is not a 32-byte hex private key (value not shown)");
  return s;
}

function chainFor(rpc) {
  return defineChain({
    id: CHAIN_ID,
    name: "Aevum testnet",
    nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
}

function pubFor(rpc) {
  return createPublicClient({ chain: chainFor(rpc), transport: http(rpc, { timeout: 30_000, retryCount: 3 }) });
}

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const writeJson = (f, v) => writeFileSync(f, JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n");
const q = (wei) => `${formatEther(BigInt(wei))} tQDAY`;
const t = (units) => `${formatUnits(BigInt(units), 6)} tUSD8`;

async function rpcCall(rpc, method, params = []) {
  const r = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

// ---------------------------------------------------------------- address, keystore

async function cmdAddress() {
  console.log(privateKeyToAccount(await readKeyFromStdin()).address);
}

// Web3 Secret Storage v3 (scrypt + aes-128-ctr), so forge signs from --keystore and the raw key
// never appears in forge's arguments, environment or traces. Throwaway: the shell deletes it.
async function cmdKeystore() {
  const dir = process.argv[3];
  if (!dir || !existsSync(dir)) die("keystore <dir>: the folder must exist");
  const pk = await readKeyFromStdin();
  const password = randomBytes(32).toString("hex");
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const kdfparams = { dklen: 32, n: 8192, p: 1, r: 8, salt: salt.toString("hex") };
  const dk = scryptSync(password, salt, 32, { N: kdfparams.n, r: kdfparams.r, p: kdfparams.p, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv("aes-128-ctr", dk.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(pk.slice(2), "hex")), cipher.final()]);
  const mac = keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext])).slice(2);
  const ks = {
    address: privateKeyToAccount(pk).address.slice(2).toLowerCase(),
    crypto: { cipher: "aes-128-ctr", cipherparams: { iv: iv.toString("hex") }, ciphertext: ciphertext.toString("hex"), kdf: "scrypt", kdfparams, mac },
    id: randomUUID(),
    version: 3,
  };
  const ksFile = join(dir, "deployer.json");
  const pwFile = join(dir, "password");
  writeFileSync(ksFile, JSON.stringify(ks), { mode: 0o600 });
  writeFileSync(pwFile, password, { mode: 0o600 });
  chmodSync(ksFile, 0o600);
  chmodSync(pwFile, 0o600);
  console.log(ksFile);
}

// ---------------------------------------------------------------- the funding plan

function envUnits(name, decimals) {
  const v = process.env[name]?.trim();
  if (!v) return null;
  if (!/^\d+(\.\d+)?$/.test(v)) die(`${name} must be a plain decimal amount`);
  const [w, f = ""] = v.split(".");
  if (f.length > decimals) die(`${name} has more than ${decimals} decimals`);
  return BigInt(w + f.padEnd(decimals, "0"));
}

const max = (a, b) => (a > b ? a : b);
// Refill rule: a wallet is topped up to its target only once it is below half of it, so a rerun
// sends nothing for small drift and refills a wallet that has run low.
const topUpOf = (current, target) => (current * 2n < target ? target - current : 0n);

async function cmdPlan() {
  const rpc = arg("rpc");
  const roles = readJson(arg("roles"));
  const deployedFile = arg("deployed", "");
  const deployNeeded = !deployedFile;
  const pub = pubFor(rpc);
  const gasPrice = await pub.getGasPrice();
  const bal = async (a) => pub.getBalance({ address: a });
  const tbal = async (a) => pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [a] });

  const deployer = roles.deployer;
  const [dNative, rNative, dToken] = await Promise.all([bal(deployer), bal(roles.relayer), tbal(deployer)]);

  // tUSD8: three paying wallets, each topped up to a share of everything we hold
  const payers = [
    { role: "demo customer (main vault: asks and injection runs)", key: "demoCustomer", share: 50n, perRequest: ASK_PRICE, what: "asks" },
    { role: "x402 client (outside agent)", key: "client", share: 25n, perRequest: ASK_PRICE, what: "x402 questions" },
    { role: "demo vault customer (steal-key runs)", key: "demoVaultCustomer", share: 25n, perRequest: STEAL_KEY_RUN, what: "steal-key runs" },
  ];
  for (const p of payers) {
    p.address = roles[p.key];
    p.current = await tbal(p.address);
  }
  const tPool = dToken + payers.reduce((s, p) => s + p.current, 0n);
  const tReserve = envUnits("EARMARK_TUSD8_RESERVE", 6) ?? max(500_000n, (tPool * 20n) / 100n);
  if (tPool <= tReserve) die(`the deployer and the payers hold ${t(tPool)} together, not more than the ${t(tReserve)} reserve; get tUSD8 from the faucet first`);
  const tSpend = tPool - tReserve;
  let tTopUps = 0n;
  for (const p of payers) {
    p.target = (tSpend * p.share) / 100n;
    p.topUp = topUpOf(p.current, p.target);
    p.min = p.perRequest * MIN_REQUESTS_FUNDED * 2n;
    tTopUps += p.topUp;
  }

  // native gas: only the relayer sends transactions. Agents, sellers, customers and the client sign
  // messages only; the demo agent must hold no gas (the break test's first attempt relies on it).
  const deployCost = deployNeeded ? DEPLOY_GAS_ESTIMATE * gasPrice * 2n : 0n;
  const fundingTxs = BigInt(payers.filter((p) => p.topUp > 0n).length + 1);
  const fundingCost = fundingTxs * TRANSFER_GAS_ESTIMATE * gasPrice * 2n;
  const nPool = dNative + rNative;
  const nReserve = envUnits("EARMARK_NATIVE_RESERVE", 18) ?? max(parseEther("0.1"), (nPool * 10n) / 100n);
  const relayerTarget = nPool - nReserve - deployCost - fundingCost;
  const relayerTopUp = relayerTarget > 0n ? topUpOf(rNative, relayerTarget) : 0n;

  const plan = {
    rpc,
    chainId: CHAIN_ID,
    token: TOKEN,
    gasPrice,
    deployer,
    deployNeeded,
    native: { deployerBalance: dNative, relayer: roles.relayer, relayerBalance: rNative, pool: nPool, reserve: nReserve, deployCostEstimate: deployCost, fundingGasEstimate: fundingCost, relayerTarget, relayerTopUp, asksCovered: relayerTarget > 0n ? relayerTarget / (GAS_PER_ASK * gasPrice) : 0n },
    tusd8: {
      deployerBalance: dToken,
      pool: tPool,
      reserve: tReserve,
      payers: payers.map((p) => ({ role: p.role, key: p.key, address: p.address, current: p.current, target: p.target, topUp: p.topUp, covers: p.target / p.perRequest, what: p.what, min: p.min })),
      totalTopUp: tTopUps,
      deployerKeeps: dToken - tTopUps,
    },
  };

  const L = [];
  L.push(`Funding plan (${rpc}, gas price ${formatUnits(gasPrice, 9)} gwei, legacy txs)`);
  L.push(`  deployer ${deployer}: ${q(dNative)}, ${t(dToken)}`);
  L.push(`  tQDAY: pool ${q(nPool)} (deployer + relayer)`);
  L.push(`    deploy 3 vaults        ~${q(deployCost)}${deployNeeded ? " (2x the measured gas)" : " (already deployed)"}`);
  L.push(`    funding txs            ~${q(fundingCost)}`);
  L.push(`    reserve on deployer     ${q(nReserve)} (owner actions: pause, setSeller, rotate)`);
  L.push(`    relayer ${roles.relayer}: has ${q(rNative)}, target ${q(relayerTarget)}, send ${q(relayerTopUp)} (~${plan.native.asksCovered} asks at ${GAS_PER_ASK} gas)`);
  L.push(`    agents, sellers, customers, client: 0 (they only sign; the demo agent must hold no gas)`);
  L.push(`  tUSD8: pool ${t(tPool)} (deployer + payers), reserve ${t(tReserve)} stays on the deployer`);
  for (const p of plan.tusd8.payers) {
    L.push(`    ${p.role} ${p.address}: has ${t(p.current)}, target ${t(p.target)}, send ${t(p.topUp)} (~${p.covers} ${p.what})`);
  }
  L.push(`  deployer keeps ${t(plan.tusd8.deployerKeeps)} and ~${q(nReserve)}`);
  console.log(L.join("\n"));

  const problems = [];
  if (relayerTarget < RELAYER_FLOOR * 2n) problems.push(`relayer target ${q(relayerTarget)} is under twice the app's floor (${q(RELAYER_FLOOR)}); get more tQDAY or lower EARMARK_NATIVE_RESERVE`);
  for (const p of plan.tusd8.payers) {
    if (p.target < p.min) problems.push(`${p.role} target ${t(p.target)} is under twice the app's floor (${t(p.min)}); get more tUSD8 or lower EARMARK_TUSD8_RESERVE`);
  }
  if (plan.tusd8.deployerKeeps < 0n) problems.push("tUSD8 top-ups exceed the deployer's balance");
  plan.problems = problems;
  writeJson(arg("out"), plan);
  if (problems.length) die(`the plan can't be funded:\n  - ${problems.join("\n  - ")}`);
}

// ---------------------------------------------------------------- funding

async function waitOk(pub, hash, what) {
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") die(`${what} reverted (tx ${hash})`);
  return rc;
}

async function cmdFund() {
  const rpc = arg("rpc");
  const planFile = arg("plan");
  const plan = readJson(planFile);
  const account = privateKeyToAccount(await readKeyFromStdin());
  if (account.address !== getAddress(plan.deployer)) die("the key on stdin is not the plan's deployer");
  const chain = chainFor(rpc);
  const transport = http(rpc, { timeout: 30_000, retryCount: 3 });
  const pub = createPublicClient({ chain, transport });
  const w = createWalletClient({ account, chain, transport });
  const gasPrice = await pub.getGasPrice();
  const sent = [];

  // re-read balances: only top up what is still missing, so a rerun never pays twice
  const relayerNow = await pub.getBalance({ address: plan.native.relayer });
  const relayerNeed = topUpOf(relayerNow, BigInt(plan.native.relayerTarget));
  if (relayerNeed > 0n) {
    const hash = await w.sendTransaction({ to: plan.native.relayer, value: relayerNeed, type: "legacy", gasPrice });
    await waitOk(pub, hash, "relayer gas");
    console.log(`  sent ${q(relayerNeed)} to the relayer ${plan.native.relayer} (tx ${hash})`);
    sent.push({ kind: "native", to: plan.native.relayer, role: "relayer", amount: relayerNeed, tx: hash });
  } else console.log(`  relayer holds ${q(relayerNow)}, at least half its target; nothing sent`);

  for (const p of plan.tusd8.payers) {
    const now = await pub.readContract({ address: TOKEN, abi: erc20, functionName: "balanceOf", args: [p.address] });
    const need = topUpOf(now, BigInt(p.target));
    if (need <= 0n) {
      console.log(`  ${p.role} holds ${t(now)}, at least half its target; nothing sent`);
      continue;
    }
    const hash = await w.sendTransaction({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [p.address, need] }), type: "legacy", gasPrice });
    await waitOk(pub, hash, `tUSD8 to ${p.role}`);
    console.log(`  sent ${t(need)} to the ${p.role} ${p.address} (tx ${hash})`);
    sent.push({ kind: "tusd8", to: p.address, role: p.key, amount: need, tx: hash });
  }
  plan.sent = [...(plan.sent ?? []), ...sent];
  writeJson(planFile, plan);
}

// Fork only: give an address gas with anvil_setBalance and tUSD8 from the impersonated holder.
async function cmdForkFund() {
  const rpc = arg("rpc");
  const to = getAddress(arg("to"));
  const native = BigInt(arg("native"));
  const units = BigInt(arg("tusd8"));
  const web3 = await rpcCall(rpc, "web3_clientVersion");
  if (!/anvil/i.test(web3)) die(`fork-fund refuses a node that isn't anvil (${web3})`);
  await rpcCall(rpc, "anvil_setBalance", [to, "0x" + native.toString(16)]);
  if (units > 0n) {
    await rpcCall(rpc, "anvil_setBalance", [HOLDER, "0x56BC75E2D63100000"]);
    await rpcCall(rpc, "anvil_impersonateAccount", [HOLDER]);
    const data = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, units] });
    const hash = await rpcCall(rpc, "eth_sendTransaction", [{ from: HOLDER, to: TOKEN, data }]);
    await rpcCall(rpc, "anvil_stopImpersonatingAccount", [HOLDER]);
    await waitOk(pubFor(rpc), hash, "fork funding");
  }
  console.log(`  fork: ${to} now has ${q(native)} and +${t(units)} from the impersonated holder`);
}

// ---------------------------------------------------------------- the deployment record

async function cmdRecord() {
  const rpc = arg("rpc");
  const roles = readJson(arg("roles"));
  const plan = readJson(arg("plan"));
  const out = arg("out");
  const previous = arg("previous", "");
  const explorer = (process.env.EXPLORER_URL || "https://explorer-test.qday.info").replace(/\/$/, "");
  const pub = pubFor(rpc);

  let contracts;
  if (previous) {
    contracts = readJson(previous).contracts;
  } else {
    // forge's broadcast record of this run: the three CREATE transactions and their receipts
    const b = readJson(arg("broadcast"));
    const creates = b.transactions.filter((x) => x.transactionType === "CREATE" && x.contractName === "RequestVault");
    if (creates.length !== 3) die(`expected 3 RequestVault deployments in the broadcast, found ${creates.length}`);
    const rcOf = (h) => b.receipts.find((r) => r.transactionHash.toLowerCase() === h.toLowerCase());
    const names = ["main", "demo", "research"]; // Deploy.s.sol deploys them in this order
    contracts = {};
    creates.forEach((c, i) => {
      const rc = rcOf(c.hash);
      if (!rc || rc.status !== "0x1") die(`deployment tx ${c.hash} has no successful receipt in the broadcast`);
      contracts[names[i]] = { address: getAddress(c.contractAddress), deployTx: c.hash, deployBlock: Number(BigInt(rc.blockNumber)), gasUsed: Number(BigInt(rc.gasUsed)) };
    });
  }

  // read back what each vault holds on chain, so the record states facts, not inputs
  const vaultAbi = parseAbi([
    "function owner() view returns (address)",
    "function agent() view returns (address)",
    "function treasury() view returns (address)",
    "function token() view returns (address)",
    "function priceDelayBlocks() view returns (uint256)",
    "function getSeller(address) view returns ((uint96 price, uint96 pendingPrice, uint48 pendingFromBlock, bool listed, bool active))",
  ]);
  const expect = {
    main: { agent: roles.agent, treasury: roles.treasury, sellers: { modelSeller: roles.modelSeller, dataSeller: roles.dataSeller, researchSeller: roles.researchSeller } },
    demo: { agent: roles.demoAgent, treasury: roles.treasury, sellers: { modelSeller: roles.demoVaultModelSeller, dataSeller: roles.demoVaultDataSeller } },
    research: { agent: roles.researchAgent, treasury: roles.researchTreasury, sellers: { modelSeller: roles.modelSeller } },
  };
  for (const [name, c] of Object.entries(contracts)) {
    const code = await pub.getCode({ address: c.address });
    if (!code || code === "0x") die(`${name} vault ${c.address} has no code on ${rpc}`);
    const rd = (fn, args = []) => pub.readContract({ address: c.address, abi: vaultAbi, functionName: fn, args });
    const [owner, agent, treasury, token, delay] = await Promise.all([rd("owner"), rd("agent"), rd("treasury"), rd("token"), rd("priceDelayBlocks")]);
    const e = expect[name];
    if (agent !== getAddress(e.agent)) die(`${name} vault's agent on chain (${agent}) is not the expected ${e.agent}`);
    if (treasury !== getAddress(e.treasury)) die(`${name} vault's treasury on chain (${treasury}) is not the expected ${e.treasury}`);
    if (owner !== getAddress(roles.deployer)) die(`${name} vault's owner on chain (${owner}) is not the deployer ${roles.deployer}`);
    const sellers = {};
    for (const [label, addr] of Object.entries(e.sellers)) {
      const s = await rd("getSeller", [addr]);
      if (!s.listed || !s.active) die(`${name} vault: ${label} ${addr} is not listed and active`);
      sellers[label] = { address: getAddress(addr), maxPricePerCall: s.price.toString() };
    }
    Object.assign(c, {
      owner, agent, treasury, token, priceDelayBlocks: Number(delay), sellers,
      explorer: `${explorer}/address/${c.address}`,
      deployTxExplorer: c.deployTx ? `${explorer}/tx/${c.deployTx}` : undefined,
      verified: c.verified ?? "pending",
    });
  }

  const attacker = privateKeyToAccount(keccak256(toBytes("earmark demo attacker v1"))).address; // public, fixed (agent.ts attackerKey)
  const deployBlock = Math.min(...Object.values(contracts).map((c) => c.deployBlock));
  const prev = previous ? readJson(previous) : {};
  const record = {
    network: { name: "Aevum testnet", chainId: CHAIN_ID, rpc: process.env.PUBLIC_RPC || rpc, explorer },
    token: { symbol: "tUSD8", decimals: 6, address: TOKEN, explorer: `${explorer}/address/${TOKEN}` },
    commit: process.env.DEPLOY_COMMIT || null,
    commitDirty: process.env.DEPLOY_COMMIT_DIRTY === "1",
    deployedAt: prev.deployedAt || new Date().toISOString(),
    deployBlock,
    owner: getAddress(roles.deployer),
    contracts,
    roles: {
      deployerAndOwner: roles.deployer,
      relayer: roles.relayer,
      treasury: roles.treasury,
      researchTreasury: roles.researchTreasury,
      demoCustomer: roles.demoCustomer,
      demoVaultCustomer: roles.demoVaultCustomer,
      x402Client: roles.client,
      agent: roles.agent,
      demoAgent: roles.demoAgent,
      researchAgent: roles.researchAgent,
      researchSeller: roles.researchSeller,
      attacker,
    },
    attacker: { address: attacker, note: "the public break-test attacker: keccak256(\"earmark demo attacker v1\"); not a secret", explorer: `${explorer}/address/${attacker}` },
    funding: [...(prev.funding ?? []), ...(plan.sent ?? []).map((s) => ({ ...s, amount: s.amount.toString(), explorer: `${explorer}/tx/${s.tx}` }))].filter(
      (s, i, all) => all.findIndex((x) => x.tx === s.tx) === i,
    ),
  };
  writeJson(out, record);
  console.log(`  wrote ${out}`);
}

async function cmdSetVerified() {
  const out = arg("out");
  const rec = readJson(out);
  const name = arg("name");
  if (!rec.contracts[name]) die(`no contract ${name} in ${out}`);
  rec.contracts[name].verified = arg("status");
  const cmd = arg("command", "");
  if (cmd) rec.contracts[name].verifyCommand = cmd;
  else delete rec.contracts[name].verifyCommand;
  writeJson(out, rec);
}

// ---------------------------------------------------------------- env lines, Vercel commands

function envPairs(rec) {
  const c = rec.contracts;
  return [
    ["RPC_URL", rec.network.rpc],
    ["CHAIN_ID", String(rec.network.chainId)],
    ["NETWORK_LABEL", rec.network.name],
    ["EXPLORER_URL", rec.network.explorer],
    ["TOKEN_ADDRESS", rec.token.address],
    ["VAULT_ADDRESS", c.main.address],
    ["VAULT_DEPLOY_BLOCK", String(c.main.deployBlock)],
    ["OWNER_ADDRESS", rec.owner],
    ["TREASURY_ADDRESS", rec.roles.treasury],
    ["DEMO_VAULT", c.demo.address],
    ["RESEARCH_VAULT", c.research.address],
    ["RESEARCH_TREASURY_ADDRESS", rec.roles.researchTreasury],
    ["DAILY_MODEL_CAP_USD", "2"],
  ];
}

// the secrets the web app reads, by the names they have in the secrets file and the env
export const SECRET_ENV = [
  "RELAYER_KEY", "AGENT_KEY", "DEMO_CUSTOMER_KEY", "MODEL_SELLER_KEY", "DATA_SELLER_KEY",
  "DEMO_AGENT_KEY", "DEMO_VAULT_CUSTOMER_KEY", "DEMO_VAULT_MODEL_SELLER_KEY", "DEMO_VAULT_DATA_SELLER_KEY",
  "RESEARCH_AGENT_KEY", "RESEARCH_SELLER_KEY", "SELLER_AUTH_SECRET", "QUOTE_SECRET",
];

function cmdEnvLines() {
  const rec = readJson(arg("deployment"));
  console.log(`# Written by scripts/deploy-live.sh for ${rec.network.name} (chain ${rec.network.chainId}). Holds keys: never commit, never print.`);
  for (const [k, v] of envPairs(rec)) console.log(`${k}=${v}`);
}

function cmdVercel() {
  const rec = readJson(arg("deployment"));
  const secrets = arg("secrets");
  const L = ["# Run from the repo root. No value is printed: each secret goes from the file straight into vercel."];
  L.push("# If a name already exists in production, remove it first: vercel env rm NAME production --yes --cwd web");
  for (const [k, v] of envPairs(rec)) L.push(`printf '%s' '${v}' | vercel env add ${k} production --cwd web`);
  for (const k of SECRET_ENV) L.push(`grep -E '^${k}=' ${secrets} | cut -d= -f2- | tr -d '\\n' | vercel env add ${k} production --cwd web`);
  L.push("./keys.sh pipe ANTHROPIC_API_KEY_BACKUP | vercel env add ANTHROPIC_API_KEY_BACKUP production --cwd web");
  console.log(L.join("\n"));
}

// ----------------------------------------------------------------

const cmds = { address: cmdAddress, keystore: cmdKeystore, plan: cmdPlan, fund: cmdFund, "fork-fund": cmdForkFund, record: cmdRecord, "set-verified": cmdSetVerified, "env-lines": cmdEnvLines, vercel: cmdVercel };
const sub = process.argv[2];
if (!cmds[sub]) die(`unknown command ${sub ?? "(none)"}; see the header of this file`);
Promise.resolve(cmds[sub]()).catch((e) => die(e.shortMessage ?? e.message));
