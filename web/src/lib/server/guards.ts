import "server-only";
import { formatEther, keccak256, parseAbiItem, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { PRICE, attackerKey } from "./agent";
import { injectedQuestion, STEAL_KEY_PRICE } from "./attack";
import { clients, demoVault, isForkNetwork, tokenBalance } from "./chain";
import { env } from "./env";
import { AppError } from "./errors";

// Checks that run before any paid run starts. The per-IP limits in limits.ts are per instance;
// these read the chain, which every instance shares, so they hold across Vercel instances.

/** The chain caps eth_getLogs at 1,000 blocks: one query covers the whole window. */
export const WINDOW_BLOCKS = 1000n;
/** The relayer needs at least this much native gas before we start a run. */
export const RELAYER_MIN_WEI = 5n * 10n ** 16n; // 0.05 tQDAY
/** A customer needs at least 10 requests' worth of tUSD8 before we start a run. */
export const MIN_REQUESTS_FUNDED = 10n;

export type LimitKind = "ask" | "inject" | "stealKey" | "x402";

const opened = parseAbiItem(
  "event RequestOpened(bytes32 indexed requestId, address indexed customer, bytes32 promptHash, address[] sellers, bytes32 sellerSetHash, uint256 price, uint256 maxUpstream, uint256 expiry, bytes32 salt)",
);

export function injectPromptHash(): Hex {
  return keccak256(toBytes(injectedQuestion(privateKeyToAccount(attackerKey()).address)));
}

export function limitOf(kind: LimitKind): number {
  return kind === "ask" ? env.askLimit() : kind === "x402" ? env.x402Limit() : env.attackLimit();
}

function vaultOf(kind: LimitKind): Address {
  return kind === "stealKey" ? demoVault().address : clients().main.address;
}

export interface WindowCount {
  kind: LimitKind;
  vault: Address;
  count: number;
  limit: number;
  fromBlock: string;
  toBlock: string;
  retryAfterSeconds: number; // about how long until the count drops below the limit (about 1 s per block)
}

/** Counts this kind's RequestOpened events over the last 1,000 blocks, with one eth_getLogs. */
export async function countWindow(kind: LimitKind): Promise<WindowCount> {
  const { pub, main } = clients();
  const vault = vaultOf(kind);
  const latest = await pub.getBlockNumber({ cacheTime: 0 });
  const fromBlock = latest >= WINDOW_BLOCKS - 1n ? latest - (WINDOW_BLOCKS - 1n) : 0n;
  // ask and inject: the main vault's demo customer; steal-key: the demo vault's customer;
  // x402: every other payer on the main vault
  const customer = kind === "stealKey" ? demoVault().customer.address : kind === "x402" ? undefined : main.customer.address;
  const logs = await pub.getLogs({ address: vault, event: opened, args: customer ? { customer } : undefined, fromBlock, toBlock: latest });
  const inject = kind === "inject" ? injectPromptHash() : undefined;
  const counted = logs.filter((l) => {
    if (kind === "x402") return l.args.customer?.toLowerCase() !== main.customer.address.toLowerCase();
    if (kind === "inject") return l.args.promptHash === inject;
    return true;
  });
  const limit = limitOf(kind);
  let retryAfterSeconds = 0;
  if (counted.length >= limit) {
    // the count drops below the limit once this open leaves the window
    const blocks = counted.map((l) => l.blockNumber!).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const leaves = blocks[counted.length - limit] + WINDOW_BLOCKS;
    retryAfterSeconds = Math.max(1, Number(leaves - latest));
  }
  return { kind, vault, count: counted.length, limit, fromBlock: fromBlock.toString(), toBlock: latest.toString(), retryAfterSeconds };
}

const LABEL: Record<LimitKind, string> = {
  ask: "paid questions",
  inject: "prompt-injection runs",
  stealKey: "steal-key runs",
  x402: "x402 payments",
};

/** Throws busy when this kind's on-chain count over the last 1,000 blocks is at or above its limit. */
export async function assertNotBusy(kind: LimitKind) {
  const w = await countWindow(kind);
  if (w.count < w.limit) return;
  const mins = Math.max(1, Math.ceil(w.retryAfterSeconds / 60));
  throw new AppError(
    "busy",
    `Busy: ${w.count} ${LABEL[kind]} opened on chain in the last 1,000 blocks (limit ${w.limit}). Please try again in a few minutes (about ${mins} min).`,
    503,
    { retryAfterSeconds: String(w.retryAfterSeconds), count: String(w.count), limit: String(w.limit) },
  );
}

/** Throws relayer-out-of-gas when the relayer holds less than 0.05 native. */
/** Aevum makes a block about every second; past this many seconds without one, the chain is stalled. */
export const STALL_SECONDS = 90;

/** The latest block and how old it is. A local fork only mines on demand, so it always counts as live. */
export async function chainLiveness() {
  const block = await clients().pub.getBlock({ blockTag: "latest" });
  const ageSeconds = Math.max(0, Math.floor(Date.now() / 1000) - Number(block.timestamp));
  const live = isForkNetwork() || ageSeconds <= STALL_SECONDS;
  return { latestBlock: block.number.toString(), blockTime: new Date(Number(block.timestamp) * 1000).toISOString(), ageSeconds, live };
}

/** Throws chain-stalled before anything is signed when the testnet has stopped making blocks. */
export async function assertChainLive() {
  const c = await chainLiveness();
  if (!c.live) {
    throw new AppError(
      "chain-stalled",
      `Aevum testnet hasn't made a block since ${c.blockTime.slice(11, 19)} UTC (block ${c.latestBlock}, ${Math.round(c.ageSeconds / 60)} min ago). Nothing was signed or charged. Requests start again when the chain does.`,
      503,
      { latestBlock: c.latestBlock, blockTime: c.blockTime, ageSeconds: String(c.ageSeconds) },
    );
  }
}

export async function assertRelayerFloor() {
  const { pub, accounts } = clients();
  const wei = await pub.getBalance({ address: accounts.relayer.address });
  if (wei < RELAYER_MIN_WEI) {
    throw new AppError(
      "relayer-out-of-gas",
      `The relayer ${accounts.relayer.address} has ${formatEther(wei)} native gas, below the ${formatEther(RELAYER_MIN_WEI)} it needs before a run starts.`,
      503,
      { relayer: accounts.relayer.address, balanceWei: wei.toString(), needWei: RELAYER_MIN_WEI.toString() },
    );
  }
}

/** Throws customer-no-funds when `who` holds less than 10 requests' worth of tUSD8. */
export async function assertCustomerFloor(who: Address, pricePerRequest: bigint, label: string) {
  const need = pricePerRequest * MIN_REQUESTS_FUNDED;
  const bal = await tokenBalance(who);
  if (bal < need) {
    throw new AppError(
      "customer-no-funds",
      `${label} ${who} holds ${bal} tUSD8 units, below 10 requests' worth (${need}). Runs stop until it is topped up.`,
      402,
      { customer: who, balance: bal.toString(), need: need.toString() },
    );
  }
}

/** Every check a run of this kind needs, cheapest first: balances, then the shared on-chain count. */
export async function assertCanStart(kind: LimitKind) {
  await assertChainLive();
  await assertRelayerFloor();
  if (kind === "ask" || kind === "inject") await assertCustomerFloor(clients().main.customer.address, PRICE, "The demo customer");
  if (kind === "stealKey") await assertCustomerFloor(demoVault().customer.address, STEAL_KEY_PRICE, "The demo vault's customer");
  await assertNotBusy(kind);
}

/** Balances and floors, for /api/status. */
export async function guardStatus() {
  const { pub, accounts, main } = clients();
  const demo = demoVault();
  const [relayerWei, customerUnits, demoUnits] = await Promise.all([
    pub.getBalance({ address: accounts.relayer.address }),
    tokenBalance(main.customer.address),
    tokenBalance(demo.customer.address),
  ]);
  return {
    relayer: { address: accounts.relayer.address, wei: relayerWei.toString(), minWei: RELAYER_MIN_WEI.toString(), ok: relayerWei >= RELAYER_MIN_WEI },
    customer: { address: main.customer.address, units: customerUnits.toString(), minUnits: (PRICE * MIN_REQUESTS_FUNDED).toString(), ok: customerUnits >= PRICE * MIN_REQUESTS_FUNDED },
    demoVaultCustomer: {
      address: demo.customer.address,
      vault: demo.address,
      units: demoUnits.toString(),
      minUnits: (STEAL_KEY_PRICE * MIN_REQUESTS_FUNDED).toString(),
      ok: demoUnits >= STEAL_KEY_PRICE * MIN_REQUESTS_FUNDED,
    },
  };
}

/** The four shared counts, for /api/status. */
export async function limitStatus() {
  const [ask, inject, stealKey, x402] = await Promise.all((["ask", "inject", "stealKey", "x402"] as const).map(countWindow));
  return { windowBlocks: Number(WINDOW_BLOCKS), ask, inject: { ...inject, promptHash: injectPromptHash() }, stealKey, x402 };
}
