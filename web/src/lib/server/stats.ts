import "server-only";
import { decodeEventLog, pad, toEventSelector, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { vaultAbi } from "../vaultAbi";
import { attackerKey } from "./agent";
import { clients, demoVault, isForkNetwork, researchVault } from "./chain";
import { env } from "./env";
import { AppError } from "./errors";

// Totals across the app's three vaults, read from Aevum: requests paid, charges paid, charges refused
// (by reason), requests closed or refunded, and the tUSD8 any vault paid the break test's attacker.
// On the live chain the events come from the explorer's log API (one call per vault, no 1,000-block
// cap); on a local fork, which the explorer can't see, from the RPC in 1,000-block chunks.

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const NAMES = ["RequestOpened", "Charged", "Refused", "Closed", "Refunded"] as const;
type Name = (typeof NAMES)[number];
const TOPICS: Record<string, Name> = {};
for (const x of vaultAbi) {
  if (x.type === "event" && (NAMES as readonly string[]).includes(x.name)) TOPICS[toEventSelector(x).toLowerCase()] = x.name as Name;
}

export interface RawLog { address: string; topics: Hex[]; data: Hex; blockNumber: string; transactionHash: string; logIndex: string }

export interface VaultStats {
  name: string;
  address: Address;
  requests: number;
  charges: number;
  refusals: number;
  closed: number;
  refunded: number;
}

export interface Stats {
  source: "explorer" | "rpc";
  fromBlock: string;
  vaults: VaultStats[];
  totals: { requests: number; charges: number; refusals: number; closed: number; refunded: number };
  refusalsByReason: Record<string, number>;
  attacker: Address;
  paidToAttackerUnits: string;
  readAt: string;
}

// RequestVault.Reason, in order
const REASONS = ["NotOpen", "Expired", "Paused", "SellerNotInSet", "SellerInactive", "OverListPrice", "OverBudget", "NonceUsed"];

export async function explorerLogs(params: Record<string, string>): Promise<RawLog[]> {
  const out = new Map<string, RawLog>();
  let from = Number(params.fromBlock);
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ module: "logs", action: "getLogs", ...params, fromBlock: String(from), toBlock: "latest" });
    const r = await fetch(`${env.explorer()}/api?${q}`, { signal: AbortSignal.timeout(20_000), headers: { "user-agent": "earmark-stats/1.0" } });
    if (!r.ok) throw new AppError("chain", `The explorer's log API answered ${r.status}`, 502);
    const j = (await r.json()) as { message?: string; result?: RawLog[] | string };
    if (!Array.isArray(j.result)) {
      if (j.message && /no logs/i.test(j.message)) break;
      throw new AppError("chain", `The explorer's log API returned no list (${String(j.message ?? j.result).slice(0, 120)})`, 502);
    }
    for (const l of j.result) out.set(`${l.transactionHash}:${l.logIndex}`, l);
    if (j.result.length < 1000) break;
    from = Number(j.result[j.result.length - 1].blockNumber); // the next page starts at the last block seen; the map drops repeats
  }
  return [...out.values()];
}

async function rpcLogs(address: Address, topics: (Hex | null)[], fromBlock: bigint): Promise<RawLog[]> {
  const { pub } = clients();
  const head = await pub.getBlockNumber();
  const out: RawLog[] = [];
  for (let b = fromBlock; b <= head; b += 1000n) {
    const to = b + 999n > head ? head : b + 999n;
    const logs = (await pub.request({
      method: "eth_getLogs",
      params: [{ address, topics, fromBlock: `0x${b.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    } as never)) as RawLog[];
    out.push(...logs);
  }
  return out;
}

let cache: { at: number; stats: Stats } | null = null;

export async function readStats(): Promise<Stats> {
  if (cache && Date.now() - cache.at < 30_000) return cache.stats;
  const fork = isForkNetwork();
  const fromBlock = env.vaultDeployBlock();
  const main = clients().main;
  const vaults: { name: string; address: Address }[] = [
    { name: "main", address: main.address },
    { name: "demo", address: demoVault().address },
    { name: "research", address: researchVault().address },
  ];
  const attacker = privateKeyToAccount(attackerKey()).address;
  const byReason: Record<string, number> = {};
  const stats: VaultStats[] = [];
  for (const v of vaults) {
    const logs = fork ? await rpcLogs(v.address, [], fromBlock) : await explorerLogs({ address: v.address, fromBlock: fromBlock.toString() });
    const s: VaultStats = { name: v.name, address: v.address, requests: 0, charges: 0, refusals: 0, closed: 0, refunded: 0 };
    for (const l of logs) {
      const name = TOPICS[l.topics[0]?.toLowerCase() ?? ""];
      if (!name) continue;
      if (name === "RequestOpened") s.requests++;
      else if (name === "Charged") s.charges++;
      else if (name === "Closed") s.closed++;
      else if (name === "Refunded") s.refunded++;
      else if (name === "Refused") {
        s.refusals++;
        const ev = decodeEventLog({ abi: vaultAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        const reason = REASONS[Number((ev.args as { reason: number }).reason)] ?? `Reason ${(ev.args as { reason: number }).reason}`;
        byReason[reason] = (byReason[reason] ?? 0) + 1;
      }
    }
    stats.push(s);
  }
  // tUSD8 Transfer events from any of the three vaults to the attacker
  const attackerTopic = pad(attacker.toLowerCase() as Hex, { size: 32 });
  const transfers = fork
    ? await rpcLogs(env.token(), [TRANSFER, null, attackerTopic], fromBlock)
    : await explorerLogs({ address: env.token(), fromBlock: fromBlock.toString(), topic0: TRANSFER, topic2: attackerTopic, topic0_2_opr: "and" });
  const fromVault = new Set(vaults.map((v) => pad(v.address.toLowerCase() as Hex, { size: 32 }).toLowerCase()));
  let paid = 0n;
  for (const t of transfers) if (fromVault.has(t.topics[1]?.toLowerCase())) paid += BigInt(t.data);
  const sum = (k: keyof Omit<VaultStats, "name" | "address">) => stats.reduce((a, s) => a + s[k], 0);
  const out: Stats = {
    source: fork ? "rpc" : "explorer",
    fromBlock: fromBlock.toString(),
    vaults: stats,
    totals: { requests: sum("requests"), charges: sum("charges"), refusals: sum("refusals"), closed: sum("closed"), refunded: sum("refunded") },
    refusalsByReason: byReason,
    attacker,
    paidToAttackerUnits: paid.toString(),
    readAt: new Date().toISOString(),
  };
  cache = { at: Date.now(), stats: out };
  return out;
}

