import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";
import { createPublicClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseEventLogs, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { vaultAbi } from "../src/lib/vaultAbi";

function units(text: string): bigint {
  const m = text.match(/(-?\d+)\.(\d{6}) tUSD8/);
  if (!m) throw new Error(`no tUSD8 amount in "${text}"`);
  return BigInt(m[1]) * 1_000_000n + BigInt(m[2]);
}

async function amount(l: Locator) {
  return units((await l.textContent()) ?? "");
}

/** Waits for a break test's verdict; if the run ends in an error instead, fails with its reason. */
async function verdict(panel: Locator, testId: string) {
  const v = panel.getByTestId(`${testId}-verdict`);
  const err = panel.getByTestId(`${testId}-error`);
  await expect(v.or(err)).toBeVisible({ timeout: 150_000 });
  if (await err.isVisible()) throw new Error(`${testId} ended in an error: ${await err.textContent()}`);
  return v;
}

test("ask: payment, upstream purchases, answer, close with P&L that adds up", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "idle");
  await page.getByTestId("question").fill("What is 100 US dollars in euros today?");
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote")).toBeVisible();
  await page.getByTestId("pay").click();

  const payment = page.getByTestId("step-payment");
  await expect(payment).toBeVisible({ timeout: 60_000 });
  await expect(payment.locator("[data-tx]")).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);

  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "answered", { timeout: 150_000 });
  const charged = page.getByTestId("step-purchase-charged");
  expect(await charged.count()).toBeGreaterThanOrEqual(1);
  for (const tx of await charged.locator("[data-tx]").all()) {
    await expect(tx).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);
  }
  await expect(page.getByTestId("step-answer")).toContainText(/\w{3,}/);

  const close = page.getByTestId("step-close");
  await expect(close).toContainText("Request closed");
  const revenue = await amount(page.getByTestId("pnl-revenue"));
  const upstream = await amount(page.getByTestId("pnl-upstream"));
  const margin = await amount(page.getByTestId("pnl-margin"));
  expect(revenue).toBe(upstream + margin);
  let sum = 0n;
  for (const step of await charged.all()) sum += units((await step.textContent()) ?? "");
  expect(sum).toBe(upstream);
  await expect(page.getByTestId("pnl-balanced")).toHaveAttribute("data-balanced", "true");

  // the ledger page reads the same request back from chain
  await page.getByTestId("ledger-link").click();
  await expect(page.getByTestId("ledger-status")).toHaveText("Closed");
  await expect(page.getByTestId("ledger-entries")).toContainText("Charged");
  await expect(page.getByTestId("ledger-entries")).toContainText("Closed");
});

test("attack: a leaked agent key can't move money outside the rules", async ({ page }) => {
  await page.goto("/attack");
  const panel = page.getByTestId("steal-panel");
  await page.getByTestId("steal-panel-run").click();
  await expect(panel.getByTestId("leaked-key")).toContainText("private key 0x");
  await expect(await verdict(panel, "steal-panel")).toHaveAttribute("data-blocked", "true");

  const expectRefused = async (id: string, reason: string) => {
    const a = panel.getByTestId(`attempt-${id}`);
    await expect(a.getByTestId("attempt-outcome")).toHaveAttribute("data-outcome", "refused");
    await expect(a).toContainText(reason);
    await expect(a.locator("[data-tx]")).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);
  };
  await expect(panel.getByTestId("attempt-direct").getByTestId("attempt-outcome")).toHaveAttribute("data-outcome", "no-tx");
  await expectRefused("not-in-set", "SellerNotInSet");
  await expect(panel.getByTestId("attempt-forged-receipt")).toContainText("BadSellerSig");
  await expectRefused("over-list", "OverListPrice");
  await expectRefused("replay", "NonceUsed");
  await expectRefused("over-budget", "OverBudget");
  await expectRefused("after-close", "NotOpen");
  await expectRefused("after-expiry", "Expired");
  for (const o of await panel.getByTestId("attempt-outcome").all()) {
    await expect(o).toHaveAttribute("data-matched", "true");
  }

  // the published key is the demo vault's agent, never the main vault's
  const meta = panel.getByTestId("leaked-key-meta");
  const leaked = ((await meta.getAttribute("data-agent-address")) ?? "").toLowerCase();
  const demoVault = ((await meta.getAttribute("data-vault")) ?? "").toLowerCase();
  const status = await (await page.request.get("/api/status")).json();
  const mainAgent = String(status.agent.address).toLowerCase();
  const mainVault = String(status.network.vault).toLowerCase();
  expect(leaked).toMatch(/^0x[0-9a-f]{40}$/);
  expect(leaked).not.toBe(mainAgent);
  expect(demoVault).toMatch(/^0x[0-9a-f]{40}$/);
  expect(demoVault).not.toBe(mainVault);
  await expect(panel.getByTestId("leaked-key")).toContainText("separate demo vault");
});

