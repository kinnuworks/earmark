import "server-only";
import { encodeEventTopics, isHex, parseEventLogs, type Abi, type Address, type Hex, type Log } from "viem";
import type { Ledger, LedgerEntry, LinkedRequest } from "../types";
import { REFUSAL_REASONS } from "../types";
import { APP_NAMES, STATUS, clients, getRequest, network, researchVault, vaultAbi, type Vault } from "./chain";
import { env } from "./env";
import { AppError } from "./errors";
import { tokenAuthAbi } from "./relayer";
import { returnNonce } from "./research";

const MAX_RANGE = 999n; // the public RPC caps eth_getLogs at 1,000 blocks

type Topics = (Hex | Hex[] | null)[];

/** Raw eth_getLogs over at most 1,000 blocks, parsed with `abi`. */
async function logs(address: Address, topics: Topics, from: bigint, to: bigint, abi: Abi = vaultAbi as Abi) {
  const { pub } = clients();
  const raw = (await pub.request({
    method: "eth_getLogs",
    params: [{ address, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics }],
  } as never)) as Log[];
  return parseEventLogs({
    abi,
    logs: raw.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber as unknown as string), logIndex: Number(l.logIndex) })) as Log[],
  });
}

async function range(from: bigint) {
  const latest = await clients().pub.getBlockNumber();
  if (from > latest) throw new AppError("bad-input", `Block ${from} is past the chain's latest block (${latest}). Open the ledger from its link, or drop ?b=.`, 400);
  return { from, to: from + MAX_RANGE < latest ? from + MAX_RANGE : latest };
}

async function blockTime(block: number): Promise<number> {
  return Number((await clients().pub.getBlock({ blockNumber: BigInt(block) })).timestamp);
}

/** Which of our vaults holds this request: the main app's, or the research desk's. */
async function findVault(requestId: Hex): Promise<{ v: Vault; req: Awaited<ReturnType<typeof getRequest>> }> {
  const main = clients().main;
  const req = await getRequest(requestId, main.address);
  if (req.status !== 0) return { v: main, req };
  const rv = researchVault();
  const r2 = await getRequest(requestId, rv.address);
  if (r2.status !== 0) return { v: rv, req: r2 };
  throw new AppError("bad-input", "No request with this id on this app's vaults", 404);
}

/** The research desk's return of a failed request's money to the main app's customer, if any. */
async function deskReturn(deskRequestId: Hex, from: bigint): Promise<{ txHash: string; amount: string } | undefined> {
  const desk = clients().main.researchSeller!;
  const r = await range(from);
  const topics = encodeEventTopics({ abi: tokenAuthAbi, eventName: "AuthorizationUsed", args: { authorizer: desk.address, nonce: returnNonce(deskRequestId) } }) as Topics;
  const used = await logs(env.token(), topics, r.from, r.to, tokenAuthAbi as Abi);
  if (!used.length) return undefined;
  const tx = used[0].transactionHash as Hex;
  const rc = await clients().pub.getTransactionReceipt({ hash: tx });
  const t = parseEventLogs({ abi: tokenAuthAbi, logs: rc.logs }).find((e) => e.eventName === "Transfer" && (e.args as { from: string }).from.toLowerCase() === desk.address.toLowerCase());
  return t ? { txHash: tx, amount: String((t.args as { value: bigint }).value) } : undefined;
}

