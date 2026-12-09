import "server-only";
import { keccak256, parseAbiItem, toBytes, type Hex } from "viem";
import type { RecentRequest } from "../types";
import { clients } from "./chain";

// The most recent closed request on the main vault, for the home page's first screen.
// The chain caps eth_getLogs at 1,000 blocks, so one query covers the whole window.
const WINDOW = 1000n;
const KEEP = 200;

const closedEvent = parseAbiItem("event Closed(bytes32 indexed requestId, uint256 revenue, uint256 upstreamCost, uint256 margin)");
const openedEvent = parseAbiItem(
  "event RequestOpened(bytes32 indexed requestId, address indexed customer, bytes32 promptHash, address[] sellers, bytes32 sellerSetHash, uint256 price, uint256 maxUpstream, uint256 expiry, bytes32 salt)",
);

// requestId -> question, only for questions this server instance served. Lost on restart.
const g = globalThis as unknown as { __earmarkQuestions?: Map<string, string> };
const questions: Map<string, string> = (g.__earmarkQuestions ??= new Map());

export function rememberQuestion(requestId: string, question: string) {
  questions.set(requestId.toLowerCase(), question);
  while (questions.size > KEEP) questions.delete(questions.keys().next().value!);
}

/** One eth_getLogs over the last 1,000 blocks on the main vault; null when no request closed in that window. */
export async function latestClosed(): Promise<RecentRequest | null> {
  const { pub, main } = clients();
  const latest = await pub.getBlockNumber({ cacheTime: 0 });
  const fromBlock = latest >= WINDOW - 1n ? latest - (WINDOW - 1n) : 0n;
  const logs = await pub.getLogs({ address: main.address, events: [closedEvent, openedEvent], fromBlock, toBlock: latest });
  const order = (a: (typeof logs)[number], b: (typeof logs)[number]) =>
    a.blockNumber === b.blockNumber ? (a.logIndex ?? 0) - (b.logIndex ?? 0) : a.blockNumber! < b.blockNumber! ? -1 : 1;
  const closed = logs.filter((l) => l.eventName === "Closed").sort(order).pop();
  if (!closed || closed.eventName !== "Closed") return null;
  const id = closed.args.requestId! as Hex;
  const opened = logs.find((l) => l.eventName === "RequestOpened" && l.args.requestId === id);
  const open = opened?.eventName === "RequestOpened" ? opened : undefined;
  const promptHash = open?.args.promptHash as Hex | undefined;
  const text = questions.get(id.toLowerCase());
  // show the text only when it hashes to the prompt hash the chain recorded
  const question = text && promptHash && keccak256(toBytes(text)) === promptHash ? text : undefined;
  return {
    requestId: id,
    block: Number(closed.blockNumber),
    question,
    promptHash,
    revenue: closed.args.revenue!.toString(),
    upstream: closed.args.upstreamCost!.toString(),
    margin: closed.args.margin!.toString(),
    maxUpstream: open?.args.maxUpstream?.toString(),
    openTx: open?.transactionHash ?? undefined,
    openBlock: open ? Number(open.blockNumber) : undefined,
    closeTx: closed.transactionHash!,
  };
}
