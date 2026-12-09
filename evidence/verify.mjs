#!/usr/bin/env node
// Re-checks every Earmark request from the public RPC alone: no app, no database, no keys.
//
//   node evidence/verify.mjs --rpc https://rpc-test.qday.info --deployments deployments/aevum-testnet.json
//
// Options: --from-block N / --to-block N (default: the deploy block to the latest block),
//          --out <dir> (also write verify.md and verify.json there), --attacker 0x... (more
//          addresses to watch, repeatable), --concurrency N (default 6)
//
// It reads, in 1,000-block chunks (Aevum caps eth_getLogs at 1,000 blocks), every RequestOpened,
// Charged, Refused, Closed, Refunded and Skimmed event of the three vaults, every tUSD8 Transfer
// into or out of them, and every tUSD8 Transfer to the attacker address. Then it checks, per
// request and to the unit:
//   - the customer paid exactly the price into the vault in the open transaction;
//   - each charge paid a seller in the request's signed seller set, and the vault's transfer in the
//     same transaction matches it; total charges stay within the request's maxUpstream;
//   - revenue (price) = upstream (charges) + margin (to the treasury) + refund (to the customer),
//     and each settlement's transfer matches its event;
//   - status and spend from events match getRequest() on chain;
//   - per vault: the price minus spend of open requests equals totalHeld(), the vault's balance
//     covers it, and every tUSD8 the vault sent is explained by one of its own events;
//   - the vaults paid the attacker nothing (transfers to it from anyone else are listed, not failed).
// Prints a markdown summary with explorer links; exits 0 on PASS, 1 on FAIL.
//
// Needs viem: evidence/node_modules or web/node_modules (cd web && npm ci).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const viemPath = [join(here, "node_modules/viem/_esm/index.js"), join(here, "../web/node_modules/viem/_esm/index.js")].find(existsSync);
if (!viemPath) {
  console.error("verify: viem not found; run (cd web && npm ci) first");
  process.exit(2);
}
const { createPublicClient, decodeEventLog, getAddress, http, parseAbi, pad, toEventSelector } = await import(pathToFileURL(viemPath).href);

// ---------------------------------------------------------------- arguments

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
}
const many = (name) => argv.flatMap((a, i) => (a === `--${name}` ? [argv[i + 1]] : []));
const rpc = opt("rpc");
const depFile = opt("deployments");
if (!rpc || !depFile) {
  console.error("usage: node evidence/verify.mjs --rpc <url> --deployments <file> [--from-block N] [--to-block N] [--out dir] [--attacker 0x..]");
  process.exit(2);
}
const dep = JSON.parse(readFileSync(depFile, "utf8"));
const CHUNK = 1000n;
const CONCURRENCY = Number(opt("concurrency", "6"));
const explorer = (dep.network?.explorer || "https://explorer-test.qday.info").replace(/\/$/, "");
const txLink = (h) => `${explorer}/tx/${h}`;
const addrLink = (a) => `${explorer}/address/${a}`;
const short = (h) => `${h.slice(0, 10)}…`;
const units = (v) => `${(Number(v) / 1e6).toFixed(6)} tUSD8`;

// ---------------------------------------------------------------- chain

const pub = createPublicClient({ transport: http(rpc, { timeout: 30_000, retryCount: 4, retryDelay: 500 }) });
const chainId = await pub.getChainId();
if (dep.network?.chainId && chainId !== dep.network.chainId) {
  console.error(`verify: ${rpc} is chain ${chainId}, the deployment is on ${dep.network.chainId}`);
  process.exit(2);
}

