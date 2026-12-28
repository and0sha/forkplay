import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

const WEB_BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const API_BASE_URL = process.env.E2E_API_URL ?? "http://127.0.0.1:3001";
const SKIP_WEBSERVER = process.env.E2E_SKIP_WEBSERVER === "true";
const PNPM_CMD = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const START_WEB_SCRIPT = path.resolve(__dirname, "e2e/src/start-web.mjs");
const E2E_SANDBOX_URL = process.env.SANDBOX_PUBLIC_URL ?? "http://127.0.0.1:3001";
const E2E_API_PUBLIC_URL = process.env.API_PUBLIC_URL ?? "http://localhost:3001";
const E2E_WEB_PUBLIC_URL = process.env.WEB_PUBLIC_URL ?? "http://localhost:3000";
const E2E_RPC_URL = process.env.E2E_RPC_URL ?? process.env.RPC_URL ?? "http://127.0.0.1:8545";

export default defineConfig({
  testDir: "./e2e/tests",
  outputDir: "./e2e/test-results",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"], ["html", { outputFolder: "./e2e/playwright-report", open: "never" }]],
  use: {
    baseURL: WEB_BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  ...(SKIP_WEBSERVER
    ? {}
    : {
        webServer: [
          {
            command: `${PNPM_CMD} --filter @forkplay/api start`,
            url: `${API_BASE_URL}/api/health`,
            reuseExistingServer: !process.env.CI,
            timeout: 120_000,
            env: Object.fromEntries(
              Object.entries({
                ...process.env,
                SANDBOX_PUBLIC_URL: E2E_SANDBOX_URL,
                API_PUBLIC_URL: E2E_API_PUBLIC_URL,
                WEB_PUBLIC_URL: E2E_WEB_PUBLIC_URL,
                RPC_URL: E2E_RPC_URL,
                RATE_LIMIT_MAX: "10000",
              }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
            ),
          },
          {
            command: `node "${START_WEB_SCRIPT}"`,
            url: WEB_BASE_URL,
            reuseExistingServer: !process.env.CI,
            timeout: 180_000,
            env: Object.fromEntries(
              Object.entries({
                ...process.env,
                SANDBOX_PUBLIC_URL: E2E_SANDBOX_URL,
                NEXT_PUBLIC_SANDBOX_URL: process.env.NEXT_PUBLIC_SANDBOX_URL ?? E2E_SANDBOX_URL,
                API_PUBLIC_URL: E2E_API_PUBLIC_URL,
                NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL ?? E2E_API_PUBLIC_URL,
                API_INTERNAL_URL: process.env.API_INTERNAL_URL ?? API_BASE_URL,
                RPC_URL: E2E_RPC_URL,
                NEXT_PUBLIC_RPC_URL: process.env.NEXT_PUBLIC_RPC_URL ?? E2E_RPC_URL,
              }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
            ),
          },
        ],
      }),
});
