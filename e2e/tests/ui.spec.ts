import type { Page } from "@playwright/test";
import { ANVIL_ACCOUNTS, WEB_BASE_URL, expect, test, uniqueSuffix } from "../src/helpers.js";

interface PageErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
  unauthorizedResponses: Array<{ url: string; status: number }>;
  paymentRequiredResponses: Array<{ url: string; status: number }>;
}

function attachErrorTrackers(page: Page): PageErrorTracker {
  const tracker: PageErrorTracker = {
    consoleErrors: [],
    pageErrors: [],
    serverErrors: [],
    unauthorizedResponses: [],
    paymentRequiredResponses: [],
  };

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      tracker.consoleErrors.push(msg.text());
    }
  });

  page.on("pageerror", (err) => {
    tracker.pageErrors.push(err.message);
  });

  page.on("response", (res) => {
    if (res.status() >= 500) {
      tracker.serverErrors.push({ url: res.url(), status: res.status() });
    }
    if (res.status() === 401) {
      tracker.unauthorizedResponses.push({ url: res.url(), status: res.status() });
    }
    if (res.status() === 402) {
      tracker.paymentRequiredResponses.push({ url: res.url(), status: res.status() });
    }
  });

  return tracker;
}

function assertCleanTracker(tracker: PageErrorTracker, route: string): void {
  expect(
    tracker.pageErrors,
    `Uncaught pageerror on ${route}: ${tracker.pageErrors.join(" | ")}`,
  ).toEqual([]);
  expect(
    tracker.serverErrors,
    `HTTP 5xx response on ${route}: ${JSON.stringify(tracker.serverErrors)}`,
  ).toEqual([]);
  expect(
    tracker.consoleErrors,
    `console.error on ${route}: ${tracker.consoleErrors.join(" | ")}`,
  ).toEqual([]);
}

