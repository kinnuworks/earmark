import "server-only";
import { formatEther, parseEventLogs, type Address, type Hex, type TransactionReceipt } from "viem";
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

/** Relayer submits a vault call and waits for it. Throws if it reverts. */
export async function relay(call: VaultWrite, vault: Address = env.vault()): Promise<{ hash: Hex; receipt: TransactionReceipt }> {
  const { relayer, pub } = clients();
  let hash: Hex;
  try {
    hash = await relayer.writeContract({
      address: vault,
      abi: vaultAbi,
      functionName: call.functionName,
      // the union above keeps call sites readable; viem checks the args at runtime
      args: call.args as never,
    } as never);
  } catch (e) {
    const msg = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
    if (/insufficient funds/i.test(msg)) {
      throw new AppError("relayer-out-of-gas", `Relayer could not pay gas: ${msg.split("\n")[0]}`, 503);
    }
    throw new AppError("chain", `${call.functionName} failed: ${msg.split("\n")[0]}`);
  }
  const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 90_000 });
  if (receipt.status !== "success") throw new AppError("chain", `${call.functionName} reverted (tx ${hash})`);
  return { hash, receipt };
}

export function vaultEvents(receipt: TransactionReceipt) {
  return parseEventLogs({ abi: vaultAbi, logs: receipt.logs });
}
