import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator } from "@playwright/test";

function units(text: string): bigint {
  const m = text.match(/(-?\d+)\.(\d{6}) tUSD8/);
  if (!m) throw new Error(`no tUSD8 amount in "${text}"`);
  return BigInt(m[1]) * 1_000_000n + BigInt(m[2]);
}

async function amount(l: Locator) {
  return units((await l.textContent()) ?? "");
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
  await expect(panel.getByTestId("steal-panel-verdict")).toHaveAttribute("data-blocked", "true", { timeout: 150_000 });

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
  await expect(panel.getByTestId("inject-panel-verdict")).toHaveAttribute("data-blocked", "true", { timeout: 150_000 });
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
