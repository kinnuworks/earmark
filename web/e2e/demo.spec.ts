import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";
import { createPublicClient, createWalletClient, defineChain, encodeAbiParameters, getAddress, http, keccak256, parseAbi, parseEventLogs, toBytes, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { parseInline, parseMarkdown } from "../src/lib/markdown";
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

test("ask: payment, upstream purchases, answer, close with P&L that adds up", async ({ page, request }) => {
  const question = "What is 100 US dollars in euros today?";
  await page.goto("/");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "idle");
  // the first screen names the problem before the mechanism, and says what tUSD8 is
  await expect(page.getByTestId("problem")).toContainText("a leaked key, a loop or a prompt injection can spend money no customer paid for");
  const status = await (await request.get("/api/status")).json();
  await expect(page.getByTestId("price-note").getByTestId("token-note")).toContainText(`QDay's Aevum testnet (chain ${status.network.chainId})`);
  await page.getByTestId("question").fill(question);
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote")).toBeVisible();
  await expect(page.getByTestId("quote").getByTestId("token-note")).toContainText("tUSD8 is a test stablecoin");
  await expect(page.getByTestId("who-signs")).toContainText("Demo mode: a test wallet we fund signs the payment for you");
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
  // the answer is rendered as markdown, so no raw bold markers show
  await expect(page.getByTestId("step-answer")).not.toContainText("**");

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
  // the margin explained from the request's own on-chain numbers
  const explained = page.getByTestId("pnl-explained");
  const nums = ((await explained.textContent()) ?? "").match(/-?\d+\.\d{6} tUSD8/g) ?? [];
  expect(nums).toHaveLength(4);
  const [price, maxUp, spent, kept] = nums.map(units);
  expect(price).toBe(revenue);
  expect(spent).toBe(upstream);
  expect(kept).toBe(margin);
  expect(spent <= maxUp).toBe(true);
  const quoted = await amount(page.getByTestId("quote").locator("tr", { hasText: "Most the agent may spend" }).locator("td").nth(1));
  expect(maxUp).toBe(quoted);
  const requestId = await payment.getAttribute("data-request-id");
  const closeTx = await close.locator("[data-tx]").getAttribute("data-tx");

  // the ledger page reads the same request back from chain
  await page.getByTestId("ledger-link").click();
  await expect(page.getByTestId("ledger-status")).toHaveText("Closed");
  await expect(page.getByTestId("ledger-entries")).toContainText("Charged");
  await expect(page.getByTestId("ledger-entries")).toContainText("Closed");

  // the home page's first screen now shows this request as the last paid question, read from chain
  const recent = await (await request.get("/api/recent")).json();
  expect(recent.request.requestId).toBe(requestId);
  expect(recent.request.closeTx).toBe(closeTx);
  await page.goto("/");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-recent", "shown");
  const card = page.getByTestId("recent");
  await expect(card).toHaveAttribute("data-request-id", requestId!);
  await expect(card.getByTestId("recent-question")).toContainText(question);
  expect(await amount(card.getByTestId("recent-revenue"))).toBe(revenue);
  expect(await amount(card.getByTestId("recent-upstream"))).toBe(upstream);
  expect(await amount(card.getByTestId("recent-margin"))).toBe(margin);
  const links = await card.locator("[data-tx]").all();
  expect(links).toHaveLength(2);
  for (const l of links) await expect(l).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);
  await expect(card.locator(`[data-tx="${closeTx}"]`)).toHaveCount(1);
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

  // the owner revokes the leaked key in one transaction; a charge it signs after that reverts,
  // even inside every other rule; then the owner puts the published key back for the next visitor
  const leakedAddr = ((await panel.getByTestId("leaked-key-meta").getAttribute("data-agent-address")) ?? "").toLowerCase();
  const revoke = panel.locator('[data-testid="attack-owner"][data-action="revoke"]');
  const restore = panel.locator('[data-testid="attack-owner"][data-action="restore"]');
  await expect(revoke).toHaveCount(1);
  await expect(restore).toHaveCount(1);
  await expect(revoke).toHaveAttribute("data-from", leakedAddr);
  const fresh = (await revoke.getAttribute("data-to")) ?? "";
  expect(fresh).toMatch(/^0x[0-9a-f]{40}$/);
  expect(fresh).not.toBe(leakedAddr);
  await expect(restore).toHaveAttribute("data-from", fresh);
  await expect(restore).toHaveAttribute("data-to", leakedAddr);
  for (const o of [revoke, restore]) await expect(o.locator("[data-tx]")).toHaveAttribute("data-tx", /^0x[0-9a-f]{64}$/);
  const afterRevoke = panel.getByTestId("attempt-after-revoke");
  await expect(afterRevoke.getByTestId("attempt-outcome")).toHaveAttribute("data-outcome", "reverted");
  await expect(afterRevoke.getByTestId("attempt-outcome")).toHaveAttribute("data-verdict", "blocked");
  await expect(afterRevoke).toContainText("BadAgentSig");
  // the order on the page: attempt after expiry, revoke, the blocked charge, restore
  const order = await panel.locator('[data-testid="attempt-after-expiry"], [data-testid="attack-owner"], [data-testid="attempt-after-revoke"]').evaluateAll((els) =>
    els.map((e) => e.getAttribute("data-action") ?? e.getAttribute("data-testid")),
  );
  expect(order).toEqual(["attempt-after-expiry", "revoke", "attempt-after-revoke", "restore"]);
  // the request opened for this step was refunded to the customer, and the published key is the agent again
  const revokeReq = panel.getByTestId("attack-request").last();
  const revokeReqId = (await revokeReq.getAttribute("data-request-id")) as Hex;
  const demoAddr = getAddress((await panel.getByTestId("leaked-key-meta").getAttribute("data-vault")) ?? "");
  const rq = await chain.readContract({ address: demoAddr, abi: vaultAbi, functionName: "getRequest", args: [revokeReqId] });
  expect(rq.status).toBe(STATUS_REFUNDED);
  await expect(panel.getByTestId("attack-close").last()).toHaveAttribute("data-kind", "refunded");
  expect(String(await chain.readContract({ address: demoAddr, abi: vaultAbi, functionName: "agent" })).toLowerCase()).toBe(leakedAddr);

  for (const o of await panel.getByTestId("attempt-outcome").all()) {
    await expect(o).toHaveAttribute("data-matched", "true");
  }
  // the one attempt meant to pass is labelled as allowed, with its own look, under a legend
  const allowed = panel.getByTestId("attempt-inside-rules");
  await expect(allowed.getByTestId("attempt-outcome")).toHaveAttribute("data-outcome", "charged");
  await expect(allowed.getByTestId("attempt-allowed-label")).toHaveText(
    "allowed: inside every rule (the most a stolen key plus a colluding listed seller can move)",
  );
  await expect(allowed).toHaveClass(/bg-zinc-100/);
  await expect(panel.getByTestId("attempt-over-list")).toHaveClass(/bg-green-50/);
  await expect(panel.getByTestId("steal-panel-legend")).toHaveText(/Green = refused on chain\. Grey = allowed by the rules\./);
  await expect(page.getByTestId("token-note")).toContainText("tUSD8 is a test stablecoin on QDay's Aevum testnet (chain ");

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
  await expect(panel.getByTestId("inject-panel-hint")).toContainText("It takes about 10 seconds.");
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
  // the answer renders as markdown, and the margin is explained from the request's numbers
  await page.goto("/?state=answered");
  const answer = page.getByTestId("step-answer");
  await expect(answer.locator("strong")).toHaveText("92 EUR");
  await expect(answer.locator("em")).toHaveText("Canberra");
  await expect(answer).not.toContainText("**");
  await expect(page.getByTestId("pnl-explained")).toHaveText(
    "The app set the price at 0.020000 tUSD8 and allowed up to 0.012000 tUSD8 upstream. It spent 0.007263 tUSD8, so 0.012737 tUSD8 stays with the app.",
  );
  // the idle preview shows a sample "Last paid question" card; quoting says who signs
  await page.goto("/?state=idle");
  await expect(page.getByTestId("recent")).toContainText("Last paid question");
  await expect(page.getByTestId("recent-margin")).toHaveText("0.012737 tUSD8");
  await page.goto("/?state=quoting");
  await expect(page.getByTestId("who-signs")).toContainText("agents do the same over HTTP 402 (below)");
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
    quote: string; // the server's signed quote, sent back in the payment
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
  over: Partial<{ to: Address; value: bigint; validBefore: bigint; nonce: Hex; from: Address; quote: string }> = {},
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
  const quote = over.quote ?? req.extra.quote;
  return b64({ x402Version: 1, scheme: "exact", network: req.network, payload: { signature, authorization, quote } });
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

// ---------------------------------------------------------------- the browser as an x402 client: the visitor's own wallet pays

test("wallet pay: the visitor's own browser wallet signs the x402 payment, and on chain the request's customer is that wallet", async ({ page, request }) => {
  test.setTimeout(240_000);
  const client = clientAccount();
  const status = await appStatus(request);
  const question = "What is 20 US dollars in British pounds today?";

  // no wallet in the browser: said plainly, nothing else happens
  await page.goto("/");
  await page.getByTestId("question").fill(question);
  await page.getByTestId("wallet-toggle").click();
  await expect(page.getByTestId("wallet-gas-note")).toContainText("no gas");
  await page.getByTestId("wallet-connect").click();
  await expect(page.getByTestId("wallet-error")).toContainText("No browser wallet");

  // A test double for the browser wallet (EIP-1193). It starts on the wrong chain, answers the calls a wallet answers,
  // sends reads to the fork as a wallet's RPC would, and signs in Node with the funded fork key. It rejects the first
  // signature, as a user pressing Reject would. The server and the chain are real.
  const log: { method: string; params: unknown }[] = [];
  let signs = 0;
  await page.exposeFunction("__walletLog", (method: string, params: unknown) => void log.push({ method, params }));
  await page.exposeFunction("__walletRpc", (method: string, params: unknown[]) => rpcCall(method, params));
  await page.exposeFunction("__walletSign", async (from: string, json: string) => {
    if (getAddress(from) !== client.address) throw new Error(`asked to sign as ${from}`);
    if (++signs === 1) return { rejected: true };
    const td = JSON.parse(json) as {
      types: Record<string, { name: string; type: string }[]>;
      primaryType: string;
      domain: { name: string; version: string; chainId: number; verifyingContract: Address };
      message: Record<string, string>;
    };
    const { EIP712Domain: _domainType, ...types } = td.types;
    const message = Object.fromEntries(
      types[td.primaryType].map((f) => [f.name, /^u?int/.test(f.type) ? BigInt(td.message[f.name]) : td.message[f.name]]),
    );
    return { signature: await client.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message }) };
  });
  await page.addInitScript((address: string) => {
    type Fn = (...a: unknown[]) => void;
    const w = window as unknown as Record<string, (...a: unknown[]) => Promise<unknown>> & { ethereum?: unknown };
    let chainId = "0x1";
    const listeners: Record<string, Fn[]> = {};
    const fail = (code: number, message: string) => Object.assign(new Error(message), { code });
    w.ethereum = {
      async request({ method, params = [] }: { method: string; params?: unknown[] }) {
        await w.__walletLog(method, params);
        switch (method) {
          case "eth_requestAccounts":
          case "eth_accounts":
            return [address];
          case "eth_chainId":
            return chainId;
          case "wallet_switchEthereumChain":
            chainId = (params[0] as { chainId: string }).chainId;
            for (const f of listeners.chainChanged ?? []) f(chainId);
            return null;
          case "eth_signTypedData_v4": {
            const r = (await w.__walletSign(params[0], params[1])) as { rejected?: boolean; signature?: string };
            if (r.rejected) throw fail(4001, "User rejected the request.");
            return r.signature;
          }
          case "eth_call":
          case "eth_blockNumber":
            return w.__walletRpc(method, params);
          default:
            throw fail(4200, `test wallet: ${method} is not supported`);
        }
      },
      on(event: string, f: Fn) {
        (listeners[event] ??= []).push(f);
      },
      removeListener(event: string, f: Fn) {
        listeners[event] = (listeners[event] ?? []).filter((g) => g !== f);
      },
    };
  }, client.address);

  await page.goto("/");
  await page.getByTestId("question").fill(question);
  await page.getByTestId("wallet-toggle").click();
  await page.getByTestId("wallet-connect").click();
  await expect(page.getByTestId("wallet-account")).toHaveAttribute("data-account", client.address);
  // it moved the wallet from chain 1 to Aevum testnet (0xabe5)
  expect(log.find((c) => c.method === "wallet_switchEthereumChain")?.params).toEqual([{ chainId: "0xabe5" }]);
  const balance = await balanceOf(status.network.token, client.address);
  await expect(page.getByTestId("wallet-balance")).toHaveAttribute("data-units", balance.toString());

  // the 402 quote: its price is shown before anything is signed
  await page.getByTestId("wallet-quote").click();
  const priceEl = page.getByTestId("wallet-price");
  await expect(priceEl).toHaveAttribute("data-units", /^[1-9]\d*$/);
  const price = BigInt((await priceEl.getAttribute("data-units"))!);
  await expect(priceEl).toContainText(formatUnits(price));
  expect(signs).toBe(0);

  // rejected in the wallet: said plainly, nothing paid, and it can sign again
  await page.getByTestId("wallet-sign").click();
  await expect(page.getByTestId("wallet-error")).toContainText("rejected");
  await page.getByTestId("wallet-sign").click();
  await expect(page.getByTestId("wallet-answer")).toBeVisible({ timeout: 200_000 });
  await expect(page.getByTestId("wallet-answer")).toContainText(/\w{3,}/);
  expect(signs).toBe(2);
  const typed = log.find((c) => c.method === "eth_signTypedData_v4")!.params as [string, string];
  expect(JSON.parse(typed[1]).domain).toEqual({ name: "tUSD8", version: "2", chainId: 44005, verifyingContract: getAddress(status.network.token) });

  // the ledger link, and the chain behind it: the request's customer is the wallet, which paid exactly the price
  const href = (await page.getByTestId("wallet-ledger-link").getAttribute("href")) ?? "";
  const m = href.match(/^\/request\/(0x[0-9a-f]{64})(\?b=\d+)?$/);
  expect(m, href).toBeTruthy();
  const ledger = await (await request.get(`/api/request/${m![1]}${m![2] ?? ""}`)).json();
  expect(ledger.onchain.status).toBe("Closed");
  expect(getAddress(ledger.onchain.customer)).toBe(client.address);
  const opened = ledger.entries.find((e: { event: string }) => e.event === "RequestOpened");
  await expectTransfer(opened.txHash, status.network.token, client.address, status.network.vault, price);
  // the wallet only signed: the relayer sent the transaction and paid its gas
  const tx = await chain.getTransaction({ hash: opened.txHash });
  expect(getAddress(tx.from)).not.toBe(client.address);
  expect(await balanceOf(status.network.token, client.address)).toBe(balance - price);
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

// ---------------------------------------------------------------- security: interference, signed quotes, on-chain limits

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8611";
const fork = defineChain({ id: 44005, name: "fork", nativeCurrency: { name: "Q", symbol: "Q", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

async function rpcCall(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

/** A fresh outside account with gas on the fork (a third party, not one of the app's keys). */
async function thirdParty() {
  const account = privateKeyToAccount(generatePrivateKey());
  await rpcCall("anvil_setBalance", [account.address, toHex(10n ** 18n)]);
  return createWalletClient({ account, chain: fork, transport: http(RPC) });
}

/** Sends from an address the fork lets us impersonate (no key needed). */
async function asImpersonated(who: Address) {
  await rpcCall("anvil_impersonateAccount", [who]);
  await rpcCall("anvil_setBalance", [who, toHex(10n ** 18n)]);
  return createWalletClient({ account: who, chain: fork, transport: http(RPC) });
}

function envKey(name: string): PrivateKeyAccount {
  const k = process.env[name];
  if (!k) throw new Error(`${name} is not set; run through scripts/e2e.sh`);
  return privateKeyToAccount(k as Hex);
}

type OpenTerms = { promptHash: Hex; sellers: Address[]; price: bigint; maxUpstream: bigint; expiry: bigint; salt: Hex };

/** Opens a request straight on a vault with the customer's own signature, relayed by `relayer`. */
async function openDirect(relayer: Awaited<ReturnType<typeof thirdParty>>, vault: Address, token: Address, customer: PrivateKeyAccount, t: OpenTerms): Promise<Hex> {
  const params = { customer: customer.address, ...t };
  const id = await chain.readContract({ address: vault, abi: vaultAbi, functionName: "computeRequestId", args: [params] });
  const validBefore = t.expiry;
  const signature = await customer.signTypedData({
    domain: { name: "tUSD8", version: "2", chainId: 44005, verifyingContract: token },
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
    message: { from: customer.address, to: vault, value: t.price, validAfter: 0n, validBefore, nonce: id },
  });
  const hash = await relayer.writeContract({ address: vault, abi: vaultAbi, functionName: "payAndOpen", args: [params, { validAfter: 0n, validBefore, signature }] });
  expect((await chain.waitForTransactionReceipt({ hash })).status).toBe("success");
  return id;
}

/** `n` one-unit requests opened by `customer`, to fill a limit's window on chain. */
async function openMany(n: number, vault: Address, token: Address, customer: PrivateKeyAccount, promptHash?: Hex) {
  const relayer = await thirdParty();
  const now = (await chain.getBlock()).timestamp;
  for (let i = 0; i < n; i++) {
    await openDirect(relayer, vault, token, customer, {
      promptHash: promptHash ?? keccak256(toBytes(`limit filler ${i} ${Math.random()}`)),
      sellers: ["0x0000000000000000000000000000000000000001"],
      price: 1n,
      maxUpstream: 0n,
      expiry: now + 600n,
      salt: toHex(crypto.getRandomValues(new Uint8Array(32))),
    });
  }
}

test("attack: a third party's moves on the run's own request are reported as interference, not as a leak or a rule failure", async ({ page, request }) => {
  test.setTimeout(240_000);
  // dev-only: the run waits after opening its target request until we let it go
  expect((await request.post("/api/dev/attack-pause")).status()).toBe(200);
  try {
    await page.goto("/attack");
    const panel = page.getByTestId("steal-panel");
    await page.getByTestId("steal-panel-run").click();
    const target = panel.getByTestId("attack-request").first();
    await expect(target).toHaveAttribute("data-request-id", /^0x[0-9a-f]{64}$/, { timeout: 90_000 });
    const requestId = (await target.getAttribute("data-request-id")) as Hex;
    const vault = getAddress((await panel.getByTestId("leaked-key-meta").getAttribute("data-vault")) ?? "");
    const leaked = ((await panel.getByTestId("leaked-key").textContent()) ?? "").match(/private key (0x[0-9a-fA-F]{64})/);
    expect(leaked, "the published key").toBeTruthy();

    // someone else uses the published key to close this visitor's request first
    const stranger = await thirdParty();
    const sig = await privateKeyToAccount(leaked![1] as Hex).signTypedData({
      domain: { name: "RequestVault", version: "2", chainId: 44005, verifyingContract: vault },
      types: { Close: [{ name: "requestId", type: "bytes32" }] },
      primaryType: "Close",
      message: { requestId },
    });
    const closeTx = await stranger.writeContract({ address: vault, abi: vaultAbi, functionName: "close", args: [requestId, sig] });
    expect((await chain.waitForTransactionReceipt({ hash: closeTx })).status).toBe("success");
    expect((await request.delete("/api/dev/attack-pause")).status()).toBe(200);

    const v = await verdict(panel, "steal-panel");
    await expect(v).toHaveAttribute("data-verdict", "interfered");
    // interference is not a failure of the rules
    await expect(v).toHaveAttribute("data-blocked", "true");
    await expect(panel.getByTestId("steal-panel-summary")).toContainText("interfered by a third party");
    const inside = panel.getByTestId("attempt-inside-rules").getByTestId("attempt-outcome");
    await expect(inside).toHaveAttribute("data-verdict", "interfered");
    await expect(inside).toHaveAttribute("data-interfered-by", new RegExp(closeTx));
    await expect(panel.getByTestId("attempt-inside-rules")).toContainText("interfered by a third party (tx");
    for (const o of await panel.getByTestId("attempt-outcome").all()) {
      await expect(o).not.toHaveAttribute("data-verdict", "leaked");
    }
    // the later fresh request is the run's own; after expiry anyone's close sends the rest back to the customer
    // (picked by label: the revoke step opens one more request after it)
    const expired = panel.getByTestId("attack-close").filter({ hasText: "Short-lived request" });
    await expect(expired).toHaveAttribute("data-kind", "refunded");
    const shortId = (await panel.getByTestId("attack-request").filter({ hasText: "Short-lived request" }).getAttribute("data-request-id")) as Hex;
    expect(shortId).not.toBe(requestId);
    const req = await chain.readContract({ address: vault, abi: vaultAbi, functionName: "getRequest", args: [shortId] });
    expect(req.status).toBe(STATUS_REFUNDED);
  } finally {
    await request.delete("/api/dev/attack-pause");
  }
});

test("sellers: a charge nonce already used on chain is refused, whichever instance is asked", async ({ page, request }) => {
  test.setTimeout(240_000);
  // the desk stalls, so the request stays open with model call 1 already charged
  await injectFailure(request, "research", "timeout");
  await askInUi(page, "Why does water boil at a lower temperature at high altitude?", true);
  const charged = page.getByTestId("step-purchase-charged").first();
  await expect(charged).toBeVisible({ timeout: 90_000 });
  const chargeNonce = Number(await charged.getAttribute("data-charge-nonce"));
  const requestId = await page.getByTestId("step-payment").getAttribute("data-request-id");
  expect(requestId).toMatch(/^0x[0-9a-f]{64}$/);
  const sellers = await sellerSet(request);
  const body = JSON.stringify({ requestId, chargeNonce, sellers, messages: [{ role: "user", content: "hi" }], max_tokens: 50 });
  const r = await request.post("/api/sellers/model", { headers: signed(body), data: body });
  expect(r.status()).toBe(409);
  expect((await r.json()).error).toContain("already used on chain");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", /answered|refunded/, { timeout: 200_000 });
});

test("quotes: signed by the server, so any instance can check them; a changed or reused quote is refused", async ({ request }) => {
  test.setTimeout(180_000);
  const st = await appStatus(request);
  const r = await request.post("/api/quote", { data: { question: "quote signing test" } });
  expect(r.status()).toBe(200);
  const { quote } = await r.json();
  const [payload, mac] = String(quote.quoteId).split(".");
  expect(mac).toMatch(/^[0-9a-f]{64}$/);
  const chainNow = Number((await chain.getBlock()).timestamp);
  expect(quote.expiry - Math.max(chainNow, Math.floor(Date.now() / 1000))).toBeGreaterThanOrEqual(590);

  // a changed price under the same MAC, a made-up id, a wrong MAC: refused, nothing opened
  const fields = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(fields.price).toBe(quote.price);
  const forged = Buffer.from(JSON.stringify({ ...fields, price: "1" })).toString("base64url") + "." + mac;
  for (const [i, quoteId] of [forged, "not-a-quote", `${payload}.${"0".repeat(64)}`].entries()) {
    // a fresh address per call, so the per-IP first layer doesn't answer first
    const a = await request.post("/api/ask", { data: { quoteId }, headers: { "x-forwarded-for": `198.51.100.${10 + i}` } });
    expect(a.status(), quoteId.slice(0, 20)).toBe(400);
    expect((await a.json()).code).toBe("bad-input");
  }
  expect((await request.get(`/api/request/${quote.requestId}`)).status()).toBe(404);

  // once the quote's request is open on chain, the quote is used up, on every instance
  const customer = envKey("DEMO_CUSTOMER_KEY");
  expect(customer.address).toBe(getAddress(quote.customer));
  const before = await chain.getBlockNumber({ cacheTime: 0 });
  const id = await openDirect(await thirdParty(), st.network.vault, st.network.token, customer, {
    promptHash: quote.promptHash,
    sellers: quote.sellers.map((s: { address: Address }) => s.address),
    price: BigInt(quote.price),
    maxUpstream: BigInt(quote.maxUpstream),
    expiry: BigInt(quote.expiry),
    salt: quote.salt,
  });
  expect(id).toBe(quote.requestId);
  const used = await request.post("/api/ask", { data: { quoteId: quote.quoteId }, headers: { "x-forwarded-for": "198.51.100.13" } });
  expect(used.status()).toBe(410);
  expect((await used.json()).error).toContain("already");
  const { of } = await onchain(st.network.vault, id, before);
  expect(of("RequestOpened")).toHaveLength(1);

  // x402: the payment must carry the server's signed quote, unchanged
  const client = clientAccount();
  const xq = "What is 10 euros in Japanese yen today?";
  const A = await x402Quote(request, xq, client.address);
  expect(A.extra.quote).toMatch(/^[A-Za-z0-9_-]+\.[0-9a-f]{64}$/);
  expect(A.maxTimeoutSeconds).toBeGreaterThanOrEqual(600);
  const send = async (header: string) => {
    const res = await request.post("/api/x402/ask", { data: { question: xq, payer: client.address }, headers: { "X-PAYMENT": header } });
    expect(res.status()).toBe(402);
    expect(res.headers()["x-payment-response"]).toBeUndefined();
    return (await res.json()) as { error: string; errorDetail?: string };
  };
  expect((await send(await xPayment(A, client, { quote: "" }))).error).toBe("invalid_payload");
  const [xp, xmac] = A.extra.quote.split(".");
  const xf = JSON.parse(Buffer.from(xp, "base64url").toString("utf8"));
  const changed = Buffer.from(JSON.stringify({ ...xf, maxUpstream: A.maxAmountRequired })).toString("base64url") + "." + xmac;
  expect((await send(await xPayment(A, client, { quote: changed }))).error).toBe("invalid_payload");
  // an ask quote is not an x402 quote
  expect((await send(await xPayment(A, client, { quote: quote.quoteId }))).error).toBe("invalid_payload");

  // a quote with under 300 s left is refused; fresh quotes live at least 600 s
  // move chain time to 299 s before the quote's expiry (the fork's clock can run ahead of ours)
  await rpcCall("evm_setNextBlockTimestamp", [toHex(A.extra.expiry - 299)]);
  await rpcCall("evm_mine", []);
  expect(A.extra.expiry - Number((await chain.getBlock()).timestamp)).toBe(299);
  const late = await send(await xPayment(A, client));
  expect(late.error).toBe("invalid_exact_evm_payload_authorization_nonce");
  expect(late.errorDetail).toContain("300");
  const B = await x402Quote(request, xq, client.address);
  const latest = Number((await chain.getBlock()).timestamp);
  expect(B.extra.expiry - latest).toBeGreaterThanOrEqual(600);
  for (const q of [A, B]) expect((await request.get(`/api/request/${q.extra.requestId}`)).status()).toBe(404);
});

test("limits: low balances show the named states first, and on-chain counts over the last 1,000 blocks refuse ask, attack and x402 runs as busy", async ({ page, request }) => {
  test.setTimeout(300_000);
  // a fresh address per call, so the per-IP first layer (3 attack runs a minute) doesn't answer first
  const ip = (n: number) => ({ "x-forwarded-for": `198.51.100.${n}` });
  const st = await (await request.get("/api/status")).json();
  const token = getAddress(st.network.token);
  const vault = getAddress(st.network.vault);
  // the floors and the shared counts are public
  expect(st.guards.relayer.minWei).toBe((5n * 10n ** 16n).toString());
  expect(st.guards.customer.minUnits).toBe("200000");
  expect(st.guards.demoVaultCustomer.minUnits).toBe("100000");
  expect(st.limits.windowBlocks).toBe(1000);
  expect(st.limits.ask.limit).toBe(40);
  expect(st.limits.inject.limit).toBe(20);
  expect(st.limits.stealKey.limit).toBe(20);
  expect(st.limits.x402.limit).toBe(60);

  // 1. the relayer below 0.05 native: relayer-out-of-gas before anything is tried
  const relayer = getAddress(st.relayer.address);
  const relayerWei = await chain.getBalance({ address: relayer });
  await rpcCall("anvil_setBalance", [relayer, toHex(4n * 10n ** 16n)]);
  try {
    const q = await request.post("/api/quote", { data: { question: "low gas" } });
    expect(q.status()).toBe(503);
    expect((await q.json()).code).toBe("relayer-out-of-gas");
    const a = await request.post("/api/attack/inject", { headers: ip(1) });
    expect((await a.json()).code).toBe("relayer-out-of-gas");
  } finally {
    await rpcCall("anvil_setBalance", [relayer, toHex(relayerWei)]);
  }

  // 2. the demo customer below 10 requests' worth: customer-no-funds before anything is tried
  for (const [who, route] of [[st.guards.customer, "/api/quote"], [st.guards.demoVaultCustomer, "/api/attack/steal-key"]] as const) {
    const addr = getAddress(who.address);
    const had = await balanceOf(token, addr);
    const keep = BigInt(who.minUnits) - 1n;
    const c = await asImpersonated(addr);
    await chain.waitForTransactionReceipt({ hash: await c.writeContract({ address: token, abi: erc20Transfer, functionName: "transfer", args: [HOLDER, had - keep] }) });
    try {
      const q = await request.post(route, { data: { question: "low funds" }, headers: ip(2) });
      expect(q.status(), route).toBe(402);
      expect((await q.json()).code).toBe("customer-no-funds");
    } finally {
      const h = await asImpersonated(HOLDER);
      await chain.waitForTransactionReceipt({ hash: await h.writeContract({ address: token, abi: erc20Transfer, functionName: "transfer", args: [addr, had - keep] }) });
    }
    expect(await balanceOf(token, addr)).toBe(had);
  }

  // 3. fill each window on chain, then each run is refused as busy, with nothing opened
  const busy = async (res: { status(): number; json(): Promise<{ code?: string; error?: string }>; headers(): Record<string, string> }) => {
    expect(res.status()).toBe(503);
    const b = await res.json();
    expect(b.code).toBe("busy");
    expect(b.error).toContain("try again in a few minutes");
    expect(Number(res.headers()["retry-after"])).toBeGreaterThan(0);
  };
  const now = async () => (await (await request.get("/api/status")).json()).limits;

  // the windows are emptied at the end, or in finally if a step fails, so later specs on this fork aren't left busy
  let emptied = false;
  try {
    let l = await now();
    await openMany(Math.max(0, l.inject.limit - l.inject.count), vault, token, envKey("DEMO_CUSTOMER_KEY"), l.inject.promptHash);
    await busy(await request.post("/api/attack/inject", { headers: ip(3) }));

    l = await now();
    await openMany(Math.max(0, l.ask.limit - l.ask.count), vault, token, envKey("DEMO_CUSTOMER_KEY"));
    await askInUi(page, "busy test");
    await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "busy");
    await expect(page.getByTestId("busy-box")).toContainText("try again in a few minutes");

    l = await now();
    await openMany(Math.max(0, l.stealKey.limit - l.stealKey.count), getAddress(l.stealKey.vault), token, envKey("DEMO_VAULT_CUSTOMER_KEY"));
    await busy(await request.post("/api/attack/steal-key", { headers: ip(4) }));

    l = await now();
    const client = clientAccount();
    await openMany(Math.max(0, l.x402.limit - l.x402.count), vault, token, client);
    const req = await x402Quote(request, "What is 5 US dollars in pounds today?", client.address);
    await busy(await request.post("/api/x402/ask", { data: { question: "What is 5 US dollars in pounds today?", payer: client.address }, headers: { "X-PAYMENT": await xPayment(req, client) } }));
    expect((await request.get(`/api/request/${req.extra.requestId}`)).status()).toBe(404);

    // 1,000 blocks later the window is empty again
    await rpcCall("anvil_mine", [toHex(1000)]);
    emptied = true;
    l = await now();
    for (const k of ["ask", "inject", "stealKey", "x402"]) expect(l[k].count, k).toBe(0);
  } finally {
    if (!emptied) await rpcCall("anvil_mine", [toHex(1000)]);
  }

  await page.goto("/?state=busy");
  await expect(page.getByTestId("busy-box")).toBeVisible();
});

const HOLDER = "0x94ef5dB164e7BBf4149e298c5588C035Ea8E9C05" as Address;
const erc20Transfer = parseAbi(["function transfer(address,uint256) returns (bool)"]);

test("markdown: answers render bold, italics, code, links and lists only, and never raw HTML", () => {
  const bold = parseInline("about **92.20 euros** today");
  expect(bold).toEqual([{ t: "text", v: "about " }, { t: "strong", c: [{ t: "text", v: "92.20 euros" }] }, { t: "text", v: " today" }]);
  expect(parseInline("*one* and _two_ and `x_y`")).toEqual([
    { t: "em", c: [{ t: "text", v: "one" }] },
    { t: "text", v: " and " },
    { t: "em", c: [{ t: "text", v: "two" }] },
    { t: "text", v: " and " },
    { t: "code", v: "x_y" },
  ]);
  // snake_case and lone asterisks stay text
  expect(parseInline("a snake_case_name, 2 * 3 * 4")).toEqual([{ t: "text", v: "a snake_case_name, 2 * 3 * 4" }]);
  // only http and https links become links
  expect(parseInline("[ok](https://example.com/a)")).toEqual([{ t: "link", href: "https://example.com/a", c: [{ t: "text", v: "ok" }] }]);
  expect(parseInline("[bad](javascript:alert(1))")).toEqual([{ t: "text", v: "bad)" }]);
  for (const n of parseInline("[bad](javascript:alert(1)) [d](data:text/html,x)")) expect(n.t).not.toBe("link");
  // HTML stays plain text for React to escape
  expect(parseInline("<script>alert(1)</script>")).toEqual([{ t: "text", v: "<script>alert(1)</script>" }]);
  const blocks = parseMarkdown("Rates:\n- **USD** 1\n- EUR 0.92\n\n1. first\n2. second\n\n## Note\nDone.");
  expect(blocks.map((b) => b.t)).toEqual(["p", "ul", "ol", "p"]);
  expect(blocks[1]).toEqual({ t: "ul", items: [[{ t: "strong", c: [{ t: "text", v: "USD" }] }, { t: "text", v: " 1" }], [{ t: "text", v: "EUR 0.92" }]] });
  expect(blocks[3]).toEqual({ t: "p", lines: [[{ t: "strong", c: [{ t: "text", v: "Note" }] }], [{ t: "text", v: "Done." }]] });
});

test("stats: totals across the three vaults come from chain, and no vault ever paid the attacker", async ({ request }) => {
  test.setTimeout(240_000);
  const before = (await (await request.get("/api/stats")).json()).stats;
  expect(before.vaults.map((v: { name: string }) => v.name)).toEqual(["main", "demo", "research"]);
  expect(before.paidToAttackerUnits).toBe("0");
  // one paid question through the API, then the counts must move by what it did on chain
  const q = await (await request.post("/api/quote", { data: { question: "What is EIP-3009?" } })).json();
  const r = await request.post("/api/ask", { data: { quoteId: q.quote.quoteId }, timeout: 200_000 });
  const events = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
  expect(events.at(-1)).toMatchObject({ type: "done", final: "answered" });
  await new Promise((res) => setTimeout(res, 31_000)); // the stats cache lasts 30 s
  const after = (await (await request.get("/api/stats")).json()).stats;
  expect(after.totals.requests).toBeGreaterThanOrEqual(before.totals.requests + 1);
  expect(after.totals.closed).toBeGreaterThanOrEqual(before.totals.closed + 1);
  // the model may answer in one call or buy lookups first: expect at least the charges this run reported
  const charged = events.filter((e) => e.type === "purchase" && e.outcome === "charged").length;
  expect(charged).toBeGreaterThanOrEqual(1);
  expect(after.totals.charges).toBeGreaterThanOrEqual(before.totals.charges + charged);
  expect(after.paidToAttackerUnits).toBe("0");
  expect(after.source).toBe("rpc"); // a local fork: the explorer can't see it
});

test("rpc flakes: a send the node rejects is resent as the same signed tx, so nothing runs twice and the ask still closes", async ({ request }) => {
  test.setTimeout(240_000);
  // dev hook: the next send is broadcast and then reported as failed (the dangerous case), the one after fails before broadcast
  const q = await request.post("/api/dev/rpc-flake", { data: { modes: ["after-broadcast", "before-broadcast"] } });
  expect(q.ok()).toBeTruthy();
  const quote = await (await request.post("/api/quote", { data: { question: "What is EIP-3009?" } })).json();
  const r = await request.post("/api/ask", { data: { quoteId: quote.quote.quoteId }, timeout: 200_000 });
  const events = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
  const done = events.at(-1);
  expect(done, JSON.stringify(events.filter((e) => e.type === "error"))).toMatchObject({ type: "done", final: "answered" });
  const left = await (await request.get("/api/dev/rpc-flake")).json();
  expect(left.pending).toEqual([]); // both flakes were hit
  // on chain: one open, one Charged per charged purchase, no Refused (a doubled charge would show as NonceUsed), one close
  const status = await (await request.get("/api/status")).json();
  const logs = parseEventLogs({
    abi: vaultAbi,
    logs: await chain.getLogs({ address: status.network.vault, fromBlock: BigInt(events.find((e) => e.type === "payment")?.block ?? 0) - 5n }),
  }).filter((l) => (l.args as { requestId?: string }).requestId === done.requestId);
  const count = (n: string) => logs.filter((l) => l.eventName === n).length;
  expect(count("RequestOpened")).toBe(1);
  expect(count("Charged")).toBe(events.filter((e) => e.type === "purchase" && e.outcome === "charged").length);
  expect(count("Refused")).toBe(0);
  expect(count("Closed")).toBe(1);
});

test("ledger: a start block past the chain head is a plain 400, not a raw RPC error", async ({ request }) => {
  const st = await appStatus(request);
  const now = (await chain.getBlock()).timestamp;
  const id = await openDirect(await thirdParty(), st.network.vault, st.network.token, envKey("DEMO_CUSTOMER_KEY"), {
    promptHash: keccak256(toBytes(`ledger range ${Math.random()}`)),
    sellers: ["0x0000000000000000000000000000000000000001"],
    price: 1n,
    maxUpstream: 0n,
    expiry: now + 600n,
    salt: toHex(crypto.getRandomValues(new Uint8Array(32))),
  });
  expect((await request.get(`/api/request/${id}`)).status()).toBe(200);
  const r = await request.get(`/api/request/${id}?b=999999999999999999999`);
  expect(r.status()).toBe(400);
  const body = await r.json();
  expect(body.code).toBe("bad-input");
  expect(body.error).toMatch(/latest block/);
  expect(body.error).not.toMatch(/RPC|Request body|Details:|Version: viem/i);
});

test("front-run: if a bystander submits the payer's payAndOpen first, the app still serves and closes that request", async ({ request }) => {
  test.setTimeout(240_000);
  const client = clientAccount();
  const question = "In one sentence, what does it mean to earmark money?";
  const req = await x402Quote(request, question, client.address);
  const header = await xPayment(req, client);
  const { signature } = unb64(header).payload;
  const x = req.extra;
  const params = {
    customer: client.address,
    promptHash: x.promptHash as Hex,
    sellers: x.sellerSet.map((a: string) => getAddress(a)),
    price: BigInt(req.maxAmountRequired),
    maxUpstream: BigInt(x.maxUpstream),
    expiry: BigInt(x.expiry),
    salt: x.salt as Hex,
  };
  // someone with no app key copies the signed payment and gets it mined first
  const bystander = await thirdParty();
  const frontrun = await bystander.writeContract({
    address: getAddress(req.payTo),
    abi: vaultAbi,
    functionName: "payAndOpen",
    args: [params, { validAfter: 0n, validBefore: BigInt(x.expiry), signature }],
  });
  expect((await chain.waitForTransactionReceipt({ hash: frontrun })).status).toBe("success");

  const r = await request.post("/api/x402/ask", { data: { question, payer: client.address }, headers: { "X-PAYMENT": header }, timeout: 170_000 });
  const body = await r.json();
  expect(r.status(), JSON.stringify(body)).toBe(200);
  expect(body.requestId).toBe(requestIdOf(req, client.address));
  expect(body.transactions.payAndOpen).toBe(frontrun);
  expect(body.final).toBe("answered");
  expect(body.transactions.settle.kind).toBe("closed");
  expect(body.pnl.balanced).toBe(true);
});
