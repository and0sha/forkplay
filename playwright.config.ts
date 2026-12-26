import { defineConfig, devices } from "@playwright/test";

const WEB_BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const API_BASE_URL = process.env.E2E_API_URL ?? "http://127.0.0.1:3001";
const SKIP_WEBSERVER = process.env.E2E_SKIP_WEBSERVER === "true";
const PNPM_CMD = process.platform === "win32" ? "pnpm.cmd" : "pnpm";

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
                RATE_LIMIT_MAX: "10000",
              }).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
            ),
          },
          {
            command: `${PNPM_CMD} --filter @forkplay/web start`,
            url: WEB_BASE_URL,
            reuseExistingServer: !process.env.CI,
            timeout: 120_000,
          },
        ],
      }),
});
