#!/usr/bin/env node
// Local dev on an anvil fork of Aevum testnet (chain 44005, real tUSD8 code).
//
//   node scripts/dev-fork.mjs          start anvil on :8611, deploy a fresh main
//                                      RequestVault, a separate demo vault (the leaked-key test)
//                                      and the research desk's vault (a second Earmark app sold
//                                      as a seller on the main vault), fund each vault's customer,
//                                      write .env.development.local
//   node scripts/dev-fork.mjs --stop   stop the anvil this script started
//
// It refuses to start while anything holds :8611: another run's anvil is never reused, replaced
// or killed, and its env file is never overwritten.
//
// It also funds an outside customer agent for the x402 endpoint: the key in CLIENT_KEY if set,
// otherwise a new one saved to .dev/client.key (scripts/agent-client.mjs reads it from there).
//
// Keys made here are throwaway fork keys. The AI key is copied from the key store by ../keys.sh;
// this script never reads or prints it.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createWalletClient, defineChain, encodeFunctionData, http, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = join(here, "..");
const ROOT = join(WEB, "..");
const CONTRACTS = join(ROOT, "contracts");
const DEV = join(WEB, ".dev");
const PID_FILE = join(DEV, "anvil.pid");
const CLIENT_KEY_FILE = join(DEV, "client.key");
const ENV_FILE = join(WEB, ".env.development.local");

const PORT = 8611;
const RPC = `http://127.0.0.1:${PORT}`;
const FORK_URL = process.env.AEVUM_FORK_URL ?? "https://rpc-test.qday.info";
const TOKEN = "0x456569838f1d43009A91ebA4263147Afd7233483";
const HOLDER = "0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05"; // real tUSD8 holder, impersonated on the fork only
const CUSTOMER_FUNDING = 5_000_000n; // 5 tUSD8
const CLIENT_FUNDING = 1_000_000n; // 1 tUSD8 for the outside x402 client (50 questions)
const DEMO_CUSTOMER_FUNDING = 1_000_000n; // 1 tUSD8 for the demo vault's customer (one steal-key run costs 0.02)
const MODEL_SELLER_PRICE = 5_000n; // 0.005 tUSD8 max per model call
const DATA_SELLER_PRICE = 1_000n; // 0.001 tUSD8 per data lookup
const RESEARCH_DESK_PRICE = 4_000n; // the desk's price on the main vault; it funds the desk's own request
const RESEARCH_MODEL_PRICE = 3_000n; // the model seller's price on the desk's vault

// anvil's built-in dev accounts (public, fork only)
const RELAYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const OWNER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const TREASURY = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const RESEARCH_TREASURY = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // the desk's own margin

const ownable = parseAbi([
  "function owner() view returns (address)",
  "function transferOwnership(address)",
  "function acceptOwnership()",
]);

const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address,uint256) returns (bool)",
]);

async function rpc(method, params = []) {
  const r = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

async function chainId() {
  try {
    return parseInt(await rpc("eth_chainId"), 16);
  } catch {
    return null;
  }
}

function listeners() {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return []; // nothing listening (or no lsof)
  }
}

