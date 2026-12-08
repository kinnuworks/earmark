#!/usr/bin/env node
// Local dev on an anvil fork of Aevum testnet (chain 44005, real tUSD8 code).
//
//   node scripts/dev-fork.mjs          start anvil on :8611 (or reuse one), deploy a fresh main
//                                      RequestVault and a separate demo vault (the leaked-key test),
//                                      fund each vault's customer, write .env.development.local
//   node scripts/dev-fork.mjs --stop   stop the anvil this script started
//
// Keys made here are throwaway fork keys. The AI key is copied from the key store by ../keys.sh;
// this script never reads or prints it.
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeFunctionData, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const here = dirname(fileURLToPath(import.meta.url));
const WEB = join(here, "..");
const ROOT = join(WEB, "..");
const CONTRACTS = join(ROOT, "contracts");
const DEV = join(WEB, ".dev");
const PID_FILE = join(DEV, "anvil.pid");
const ENV_FILE = join(WEB, ".env.development.local");

const PORT = 8611;
const RPC = `http://127.0.0.1:${PORT}`;
const FORK_URL = process.env.AEVUM_FORK_URL ?? "https://rpc-test.qday.info";
const TOKEN = "0x456569838f1d43009A91ebA4263147Afd7233483";
const HOLDER = "0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05"; // real tUSD8 holder, impersonated on the fork only
const CUSTOMER_FUNDING = 5_000_000n; // 5 tUSD8
const DEMO_CUSTOMER_FUNDING = 1_000_000n; // 1 tUSD8 for the demo vault's customer (one steal-key run costs 0.02)
const MODEL_SELLER_PRICE = 5_000n; // 0.005 tUSD8 max per model call
const DATA_SELLER_PRICE = 1_000n; // 0.001 tUSD8 per data lookup

// anvil's built-in dev accounts (public, fork only)
const RELAYER_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const OWNER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const TREASURY = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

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

function stop() {
  if (!existsSync(PID_FILE)) {
    console.log("dev-fork: no anvil started by this script");
    return;
  }
  const pid = Number(readFileSync(PID_FILE, "utf8").trim());
  try {
    process.kill(pid, "SIGTERM");
    console.log(`dev-fork: stopped anvil (pid ${pid})`);
  } catch {
    console.log(`dev-fork: anvil pid ${pid} was not running`);
  }
  rmSync(PID_FILE, { force: true });
}

async function startAnvil() {
  const id = await chainId();
  if (id === 44005) {
    console.log(`dev-fork: reusing the anvil already on :${PORT}`);
    return;
  }
  if (id !== null) throw new Error(`port ${PORT} answers with chain ${id}, not 44005; stop it first`);
  mkdirSync(DEV, { recursive: true });
  const log = openSync(join(DEV, "anvil.log"), "w");
  const child = spawn(
    "anvil",
    ["--fork-url", FORK_URL, "--port", String(PORT), "--chain-id", "44005", "--hardfork", "shanghai"],
    { detached: true, stdio: ["ignore", log, log] },
  );
  child.unref();
  writeFileSync(PID_FILE, String(child.pid));
  for (let i = 0; i < 120; i++) {
    if ((await chainId()) === 44005) {
      console.log(`dev-fork: anvil up on :${PORT} (pid ${child.pid}), forking ${FORK_URL}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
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
  const have = await balanceOf(HOLDER);
  if (have < amount) throw new Error(`holder has only ${have} tUSD8 units on the fork`);
  await rpc("anvil_setBalance", [HOLDER, "0x56BC75E2D63100000"]);
  await rpc("anvil_impersonateAccount", [HOLDER]);
  const data = encodeFunctionData({ abi: erc20, functionName: "transfer", args: [deployer, amount] });
  const hash = await rpc("eth_sendTransaction", [{ from: HOLDER, to: TOKEN, data }]);
  await rpc("anvil_stopImpersonatingAccount", [HOLDER]);
  await waitReceipt(hash);
  console.log(`dev-fork: gave the deployer ${deployer} ${amount} units to fund both customers (tx ${hash})`);
}

function deployVaults({ owner, main, demo }) {
  const out = execFileSync(
    "forge",
    ["script", "script/Deploy.s.sol", "--rpc-url", RPC, "--broadcast", "--private-key", OWNER_KEY],
    {
      cwd: CONTRACTS,
      env: {
        ...process.env,
        OWNER: owner,
        TREASURY,
        PRICE_DELAY_BLOCKS: "300",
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
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const m = out.match(/(?:^|\s)RequestVault\s+(0x[0-9a-fA-F]{40})/);
  const d = out.match(/(?:^|\s)DemoVault\s+(0x[0-9a-fA-F]{40})/);
  if (!m || !d) throw new Error(`could not find both vault addresses in forge output:\n${out.slice(-2000)}`);
  return { vault: m[1], demoVault: d[1] };
}

async function main() {
  if (process.argv.includes("--stop")) return stop();
  await startAnvil();

  const keys = {};
  for (const k of ["agent", "customer", "modelSeller", "dataSeller", "demoAgent", "demoCustomer", "demoModelSeller", "demoDataSeller"]) {
    keys[k] = generatePrivateKey();
  }
  const a = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, privateKeyToAccount(v).address]));
  const owner = privateKeyToAccount(OWNER_KEY).address;
  // e2e.sh passes its own secret so the test can sign seller calls; otherwise make one
  const sellerAuthSecret = process.env.SELLER_AUTH_SECRET?.trim() || randomBytes(32).toString("hex");

  await fundDeployer(owner, CUSTOMER_FUNDING + DEMO_CUSTOMER_FUNDING);
  const before = { main: await balanceOf(a.customer), demo: await balanceOf(a.demoCustomer) };
  const { vault, demoVault } = deployVaults({
    owner,
    main: { agent: a.agent, sellers: [a.modelSeller, a.dataSeller], prices: [MODEL_SELLER_PRICE, DATA_SELLER_PRICE], customer: a.customer, funding: CUSTOMER_FUNDING },
    demo: { agent: a.demoAgent, sellers: [a.demoModelSeller, a.demoDataSeller], prices: [MODEL_SELLER_PRICE, DATA_SELLER_PRICE], customer: a.demoCustomer, funding: DEMO_CUSTOMER_FUNDING },
  });
  const deployBlock = parseInt(await rpc("eth_blockNumber"), 16);
  if ((await balanceOf(a.customer)) - before.main !== CUSTOMER_FUNDING) throw new Error("main customer was not funded");
  if ((await balanceOf(a.demoCustomer)) - before.demo !== DEMO_CUSTOMER_FUNDING) throw new Error("demo customer was not funded");
  console.log(`dev-fork: RequestVault ${vault} at block ${deployBlock}, customer ${a.customer} funded with ${CUSTOMER_FUNDING}`);
  console.log(`dev-fork: demo vault ${demoVault} (agent ${a.demoAgent}), customer ${a.demoCustomer} funded with ${DEMO_CUSTOMER_FUNDING}`);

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
    `SELLER_AUTH_SECRET=${sellerAuthSecret}`,
    "DAILY_MODEL_CAP_USD=2",
    "",
  ];
  writeFileSync(ENV_FILE, lines.join("\n"), { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
  execFileSync("./keys.sh", ["env", ENV_FILE, "ANTHROPIC_API_KEY_BACKUP"], { cwd: ROOT, stdio: "inherit" });
  console.log(`dev-fork: wrote ${ENV_FILE} (mode 600)`);
}

main().catch((e) => {
  console.error(`dev-fork FAILED: ${e.message}`);
  process.exit(1);
});
