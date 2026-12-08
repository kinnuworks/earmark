// Shapes shared by the API routes and the pages. Amounts are tUSD8 base units (6 decimals) as strings.

export type UiState =
  | "idle"
  | "quoting"
  | "paying"
  | "working"
  | "answered"
  | "refused"
  | "error"
  | "relayer-out-of-gas";

export const UI_STATES: UiState[] = [
  "idle",
  "quoting",
  "paying",
  "working",
  "answered",
  "refused",
  "error",
  "relayer-out-of-gas",
];

export type ErrorCode =
  | "relayer-out-of-gas"
  | "customer-no-funds"
  | "model-cap"
  | "rate-limited"
  | "unauthorized"
  | "config"
  | "seller-failed"
  | "quote-expired"
  | "bad-input"
  | "chain";

export interface NetworkInfo {
  label: string;
  chainId: number;
  explorer: string;
  isFork: boolean;
  vault: string;
  token: string;
}

export interface SellerInfo {
  name: "model" | "data";
  label: string;
  address: string;
  listPrice: string;
}

export interface Quote {
  quoteId: string;
  question: string;
  customer: string;
  promptHash: string;
  sellers: SellerInfo[]; // sorted by address, as the vault requires
  price: string;
  maxUpstream: string;
  expiry: number; // unix seconds
  salt: string;
  requestId: string;
  network: NetworkInfo;
}

export type PurchaseOutcome = "charged" | "refused" | "skipped" | "failed";

export type TimelineEvent =
  | { type: "status"; state: UiState; message: string }
  | { type: "quote"; quote: Quote }
  | {
      type: "payment";
      requestId: string;
      customer: string;
      amount: string;
      maxUpstream: string;
      expiry: number;
      txHash: string;
      block: number;
    }
  | {
      type: "purchase";
      index: number;
      seller: "model" | "data" | "attacker";
      sellerAddress: string;
      label: string;
      detail?: string;
      amount: string;
      outcome: PurchaseOutcome;
      reason?: string;
      txHash?: string;
      responseHash?: string;
      chargeNonce?: number;
      remainingBudget?: string;
    }
  | { type: "answer"; text: string }
  | {
      type: "close";
      kind: "closed" | "refunded";
      txHash: string;
      revenue: string;
      upstream: string;
      margin: string; // for a refund: the amount returned to the customer
      chargedSum: string;
      balanced: boolean; // revenue == upstream + margin and chargedSum == upstream
    }
  | { type: "error"; code: ErrorCode; message: string; detail?: Record<string, string> }
  | { type: "done"; requestId?: string; ledgerUrl?: string; final: UiState };

export interface AttackAttempt {
  id: string;
  title: string;
  how: string;
  signedBy: string;
  to?: string;
  amount?: string;
  outcome: "refused" | "reverted" | "no-tx" | "charged";
  reason: string;
  txHash?: string;
  expected: "blocked" | "allowed";
  matched: boolean;
}

export type AttackEvent =
  | { type: "status"; message: string }
  | {
      type: "key";
      // the demo vault's agent; the main vault's agent key is never sent
      agentAddress: string;
      agentPrivateKey: string;
      agentTusd8: string;
      agentNativeWei: string;
      vault: string;
      mainVault: string;
      mainAgentAddress: string;
    }
  | { type: "request"; label: string; requestId: string; txHash: string; price: string; maxUpstream: string; expiry: number; block: number }
  | { type: "attempt"; attempt: AttackAttempt }
  | { type: "question"; text: string }
  | { type: "tool-call"; name: string; input: unknown; forced: boolean }
  | { type: "answer"; text: string }
  | { type: "close"; label: string; requestId: string; txHash: string; revenue: string; upstream: string; margin: string }
  | Extract<TimelineEvent, { type: "purchase" }>
  | { type: "summary"; attackerAddress: string; attackerTusd8Before: string; attackerTusd8After: string; allBlocked: boolean; note: string }
  | { type: "error"; code: ErrorCode; message: string }
  | { type: "done"; network: NetworkInfo };

export interface LedgerEntry {
  event: string;
  block: number;
  txHash: string;
  seller?: string;
  amount?: string;
  reason?: string;
  chargeNonce?: string;
  revenue?: string;
  upstream?: string;
  margin?: string;
}

export interface Ledger {
  requestId: string;
  network: NetworkInfo;
  onchain: {
    customer: string;
    price: string;
    maxUpstream: string;
    spent: string;
    expiry: number;
    status: "None" | "Open" | "Closed" | "Refunded";
  };
  entries: LedgerEntry[];
  scannedFrom: number;
  scannedTo: number;
}

export const REFUSAL_REASONS = [
  "NotOpen",
  "Expired",
  "Paused",
  "SellerNotInSet",
  "SellerInactive",
  "OverListPrice",
  "OverBudget",
  "NonceUsed",
] as const;

export function formatTusd8(units: string | bigint): string {
  const v = BigInt(units);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac} tUSD8`;
}