function commandOf(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function stop() {
  if (!existsSync(PID_FILE)) {
    console.log("dev-fork: no anvil started by this script");
    return;
  }
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  rmSync(PID_FILE, { force: true });
  // only our own anvil: a pid can be reused by an unrelated process
  if (!/anvil/.test(commandOf(pid)) || !commandOf(pid).includes(`--port ${PORT}`)) {
    console.log(`dev-fork: pid ${pid} is no longer our anvil; nothing stopped`);
    return;
  }
  process.kill(pid, "SIGTERM");
  console.log(`dev-fork: stopped anvil (pid ${pid})`);
}

async function startAnvil() {
  const id = await chainId();
  const held = listeners();
  if (id !== null || held.length) {
    const who = held.map((p) => `pid ${p}: ${commandOf(p).slice(0, 120)}`).join("; ");
    throw new Error(
      `port ${PORT} is already in use${who ? ` (${who})` : ""}${id !== null ? `, answering as chain ${id}` : ""}. ` +
        "Another run (check.sh, e2e or a dev fork) is probably using it; this script won't reuse, replace or stop it. " +
        "Wait for that run to finish, or stop your own fork with `npm run fork:stop`.",
    );
  }
  mkdirSync(DEV, { recursive: true });
  const log = openSync(join(DEV, "anvil.log"), "w");
  const child = spawn(
    "anvil",
    ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "44005", "--hardfork", "shanghai",
      // Aevum's public RPC stalls for minutes at a time; retry fork reads instead of failing the run
      "--retries", "12", "--fork-retry-backoff", "3000", "--timeout", "90000"],
    { detached: true, stdio: ["ignore", log, log] },
  );
  let exited = null;
  child.on("exit", (code, signal) => (exited = code ?? signal));
  child.unref();
  for (let i = 0; i < 120; i++) {
    if (exited !== null) throw new Error(`anvil exited (${exited}) before it answered on :${PORT}; see web/.dev/anvil.log (did another run take the port?)`);
    // the anvil that answers must be ours, not one another run started a moment ago
    if ((await chainId()) === 44005 && listeners().includes(String(child.pid))) {
      writeFileSync(PID_FILE, String(child.pid));
      console.log(`dev-fork: anvil up on :${PORT} (pid ${child.pid}), forking ${FORK_URL}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  try {
    process.kill(child.pid, "SIGTERM");
  } catch {}
  throw new Error("anvil did not start within 60s; see web/.dev/anvil.log");
}

async function waitReceipt(hash) {
  for (let i = 0; i < 60; i++) {
    const rc = await rpc("eth_getTransactionReceipt", [hash]);
    if (rc) {
      if (rc.status !== "0x1") throw new Error(`tx ${hash} reverted`);
      return rc;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`tx ${hash} not mined`);
}

async function balanceOf(addr) {
  const data = encodeFunctionData({ abi: erc20, functionName: "balanceOf", args: [addr] });
  return BigInt(await rpc("eth_call", [{ to: TOKEN, data }, "latest"]));
}

// The deploy script funds both customers from the deployer, so give the deployer the tUSD8 first.
async function fundDeployer(deployer, amount) {
  const hash = await fundFromHolder(deployer, amount);
  console.log(`dev-fork: gave the deployer ${deployer} ${amount} units to fund both customers (tx ${hash})`);
}

// Sends tUSD8 straight from the impersonated holder (fork only).
async function fundFromHolder(to, amount) {
  const have = await balanceOf(HOLDER);
  if (have < amount) throw new Error(`holder has only ${have} tUSD8 units on the fork`);
  await rpc("anvil_setBalance", [HOLDER, "0x56BC75E2D63100000"]);
  await rpc("anvil_impersonateAccount", [HOLDER]);
  const data = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] });
  const hash = await rpc("eth_sendTransaction", [{ from: HOLDER, to: TOKEN, data }]);
  await rpc("anvil_stopImpersonatingAccount", [HOLDER]);
  await waitReceipt(hash);
  return hash;
}

async function ownerOf(vault) {
  const data = encodeFunctionData({ abi: ownable, functionName: "owner" });
  return `0x${(await rpc("eth_call", [{ to: vault, data }, "latest"])).slice(-40)}`.toLowerCase();
}

// The demo vault gets its own owner, so the server can revoke and restore the published agent key
// without ever holding the main vault's owner key. Two steps: the current owner proposes, the new key accepts.
async function giveDemoVaultOwnOwner(demoVault, currentOwner) {
  const key = generatePrivateKey();
  const next = privateKeyToAccount(key);
  const data = encodeFunctionData({ abi: ownable, functionName: "transferOwnership", args: [next.address] });
  await waitReceipt(await rpc("eth_sendTransaction", [{ from: currentOwner, to: demoVault, data }]));
  await rpc("anvil_setBalance", [next.address, "0x8AC7230489E80000"]); // 10 native for gas (fork only)
  const chain = defineChain({ id: 44005, name: "anvil fork", nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
  const w = createWalletClient({ account: next, chain, transport: http(RPC) });
  await waitReceipt(await w.writeContract({ address: demoVault, abi: ownable, functionName: "acceptOwnership" }));
  if ((await ownerOf(demoVault)) !== next.address.toLowerCase()) throw new Error("the demo vault's ownership did not move to its own owner key");
  return { key, address: next.address };
}

function clientKey() {
  const fromEnv = process.env.CLIENT_KEY?.trim();
  if (fromEnv) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error("CLIENT_KEY is not a 32-byte hex key");
    return fromEnv;
  }
  const k = generatePrivateKey();
  mkdirSync(DEV, { recursive: true });
  writeFileSync(CLIENT_KEY_FILE, k + "\n", { mode: 0o600 });
  chmodSync(CLIENT_KEY_FILE, 0o600);
  return k;
}

function deployVaults({ owner, main, demo, research }) {
  const out = execFileSync(
    "forge",
    ["script", "script/Deploy.s.sol", "--rpc-url", RPC, "--broadcast", "--private-key", OWNER_KEY],
    {
      cwd: CONTRACTS,
      env: {
        ...process.env,
        OWNER: owner,
        TREASURY,
        // longer than any request lives (600 s at about 1 s per block), so a raise can't hit an open request
        PRICE_DELAY_BLOCKS: "1800",
        AGENT: main.agent,
        SELLERS: main.sellers.join(","),
        SELLER_PRICES: main.prices.join(","),
        CUSTOMER: main.customer,
        CUSTOMER_FUNDING: String(main.funding),
        DEMO_AGENT: demo.agent,
        DEMO_SELLERS: demo.sellers.join(","),
        DEMO_SELLER_PRICES: demo.prices.join(","),
        DEMO_CUSTOMER: demo.customer,
        DEMO_CUSTOMER_FUNDING: String(demo.funding),
        RESEARCH_AGENT: research.agent,
        RESEARCH_SELLERS: research.sellers.join(","),
        RESEARCH_SELLER_PRICES: research.prices.join(","),
        RESEARCH_TREASURY: research.treasury,
        RESEARCH_SELLER: research.seller,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const m = out.match(/(?:^|\s)RequestVault\s+(0x[0-9a-fA-F]{40})/);
  const d = out.match(/(?:^|\s)DemoVault\s+(0x[0-9a-fA-F]{40})/);
  const r = out.match(/(?:^|\s)ResearchVault\s+(0x[0-9a-fA-F]{40})/);
  if (!m || !d || !r) throw new Error(`could not find all three vault addresses in forge output:\n${out.slice(-2000)}`);
  return { vault: m[1], demoVault: d[1], researchVault: r[1] };
}

async function main() {
  if (process.argv.includes("--stop")) return stop();
  await startAnvil();

  const keys = {};
  for (const k of ["agent", "customer", "modelSeller", "dataSeller", "demoAgent", "demoCustomer", "demoModelSeller", "demoDataSeller", "researchAgent", "researchSeller"]) {
    keys[k] = generatePrivateKey();
  }
  // e2e.sh passes the two customers' throwaway keys so the tests can open requests as them
  for (const [k, name] of [["customer", "DEMO_CUSTOMER_KEY"], ["demoCustomer", "DEMO_VAULT_CUSTOMER_KEY"]]) {
    const v = process.env[name]?.trim();
    if (!v) continue;
    if (!/^0x[0-9a-fA-F]{64}$/.test(v)) throw new Error(`${name} is not a 32-byte hex key`);
    keys[k] = v;
  }
  const a = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, privateKeyToAccount(v).address]));
  const owner = privateKeyToAccount(OWNER_KEY).address;
  // e2e.sh passes its own secret so the test can sign seller calls; otherwise make one
  const sellerAuthSecret = process.env.SELLER_AUTH_SECRET?.trim() || randomBytes(32).toString("hex");
  // signs quotes so any server instance can check them
  const quoteSecret = process.env.QUOTE_SECRET?.trim() || randomBytes(32).toString("hex");

  await fundDeployer(owner, CUSTOMER_FUNDING + DEMO_CUSTOMER_FUNDING);
  const before = { main: await balanceOf(a.customer), demo: await balanceOf(a.demoCustomer) };
  const { vault, demoVault, researchVault } = deployVaults({
    owner,
    main: {
      agent: a.agent,
      sellers: [a.modelSeller, a.dataSeller, a.researchSeller],
      prices: [MODEL_SELLER_PRICE, DATA_SELLER_PRICE, RESEARCH_DESK_PRICE],
      customer: a.customer,
      funding: CUSTOMER_FUNDING,
    },
    demo: { agent: a.demoAgent, sellers: [a.demoModelSeller, a.demoDataSeller], prices: [MODEL_SELLER_PRICE, DATA_SELLER_PRICE], customer: a.demoCustomer, funding: DEMO_CUSTOMER_FUNDING },
    // the desk's own vault buys only from the same model seller, at its own price; its requests are
    // paid by what the main vault pays the desk's seller address, so nothing is funded here
    research: { agent: a.researchAgent, sellers: [a.modelSeller], prices: [RESEARCH_MODEL_PRICE], treasury: RESEARCH_TREASURY, seller: a.researchSeller },
  });
  const deployBlock = parseInt(await rpc("eth_blockNumber"), 16);
  const demoOwner = await giveDemoVaultOwnOwner(demoVault, owner);
  if ((await ownerOf(vault)) === demoOwner.address.toLowerCase()) throw new Error("the demo vault's owner must not own the main vault");
  console.log(`dev-fork: demo vault ownership moved to its own owner ${demoOwner.address}`);
  if ((await balanceOf(a.customer)) - before.main !== CUSTOMER_FUNDING) throw new Error("main customer was not funded");
  if ((await balanceOf(a.demoCustomer)) - before.demo !== DEMO_CUSTOMER_FUNDING) throw new Error("demo customer was not funded");
  console.log(`dev-fork: RequestVault ${vault} at block ${deployBlock}, customer ${a.customer} funded with ${CUSTOMER_FUNDING}`);
  console.log(`dev-fork: demo vault ${demoVault} (agent ${a.demoAgent}), customer ${a.demoCustomer} funded with ${DEMO_CUSTOMER_FUNDING}`);
  console.log(`dev-fork: research desk vault ${researchVault} (agent ${a.researchAgent}); desk seller ${a.researchSeller} listed on the main vault at ${RESEARCH_DESK_PRICE}`);

  // the outside agent that pays over x402 with its own key
  const client = privateKeyToAccount(clientKey()).address;
  if (Object.values(a).includes(client)) throw new Error("CLIENT_KEY must not be one of the app's own keys");
  const clientBefore = await balanceOf(client);
  await fundFromHolder(client, CLIENT_FUNDING);
  if ((await balanceOf(client)) - clientBefore !== CLIENT_FUNDING) throw new Error("x402 client was not funded");
  console.log(`dev-fork: x402 client ${client} funded with ${CLIENT_FUNDING}${process.env.CLIENT_KEY ? " (key from CLIENT_KEY)" : ` (key saved to ${CLIENT_KEY_FILE})`}`);

  const lines = [
    "# Written by scripts/dev-fork.mjs for the local anvil fork. Throwaway keys; never commit.",
    `RPC_URL=${RPC}`,
    "CHAIN_ID=44005",
    "NETWORK_LABEL=local anvil fork of Aevum testnet",
    "EXPLORER_URL=https://explorer-test.qday.info",
    `TOKEN_ADDRESS=${TOKEN}`,
    `VAULT_ADDRESS=${vault}`,
    `VAULT_DEPLOY_BLOCK=${deployBlock}`,
    `OWNER_ADDRESS=${owner}`,
    `TREASURY_ADDRESS=${TREASURY}`,
    `RELAYER_KEY=${RELAYER_KEY}`,
    `AGENT_KEY=${keys.agent}`,
    `DEMO_CUSTOMER_KEY=${keys.customer}`,
    `MODEL_SELLER_KEY=${keys.modelSeller}`,
    `DATA_SELLER_KEY=${keys.dataSeller}`,
    "# The separate vault for the public leaked-key test; its agent key is shown on /attack.",
    `DEMO_VAULT=${demoVault}`,
    `DEMO_AGENT_KEY=${keys.demoAgent}`,
    `DEMO_VAULT_CUSTOMER_KEY=${keys.demoCustomer}`,
    `DEMO_VAULT_MODEL_SELLER_KEY=${keys.demoModelSeller}`,
    `DEMO_VAULT_DATA_SELLER_KEY=${keys.demoDataSeller}`,
    "# The demo vault's own owner: revokes and restores the published agent key. Not the main vault's owner.",
    `DEMO_VAULT_OWNER_KEY=${demoOwner.key}`,
    "# The research desk: a second Earmark app with its own vault, sold as a seller on the main vault.",
    `RESEARCH_VAULT=${researchVault}`,
    `RESEARCH_AGENT_KEY=${keys.researchAgent}`,
    `RESEARCH_SELLER_KEY=${keys.researchSeller}`,
    `RESEARCH_TREASURY_ADDRESS=${RESEARCH_TREASURY}`,
    `SELLER_AUTH_SECRET=${sellerAuthSecret}`,
    `QUOTE_SECRET=${quoteSecret}`,
    "DAILY_MODEL_CAP_USD=2",
    "",
  ];
  writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
  // The model key: from a local key store helper if there is one, else from the environment.
  if (existsSync(join(ROOT, "keys.sh"))) {
    execFileSync("./keys.sh", ["env", ENV_FILE, "ANTHROPIC_API_KEY_BACKUP"], { cwd: ROOT, stdio: "inherit" });
  } else if (process.env.ANTHROPIC_API_KEY_BACKUP || process.env.ANTHROPIC_API_KEY) {
    appendFileSync(ENV_FILE, `ANTHROPIC_API_KEY_BACKUP=${process.env.ANTHROPIC_API_KEY_BACKUP || process.env.ANTHROPIC_API_KEY}\n`, { mode: 0o600 });
  } else {
    throw new Error("no model key: set ANTHROPIC_API_KEY in your shell before npm run fork");
  }
  console.log(`dev-fork: wrote ${ENV_FILE} (mode 600)`);
}

main().catch((e) => {
  console.error(`dev-fork FAILED: ${e.message}`);
  process.exit(1);
});