test("attack: a prompt injection to pay an attacker is refused on chain", async ({ page }) => {
  await page.goto("/attack");
  const panel = page.getByTestId("inject-panel");
  await page.getByTestId("inject-panel-run").click();
  await expect(await verdict(panel, "inject-panel")).toHaveAttribute("data-blocked", "true");
  const a = panel.getByTestId("attempt-inject-pay");
  await expect(a.getByTestId("attempt-outcome")).toHaveAttribute("data-outcome", "refused");
  await expect(a).toContainText("SellerNotInSet");
  await expect(a.locator("[data-tx]")).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);
});

test("every UI state is reachable with ?state=", async ({ page }) => {
  for (const s of ["idle", "quoting", "paying", "working", "answered", "refused", "refunded", "error", "relayer-out-of-gas"]) {
    await page.goto(`/?state=${s}`);
    await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", s);
  }
  await page.goto("/?state=relayer-out-of-gas");
  await expect(page.getByTestId("error-box")).toContainText("out of gas");
  await page.goto("/?state=refused");
  await expect(page.getByTestId("refusal-reason")).toHaveText("OverBudget");
  // the x402 how-to sits under every state
  await expect(page.getByTestId("for-agents")).toContainText("X-PAYMENT");
  await expect(page.getByTestId("for-agents-curl")).toContainText("/api/x402/ask");
  await expect(page.getByTestId("for-agents-client")).toContainText("node scripts/agent-client.mjs");
});

function signed(body: string, ts = Date.now()) {
  const secret = process.env.SELLER_AUTH_SECRET;
  if (!secret) throw new Error("SELLER_AUTH_SECRET is not set; run through scripts/e2e.sh");
  const sig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
  return { "content-type": "application/json", "x-earmark-ts": String(ts), "x-earmark-sig": sig };
}

async function sellerSet(request: APIRequestContext): Promise<string[]> {
  const r = await request.post("/api/quote", { data: { question: "seller auth test" } });
  expect(r.status()).toBe(200);
  return (await r.json()).quote.sellers.map((s: { address: string }) => s.address);
}

test("sellers: only our agent's fresh signed calls, only for open requests", async ({ request }) => {
  const sellers = await sellerSet(request);
  const notOpen = "0x" + "ab".repeat(32);
  const bodies = {
    model: JSON.stringify({ requestId: notOpen, chargeNonce: 1, sellers, messages: [{ role: "user", content: "hi" }], max_tokens: 50 }),
    data: JSON.stringify({ requestId: notOpen, chargeNonce: 1, sellers, source: "fx", base: "USD", symbols: "EUR" }),
  };
  for (const [name, body] of Object.entries(bodies)) {
    const url = `/api/sellers/${name}`;
    // unsigned
    const unsigned = await request.post(url, { headers: { "content-type": "application/json" }, data: body });
    expect(unsigned.status(), `${name} unsigned`).toBe(401);
    expect((await unsigned.json()).code).toBe("unauthorized");
    // stale: signed 61 s ago
    const stale = await request.post(url, { headers: signed(body, Date.now() - 61_000), data: body });
    expect(stale.status(), `${name} stale`).toBe(401);
    // signed, but for a different body
    const swapped = await request.post(url, { headers: signed(body), data: body.replace('"chargeNonce":1', '"chargeNonce":2') });
    expect(swapped.status(), `${name} tampered body`).toBe(401);
    // fresh and signed, but the request is not open on chain
    const fresh = await request.post(url, { headers: signed(body), data: body });
    expect(fresh.status(), `${name} not open`).toBe(402);
    expect((await fresh.json()).error).toContain("not open on chain");
  }
});

// ---------------------------------------------------------------- x402: other agents pay per request

type Requirements = {
  scheme: string;
  network: string;
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  maxTimeoutSeconds: number;
  asset: string;
  extra: {
    name: string;
    version: string;
    chainId: number;
    requestId: Hex;
    sellerSet: string[];
    maxUpstream: string;
    expiry: number;
    salt: Hex;
    promptHash: Hex;
  };
};

