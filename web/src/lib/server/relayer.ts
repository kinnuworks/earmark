import "server-only";
import { formatEther, parseAbi, parseEventLogs, type Abi, type Address, type Hex, type TransactionReceipt } from "viem";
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

async function send(to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const { relayer, pub } = clients();
  const call = { functionName };
  const from = relayer.account.address;
  const { hash, nonce } = await serialized(async () => {
    const nonce = await pub.getTransactionCount({ address: from, blockTag: "pending" });
    try {
      const hash = await relayer.writeContract({
        address: to,
        abi,
        functionName,
        // the VaultWrite union keeps call sites readable; viem checks the args at runtime
        args: args as never,
        nonce,
      } as never);
      return { hash, nonce };
    } catch (e) {
      const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
      if (/insufficient funds/i.test(msg)) {
        throw new AppError("relayer-out-of-gas", `Relayer could not pay gas: ${msg.split("\n")[0]}`, 503);
      }
      throw new AppError("chain", `${call.functionName} failed: ${msg.split("\n")[0]}`);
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