test.describe("Browser UI & Console-Error-Free E2E", () => {
  test("renders all key routes without console.error, pageerror, or HTTP 5xx", async ({ page }) => {
    const tracker = attachErrorTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[0].address },
    });
    expect(loginRes.ok()).toBe(true);

    const routes = [
      "/",
      "/projects/juniwick-planets",
      "/projects/juniwick-planets/forks",
      "/projects/eyes-of-a-squirrel",
      "/bounties",
      "/curations",
      "/governance/provenance",
      "/dashboard/payouts",
      "/notifications",
      "/publish",
      "/checkout/success",
      "/checkout/cancel?slug=coral-drift",
    ];

    for (const route of routes) {
      await page.goto(route, { waitUntil: "networkidle" });
      const bodyText = await page.locator("body").innerText();
      expect(bodyText.trim().length, `Expected non-empty content on ${route}`).toBeGreaterThan(40);
      expect(bodyText).not.toMatch(/Application error: a client-side exception/i);
    }

    assertCleanTracker(tracker, "all-key-routes");
  });

  test("Discovery catalog (/): displays hero, ranked projects, excludes parasites, and supports search filtering", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);
    await page.goto("/", { waitUntil: "networkidle" });

    await expect(page.locator("h1")).toHaveCount(1);
    const bodyText = await page.locator("body").innerText();
    expect(bodyText).toMatch(/Coral Drift/i);
    expect(bodyText).toMatch(/Whale Slam/i);
    expect(bodyText).toMatch(/Juniwick Planets/i);
    expect(bodyText).toMatch(/Eyes of a Squirrel/i);
    expect(bodyText).not.toMatch(/coral-reef-rip/i);
    expect(bodyText).not.toMatch(/Iron Hollow|Neon Hollow|Void Engine/i);

    const searchInput = page
      .locator('input[type="search"], input[placeholder*="Search" i], input[name="q"]')
      .first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill("Juniwick");
    await page.waitForTimeout(400);
    await expect(page.locator("body")).toContainText(/Juniwick Planets/i);

    assertCleanTracker(tracker, "/");
  });

  test("Project Hub (/projects/juniwick-planets): shows tiers, 60/25/15 split, and completes Card checkout without HTTP 402", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[4].address },
    });
    expect(loginRes.ok()).toBe(true);

    await page.goto("/projects/juniwick-planets", { waitUntil: "networkidle" });

    const body = page.locator("body");
    await expect(body).toContainText(/Juniwick Planets/i);
    await expect(body).toContainText(/60(\.0+)?%/);
    await expect(body).toContainText(/25(\.0+)?%/);
    await expect(body).toContainText(/15(\.0+)?%/);
    await expect(body).toContainText(/USDC/i);

    const splitSection = page.locator("section").filter({
      has: page.getByRole("heading", { name: /^Revenue Split$/i }),
    });
    await expect(splitSection).toBeVisible();
    await expect(splitSection).toContainText(/0x[a-fA-F0-9]{4}/);
    await expect(splitSection).toContainText(/CREATOR/);
    await expect(splitSection).toContainText(/UPSTREAM/);

    // Trigger Card donation checkout flow
    const donateBtn = page.getByRole("button", { name: /^Donate$/i });
    await expect(donateBtn).toBeVisible();
    await donateBtn.click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveCount(1);
    await expect(dialog.locator("h1")).toHaveCount(0);

    const cardLabel = dialog.locator("label", { hasText: /^Card$/i });
    await expect(cardLabel).toBeVisible();
    await cardLabel.click();

    const payBtn = dialog.getByRole("button", { name: /^Pay /i });
    await expect(payBtn).toBeVisible();
    await payBtn.click();

    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('[role="status"]').first()).toContainText(/Donated/i);
    expect(
      tracker.paymentRequiredResponses,
      `Unexpected HTTP 402 during Demo Card checkout: ${JSON.stringify(tracker.paymentRequiredResponses)}`,
    ).toEqual([]);

    assertCleanTracker(tracker, "/projects/juniwick-planets");
  });

  test("Publish (/publish): validates license & agentContext fields and submits without AbiEncodingBytesSizeMismatchError", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

    await page.goto("/publish", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);

    const slug = uniqueSuffix("ui-pub");
    await page.locator("#pub-slug").fill(slug);
    await page.locator("#pub-title").fill("UI Published Sandbox");
    await page.locator("#pub-engine").fill("Godot 4");
    await page.locator("#pub-lang").fill("GDScript");
    await page.locator("#pub-gh-owner").fill("nora-reef");
    await page.locator("#pub-gh-repo").fill(slug);
    await page.locator("#pub-license").selectOption("MIT");
    await page
      .locator("#pub-desc")
      .fill("Playable Godot 4 roguelike published through the E2E UI wizard.");
    await page.locator("#pub-entrypoint").fill("project.godot");
    await page.locator("#pub-build-cmd").fill("godot --headless --export-release");
    await page.locator("#pub-test-cmd").fill("godot --headless --quit");
    await page.locator("#pub-arch-notes").fill("Modular Godot 4 scene tree with mod loader.");
    await page.locator("#pub-mod-hooks").fill("mods/, scripts/hooks.gd");

    const submitBtn = page.getByRole("button", { name: /^Continue$/i });
    await expect(submitBtn).toBeEnabled();
    await submitBtn.click();

    await expect(page.getByText(/Unlock Public Discovery for/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("body")).not.toContainText(/AbiEncodingBytesSizeMismatchError/i);

    assertCleanTracker(tracker, "/publish");
  });

  test("Guest /dashboard/payouts has zero 401 console errors, and UI Dev Login persists across reload", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // Guest state on /dashboard/payouts must not emit 401 requests or console errors
    await page.goto("/dashboard/payouts", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/Sign in for payouts/i);
    expect(tracker.unauthorizedResponses).toEqual([]);
    assertCleanTracker(tracker, "/dashboard/payouts (guest)");

    // Open Sign In modal, verify DialogModal heading is <h2>, sign in via Local Test Account
    const signInBtn = page.locator("header").getByRole("button", { name: /SIGN IN/i });
    await expect(signInBtn).toBeVisible();
    await signInBtn.click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveCount(1);
    await expect(dialog.locator("h1")).toHaveCount(0);

    const noraPresetBtn = dialog.getByRole("button", { name: /Nora — Coral Drift/i }).first();
    await expect(noraPresetBtn).toBeVisible();
    await noraPresetBtn.click();

    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("header")).toContainText(/0x709/i);

    // Auth persists across full page reload
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.locator("header")).toContainText(/0x709/i);

    assertCleanTracker(tracker, "/dashboard/payouts (auth persistence)");
  });

  test("Forks & Agents Hub (/projects/juniwick-planets/forks): renders React Flow DAG nodes and Agent Context Pack", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);
    await page.goto("/projects/juniwick-planets/forks", { waitUntil: "networkidle" });

    const reactFlowContainer = page.locator(".react-flow");
    await expect(reactFlowContainer).toBeVisible();
    const dagNodes = page.locator(".react-flow__node");
    await expect(dagNodes.first()).toBeVisible();
    expect(await dagNodes.count()).toBeGreaterThanOrEqual(3);

    const agentTab = page.getByRole("tab", { name: /Agent/i });
    await expect(agentTab).toBeVisible();
    await agentTab.click();

    const body = page.locator("body");
    await expect(body).toContainText(/forkplay\.json/i);
    await expect(body).toContainText(/juniwick-planets/i);

    const copyBtn = page.getByRole("button", { name: /Copy/i }).first();
    await expect(copyBtn).toBeVisible();

    assertCleanTracker(tracker, "/projects/juniwick-planets/forks");
  });

  test("Bounties, Curations & Governance Provenance pages display seeded demo world data", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    await page.goto("/bounties", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/Volumetric God-Rays/i);
    await expect(page.locator("body")).toContainText(/\$(500|1,000)(\.00)?\s*USDC/i);

    const firstBountyLink = page
      .locator('a[href^="/bounties/"]')
      .filter({ hasText: /Volumetric God-Rays/i })
      .first();
    await expect(firstBountyLink).toBeVisible();
    await firstBountyLink.click();
    await page.waitForLoadState("networkidle");
    await expect(page.locator("body")).toContainText(/AI-Agent|Agent/i);

    await page.goto("/curations", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/Opus 5\.6 Showcase|Curat/i);

    await page.goto("/governance/provenance", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/coral-reef-rip|SUSPECTED_PARASITE|Parasite/i);

    assertCleanTracker(tracker, "bounties-curations-governance");
  });

  test("Responsive layout: zero horizontal overflow at 360x844, 390x844, and 1024x800", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);
    const viewports = [
      { width: 360, height: 844 },
      { width: 390, height: 844 },
      { width: 1024, height: 800 },
    ];
    const routes = ["/", "/projects/juniwick-planets", "/projects/juniwick-planets/forks"];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      for (const route of routes) {
        await page.goto(route, { waitUntil: "networkidle" });
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(
          overflow.scrollWidth,
          `Horizontal overflow on ${route} at ${vp.width}x${vp.height}: scrollWidth=${overflow.scrollWidth} > clientWidth=${overflow.clientWidth}`,
        ).toBeLessThanOrEqual(overflow.clientWidth);
      }
    }

    assertCleanTracker(tracker, "responsive-overflow");
  });

  test("Accessibility & typography invariants: single <h1> per page and JetBrains Mono loaded", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);
    const routes = [
      "/",
      "/projects/juniwick-planets",
      "/projects/juniwick-planets/forks",
      "/bounties",
      "/curations",
      "/publish",
      "/dashboard/payouts",
    ];

    for (const route of routes) {
      await page.goto(route, { waitUntil: "networkidle" });
      const h1Count = await page.locator("h1").count();
      expect(h1Count, `Expected exactly 1 <h1> on ${route}, got ${h1Count}`).toBe(1);
    }

    await page.goto("/", { waitUntil: "networkidle" });
    const fontInfo = await page.evaluate(async () => {
      await document.fonts.ready;
      const loadedFamilies = Array.from(document.fonts)
        .filter((f) => f.status === "loaded")
        .map((f) => f.family);
      const monoEl = document.querySelector(".font-mono");
      const computedMono = monoEl ? getComputedStyle(monoEl).fontFamily : "";
      return { loadedFamilies, computedMono };
    });

    const hasJetBrains =
      fontInfo.loadedFamilies.some((f) => f.toLowerCase().includes("jetbrains")) ||
      fontInfo.computedMono.toLowerCase().includes("jetbrains");
    expect(
      hasJetBrains,
      `Expected JetBrains Mono in document.fonts or computed font-mono (loaded=${JSON.stringify(fontInfo.loadedFamilies)}, computed=${fontInfo.computedMono})`,
    ).toBe(true);

    await expect(page.locator("body")).toBeVisible();
    assertCleanTracker(tracker, "a11y-and-fonts");
  });

  test("Checkout callback routes (/checkout/success and /checkout/cancel) render cleanly", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    await page.goto("/checkout/cancel?slug=coral-drift", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("h1")).toContainText(/Checkout Cancelled/i);
    await expect(page.locator('a[href="/projects/coral-drift"]')).toBeVisible();

    await page.goto("/checkout/success", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("h1")).toContainText(/Missing Session/i);

    assertCleanTracker(tracker, "checkout-callbacks");
  });
});
