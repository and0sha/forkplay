import type { Page } from "@playwright/test";
import { ANVIL_ACCOUNTS, WEB_BASE_URL, expect, test } from "../src/helpers.js";

interface PageErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
  unauthorizedResponses: Array<{ url: string; status: number }>;
}

function attachErrorTrackers(page: Page): PageErrorTracker {
  const tracker: PageErrorTracker = {
    consoleErrors: [],
    pageErrors: [],
    serverErrors: [],
    unauthorizedResponses: [],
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
  });

  return tracker;
}

function assertCleanTracker(tracker: PageErrorTracker, context: string): void {
  expect(
    tracker.pageErrors,
    `Uncaught pageerror in ${context}: ${tracker.pageErrors.join(" | ")}`,
  ).toEqual([]);
  expect(
    tracker.serverErrors,
    `HTTP 5xx in ${context}: ${JSON.stringify(tracker.serverErrors)}`,
  ).toEqual([]);
  expect(
    tracker.consoleErrors,
    `console.error in ${context}: ${tracker.consoleErrors.join(" | ")}`,
  ).toEqual([]);
}

test.describe("Scenario 7 — Telegram @wallet, Recommendations & Abstract Similarity Search", () => {
  test("Guest & signed-in /wallet flow: Demo @wallet connect, recipient search, P2P transfer & notification", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // 1. Guest visit to /wallet must emit zero 401s and zero console errors
    await page.goto("/wallet", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("h1")).toContainText(/^Wallet$/i);
    await expect(page.getByRole("button", { name: /Tribute/i }).first()).toBeVisible();
    expect(tracker.unauthorizedResponses).toEqual([]);

    // 2. Connect Demo @wallet (@nora_ton)
    const noraDemoBtn = page.getByRole("button", { name: /^@nora_ton \(Nora\)$/i });
    await expect(noraDemoBtn).toBeVisible();
    await noraDemoBtn.click();

    await expect(page.locator("body")).toContainText(/@nora_ton/i);
    await expect(page.locator("body")).toContainText(/[EU]Q[A-Za-z0-9_-]{4,}/);

    // 3. Search recipient @sol_ton and select pill
    const recipientInput = page.locator("#wallet-recipient-search");
    await recipientInput.fill("sol");
    const solPill = page
      .locator('[aria-label="Matching recipients"] button', { hasText: /@sol_ton/i })
      .first();
    await expect(solPill).toBeVisible();
    await solPill.click();

    // 4. Fill transfer details & submit (omit unrelated projectSlug for non-creator P2P tip per R3-SEC-HIGH-04)
    await page.locator("#transfer-amount").fill("7.5");
    await page.locator("#transfer-memo").fill("Scenario 7 E2E Telegram Wallet Tip");

    const sendBtn = page.getByRole("button", { name: /^Send$/i });
    await expect(sendBtn).toBeEnabled();
    await sendBtn.click();

    // 5. Confirm Transfer
    const confirmDemoBtn = page.getByRole("button", { name: /^Confirm$/i }).first();
    await expect(confirmDemoBtn).toBeVisible({ timeout: 15_000 });
    await confirmDemoBtn.click();

    await expect(page.locator('[role="status"]').first()).toContainText(/Confirmed 7\.5/i, {
      timeout: 15_000,
    });
    const ledgerTable = page.locator(".table-wrapper");
    await expect(ledgerTable).toContainText(/CONFIRMED/i);
    await expect(ledgerTable).toContainText(/7\.5/i);
    await expect(ledgerTable).toContainText(/@sol_ton/i);

    assertCleanTracker(tracker, "/wallet P2P transfer");

    // 6. Sign in as Bob and verify CRYPTO_TRANSFER_RECEIVED notification
    const bobLoginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[2].address },
    });
    expect(bobLoginRes.ok()).toBe(true);

    await page.goto("/notifications", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/Crypto Transfer Received|7\.5/i);
    assertCleanTracker(tracker, "/notifications for recipient");
  });

  test("Home page (/): Recommended For You adapts on Like/Dismiss, and EN/RU Abstract Similarity Search works", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);

    // 1. Recommended For You section renders cards & reason chips
    const recSection = page.locator('section[aria-labelledby="recommended-heading"]');
    await expect(recSection).toBeVisible();
    const firstRecCard = recSection.locator("article").first();
    await expect(firstRecCard).toBeVisible();

    const firstRecTitle = (await firstRecCard.locator("h3").innerText()).trim();
    expect(firstRecTitle.length).toBeGreaterThan(2);

    // Like first recommendation -> remains clean & adapts
    const likeBtn = firstRecCard.getByRole("button", { name: /^Like$/i });
    await expect(likeBtn).toBeVisible();
    await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes("/api/recommendations") && r.request().method() === "GET",
      ),
      likeBtn.click(),
    ]);

    // Dismiss second recommendation -> dismissed game is suppressed from Recommended For You
    const secondRecCard = recSection.locator("article").nth(1);
    if ((await secondRecCard.count()) > 0) {
      const dismissedTitle = (await secondRecCard.locator("h3").innerText()).trim();
      const dismissBtn = secondRecCard.getByRole("button", { name: /^Dismiss$/i });
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes("/api/recommendations") && r.request().method() === "GET",
        ),
        dismissBtn.click(),
      ]);
      await expect(async () => {
        const recTitlesAfter = await recSection.locator("article h3").allInnerTexts();
        expect(recTitlesAfter.map((t) => t.trim())).not.toContain(dismissedTitle);
      }).toPass({ timeout: 10_000 });
    }

    // 2. Switch Catalog to SEMANTIC mode — English query
    const abstractBtn = page.getByRole("button", { name: /^SEMANTIC$/i });
    await expect(abstractBtn).toBeVisible();
    await abstractBtn.click();

    const searchInput = page.locator("#catalog-q");
    await searchInput.fill("cozy pastel mini-planet builder");
    const catalogSection = page.locator("#catalog");
    await expect(catalogSection).toContainText(/Juniwick Planets/i, { timeout: 15_000 });
    await expect(catalogSection).toContainText(/%\s*(Visual\s+)?Match/i);

    // 3. Russian abstract query
    await searchInput.fill("лес глазами белки на python");
    await expect(catalogSection).toContainText(/Eyes of a Squirrel/i, { timeout: 15_000 });
    await expect(catalogSection).toContainText(/%\s*(Visual\s+)?Match/i);

    // 4. Switch back to KEYWORD mode and verify standard keyword filter still works
    await page.getByRole("button", { name: /^KEYWORD$/i }).click();
    await searchInput.fill("Whale");
    await expect(catalogSection).toContainText(/Whale Slam/i, { timeout: 15_000 });

    assertCleanTracker(tracker, "/ recommendations & semantic search");
  });

  test("Project Hub (/projects/coral-drift): Similar, @wallet, Tribute subscription/donation & Like/Save interactions", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[2].address },
    });
    expect(loginRes.ok()).toBe(true);

    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);

    // Similar sidebar panel
    const similarPanel = page.locator('section[aria-labelledby="similar-projects-heading"]');
    await expect(similarPanel).toBeVisible();
    await expect(similarPanel).toContainText(/%/);

    // Concise @wallet CTA (annotated Direct 0% split) & consolidated Tribute inside Checkout modal (UX-MED-04)
    const walletLink = page.getByRole("link", { name: /^@wallet$/i });
    await expect(walletLink).toBeVisible();
    const href = await walletLink.getAttribute("href");
    expect(href).toContain("/wallet?");
    expect(href).toContain("project=coral-drift");
    await expect(page.locator("body")).toContainText(/Direct \(0% split\)/i);

    // Tribute donation via consolidated Checkout modal
    await page.getByRole("button", { name: /^Donate$/i }).click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await dialog.locator("label", { hasText: /^Tribute$/i }).click();
    await expect(dialog.getByRole("link", { name: /@tribute/i })).toBeVisible();
    await dialog.getByRole("button", { name: /^Tribute /i }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('[role="status"]').first()).toContainText(/via Tribute/i);

    // Like & Save toggles (handle already-active persistent state cleanly)
    const likeBtn = page.getByRole("button", { name: /^Like(d)?$/i }).first();
    const initialLiked = (await likeBtn.getAttribute("aria-pressed")) === "true";
    await likeBtn.click();
    await expect(likeBtn).toHaveAttribute("aria-pressed", initialLiked ? "false" : "true");
    await expect(likeBtn).toHaveAccessibleName(initialLiked ? /^Like$/i : /^Liked$/i);
    if (initialLiked) {
      await likeBtn.click();
      await expect(likeBtn).toHaveAttribute("aria-pressed", "true");
    }

    const saveBtn = page.getByRole("button", { name: /^Save(d)?$/i }).first();
    const initialSaved = (await saveBtn.getAttribute("aria-pressed")) === "true";
    await saveBtn.click();
    await expect(saveBtn).toHaveAttribute("aria-pressed", initialSaved ? "false" : "true");
    await expect(saveBtn).toHaveAccessibleName(initialSaved ? /^Save$/i : /^Saved$/i);
    if (initialSaved) {
      await saveBtn.click();
      await expect(saveBtn).toHaveAttribute("aria-pressed", "true");
    }

    assertCleanTracker(tracker, "/projects/iron-hollow");
  });

  test("Responsive zero horizontal overflow on /wallet and / at 360x844 and 1024x800 (guest & signed-in)", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);
    const viewports = [
      { width: 360, height: 844 },
      { width: 390, height: 844 },
      { width: 1024, height: 800 },
    ];
    const routes = ["/", "/wallet"];

    // Guest pass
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
          `Guest overflow on ${route} at ${vp.width}x${vp.height}: ${overflow.scrollWidth} > ${overflow.clientWidth}`,
        ).toBeLessThanOrEqual(overflow.clientWidth);
      }
    }

    // Signed-in pass (verifies 7-pill Navbar + yellow address pill fits cleanly at 1024x800)
    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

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
          `Signed-in overflow on ${route} at ${vp.width}x${vp.height}: ${overflow.scrollWidth} > ${overflow.clientWidth}`,
        ).toBeLessThanOrEqual(overflow.clientWidth);
      }
    }

    assertCleanTracker(tracker, "responsive-overflow-scenario7");
  });
});