/** One request's ledger, read from chain: its state, every vault event for it, and linked requests. */
export async function readLedger(requestId: string, fromBlock?: string | null): Promise<Ledger> {
  if (!isHex(requestId) || requestId.length !== 66) throw new AppError("bad-input", "Not a request id", 400);
  const id = requestId as Hex;
  const { v, req } = await findVault(id);
  const r = await range(fromBlock && /^\d+$/.test(fromBlock) ? BigInt(fromBlock) : env.vaultDeployBlock());
  const events = await logs(v.address, [null, id], r.from, r.to);

  const entries: LedgerEntry[] = events.map((e) => {
    const a = e.args as Record<string, unknown>;
    const base = { event: e.eventName, block: Number(e.blockNumber), txHash: e.transactionHash as string };
    switch (e.eventName) {
      case "RequestOpened":
        return { ...base, amount: String(a.price) };
      case "Charged":
        return { ...base, seller: String(a.seller), amount: String(a.amount), chargeNonce: String(a.chargeNonce) };
      case "Refused":
        return { ...base, seller: String(a.seller), amount: String(a.amount), chargeNonce: String(a.chargeNonce), reason: REFUSAL_REASONS[Number(a.reason)] };
      case "Closed":
        return { ...base, revenue: String(a.revenue), upstream: String(a.upstreamCost), margin: String(a.margin) };
      case "Refunded":
        return { ...base, amount: String(a.amount), upstream: String(a.upstreamCost) };
      default:
        return base;
    }
  });

  const blocks = [...new Set(entries.map((e) => e.block))];
  const times = new Map(await Promise.all(blocks.map(async (b) => [b, await blockTime(b)] as const)));
  for (const e of entries) e.time = times.get(e.block);
  const opened = entries.find((e) => e.event === "RequestOpened");
  const settled = entries.find((e) => e.event === "Closed" || e.event === "Refunded");
  const openedAt = opened?.time;
  const settledAt = settled?.time;

  const main = clients().main;
  const desk = main.researchSeller!;
  const rv = researchVault();
  const children: LinkedRequest[] = [];
  let parent: LinkedRequest | undefined;

  if (v.name === "main") {
    // each charge to the desk paid for one request on the desk's vault whose salt is this request's id
    for (const c of entries.filter((e) => e.event === "Charged" && e.seller?.toLowerCase() === desk.address.toLowerCase())) {
      const cr = await range(BigInt(c.block));
      const topics = encodeEventTopics({ abi: vaultAbi, eventName: "RequestOpened", args: { customer: desk.address } }) as Topics;
      const found = (await logs(rv.address, topics, cr.from, cr.to)).filter(
        (e) => e.eventName === "RequestOpened" && (e.args as { salt: Hex; price: bigint }).salt === id && String((e.args as { price: bigint }).price) === c.amount,
      );
      for (const o of found) {
        const childId = (o.args as { requestId: Hex }).requestId;
        const cq = await getRequest(childId, rv.address);
        children.push({
          app: APP_NAMES.research,
          vault: rv.address,
          requestId: childId,
          chargeTx: c.txHash,
          chargeAmount: c.amount!,
          block: c.block,
          status: STATUS[cq.status] ?? "None",
          price: cq.price.toString(),
          maxUpstream: cq.maxUpstream.toString(),
          spent: cq.spent.toString(),
          forward: await deskReturn(childId, BigInt(c.block)),
        });
      }
    }
  } else if (v.name === "research" && opened) {
    // the desk's request names the main request that paid for it (salt), and the desk is its customer
    const salt = (events.find((e) => e.eventName === "RequestOpened")!.args as { salt: Hex }).salt;
    const topics = encodeEventTopics({ abi: vaultAbi, eventName: "Charged", args: { requestId: salt, seller: desk.address } }) as Topics;
    const charges = req.customer.toLowerCase() === desk.address.toLowerCase() ? await logs(main.address, topics, r.from, BigInt(opened.block) < r.to ? BigInt(opened.block) : r.to) : [];
    const paid = charges.find((e) => String((e.args as { amount: bigint }).amount) === opened.amount);
    if (paid) {
      parent = {
        app: APP_NAMES.main,
        vault: main.address,
        requestId: salt,
        chargeTx: paid.transactionHash as string,
        chargeAmount: opened.amount!,
        block: Number(paid.blockNumber),
        forward: await deskReturn(id, BigInt(opened.block)),
      };
    }
  }

  return {
    requestId,
    app: APP_NAMES[v.name],
    vault: v.address,
    network: network(v.address),
    onchain: {
      customer: req.customer,
      price: req.price.toString(),
      maxUpstream: req.maxUpstream.toString(),
      spent: req.spent.toString(),
      expiry: Number(req.expiry),
      status: STATUS[req.status] ?? "None",
    },
    entries,
    openedAt,
    settledAt,
    parent,
    children,
    scannedFrom: Number(r.from),
    scannedTo: Number(r.to),
  };
}
