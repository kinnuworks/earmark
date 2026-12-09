import { test, expect } from "@playwright/test";

// Full-page screenshots of the first screens after a real run, for the README and reviews.
// Saved under test-results/shots (git-ignored).
const out = (name: string) => `test-results/shots/${name}.png`;

test("shots: home before and after a paid question", async ({ page }) => {
  const question = "What is 100 US dollars in euros today?";
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "idle");
  await page.getByTestId("question").fill(question);
  await page.getByTestId("get-quote").click();
  await expect(page.getByTestId("quote")).toBeVisible();
  await page.screenshot({ path: out("home-quote"), fullPage: true });
  await page.getByTestId("pay").click();
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-state", "answered", { timeout: 150_000 });
  await page.screenshot({ path: out("home-answered"), fullPage: true });
  // the first screen a judge meets: a closed request now exists on chain, so the
  // "Last paid question" card must show it
  await page.goto("/");
  await expect(page.getByTestId("ask-app")).toHaveAttribute("data-recent", "shown");
  await expect(page.getByTestId("recent-question")).toContainText(question);
  await page.screenshot({ path: out("home-first-screen") });
});

test("shots: attack page after the steal-key run", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/attack");
  await expect(page.getByTestId("steal-panel-run")).toBeVisible();
  await page.screenshot({ path: out("attack-first-screen") });
  const panel = page.getByTestId("steal-panel");
  await page.getByTestId("steal-panel-run").click();
  await expect(panel.getByTestId("steal-panel-verdict")).toBeVisible({ timeout: 150_000 });
  await expect(panel.getByTestId("attempt-allowed-label")).toBeVisible();
  await page.screenshot({ path: out("attack-after-run"), fullPage: true });
});
