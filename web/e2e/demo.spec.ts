import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";
import { encodeAbiParameters, getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";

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
  for (const s of ["idle", "quoting", "paying", "working", "answered", "refused", "error", "relayer-out-of-gas"]) {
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
    expect(a.extra.sellerSet).toHaveLength(2);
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
