import "server-only";
import { encodeFunctionData, formatEther, keccak256, parseAbi, parseEventLogs, type Abi, type Address, type Hex, type TransactionReceipt } from "viem";
import { DEV_ONLY_takeRpcFlake } from "./devFailureInjection";
import { clients, vaultAbi } from "./chain";
import { env } from "./env";
import { AppError } from "./errors";

// Rough gas for one ask: open + up to 4 charges + close.
const GAS_PER_ASK = 1_200_000n;

/** Throws relayer-out-of-gas when the relayer can't pay for a full request. */
export async function assertRelayerGas(gas = GAS_PER_ASK) {
  const { pub, accounts } = clients();
  const [balance, gasPrice] = await Promise.all([
    pub.getBalance({ address: accounts.relayer.address }),
    pub.getGasPrice(),
  ]);
  const need = gas * gasPrice;
  if (balance < need) {
    throw new AppError(
      "relayer-out-of-gas",
      `The relayer ${accounts.relayer.address} has ${formatEther(balance)} native gas; one request needs about ${formatEther(need)}.`,
      503,
      { relayer: accounts.relayer.address, balanceWei: balance.toString(), needWei: need.toString() },
    );
  }
}

export type VaultWrite =
  | { functionName: "payAndOpen"; args: readonly unknown[] }
  | { functionName: "tryCharge"; args: readonly unknown[] }
  | { functionName: "charge"; args: readonly unknown[] }
  | { functionName: "close"; args: readonly unknown[] }
  | { functionName: "refund"; args: readonly unknown[] };

// Longest wait for one relayed transaction to be mined (Aevum makes a block about every second).
const RECEIPT_TIMEOUT_MS = 45_000;

// Sends go one at a time, each with the node's own pending nonce. No nonce is cached in the
// process, so a restarted or replaced node can't leave us sending into a nonce gap that never mines.
const lock = globalThis as unknown as { __earmarkRelayTail?: Promise<unknown> };
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = (lock.__earmarkRelayTail ?? Promise.resolve()).then(fn, fn);
  lock.__earmarkRelayTail = run.catch(() => undefined);
  return run;
}

/** Relayer submits a vault call and waits for it. Throws if it reverts or isn't mined in time. */
export async function relay(call: VaultWrite, vault: Address = env.vault()): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  return send(vault, vaultAbi, call.functionName, call.args);
}

export const tokenAuthAbi = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)",
]);

/** Relayer submits a tUSD8 transferWithAuthorization signed by the payer (who holds no gas). */
export async function relayTokenTransfer(args: readonly [Address, Address, bigint, bigint, bigint, Hex, Hex]) {
  return send(env.token(), tokenAuthAbi, "transferWithAuthorization", args);
}

// Errors the public RPC returns now and then under load that say nothing about the transaction itself.
const TRANSIENT = /missing or invalid parameters|timed? ?out|took too long|fetch failed|socket|ECONNRESET|ETIMEDOUT|\b(429|502|503|504)\b|internal.?error|header not found/i;
// The node already has this exact signed transaction.
const ALREADY_SENT = /already known|existing tx with same hash|known transaction/i;
const SEND_ATTEMPTS = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msgOf = (e: unknown) => ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e)).split("\n")[0];

async function send(to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const { relayer, pub } = clients();
  const call = { functionName };
  const from = relayer.account.address;
  const fail = (e: unknown): never => {
    const msg = msgOf(e);
    if (/insufficient funds/i.test(msg)) throw new AppError("relayer-out-of-gas", `Relayer could not pay gas: ${msg}`, 503);
    throw new AppError("chain", `${functionName} failed: ${msg}`);
  };
  const { hash, nonce } = await serialized(async () => {
    const nonce = await pub.getTransactionCount({ address: from, blockTag: "pending" });
    const data = encodeFunctionData({ abi, functionName, args: args as never } as never);
    // Prepare (gas estimate) and sign once. Every resend below is the same signed bytes, so if a send
    // that "failed" had in fact gone out, the resend is a duplicate the node drops: nothing runs twice.
    let prepared;
    for (let i = 1; ; i++) {
      try {
        prepared = await relayer.prepareTransactionRequest({ account: relayer.account, chain: relayer.chain, to, data, nonce } as never);
        break;
      } catch (e) {
        if (i < SEND_ATTEMPTS && TRANSIENT.test(msgOf(e)) && !/revert/i.test(msgOf(e))) { await sleep(800 * i); continue; }
        fail(e);
      }
    }
    const serializedTransaction = await relayer.signTransaction(prepared as never);
    const hash = keccak256(serializedTransaction);
    for (let i = 1; ; i++) {
      const flake = DEV_ONLY_takeRpcFlake();
      try {
        if (flake === "before-broadcast") throw new Error("Missing or invalid parameters (dev flake, before broadcast)");
        await pub.sendRawTransaction({ serializedTransaction });
        if (flake === "after-broadcast") throw new Error("Missing or invalid parameters (dev flake, after broadcast)");
        return { hash, nonce };
      } catch (e) {
        const msg = msgOf(e);
        if (ALREADY_SENT.test(msg)) return { hash, nonce };
        if (/nonce too low/i.test(msg)) {
          // ours went out on an earlier attempt, or another server instance used this nonce
          if (await pub.getTransaction({ hash }).then(() => true, () => false)) return { hash, nonce };
          throw new AppError("chain", `${functionName} failed: relayer nonce ${nonce} was taken by another transaction; try again`, 503);
        }
        // after an earlier attempt, nodes word "I have this one already" in different ways: ask for the hash itself
        if (i > 1 && (await pub.getTransaction({ hash }).then(() => true, () => false))) return { hash, nonce };
        if (i < SEND_ATTEMPTS && TRANSIENT.test(msg)) {
          console.warn(`[relayer] ${functionName} send attempt ${i} failed (${msg}); resending the same signed tx ${hash}`);
          await sleep(800 * i);
          continue;
        }
        fail(e);
      }
    }
  });
  let receipt: TransactionReceipt;
  try {
    receipt = await pub.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
  } catch {
    const [mined, pending] = await Promise.all([
      pub.getTransactionCount({ address: from, blockTag: "latest" }).catch(() => "unknown"),
      pub.getTransactionCount({ address: from, blockTag: "pending" }).catch(() => "unknown"),
    ]);
    throw new AppError(
      "chain",
      `${call.functionName} tx ${hash} (relayer nonce ${nonce}) was not mined within ${RECEIPT_TIMEOUT_MS / 1000}s; the node reports relayer nonce ${mined} mined and ${pending} pending. If the node restarted, this transaction is gone.`,
      504,
    );
  }
  if (receipt.status !== "success") throw new AppError("chain", `${call.functionName} reverted (tx ${hash})`);
  return { hash, receipt };
}

export function vaultEvents(receipt: TransactionReceipt) {
  return parseEventLogs({ abi: vaultAbi, logs: receipt.logs });
}
