import { defineConfig, devices } from "@playwright/test";

// Run through scripts/e2e.sh, which starts the anvil fork and deploys a fresh vault first.
export default defineConfig({
  testDir: "./e2e",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3311",
    video: "on",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npx next dev -p 3311",
    url: "http://localhost:3311/api/status",
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
