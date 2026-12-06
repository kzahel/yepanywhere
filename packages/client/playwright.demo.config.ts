/**
 * The static interactive demo (yepanywhere.com/demo/, plan 202 step 6).
 * Builds the demo bundle once and serves it from a local static server; no
 * YA server is involved.
 *
 *   pnpm --filter @yep-anywhere/client test:e2e:demo
 */
import { randomUUID } from "node:crypto";
import { defineConfig } from "@playwright/test";

if (process.env.NO_COLOR) delete process.env.NO_COLOR;
process.env.YEP_E2E_RESULTS_DIR ??= `test-results/${randomUUID()}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "demo.spec.ts",
  outputDir: process.env.YEP_E2E_RESULTS_DIR,
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  globalSetup: "./e2e/demo-global-setup.ts",
  use: {
    launchOptions: { chromiumSandbox: true },
    trace: { mode: "retain-on-failure", snapshots: false, screenshots: false },
    screenshot: "only-on-failure",
    actionTimeout: 10_000,
    serviceWorkers: "block",
  },
});
