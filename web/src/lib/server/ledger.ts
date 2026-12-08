import "server-only";
import { isHex, parseEventLogs, type Hex, type Log } from "viem";
import type { Ledger, LedgerEntry } from "../types";
import { REFUSAL_REASONS } from "../types";
import { STATUS, clients, getRequest, network, vaultAbi } from "./chain";
import { env } from "./env";
import { AppError } from "./errors";

const MAX_RANGE = 999n; // the public RPC caps eth_getLogs at 1,000 blocks

/** One request's ledger, read from chain: its state plus every vault event for it. */
export async function readLedger(requestId: string, fromBlock?: string | null): Promise<Ledger> {
  if (!isHex(requestId) || requestId.length !== 66) throw new AppError("bad-input", "Not a request id", 400);
  const { pub } = clients();
  const req = await getRequest(requestId as Hex);
  if (req.status === 0) throw new AppError("bad-input", "No request with this id on this vault", 404);

  const latest = await pub.getBlockNumber();
  const start = fromBlock && /^\d+$/.test(fromBlock) ? BigInt(fromBlock) : env.vaultDeployBlock();
  const end = start + MAX_RANGE < latest ? start + MAX_RANGE : latest;
  const raw = (await pub.request({
    method: "eth_getLogs",
    params: [{ address: env.vault(), fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}`, topics: [null, requestId as Hex] }],
  })) as Log[];
  const events = parseEventLogs({ abi: vaultAbi, logs: raw.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber as unknown as string), logIndex: Number(l.logIndex) })) as Log[] });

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

  return {
    requestId,
    network: network(),
    onchain: {
      customer: req.customer,
      price: req.price.toString(),
      maxUpstream: req.maxUpstream.toString(),
      spent: req.spent.toString(),
      expiry: Number(req.expiry),
      status: STATUS[req.status] ?? "None",
    },
    entries,
    scannedFrom: Number(start),
    scannedTo: Number(end),
  };
}
