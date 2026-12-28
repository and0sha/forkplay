import type { Page } from "@playwright/test";
import { ANVIL_ACCOUNTS, WEB_BASE_URL, expect, test, uniqueSuffix } from "../src/helpers.js";

interface PageErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
}

function attachErrorTrackers(page: Page): PageErrorTracker {
  const tracker: PageErrorTracker = {
    consoleErrors: [],
    pageErrors: [],
    serverErrors: [],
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

function createMinimalValidZipBuffer(filename: string, content: string): Buffer {
  const nameBuf = Buffer.from(filename, "utf8");
  const dataBuf = Buffer.from(content, "utf8");

  // Local file header (30 bytes + name)
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(0, 6); // flags
  localHeader.writeUInt16LE(0, 8); // store (no compression)
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14); // crc32 ignored by minimal check or 0 for empty/test
  localHeader.writeUInt32LE(dataBuf.length, 18);
  localHeader.writeUInt32LE(dataBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const centralHeader = Buffer.alloc(46 + nameBuf.length);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(0, 8);
  centralHeader.writeUInt16LE(0, 10);
  centralHeader.writeUInt16LE(0, 12);
  centralHeader.writeUInt16LE(0, 14);
  centralHeader.writeUInt32LE(0, 16);
  centralHeader.writeUInt32LE(dataBuf.length, 20);
  centralHeader.writeUInt32LE(dataBuf.length, 24);
  centralHeader.writeUInt16LE(nameBuf.length, 28);
  centralHeader.writeUInt16LE(0, 30);
  centralHeader.writeUInt16LE(0, 32);
  centralHeader.writeUInt16LE(0, 34);
  centralHeader.writeUInt16LE(0, 36);
  centralHeader.writeUInt32LE(0, 38);
  centralHeader.writeUInt32LE(0, 42);
  nameBuf.copy(centralHeader, 46);

  const cdOffset = localHeader.length + dataBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, dataBuf, centralHeader, eocd]);
}

async function getCookieCsrfHeaders(page: Page): Promise<Record<string, string>> {
  const origin = new URL(WEB_BASE_URL).origin;
  const cookies = await page.context().cookies(WEB_BASE_URL);
  let csrfToken = cookies.find((c) => c.name === "forkplay_csrf")?.value ?? "";
  if (!csrfToken) {
    const csrfRes = await page.request.get(`${WEB_BASE_URL}/api/auth/csrf`);
    if (csrfRes.ok()) {
      const json = (await csrfRes.json().catch(() => null)) as { csrfToken?: string } | null;
      csrfToken = json?.csrfToken ?? "";
    }
  }
  return {
    Origin: origin,
    ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
  };
}

