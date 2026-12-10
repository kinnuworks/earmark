import type { NetworkInfo } from "@/lib/types";
import { formatTusd8 } from "@/lib/types";

export function short(h: string, n = 6) {
  return h.length > 2 * n + 2 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h;
}

export function TxLink({ hash, network }: { hash?: string; network?: NetworkInfo }) {
  if (!hash) return null;
  const href = network ? `${network.explorer}/tx/${hash}` : undefined;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="mono text-xs text-blue-700 underline" data-tx={hash} title={hash}>
      tx {short(hash)}
    </a>
  );
}

export function AddrLink({ addr, network }: { addr: string; network?: NetworkInfo }) {
  const href = network ? `${network.explorer}/address/${addr}` : undefined;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="mono text-xs text-blue-700 underline" title={addr}>
      {short(addr, 4)}
    </a>
  );
}

export function Money({ units }: { units: string | bigint }) {
  return <span className="mono">{formatTusd8(units)}</span>;
}

export function NetworkNote({ network }: { network?: NetworkInfo }) {
  if (!network) return null;
  return (
    <p className="text-xs text-zinc-500">
      Network: {network.label} (chain {network.chainId}). Vault <AddrLink addr={network.vault} network={network} />.
      {network.isFork && " This is a local fork: its transactions are not on the public explorer, so the links below won't resolve there."}
    </p>
  );
}

/** What tUSD8 and Aevum are. The chain id comes from this deployment's config. */
export function TokenNote({ chainId, isFork }: { chainId: number; isFork: boolean }) {
  return (
    <p className="text-xs text-zinc-500" data-testid="token-note">
      tUSD8 is a test stablecoin on QDay&apos;s Aevum testnet (chain {chainId}).{" "}
      {isFork
        ? "Every payment here is a real transaction on a local fork of that testnet."
        : "Every payment here is a real testnet transaction."}
    </p>
  );
}

export function Box({
  children,
  tone = "plain",
  testId,
  attrs,
}: {
  children: React.ReactNode;
  tone?: "plain" | "good" | "bad" | "warn" | "muted";
  testId?: string;
  attrs?: Record<`data-${string}`, string | undefined>;
}) {
  const tones = {
    plain: " border-zinc-200",
    good: " em-box--good border-green-300 bg-green-50",
    bad: " em-box--bad border-red-300 bg-red-50",
    warn: " em-box--warn border-amber-300 bg-amber-50",
    muted: " em-box--muted border-zinc-300 bg-zinc-100",
  };
  return (
    <div className={`em-box rounded border p-3${tones[tone]}`} data-testid={testId} data-tone={tone} {...attrs}>
      {children}
    </div>
  );
}