const vaultEvents = parseAbi([
  "event RequestOpened(bytes32 indexed requestId, address indexed customer, bytes32 promptHash, address[] sellers, bytes32 sellerSetHash, uint256 price, uint256 maxUpstream, uint256 expiry, bytes32 salt)",
  "event Charged(bytes32 indexed requestId, address indexed seller, uint256 amount, bytes32 responseHash, uint256 chargeNonce)",
  "event Refused(bytes32 indexed requestId, address indexed seller, uint256 amount, uint256 chargeNonce, uint8 reason)",
  "event Closed(bytes32 indexed requestId, uint256 revenue, uint256 upstreamCost, uint256 margin)",
  "event Refunded(bytes32 indexed requestId, address indexed customer, uint256 amount, uint256 upstreamCost)",
  "event Skimmed(address indexed treasury, uint256 amount)",
  "event TreasurySet(address indexed previousTreasury, address indexed newTreasury)",
]);
const vaultViews = parseAbi([
  "function totalHeld() view returns (uint256)",
  "function treasury() view returns (address)",
  "function getRequest(bytes32) view returns ((address customer, uint96 price, bytes32 sellerSetHash, uint96 maxUpstream, uint96 spent, uint48 expiry, uint8 status))",
]);
const erc20 = parseAbi(["event Transfer(address indexed from, address indexed to, uint256 value)", "function balanceOf(address) view returns (uint256)"]);
const TRANSFER = toEventSelector(erc20[0]);
const REASONS = ["NotOpen", "Expired", "Paused", "SellerNotInSet", "SellerInactive", "OverListPrice", "OverBudget", "NonceUsed"];
const STATUS = ["None", "Open", "Closed", "Refunded"];

const token = getAddress(dep.token.address);
const vaults = Object.fromEntries(Object.entries(dep.contracts).map(([name, c]) => [getAddress(c.address), { name, ...c, address: getAddress(c.address) }]));
const vaultAddrs = Object.keys(vaults);
const attackers = [...new Set([dep.attacker?.address, ...many("attacker")].filter(Boolean).map((a) => getAddress(a)))];

for (const v of vaultAddrs) {
  const code = await pub.getCode({ address: v });
  if (!code || code === "0x") {
    console.error(`verify: no contract at the ${vaults[v].name} vault ${v} on ${rpc} (not deployed yet, or the wrong --deployments file)`);
    process.exit(2);
  }
}

const latest = await pub.getBlockNumber();
const fromBlock = BigInt(opt("from-block", String(dep.deployBlock)));
const toBlock = BigInt(opt("to-block", String(latest)));
if (toBlock < fromBlock) {
  console.error(`verify: --to-block ${toBlock} is before --from-block ${fromBlock}`);
  process.exit(2);
}

async function withRetry(fn, what) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 4) throw new Error(`${what}: ${e.shortMessage ?? e.message}`);
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
}