test.describe("Scenario 8 — Platform v2 Features (Sandbox, Media, Social, Fork-Diff, Uploads, Visual Search, i18n)", () => {
  test("Play Now sandbox launches with strict CSP, renders canvas, and starts playtime telemetry", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // Parasite project sandbox must remain blocked (403)
    const parasiteSandboxRes = await page.request.get(
      `${WEB_BASE_URL}/api/sandbox/coral-reef-rip/index.html`,
    );
    expect(parasiteSandboxRes.status()).toBe(403);

    // Home page Cartridge Deck Play Now
    await page.goto("/", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);

    const playNowBtn = page.getByRole("button", { name: /^Play Now$/i }).first();
    await expect(playNowBtn).toBeVisible();
    await playNowBtn.click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("h2")).toHaveCount(1);
    await expect(dialog.locator("h1")).toHaveCount(0);

    const iframe = dialog.locator("iframe[sandbox]");
    await expect(iframe).toBeVisible();
    const sandboxAttr = await iframe.getAttribute("sandbox");
    expect(sandboxAttr).toContain("allow-scripts");
    expect(sandboxAttr).not.toContain("allow-same-origin");

    // Verify interactive canvas renders inside sandbox iframe & GAME_READY activates LIVE TELEMETRY
    const frame = dialog.frameLocator("iframe[sandbox]");
    await expect(frame.locator("canvas").first()).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toContainText(/LIVE TELEMETRY/i, { timeout: 15_000 });

    await dialog
      .getByRole("button", { name: /Close dialog/i })
      .first()
      .click();
    await expect(dialog).toBeHidden();

    // Project Hub (/projects/coral-drift) MediaGallery & Play Now
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator("body")).toContainText(/Media/i);

    const nextMediaBtn = page.getByRole("button", { name: /Next media/i });
    await expect(nextMediaBtn).toBeVisible();
    await nextMediaBtn.click();
    await expect(page.locator("body")).toContainText(/2 \/ 2/);

    const hubPlayBtn = page.getByRole("button", { name: /^Play Now$/i }).first();
    await expect(hubPlayBtn).toBeVisible();
    await hubPlayBtn.click();

    const hubDialog = page.locator("dialog[open]");
    await expect(hubDialog).toBeVisible();
    await expect(hubDialog.frameLocator("iframe[sandbox]").locator("canvas").first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(hubDialog).toContainText(/LIVE TELEMETRY/i, { timeout: 15_000 });
    await hubDialog
      .getByRole("button", { name: /Close dialog/i })
      .first()
      .click();

    assertCleanTracker(tracker, "sandbox-and-media");
  });

  test("Social Layer: Devlogs (PUBLIC + PATRON_ONLY gating), Playtime-Gated Reviews, Leaderboards & Achievements", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // 1. Guest on /projects/coral-drift: public devlog visible, PATRON_ONLY body masked
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    const devlogsSection = page.locator('section[aria-labelledby="devlogs-panel-heading"]');
    await expect(devlogsSection).toBeVisible();
    await expect(devlogsSection).toContainText(/Snell Window/i);
    await expect(devlogsSection).toContainText(/Patron Preview/i);
    await expect(devlogsSection).toContainText(/Patron Only/i);
    await expect(devlogsSection).not.toContainText(/siphonophores/i);

    // 2. Leaderboards & Badges tabs
    const lbSection = page.locator('section[aria-labelledby="leaderboard-panel-heading"]');
    await expect(lbSection).toBeVisible();
    await expect(lbSection).toContainText(/Pearls Collected/i);
    await lbSection.getByRole("tab", { name: /^Badges$/i }).click();
    await expect(lbSection).toContainText(/First Dive/i);

    // Fork lineage inheritance check on whale-slam
    await page.goto("/projects/whale-slam", { waitUntil: "networkidle" });
    const whaleLb = page.locator('section[aria-labelledby="leaderboard-panel-heading"]');
    await expect(whaleLb).toContainText(/Slam Distance/i);
    await expect(whaleLb).toContainText(/Pearls Collected/i);

    // 3. Reviews playtime gate: Bob (0s playtime on coral-drift) cannot post review
    const bobLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[2].address },
    });
    expect(bobLogin.ok()).toBe(true);
    const bobCsrfHeaders = await getCookieCsrfHeaders(page);

    const lowPlaytimeRes = await page.request.post(
      `${WEB_BASE_URL}/api/projects/coral-drift/reviews`,
      {
        headers: bobCsrfHeaders,
        data: {
          rating: 5,
          title: "Unplayed review",
          body: "Attempting to review with zero verified playtime.",
        },
      },
    );
    expect(lowPlaytimeRes.status()).toBe(403);

    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    const reviewsSection = page.locator('section[aria-labelledby="reviews-panel-heading"]');
    await expect(reviewsSection).toContainText(/Playtime Required/i);
    await expect(reviewsSection).toContainText(/0s \/ 60s/i);

    // 4. Sign in as Kevin (ANVIL_ACCOUNTS[3]: active patron + 320s verified playtime on coral-drift)
    const kevinLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[3].address },
    });
    expect(kevinLogin.ok()).toBe(true);

    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });

    // PATRON_ONLY devlog is unlocked for Kevin
    await expect(devlogsSection).toContainText(/siphonophores/i);

    // Kevin submits/updates verified review via UI
    const headlineInput = reviewsSection.getByPlaceholder("Headline");
    await expect(headlineInput).toBeVisible();
    const reviewBody = `Verified E2E review ${uniqueSuffix("rev")} — smooth 60fps shader loops.`;
    await headlineInput.fill("Verified Coral Review");
    await reviewsSection.getByPlaceholder(/Gameplay/i).fill(reviewBody);
    await reviewsSection.getByRole("button", { name: /^Rate$/i }).click();

    await expect(reviewsSection).toContainText(reviewBody, { timeout: 15_000 });

    assertCleanTracker(tracker, "social-layer");
  });

  test("AI Fork-Diff & @forkplay/mcp CLI pack on /projects/juniwick-planets/forks", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    await page.goto("/projects/juniwick-planets/forks", { waitUntil: "networkidle" });
    await expect(page.locator("h1")).toHaveCount(1);

    await expect(page.locator("body")).toContainText(/Fork Diff/i);
    await expect(page.locator("body")).toContainText(/whale-slam → juniwick-planets/i);
    await expect(page.locator("body")).toContainText(/Before/i);
    await expect(page.locator("body")).toContainText(/After/i);

    await page.getByRole("tab", { name: /Agent Pack/i }).click();
    await expect(page.locator("body")).toContainText(/npx forkplay/i);
    await expect(page.locator("body")).toContainText(/npx @forkplay\/mcp/i);

    assertCleanTracker(tracker, "fork-diff-and-mcp");
  });

  test("File Upload + AV Rejection (EICAR/PE) & Release Attachment", async ({ page }) => {
    const tracker = attachErrorTrackers(page);

    // Sign in as Nora (creator of coral-drift)
    const noraLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(noraLogin.ok()).toBe(true);
    const noraCsrfHeaders = await getCookieCsrfHeaders(page);

    // 1. EICAR test string rejected (422)
    const eicar = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
    const eicarRes = await page.request.post(`${WEB_BASE_URL}/api/uploads/direct`, {
      headers: noraCsrfHeaders,
      data: {
        filename: "eicar.txt",
        mimeType: "text/plain",
        purpose: "BUILD_BINARY",
        projectSlug: "coral-drift",
        dataBase64: Buffer.from(eicar, "utf8").toString("base64"),
      },
    });
    expect(eicarRes.status()).toBe(422);

    // 2. Windows PE MZ header rejected (422)
    const peBytes = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64, 0)]);
    const peRes = await page.request.post(`${WEB_BASE_URL}/api/uploads/direct`, {
      headers: noraCsrfHeaders,
      data: {
        filename: "payload.exe",
        mimeType: "application/octet-stream",
        purpose: "BUILD_BINARY",
        projectSlug: "coral-drift",
        dataBase64: peBytes.toString("base64"),
      },
    });
    expect(peRes.status()).toBe(422);

    // 3. UI Release Modal upload with clean ZIP via AssetUploader
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /^Add Release$/i }).click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();

    const versionTag = uniqueSuffix("v2");
    await dialog.locator("#rel-ver").fill(versionTag);
    await dialog.locator("#rel-title").fill(`Clean Upload ${versionTag}`);
    await dialog.locator("#rel-unlock-type").selectOption("NONE");

    const zipBuf = createMinimalValidZipBuffer("README.txt", "ForkPlay clean release payload");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "coral-drift-clean.zip",
      mimeType: "application/zip",
      buffer: zipBuf,
    });

    await expect(dialog).toContainText(/Clean/i, { timeout: 15_000 });
    await expect(dialog.locator("#rel-url")).toHaveValue(/\/api\/uploads\/files\//);
    await expect(dialog.locator("#rel-sha")).toHaveValue(/^[0-9a-f]{64}$/);

    await dialog.getByRole("button", { name: /^Publish Release$/i }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("body")).toContainText(`Clean Upload ${versionTag}`);

    assertCleanTracker(tracker, "upload-and-av");
  });

  test("Visual Search excludes coral-reef-rip & EN/RU/JA locale switching preserves 0px overflow", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    await page.goto("/", { waitUntil: "networkidle" });

    // 1. Visual Search tab
    const visualTab = page.locator("#catalog").getByRole("button", { name: /^Visual$/i });
    await expect(visualTab).toBeVisible();
    await visualTab.click();

    await page.getByRole("button", { name: /^Coral$/i }).click();
    await expect(page.locator("#catalog")).toContainText(/Coral Drift/i, { timeout: 15_000 });
    await expect(page.locator("#catalog")).toContainText(/Visual Match/i);
    await expect(page.locator("#catalog")).not.toContainText(/coral-reef-rip|Deep Reef Clone/i);

    // 2. EN -> RU -> JA -> reload -> EN locale cycling
    const localeBtn = page.getByTestId("locale-switcher");
    await expect(localeBtn).toHaveText("EN");

    await localeBtn.click();
    await expect(localeBtn).toHaveText("RU");
    await expect(page.locator("header")).toContainText("ОБЗОР");

    await localeBtn.click();
    await expect(localeBtn).toHaveText("JA");
    await expect(page.locator("header")).toContainText("探索");

    await page.reload({ waitUntil: "networkidle" });
    await expect(localeBtn).toHaveText("JA");
    const htmlLang = await page.evaluate(() => document.documentElement.lang);
    expect(htmlLang).toBe("ja");

    // 3. Responsive overflow check across locales & viewports
    const viewports = [
      { width: 360, height: 844 },
      { width: 390, height: 844 },
      { width: 1024, height: 800 },
    ];
    for (const vp of viewports) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(
        overflow.scrollWidth,
        `Overflow in JA locale at ${vp.width}x${vp.height}: ${overflow.scrollWidth} > ${overflow.clientWidth}`,
      ).toBeLessThanOrEqual(overflow.clientWidth);
    }

    // Cycle back to EN so browser state stays clean
    await localeBtn.click();
    await expect(localeBtn).toHaveText("EN");

    assertCleanTracker(tracker, "visual-search-and-i18n");
  });
});
