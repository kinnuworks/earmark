// Shapes shared by the API routes and the pages. Amounts are tUSD8 base units (6 decimals) as strings.

export type UiState =
  | "idle"
  | "quoting"
  | "paying"
  | "working"
  | "answered"
  | "refused"
  | "refunded"
  | "error"
  | "relayer-out-of-gas"
  | "busy";

export const UI_STATES: UiState[] = [
  "idle",
  "quoting",
  "paying",
  "working",
  "answered",
  "refused",
  "refunded",
  "error",
  "relayer-out-of-gas",
  "busy",
];

export type ErrorCode =
  | "relayer-out-of-gas"
  | "customer-no-funds"
  | "model-cap"
  | "rate-limited"
  | "busy"
  | "unauthorized"
  | "config"
  | "seller-failed"
  | "quote-expired"
  | "bad-input"
  | "chain-stalled"
  | "chain";

export interface NetworkInfo {
  label: string;
  chainId: number;
  explorer: string;
  isFork: boolean;
  vault: string;
  token: string;
}

export type SellerName = "model" | "data" | "research";

export interface SellerInfo {
  name: SellerName;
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
      seller: SellerName | "attacker";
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
  | UpstreamEvent
  | {
      type: "close";
      kind: "closed" | "refunded";
      txHash: string;
      revenue: string;
      upstream: string;
      margin: string; // for a refund: the amount returned to the customer
      price?: string; // the request's price, read back from the vault after it settled
      maxUpstream?: string; // the most it allowed upstream, read back from the vault
      chargedSum: string;
      balanced: boolean; // revenue == upstream + margin and chargedSum == upstream
    }
  | { type: "error"; code: ErrorCode; message: string; detail?: Record<string, string> }
  | { type: "done"; requestId?: string; ledgerUrl?: string; final: UiState };

/** A request the main app's payment opened on the research desk's own vault, and how it ended. */
export interface UpstreamEvent {
  type: "upstream";
  app: string;
  vault: string;
  requestId: string;
  customer: string; // the desk's seller address, paid by the main vault
  price: string; // = the main vault's charge to the desk
  maxUpstream: string;
  fundedByTx: string; // the main vault's Charged tx that paid the desk
  openTx?: string;
  charges: { label: string; seller: string; amount: string; outcome: PurchaseOutcome; reason?: string; txHash?: string }[];
  settle?: { kind: "closed" | "refunded"; txHash: string; revenue: string; upstream: string; margin: string };
  forward?: { txHash: string; to: string; amount: string }; // the desk returning a refund to the main app's customer
  status: "Closed" | "Refunded" | "Open" | "Not opened";
  answer?: string;
  error?: string;
  ledgerUrl?: string;
}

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
  // blocked or allowed as designed; leaked (a blocked attempt went through); failed (an allowed one
  // was refused); interfered (another party's own transactions on this request changed the result)
  verdict?: "blocked" | "allowed" | "leaked" | "failed" | "interfered";
  interferedBy?: string[]; // tx hashes of the other party's transactions on this request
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
  | {
      type: "close";
      label: string;
      requestId: string;
      txHash: string;
      revenue: string;
      upstream: string;
      margin: string;
      kind?: "closed" | "refunded"; // refunded: what was left went back to the customer
      refunded?: string;
      byThirdParty?: boolean;
    }
  | Extract<TimelineEvent, { type: "purchase" }>
  // the demo vault's owner moves the agent role: revoke (to a fresh key) or restore (back to the published key)
  | { type: "owner"; action: "revoke" | "restore"; txHash: string; from: string; to: string; label: string }
  | {
      type: "summary";
      attackerAddress: string;
      attackerTusd8Before: string;
      attackerTusd8After: string;
      paidToAttackerByVault?: string; // tUSD8 the vault itself sent the attacker during the run
      allBlocked: boolean; // every attempt not interfered with behaved as designed, and the vault paid the attacker nothing
      verdict?: "blocked" | "leaked" | "interfered";
      interferedBy?: string[];
      note: string;
    }
  | { type: "error"; code: ErrorCode; message: string }
  | { type: "done"; network: NetworkInfo };

export interface LedgerEntry {
  event: string;
  block: number;
  time?: number; // unix seconds of the block
  txHash: string;
  seller?: string;
  amount?: string;
  reason?: string;
  chargeNonce?: string;
  revenue?: string;
  upstream?: string;
  margin?: string;
}

/** Another request linked to this one on chain (the research desk's request, or the one that paid for it). */
export interface LinkedRequest {
  app: string;
  vault: string;
  requestId: string;
  chargeTx: string; // the main vault's Charged tx that paid the desk
  chargeAmount: string;
  block: number; // where to start reading its ledger
  status?: "None" | "Open" | "Closed" | "Refunded";
  price?: string;
  maxUpstream?: string;
  spent?: string;
  forward?: { txHash: string; amount: string }; // the desk returned this to the main app's customer
}

export interface Ledger {
  requestId: string;
  app: string;
  vault: string;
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
  openedAt?: number; // unix seconds of the RequestOpened block
  settledAt?: number; // unix seconds of the Closed or Refunded block
  parent?: LinkedRequest;
  children: LinkedRequest[];
  scannedFrom: number;
  scannedTo: number;
}

/** The newest request closed on the main vault in the last 1,000 blocks, read from its events. */
export interface RecentRequest {
  requestId: string;
  block: number;
  question?: string; // only when this server served it and it hashes to the on-chain prompt hash
  promptHash?: string;
  revenue: string;
  upstream: string;
  margin: string;
  maxUpstream?: string;
  openTx?: string;
  openBlock?: number;
  closeTx: string;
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