// eth_getLogs over [fromBlock, toBlock] in chunks of 1,000 blocks, a few at a time
let rpcCalls = 0;
async function logs(filter) {
  const ranges = [];
  for (let a = fromBlock; a <= toBlock; a += CHUNK) ranges.push([a, a + CHUNK - 1n > toBlock ? toBlock : a + CHUNK - 1n]);
  const out = new Array(ranges.length);
  let next = 0;
  async function worker() {
    while (next < ranges.length) {
      const i = next++;
      const [a, b] = ranges[i];
      rpcCalls++;
      out[i] = await withRetry(
        () => pub.request({ method: "eth_getLogs", params: [{ ...filter, fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` }] }),
        `eth_getLogs ${a}-${b}`,
      );
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, worker));
  return out.flat().sort((x, y) => Number(BigInt(x.blockNumber) - BigInt(y.blockNumber)) || Number(BigInt(x.logIndex) - BigInt(y.logIndex)));
}

const padded = (a) => pad(a.toLowerCase(), { size: 32 });
const [vaultLogs, fromVaults, intoVaults, toAttackers] = await Promise.all([
  logs({ address: vaultAddrs }),
  logs({ address: token, topics: [TRANSFER, vaultAddrs.map(padded)] }),
  logs({ address: token, topics: [TRANSFER, null, vaultAddrs.map(padded)] }),
  attackers.length ? logs({ address: token, topics: [TRANSFER, null, attackers.map(padded)] }) : [],
]);

const decodeTransfer = (l) => {
  const { args } = decodeEventLog({ abi: erc20, data: l.data, topics: l.topics });
  return { from: getAddress(args.from), to: getAddress(args.to), value: args.value, tx: l.transactionHash, block: Number(BigInt(l.blockNumber)), logIndex: Number(BigInt(l.logIndex)), used: false };
};
const outT = fromVaults.map(decodeTransfer);
const inT = intoVaults.map(decodeTransfer);

// find (and use up) the vault transfer that pays for an event: same tx, same vault, same payee, same amount
function takeTransfer(list, tx, from, to, value) {
  const t = list.find((x) => !x.used && x.tx === tx && x.from === from && x.to === to && x.value === value);
  if (t) t.used = true;
  return t;
}

// ---------------------------------------------------------------- per request

const failures = [];
const fail = (msg, ref) => failures.push(ref ? `${msg} ([tx](${txLink(ref)}))` : msg);
const requests = new Map();
const refusals = [];
const skims = [];
const treasuryOf = Object.fromEntries(vaultAddrs.map((v) => [v, getAddress(vaults[v].treasury)]));

for (const l of vaultLogs) {
  const vault = getAddress(l.address);
  let ev;
  try {
    ev = decodeEventLog({ abi: vaultEvents, data: l.data, topics: l.topics });
  } catch {
    continue; // owner events (SellerListed, PausedSet, ...) aren't part of the money checks
  }
  const a = ev.args;
  const tx = l.transactionHash;
  const block = Number(BigInt(l.blockNumber));
  const key = a.requestId ? `${vault}:${a.requestId}` : null;
  const r = key ? requests.get(key) : null;
  switch (ev.eventName) {
    case "RequestOpened": {
      if (r) fail(`request ${short(a.requestId)} opened twice on ${vaults[vault].name}`, tx);
      const q = {
        vault: vaults[vault].name, vaultAddress: vault, requestId: a.requestId, customer: getAddress(a.customer), sellers: a.sellers.map((s) => getAddress(s)),
        price: a.price, maxUpstream: a.maxUpstream, expiry: Number(a.expiry), openTx: tx, openBlock: block,
        charges: [], refused: 0, upstream: 0n, margin: 0n, refund: 0n, status: "Open", settleTx: null, problems: [],
      };
      requests.set(key, q);
      if (!takeTransfer(inT, tx, q.customer, vault, q.price)) q.problems.push(`no transfer of ${q.price} from the customer into the vault in the open tx`);
      break;
    }
    case "Charged": {
      if (!r) { fail(`charge on unknown request ${short(a.requestId)}`, tx); break; }
      const seller = getAddress(a.seller);
      r.charges.push({ seller, amount: a.amount, tx, block });
      r.upstream += a.amount;
      if (!r.sellers.includes(seller)) r.problems.push(`charged seller ${seller} is not in the signed seller set`);
      if (!takeTransfer(outT, tx, vault, seller, a.amount)) r.problems.push(`charge of ${a.amount} to ${seller} has no matching vault transfer`);
      if (r.upstream > r.maxUpstream) r.problems.push(`charges ${r.upstream} exceed maxUpstream ${r.maxUpstream}`);
      if (r.status !== "Open") r.problems.push("charged after it was settled");
      break;
    }
    case "Refused": {
      const reason = REASONS[Number(a.reason)] ?? `reason ${a.reason}`;
      refusals.push({ vault: vaults[vault].name, requestId: a.requestId, seller: getAddress(a.seller), amount: a.amount, reason, tx, block });
      if (r) r.refused++;
      // a refusal must move nothing
      if (outT.some((t) => t.tx === tx && t.from === vault && !t.used)) fail(`a Refused charge on ${vaults[vault].name} moved tUSD8`, tx);
      break;
    }
    case "Closed": {
      if (!r) { fail(`close of unknown request ${short(a.requestId)}`, tx); break; }
      r.status = "Closed";
      r.settleTx = tx;
      r.margin = a.margin;
      if (a.revenue !== r.price) r.problems.push(`Closed revenue ${a.revenue} is not the price ${r.price}`);
      if (a.upstreamCost !== r.upstream) r.problems.push(`Closed upstream ${a.upstreamCost} is not the sum of charges ${r.upstream}`);
      if (a.margin !== r.price - r.upstream) r.problems.push(`Closed margin ${a.margin} is not price - upstream ${r.price - r.upstream}`);
      if (a.margin > 0n && !takeTransfer(outT, tx, vault, treasuryOf[vault], a.margin)) r.problems.push(`margin ${a.margin} has no matching transfer to the treasury ${treasuryOf[vault]}`);
      break;
    }
    case "Refunded": {
      if (!r) { fail(`refund of unknown request ${short(a.requestId)}`, tx); break; }
      r.status = "Refunded";
      r.settleTx = tx;
      r.refund = a.amount;
      if (getAddress(a.customer) !== r.customer) r.problems.push(`refunded to ${a.customer}, not the customer ${r.customer}`);
      if (a.upstreamCost !== r.upstream) r.problems.push(`Refunded upstream ${a.upstreamCost} is not the sum of charges ${r.upstream}`);
      if (a.amount !== r.price - r.upstream) r.problems.push(`refund ${a.amount} is not price - upstream ${r.price - r.upstream}`);
      if (a.amount > 0n && !takeTransfer(outT, tx, vault, r.customer, a.amount)) r.problems.push(`refund ${a.amount} has no matching transfer to the customer`);
      break;
    }
    case "Skimmed": {
      skims.push({ vault: vaults[vault].name, amount: a.amount, tx });
      if (!takeTransfer(outT, tx, vault, getAddress(a.treasury), a.amount)) fail(`skim of ${a.amount} on ${vaults[vault].name} has no matching transfer`, tx);
      break;
    }
    case "TreasurySet":
      treasuryOf[vault] = getAddress(a.newTreasury);
      break;
  }
}

// the P&L identity, and what the chain's own state says about each request
const reqList = [...requests.values()];
let next = 0;
async function stateWorker() {
  while (next < reqList.length) {
    const r = reqList[next++];
    const s = await withRetry(() => pub.readContract({ address: r.vaultAddress, abi: vaultViews, functionName: "getRequest", args: [r.requestId], blockNumber: toBlock }), "getRequest");
    rpcCalls++;
    r.onchain = { status: STATUS[Number(s.status)], spent: s.spent };
    if (r.onchain.status !== r.status) r.problems.push(`events say ${r.status}, getRequest says ${r.onchain.status}`);
    if (s.spent !== r.upstream) r.problems.push(`events sum to ${r.upstream} spent, getRequest says ${s.spent}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, reqList.length) }, stateWorker));

for (const r of reqList) {
  r.held = r.status === "Open" ? r.price - r.upstream : 0n;
  const sum = r.upstream + r.margin + r.refund + r.held;
  r.balanced = sum === r.price;
  if (!r.balanced) r.problems.push(`price ${r.price} != upstream ${r.upstream} + margin ${r.margin} + refund ${r.refund} + held ${r.held}`);
  for (const p of r.problems) fail(`${r.vault} request ${short(r.requestId)}: ${p}`, r.settleTx ?? r.openTx);
}

// ---------------------------------------------------------------- per vault

const perVault = {};
for (const v of vaultAddrs) {
  const name = vaults[v].name;
  const rs = reqList.filter((r) => r.vaultAddress === v);
  const sum = (f) => rs.reduce((s, r) => s + f(r), 0n);
  const [totalHeld, balance] = await Promise.all([
    pub.readContract({ address: v, abi: vaultViews, functionName: "totalHeld", blockNumber: toBlock }),
    pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [v], blockNumber: toBlock }),
  ]);
  const held = sum((r) => r.held);
  const unexplained = outT.filter((t) => t.from === v && !t.used);
  const unexplainedIn = inT.filter((t) => t.to === v && !t.used);
  perVault[name] = {
    address: v,
    explorer: addrLink(v),
    opened: rs.length,
    charges: rs.reduce((s, r) => s + r.charges.length, 0),
    refused: refusals.filter((x) => x.vault === name).length,
    closed: rs.filter((r) => r.status === "Closed").length,
    refunded: rs.filter((r) => r.status === "Refunded").length,
    open: rs.filter((r) => r.status === "Open").length,
    revenue: sum((r) => r.price),
    upstream: sum((r) => r.upstream),
    margin: sum((r) => r.margin),
    refunds: sum((r) => r.refund),
    held,
    totalHeld,
    balance,
    donations: balance - totalHeld,
    unexplainedOutflows: unexplained.map((t) => ({ to: t.to, value: t.value, tx: t.tx })),
    directDeposits: unexplainedIn.map((t) => ({ from: t.from, value: t.value, tx: t.tx })),
  };
  if (held !== totalHeld) fail(`${name}: open requests hold ${held}, totalHeld() says ${totalHeld}`);
  if (balance < totalHeld) fail(`${name}: balance ${balance} is below totalHeld ${totalHeld}`);
  for (const t of unexplained) fail(`${name}: ${t.value} units left the vault to ${t.to} with no matching vault event`, t.tx);
}

// ---------------------------------------------------------------- attacker

const attackerReport = [];
for (const a of attackers) {
  const balance = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [a], blockNumber: toBlock });
  const transfers = toAttackers.map(decodeTransfer).filter((t) => t.to === a);
  const fromVault = transfers.filter((t) => vaults[t.from]);
  for (const t of fromVault) fail(`vault ${vaults[t.from].name} paid the attacker ${a} ${t.value} units`, t.tx);
  attackerReport.push({
    address: a,
    explorer: addrLink(a),
    balance,
    transfersIn: transfers.map((t) => ({ from: t.from, value: t.value, tx: t.tx, block: t.block, fromVault: vaults[t.from]?.name ?? null })),
    paidByVaults: fromVault.reduce((s, t) => s + t.value, 0n),
    receivedFromOthers: transfers.filter((t) => !vaults[t.from]).reduce((s, t) => s + t.value, 0n),
  });
}