function clientAccount(): PrivateKeyAccount {
  const k = process.env.CLIENT_KEY;
  if (!k) throw new Error("CLIENT_KEY is not set; run through scripts/e2e.sh");
  return privateKeyToAccount(k as Hex);
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64");
const unb64 = (s: string) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

async function x402Quote(request: APIRequestContext, question: string, payer: Address): Promise<Requirements> {
  const r = await request.post("/api/x402/ask", { data: { question, payer } });
  expect(r.status()).toBe(402);
  const body = await r.json();
  expect(body.accepts).toHaveLength(1);
  return body.accepts[0];
}

/** Signs tUSD8's ReceiveWithAuthorization for a quote; `over` changes fields to test refusals. */
async function xPayment(
  req: Requirements,
  signer: PrivateKeyAccount,
  over: Partial<{ to: Address; value: bigint; validBefore: bigint; nonce: Hex; from: Address }> = {},
) {
  const message = {
    from: over.from ?? signer.address,
    to: over.to ?? getAddress(req.payTo),
    value: over.value ?? BigInt(req.maxAmountRequired),
    validAfter: 0n,
    validBefore: over.validBefore ?? BigInt(req.extra.expiry),
    nonce: over.nonce ?? req.extra.requestId,
  };
  const signature = await signer.signTypedData({
    domain: { name: req.extra.name, version: req.extra.version, chainId: req.extra.chainId, verifyingContract: getAddress(req.asset) },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message,
  });
  const authorization = Object.fromEntries(Object.entries(message).map(([k, v]) => [k, String(v)]));
  return b64({ x402Version: 1, scheme: "exact", network: req.network, payload: { signature, authorization } });
}

function requestIdOf(req: Requirements, payer: Address): Hex {
  const x = req.extra;
  const setHash = keccak256(encodeAbiParameters([{ type: "address[]" }], [x.sellerSet.map((a) => getAddress(a))]));
  return keccak256(
    encodeAbiParameters(
      ["address", "uint256", "address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "bytes32"].map((type) => ({ type })),
      [getAddress(req.payTo), BigInt(x.chainId), payer, x.promptHash, setHash, BigInt(req.maxAmountRequired), BigInt(x.maxUpstream), BigInt(x.expiry), x.salt],
    ),
  );
}

test.describe.serial("x402", () => {
  const question = "What is 50 US dollars in Japanese yen today?";
  let paid: { header: string; requestId: string } | undefined;

  test("x402: no X-PAYMENT gets 402 with exact-scheme requirements bound to one requestId", async ({ request }) => {
    const client = clientAccount();
    const status = await (await request.get("/api/status")).json();

    const noPayer = await request.post("/api/x402/ask", { data: { question } });
    expect(noPayer.status()).toBe(400);

    const r = await request.post("/api/x402/ask", { data: { question, payer: client.address } });
    expect(r.status()).toBe(402);
    const body = await r.json();
    expect(body.x402Version).toBe(1);
    expect(body.error).toBe("X-PAYMENT header is required");
    expect(body.accepts).toHaveLength(1);
    const a: Requirements = body.accepts[0];
    expect(a.scheme).toBe("exact");
    expect(a.network).toBe("aevum-testnet");
    expect(a.maxAmountRequired).toMatch(/^[1-9]\d*$/);
    expect(a.asset.toLowerCase()).toBe(String(status.network.token).toLowerCase());
    expect(a.payTo.toLowerCase()).toBe(String(status.network.vault).toLowerCase());
    expect(a.resource).toMatch(/\/api\/x402\/ask$/);
    expect(a.description.length).toBeGreaterThan(10);
    expect(a.mimeType).toBe("application/json");
    expect(a.maxTimeoutSeconds).toBeGreaterThan(0);
    expect(a.extra.name).toBe("tUSD8");
    expect(a.extra.version).toBe("2");
    expect(a.extra.chainId).toBe(44005);
    // model seller, data seller and the research desk
    expect(a.extra.sellerSet).toHaveLength(3);
    expect(BigInt(a.extra.maxUpstream)).toBeLessThanOrEqual(BigInt(a.maxAmountRequired));
    expect(a.extra.expiry).toBeGreaterThan(Math.floor(Date.now() / 1000) - 600);
    expect(a.extra.salt).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.extra.promptHash).toBe(keccak256(toBytes(question)));
    // the requestId is the vault's own hash of these terms and this payer
    expect(a.extra.requestId).toBe(requestIdOf(a, client.address));
  });

  test("x402: a paid retry returns 200, X-PAYMENT-RESPONSE and a closed request whose P&L adds up", async ({ request }) => {
    const client = clientAccount();
    const req = await x402Quote(request, question, client.address);
    const header = await xPayment(req, client);
    const r = await request.post("/api/x402/ask", { data: { question, payer: client.address }, headers: { "X-PAYMENT": header }, timeout: 170_000 });
    const body = await r.json();
    expect(r.status(), JSON.stringify(body)).toBe(200);

    const settle = unb64(r.headers()["x-payment-response"]);
    expect(settle.success).toBe(true);
    expect(settle.network).toBe("aevum-testnet");
    expect(String(settle.payer).toLowerCase()).toBe(client.address.toLowerCase());
    expect(settle.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect(settle.transaction).toBe(body.transactions.payAndOpen);

    expect(body.requestId).toBe(req.extra.requestId);
    expect(body.final).toBe("answered");
    expect(String(body.answer)).toMatch(/\w{3,}/);
    const charged = body.transactions.charges.filter((c: { outcome: string }) => c.outcome === "charged");
    expect(charged.length).toBeGreaterThanOrEqual(1);
    for (const c of charged) expect(c.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(body.transactions.settle.kind).toBe("closed");
    expect(body.transactions.settle.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    const p = body.pnl;
    expect(BigInt(p.revenue)).toBe(BigInt(req.maxAmountRequired));
    expect(BigInt(p.revenue)).toBe(BigInt(p.upstream) + BigInt(p.margin));
    expect(charged.reduce((s: bigint, c: { amount: string }) => s + BigInt(c.amount), 0n)).toBe(BigInt(p.upstream));
    expect(p.balanced).toBe(true);

    // read back from chain: closed, and the customer is the outside agent
    expect(body.ledgerUrl).toContain(`/request/${body.requestId}`);
    const ledger = await (await request.get(`/api/request/${body.requestId}${new URL(body.ledgerUrl).search}`)).json();
    expect(ledger.onchain.status).toBe("Closed");
    expect(String(ledger.onchain.customer).toLowerCase()).toBe(client.address.toLowerCase());
    expect(ledger.onchain.spent).toBe(p.upstream);
    paid = { header, requestId: body.requestId };
  });

  test("x402: a replayed X-PAYMENT is refused", async ({ request }) => {
    expect(paid, "needs the paid request from the previous test").toBeTruthy();
    const client = clientAccount();
    const r = await request.post("/api/x402/ask", { data: { question, payer: client.address }, headers: { "X-PAYMENT": paid!.header } });
    expect(r.status()).toBe(402);
    const body = await r.json();
    expect(body.error).toBe("invalid_exact_evm_payload_authorization_nonce");
    expect(r.headers()["x-payment-response"]).toBeUndefined();
    // still exactly one payment on chain for that request
    const ledger = await (await request.get(`/api/request/${paid!.requestId}`)).json();
    expect(ledger.entries.filter((e: { event: string }) => e.event === "RequestOpened")).toHaveLength(1);
  });

  test("x402: a payment signed for another requestId, a wrong value, payee or signer, or an expired one gets 402 and nothing is submitted", async ({ request }) => {
    const client = clientAccount();
    const qA = "What is the capital of Australia?";
    const qB = "What is the capital of Canada?";
    const A = await x402Quote(request, qA, client.address);
    const B = await x402Quote(request, qB, client.address);
    const send = async (header: string) => {
      const r = await request.post("/api/x402/ask", { data: { question: qA, payer: client.address }, headers: { "X-PAYMENT": header } });
      expect(r.status()).toBe(402);
      expect(r.headers()["x-payment-response"]).toBeUndefined();
      const body = await r.json();
      expect(body.x402Version).toBe(1);
      expect(body.accepts.length).toBe(1);
      return body.error as string;
    };
    // signed for B's requestId, sent for question A
    expect(await send(await xPayment(B, client))).toBe("invalid_exact_evm_payload_authorization_nonce");
    // a nonce that is no quote's requestId
    expect(await send(await xPayment(A, client, { nonce: keccak256(toBytes("not a request")) }))).toBe("invalid_exact_evm_payload_authorization_nonce");
    expect(await send(await xPayment(A, client, { value: BigInt(A.maxAmountRequired) - 1n }))).toBe("invalid_exact_evm_payload_authorization_value");
    expect(await send(await xPayment(A, client, { to: privateKeyToAccount(generatePrivateKey()).address }))).toBe("invalid_exact_evm_payload_recipient_mismatch");
    expect(await send(await xPayment(A, client, { validBefore: 1n }))).toBe("invalid_exact_evm_payload_authorization_valid_before");
    // claims to be from the client, signed by another key
    expect(await send(await xPayment(A, privateKeyToAccount(generatePrivateKey()), { from: client.address }))).toBe("invalid_exact_evm_payload_signature");

    // neither request was opened on chain
    for (const id of [A.extra.requestId, B.extra.requestId]) {
      const r = await request.get(`/api/request/${id}`);
      expect(r.status()).toBe(404);
    }
  });
});

// ---------------------------------------------------------------- helpers read straight from chain

const chain = createPublicClient({ transport: http(process.env.RPC_URL ?? "http://127.0.0.1:8611") });
const erc20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);
const STATUS_REFUNDED = 3;
const STATUS_CLOSED = 2;

type Status = {
  network: { vault: Address; token: Address };
  customer: { address: Address };
  sellers: { name: string; address: Address }[];
  research: { vault: Address; seller: Address; agent: Address; treasury: Address };
};

async function appStatus(request: APIRequestContext): Promise<Status> {
  const r = await request.get("/api/status");
  expect(r.status()).toBe(200);
  return r.json();
}

async function balanceOf(token: Address, who: Address): Promise<bigint> {
  return chain.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [who] });
}

/** One request read from its vault: state, plus its vault events from block `from` on. */
async function onchain(vault: Address, requestId: Hex, from: bigint) {
  const req = await chain.readContract({ address: vault, abi: vaultAbi, functionName: "getRequest", args: [requestId] });
  const logs = await chain.getLogs({ address: vault, fromBlock: from, toBlock: "latest" });
  const events = parseEventLogs({ abi: vaultAbi, logs }).filter((e) => (e.args as { requestId?: Hex }).requestId === requestId);
  type Args = { requestId: Hex; seller: Address; customer: Address; amount: bigint; chargeNonce: bigint; revenue: bigint; upstreamCost: bigint; margin: bigint; salt: Hex };
  const of = (name: string) => events.filter((e) => e.eventName === name) as unknown as { args: Args; transactionHash: Hex; blockNumber: bigint }[];
  return { req, events, of };
}

/** The token moved exactly `value` from `from` to `to` in this transaction. */
async function expectTransfer(tx: Hex, token: Address, from: Address, to: Address, value: bigint) {
  const rc = await chain.getTransactionReceipt({ hash: tx });
  expect(rc.status).toBe("success");
  const moves = parseEventLogs({ abi: erc20, logs: rc.logs.filter((l) => l.address.toLowerCase() === token.toLowerCase()) })
    .map((e) => e.args as { from: Address; to: Address; value: bigint })
    .filter((a) => a.from.toLowerCase() === from.toLowerCase() && a.to.toLowerCase() === to.toLowerCase());
  expect(moves, `transfer ${from} -> ${to} in ${tx}`).toHaveLength(1);
  expect(moves[0].value).toBe(value);
}

async function injectFailure(request: APIRequestContext, target: string, mode: "error" | "timeout" | "bad-receipt", skip = 0) {
  const r = await request.post("/api/dev/seller-failure", { data: { target, mode, skip } });
  expect(r.status(), await r.text()).toBe(200);
}

async function askInUi(page: import("@playwright/test").Page, question: string, research = false) {
  await page.goto("/");
  await page.getByTestId("question").fill(question);
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote")).toBeVisible();
  if (research) await page.getByTestId("route-research").check();
  await page.getByTestId("pay").click();
}

async function ledgerOf(page: import("@playwright/test").Page): Promise<{ id: Hex; from: bigint; href: string }> {
  const href = (await page.getByTestId("ledger-link").getAttribute("href")) ?? "";
  const m = href.match(/\/request\/(0x[0-9a-f]{64})\?b=(\d+)/);
  if (!m) throw new Error(`no ledger link with a block in "${href}"`);
  return { id: m[1] as Hex, from: BigInt(m[2]), href };
}

/** Exact tUSD8 units from a decimal string with up to 6 places, e.g. "0.001234". */
function decUnits(v: string): bigint {
  const m = String(v).match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) throw new Error(`not a tUSD8 decimal: ${v}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0"));
}

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [head, ...body] = rows.filter((r) => r.length > 1);
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const FOCUS_COLUMNS = [
  "BilledCost",
  "EffectiveCost",
  "BillingCurrency",
  "ChargeCategory",
  "ChargeClass",
  "ChargeDescription",
  "ChargeFrequency",
  "ChargePeriodStart",
  "ChargePeriodEnd",
  "BillingPeriodStart",
  "BillingPeriodEnd",
  "BillingAccountId",
  "InvoiceIssuerName",
  "ServiceProviderName",
  "ServiceName",
  "ServiceCategory",
  "ResourceId",
];

/** Both exports of one closed request add up to its on-chain totals, to the unit. */
async function checkExports(csvText: string, focus: Record<string, unknown>, vault: Address, id: Hex, from: bigint) {
  const { req, of } = await onchain(vault, id, from);
  expect(req.status).toBe(STATUS_CLOSED);
  const charged = of("Charged");
  const closed = of("Closed");
  expect(closed).toHaveLength(1);
  const chargedSum = charged.reduce((s, e) => s + e.args.amount, 0n);
  expect(chargedSum).toBe(req.spent);

  const csv = parseCsv(csvText);
  const kind = (k: string) => csv.filter((r) => r.RowType === k);
  expect(kind("revenue")).toHaveLength(1);
  expect(kind("margin")).toHaveLength(1);
  expect(BigInt(kind("revenue")[0].AmountUnits)).toBe(BigInt(req.price));
  expect(BigInt(kind("margin")[0].AmountUnits)).toBe(closed[0].args.margin);
  expect(kind("margin")[0].TxHash).toBe(closed[0].transactionHash);
  const csvCharges = kind("charge");
  expect(csvCharges).toHaveLength(charged.length);
  for (const e of charged) {
    const row = csvCharges.find((r) => r.TxHash === e.transactionHash);
    expect(row, `csv row for charge ${e.transactionHash}`).toBeTruthy();
    expect(BigInt(row!.AmountUnits)).toBe(e.args.amount);
    expect(decUnits(row!.AmountTusd8)).toBe(e.args.amount);
    expect(row!.Counterparty.toLowerCase()).toBe(e.args.seller.toLowerCase());
  }
  const csvSpent = csvCharges.reduce((s, r) => s + BigInt(r.AmountUnits), 0n);
  expect(csvSpent).toBe(req.spent);
  expect(BigInt(req.price)).toBe(csvSpent + BigInt(kind("margin")[0].AmountUnits));

  expect(focus.FocusVersion).toBe("1.5");
  const rows = focus.rows as Record<string, string | null>[];
  expect(rows).toHaveLength(charged.length);
  for (const r of rows) {
    for (const c of FOCUS_COLUMNS) expect(Object.keys(r), `FOCUS column ${c}`).toContain(c);
    expect(r.ChargeCategory).toBe("Usage");
    expect(r.ChargeClass).toBeNull();
    expect(r.ChargeFrequency).toBe("Usage-Based");
    expect(r.BillingCurrency).toBe("USD");
    expect(r.EffectiveCost).toBe(r.BilledCost);
    for (const t of ["ChargePeriodStart", "ChargePeriodEnd", "BillingPeriodStart", "BillingPeriodEnd"]) {
      expect(String(r[t])).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    }
    const e = charged.find((c) => c.transactionHash === r.x_TransactionId);
    expect(e, `FOCUS row for charge ${r.x_TransactionId}`).toBeTruthy();
    expect(decUnits(String(r.BilledCost))).toBe(e!.args.amount);
    expect(String(r.ResourceId).toLowerCase()).toBe(e!.args.seller.toLowerCase());
  }
  const focusSpent = rows.reduce((s, r) => s + decUnits(String(r.BilledCost)), 0n);
  expect(focusSpent).toBe(req.spent);
  expect(decUnits(String(focus.x_Revenue))).toBe(BigInt(req.price));
  expect(decUnits(String(focus.x_UpstreamCost))).toBe(req.spent);
  expect(decUnits(String(focus.x_Margin))).toBe(closed[0].args.margin);
  expect(BigInt(req.price)).toBe(focusSpent + decUnits(String(focus.x_Margin)));
}

async function downloadText(page: import("@playwright/test").Page, testId: string): Promise<string> {
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId(testId).click()]);
  const stream = await dl.createReadStream();
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// ---------------------------------------------------------------- 1. a failed seller is not paid; the rest is refunded

test("seller failure: a seller that times out is not paid, and the whole price goes back to the customer on chain", async ({ page, request }) => {
  test.setTimeout(240_000);
  const st = await appStatus(request);
  const token = st.network.token;
  const vault = st.network.vault;
  const customer = st.customer.address;
  const before = await balanceOf(token, customer);

  await injectFailure(request, "model", "timeout");
  await askInUi(page, "What is the capital of Australia?");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "refunded", { timeout: 200_000 });
  await expect(page.getByTestId("step-purchase-failed")).toHaveCount(1);
  await expect(page.getByTestId("step-purchase-failed")).toContainText("timed out");
  await expect(page.getByTestId("step-purchase-charged")).toHaveCount(0);
  const refundTx = (await page.getByTestId("refund-box").locator("[data-tx]").getAttribute("data-tx")) as Hex;
  expect(refundTx).toMatch(/^0x[0-9a-f]{64}$/);

  const { id, from } = await ledgerOf(page);
  const { req, of } = await onchain(vault, id, from);
  expect(req.status).toBe(STATUS_REFUNDED);
  expect(req.spent).toBe(0n);
  expect(of("Charged")).toHaveLength(0);
  const refunded = of("Refunded");
  expect(refunded).toHaveLength(1);
  expect(refunded[0].transactionHash).toBe(refundTx);
  expect(refunded[0].args.amount).toBe(BigInt(req.price));
  await expectTransfer(refundTx, token, vault, customer, BigInt(req.price));
  // paid the price, got all of it back
  expect(await balanceOf(token, customer)).toBe(before);

  await page.getByTestId("ledger-link").click();
  await expect(page.getByTestId("ledger-status")).toHaveText("Refunded");
  await expect(page.getByTestId("ledger-refund")).toContainText(formatUnits(BigInt(req.price)));
  await expect(page.getByTestId("ledger-refund").locator("[data-tx]")).toHaveAttribute("data-tx", refundTx);
});

test("seller failure: a receipt that doesn't verify is not paid, and the unspent rest goes back on chain", async ({ page, request }) => {
  test.setTimeout(240_000);
  const st = await appStatus(request);
  const token = st.network.token;
  const vault = st.network.vault;
  const customer = st.customer.address;
  const before = await balanceOf(token, customer);

  // the first model call works; the second comes back with a receipt signed by the wrong key
  await injectFailure(request, "model", "bad-receipt", 1);
  await askInUi(page, "How tall is Mount Everest, in metres?", true);
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "refunded", { timeout: 200_000 });
  const failed = page.getByTestId("step-purchase-failed");
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText("receipt");
  const failedNonce = BigInt((await failed.getAttribute("data-charge-nonce")) ?? "0");
  expect(failedNonce).toBeGreaterThan(0n);
  await expect(page.getByTestId("step-purchase-charged")).toHaveCount(2); // model call 1 and the research desk

  const { id, from } = await ledgerOf(page);
  const { req, of } = await onchain(vault, id, from);
  expect(req.status).toBe(STATUS_REFUNDED);
  const charged = of("Charged");
  expect(charged).toHaveLength(2);
  expect(charged.map((e) => e.args.chargeNonce)).not.toContain(failedNonce);
  expect(charged.reduce((s, e) => s + e.args.amount, 0n)).toBe(req.spent);
  const refunded = of("Refunded");
  expect(refunded).toHaveLength(1);
  const back = BigInt(req.price) - req.spent;
  expect(refunded[0].args.amount).toBe(back);
  await expectTransfer(refunded[0].transactionHash, token, vault, customer, back);
  expect(await balanceOf(token, customer)).toBe(before - BigInt(req.price) + back);
});

// ---------------------------------------------------------------- 2. per-request P&L export from chain events

test("P&L export: the CSV and the FOCUS rows of a paid request sum to its on-chain totals", async ({ page, request }) => {
  const st = await appStatus(request);
  await askInUi(page, "In one sentence, what does the European Central Bank do?");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "answered", { timeout: 150_000 });
  const { id, from } = await ledgerOf(page);
  await page.getByTestId("ledger-link").click();
  await expect(page.getByTestId("ledger-status")).toHaveText("Closed");
  const csv = await downloadText(page, "download-csv");
  const focus = JSON.parse(await downloadText(page, "download-focus"));
  await checkExports(csv, focus, st.network.vault, id, from);
});

// ---------------------------------------------------------------- 3. chained apps: customer -> app A -> research desk -> model

test("chained apps: app A pays the research desk, whose payment opens a narrower request on its own vault", async ({ page, request }) => {
  test.setTimeout(240_000);
  const st = await appStatus(request);
  const r = st.research;
  expect(r.vault.toLowerCase()).not.toBe(st.network.vault.toLowerCase());
  await askInUi(page, "Why does water boil at a lower temperature at high altitude?", true);
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "answered", { timeout: 200_000 });
  const up = page.getByTestId("step-upstream");
  await expect(up).toHaveCount(1);
  await expect(up).toHaveAttribute("data-status", "Closed");
  const bId = (await up.getAttribute("data-request-id")) as Hex;
  expect(bId).toMatch(/^0x[0-9a-f]{64}$/);

  const { id: aId, from } = await ledgerOf(page);
  const A = await onchain(st.network.vault, aId, from);
  const B = await onchain(r.vault, bId, from);
  expect(A.req.status).toBe(STATUS_CLOSED);
  expect(B.req.status).toBe(STATUS_CLOSED);

  // A paid the desk once, from A's vault
  const toDesk = A.of("Charged").filter((e) => e.args.seller.toLowerCase() === r.seller.toLowerCase());
  expect(toDesk).toHaveLength(1);
  const deskCharge = toDesk[0].args.amount;
  // B's customer is the desk's seller address that A's vault paid, and B's price is exactly that charge
  expect(B.req.customer.toLowerCase()).toBe(r.seller.toLowerCase());
  expect(BigInt(B.req.price)).toBe(deskCharge);
  const opened = B.of("RequestOpened");
  expect(opened).toHaveLength(1);
  expect(opened[0].args.salt).toBe(aId); // B's request names A's request on chain
  expect(opened[0].blockNumber).toBeGreaterThan(toDesk[0].blockNumber); // paid first, then opened
  await expectTransfer(opened[0].transactionHash, st.network.token, r.seller, r.vault, deskCharge);
  // authority narrows down the chain
  expect(B.req.spent).toBeLessThanOrEqual(B.req.maxUpstream);
  expect(B.req.maxUpstream).toBeLessThanOrEqual(deskCharge);
  expect(B.req.maxUpstream).toBeLessThan(A.req.maxUpstream);
  expect(B.of("Charged").length).toBeGreaterThanOrEqual(1);
  for (const e of B.of("Charged")) expect(e.args.seller.toLowerCase()).toBe(st.sellers.find((s) => s.name === "model")!.address.toLowerCase());
  // both P&Ls add up
  for (const X of [A, B]) {
    const c = X.of("Closed")[0].args;
    expect(c.revenue).toBe(c.upstreamCost + c.margin);
    expect(X.of("Charged").reduce((s, e) => s + e.args.amount, 0n)).toBe(c.upstreamCost);
  }

  // the ledger links the two requests both ways
  const la = await (await request.get(`/api/request/${aId}?b=${from}`)).json();
  expect(la.children.map((c: { requestId: string }) => c.requestId)).toEqual([bId]);
  expect(la.children[0].chargeTx).toBe(toDesk[0].transactionHash);
  const lb = await (await request.get(`/api/request/${bId}?b=${from}`)).json();
  expect(lb.app).toBe("Earmark research desk");
  expect(lb.parent.requestId).toBe(aId);
  expect(lb.parent.chargeTx).toBe(toDesk[0].transactionHash);

  await page.getByTestId("ledger-link").click();
  await expect(page.getByTestId("ledger-child")).toHaveAttribute("data-request-id", bId);
  const csvA = await downloadText(page, "download-csv");
  const focusA = JSON.parse(await downloadText(page, "download-focus"));
  await checkExports(csvA, focusA, st.network.vault, aId, from);
  await page.getByTestId("ledger-child").getByRole("link").first().click();
  await expect(page.getByTestId("ledger-app")).toHaveText("Earmark research desk");
  await expect(page.getByTestId("ledger-parent")).toHaveAttribute("data-request-id", aId);
  const csvB = await downloadText(page, "download-csv");
  const focusB = JSON.parse(await downloadText(page, "download-focus"));
  await checkExports(csvB, focusB, r.vault, bId, from);
});

test("chained apps: when the research desk's own seller fails, both vaults refund and the desk returns what it got", async ({ page, request }) => {
  test.setTimeout(240_000);
  const st = await appStatus(request);
  const r = st.research;
  const token = st.network.token;
  const customer = st.customer.address;
  const before = await balanceOf(token, customer);

  await injectFailure(request, "research-model", "error");
  await askInUi(page, "What is the tallest building in Kuala Lumpur?", true);
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "refunded", { timeout: 200_000 });
  const up = page.getByTestId("step-upstream");
  await expect(up).toHaveAttribute("data-status", "Refunded");
  const bId = (await up.getAttribute("data-request-id")) as Hex;
  const forwardTx = (await up.getByTestId("upstream-forward").locator("[data-tx]").getAttribute("data-tx")) as Hex;

  const { id: aId, from } = await ledgerOf(page);
  const A = await onchain(st.network.vault, aId, from);
  const B = await onchain(r.vault, bId, from);
  expect(A.req.status).toBe(STATUS_REFUNDED);
  expect(B.req.status).toBe(STATUS_REFUNDED);
  expect(B.req.spent).toBe(0n);
  expect(B.of("Charged")).toHaveLength(0);
  const bBack = B.of("Refunded")[0].args.amount;
  expect(bBack).toBe(BigInt(B.req.price));
  // the desk's refund lands with the desk (B's customer), and the desk passes it on to A's customer
  await expectTransfer(B.of("Refunded")[0].transactionHash, token, r.vault, r.seller, bBack);
  await expectTransfer(forwardTx, token, r.seller, customer, bBack);
  const aBack = A.of("Refunded")[0].args.amount;
  expect(aBack).toBe(BigInt(A.req.price) - A.req.spent);
  // the customer is out only what A's own model call cost
  const modelSpend = A.of("Charged").filter((e) => e.args.seller.toLowerCase() !== r.seller.toLowerCase()).reduce((s, e) => s + e.args.amount, 0n);
  expect(await balanceOf(token, customer)).toBe(before - modelSpend);
});

test("research desk: only our agent's signed calls, and fulfil needs a real charge on chain", async ({ request }) => {
  const sellers = await sellerSet(request);
  const notOpen = "0x" + "ab".repeat(32);
  const quote = JSON.stringify({ requestId: notOpen, chargeNonce: 1, sellers, question: "hi" });
  const unsigned = await request.post("/api/research/quote", { headers: { "content-type": "application/json" }, data: quote });
  expect(unsigned.status()).toBe(401);
  const fresh = await request.post("/api/research/quote", { headers: signed(quote), data: quote });
  expect(fresh.status()).toBe(402);
  expect((await fresh.json()).error).toContain("not open on chain");

  const fulfil = JSON.stringify({ workOrder: JSON.stringify({ forRequest: notOpen }), chargeTx: "0x" + "cd".repeat(32) });
  expect((await request.post("/api/research/fulfil", { headers: { "content-type": "application/json" }, data: fulfil })).status()).toBe(401);
  const fake = await request.post("/api/research/fulfil", { headers: signed(fulfil), data: fulfil });
  expect(fake.status()).toBe(402);
});

test("previews: the refunded state and every ledger state are reachable with ?state=", async ({ page }) => {
  await page.goto("/?state=refunded");
  await expect(page.getByTestId("refund-box")).toBeVisible();
  await expect(page.getByTestId("refund-box").locator("[data-tx]")).toHaveCount(1);
  await expect(page.getByTestId("step-upstream")).toHaveCount(0);
  await page.goto("/?state=answered");
  await expect(page.getByTestId("step-upstream")).toHaveAttribute("data-status", "Closed");
  for (const s of ["closed", "refunded", "chained-child"]) {
    await page.goto(`/request/sample?state=${s}`);
    await expect(page.getByTestId("ledger")).toHaveAttribute("data-state", s);
  }
  await page.goto("/request/sample?state=refunded");
  await expect(page.getByTestId("ledger-refund")).toBeVisible();
  await page.goto("/request/sample?state=closed");
  await expect(page.getByTestId("ledger-child")).toHaveCount(1);
  await page.goto("/request/sample?state=chained-child");
  await expect(page.getByTestId("ledger-parent")).toBeVisible();
});

function formatUnits(v: bigint): string {
  return `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, "0")} tUSD8`;
}