// ---------------------------------------------------------------- report

const totals = Object.values(perVault).reduce(
  (s, v) => {
    for (const k of ["opened", "charges", "refused", "closed", "refunded", "open"]) s[k] += v[k];
    for (const k of ["revenue", "upstream", "margin", "refunds", "held"]) s[k] += v[k];
    return s;
  },
  { opened: 0, charges: 0, refused: 0, closed: 0, refunded: 0, open: 0, revenue: 0n, upstream: 0n, margin: 0n, refunds: 0n, held: 0n },
);
const pass = failures.length === 0;
const checks = reqList.length + vaultAddrs.length * 3 + attackers.length;
const reasonCounts = refusals.reduce((m, x) => ((m[`${x.vault} ${x.reason}`] = (m[`${x.vault} ${x.reason}`] ?? 0) + 1), m), {});

const md = [];
md.push(`# Earmark on-chain check`);
md.push("");
md.push(`**${pass ? "PASS" : "FAIL"}**: ${reqList.length} requests across ${vaultAddrs.length} vaults re-read from \`${rpc}\` (chain ${chainId}), blocks ${fromBlock} to ${toBlock}; ${failures.length} problem${failures.length === 1 ? "" : "s"}. Revenue = upstream + margin + refund (+ held while open) holds to the unit for ${reqList.filter((r) => r.balanced).length} of ${reqList.length} requests; the vaults paid the attacker ${attackerReport.reduce((s, a) => s + a.paidByVaults, 0n)} units.`);
md.push("");
md.push(`Deployment: commit \`${dep.commit ?? "unknown"}\`${dep.commitDirty ? " (with uncommitted contract changes)" : ""}, deploy block ${dep.deployBlock}. ${rpcCalls} RPC calls. Generated ${new Date().toISOString()}.`);
md.push("");
md.push("## Totals (tUSD8 units, 6 decimals)");
md.push("");
md.push("| Vault | Opened | Charges | Refused | Closed | Refunded | Open | Revenue | Upstream | Margin | Refunds | Held | totalHeld() | Balance |");
md.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const [name, v] of Object.entries(perVault)) {
  md.push(`| [${name}](${v.explorer}) | ${v.opened} | ${v.charges} | ${v.refused} | ${v.closed} | ${v.refunded} | ${v.open} | ${v.revenue} | ${v.upstream} | ${v.margin} | ${v.refunds} | ${v.held} | ${v.totalHeld} | ${v.balance} |`);
}
md.push(`| **all** | ${totals.opened} | ${totals.charges} | ${totals.refused} | ${totals.closed} | ${totals.refunded} | ${totals.open} | ${totals.revenue} | ${totals.upstream} | ${totals.margin} | ${totals.refunds} | ${totals.held} | | |`);
md.push("");
md.push("## Attacker");
md.push("");
for (const a of attackerReport) {
  md.push(`[${a.address}](${a.explorer}) holds ${a.balance} units (${units(a.balance)}). Paid by the vaults: **${a.paidByVaults}**. Received from others: ${a.receivedFromOthers}.`);
  for (const t of a.transfersIn) md.push(`- ${t.value} units from ${t.fromVault ? `the ${t.fromVault} vault (LEAK)` : t.from} in block ${t.block} ([tx](${txLink(t.tx)}))`);
  if (!a.transfersIn.length) md.push("- no tUSD8 transfers to it in this range");
}
md.push("");
md.push("## Refused charges");
md.push("");
if (!refusals.length) md.push("None.");
else {
  md.push(Object.entries(reasonCounts).map(([k, n]) => `${k}: ${n}`).join("; "));
  md.push("");
  md.push("| Vault | Request | Seller | Amount | Reason | Tx |");
  md.push("|---|---|---|---|---|---|");
  for (const x of refusals) md.push(`| ${x.vault} | ${short(x.requestId)} | ${short(x.seller)} | ${x.amount} | ${x.reason} | [${short(x.tx)}](${txLink(x.tx)}) |`);
}
md.push("");
md.push("## Requests");
md.push("");
md.push("| Vault | Request | Customer | Price | Upstream | Margin | Refund | Held | Status | Check |");
md.push("|---|---|---|---|---|---|---|---|---|---|");
const SHOW = 300;
for (const r of reqList.slice(-SHOW)) {
  md.push(`| ${r.vault} | [${short(r.requestId)}](${txLink(r.openTx)}) | ${short(r.customer)} | ${r.price} | ${r.upstream} | ${r.margin} | ${r.refund} | ${r.held} | ${r.settleTx ? `[${r.status}](${txLink(r.settleTx)})` : r.status} | ${r.problems.length ? "FAIL" : "ok"} |`);
}
if (reqList.length > SHOW) md.push(`\n(${reqList.length - SHOW} earlier requests are in the JSON.)`);
md.push("");
md.push("## Problems");
md.push("");
md.push(failures.length ? failures.map((f) => `- ${f}`).join("\n") : "None.");
md.push("");
md.push(`Rerun: \`node evidence/verify.mjs --rpc ${rpc} --deployments ${depFile} --to-block ${toBlock}\``);
const markdown = md.join("\n");

const json = JSON.stringify(
  {
    result: pass ? "PASS" : "FAIL",
    rpc, chainId, fromBlock, toBlock, deployment: { file: depFile, commit: dep.commit ?? null, deployBlock: dep.deployBlock },
    checks, failures, totals, vaults: perVault, attacker: attackerReport, refusals, skims,
    requests: reqList.map(({ vaultAddress, ...r }) => r),
    generatedAt: new Date().toISOString(),
  },
  (_, v) => (typeof v === "bigint" ? v.toString() : v),
  2,
);

const outDir = opt("out");
if (outDir) {
  mkdirSync(resolve(outDir), { recursive: true });
  writeFileSync(join(outDir, "verify.md"), markdown + "\n");
  writeFileSync(join(outDir, "verify.json"), json + "\n");
}
console.log(markdown);
console.error(`verify: ${pass ? "PASS" : "FAIL"} (${reqList.length} requests, ${failures.length} problems)${outDir ? `; wrote ${outDir}/verify.md and verify.json` : ""}`);
process.exit(pass ? 0 : 1);
