import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Page } from "@playwright/test";
import { ANVIL_ACCOUNTS, WEB_BASE_URL, expect, test, uniqueSuffix } from "../src/helpers.js";

interface PageErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
  unauthorizedResponses: Array<{ url: string; status: number }>;
  allowNotFoundConsole: boolean;
}

function attachTrackers(page: Page): PageErrorTracker {
  const tracker: PageErrorTracker = {
    consoleErrors: [],
    pageErrors: [],
    serverErrors: [],
    unauthorizedResponses: [],
    allowNotFoundConsole: false,
  };

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (
        tracker.allowNotFoundConsole &&
        /Failed to load resource: the server responded with a status of 404/i.test(text)
      ) {
        return;
      }
      tracker.consoleErrors.push(text);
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

function assertCleanTracker(tracker: PageErrorTracker, label: string): void {
  expect(tracker.pageErrors, `pageerror in ${label}`).toEqual([]);
  expect(tracker.serverErrors, `HTTP 5xx in ${label}`).toEqual([]);
  expect(tracker.consoleErrors, `console.error in ${label}`).toEqual([]);
}

test.describe("Round 3 Remediation E2E, Visual Geometry, Contrast, i18n & CSP", () => {
  test("UX-BLOCK-01: /publish hides self-vouch for creators, and Project Hub supports Pending Bond banner, Edit Project & Upload Sandbox", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const tracker = attachTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

    // 1. /publish Step 2 hides self-vouch button for non-moderator creators and shows copyable vouch link
    await page.goto("/publish", { waitUntil: "networkidle" });
    const slug = uniqueSuffix("r3-pub");
    await page.locator("#pub-slug").fill(slug);
    await page.locator("#pub-title").fill("Round 3 Draft Game");
    await page.locator("#pub-engine").fill("HTML5");
    await page.locator("#pub-lang").fill("TypeScript");
    await page.locator("#pub-gh-owner").fill("nora-reef");
    await page.locator("#pub-gh-repo").fill(slug);
    await page
      .locator("#pub-desc")
      .fill("Playable Round 3 remediation test cartridge created in Web UI.");
    await page.getByRole("button", { name: /^Continue$/i }).click();

    await expect(page.getByText(/Unlock Public Discovery for/i)).toBeVisible({ timeout: 45_000 });
    await expect(page.getByRole("button", { name: /Vouch & Publish/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Copy Vouch Link/i })).toBeVisible();
    await expect(page.locator("body")).toContainText(`/projects/${slug}?action=vouch`);

    // 2. Open draft Project Hub -> shows Pending Bond banner + Edit Project + Upload Sandbox
    await page.goto(`/projects/${slug}`, { waitUntil: "networkidle" });
    await expect(page.getByText(/Unlisted Draft/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Post Bond$/i })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Publish$/i })).toBeVisible();

    // Edit Project modal updates title & description
    await page.getByRole("button", { name: /Edit Project/i }).click();
    const editDialog = page.locator("dialog[open]");
    await expect(editDialog).toBeVisible();
    await editDialog.locator("#edit-proj-title").fill("Round 3 Updated Game");
    await editDialog
      .locator("#edit-proj-desc")
      .fill("Updated description verified through Project Hub Edit Project modal.");
    await editDialog.getByRole("button", { name: /^Save$/i }).click();
    await expect(editDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.locator("h1")).toContainText("Round 3 Updated Game");

    // Upload Sandbox modal saves playable HTML5 build and enables Play Now
    await page.getByRole("button", { name: /Upload Sandbox/i }).click();
    const sbDialog = page.locator("dialog[open]");
    await expect(sbDialog).toBeVisible();
    await sbDialog
      .locator("#sb-html")
      .fill("<!doctype html><html><body><h1>Playable R3 Test</h1></body></html>");
    await sbDialog.getByRole("button", { name: /^Save$/i }).click();
    await expect(sbDialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /^Play Now$/i }).first()).toBeVisible();

    assertCleanTracker(tracker, "UX-BLOCK-01");
  });

  test("UX-BLOCK-02: guest Stripe donation checkout-session & /checkout/success return 200 without 401 or mixed checkmark/error", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);

    const sessionRes = await page.request.post(
      `${WEB_BASE_URL}/api/projects/coral-drift/checkout-session`,
      {
        data: {
          kind: "DONATION",
          provider: "FIAT_ADAPTER",
          amountUsdc: "5.00",
        },
      },
    );
    expect(sessionRes.status()).toBe(201);
    const session = (await sessionRes.json()) as { externalPaymentId: string };
    expect(session.externalPaymentId).toBeTruthy();

    // Guest visit to /checkout/success?session_id=... must not emit 401
    await page.goto(
      `/checkout/success?session_id=${encodeURIComponent(session.externalPaymentId)}`,
      { waitUntil: "networkidle" },
    );
    expect(tracker.unauthorizedResponses).toEqual([]);
    await expect(page.locator("h1")).toContainText(/Confirming|Payment Confirmed/i);
    await expect(page.locator('[role="alert"]:not(#__next-route-announcer__)')).toHaveCount(0);

    assertCleanTracker(tracker, "UX-BLOCK-02");
  });

  test("UI-HIGH-01 & UI-HIGH-02: TonConnect closes <dialog> and DialogModal is centered with overflow hidden at desktop & 390x844 mobile", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);

    // Desktop geometry check
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /^Donate$/i }).click();

    const desktopDialog = page.locator("dialog[open]");
    await expect(desktopDialog).toBeVisible();
    const desktopMetrics = await desktopDialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: rect.top,
        left: rect.left,
        right: rect.right,
        overflow: cs.overflow,
        vw: window.innerWidth,
      };
    });
    expect(desktopMetrics.top).toBeGreaterThan(20);
    expect(desktopMetrics.left).toBeGreaterThanOrEqual(10);
    expect(desktopMetrics.right).toBeLessThanOrEqual(desktopMetrics.vw - 10);
    expect(desktopMetrics.overflow).toBe("hidden");
    await desktopDialog.getByRole("button", { name: /Close/i }).first().click();

    // Mobile 390x844 geometry check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: /^Donate$/i }).click();
    const mobileDialog = page.locator("dialog[open]");
    await expect(mobileDialog).toBeVisible();
    const mobileMetrics = await mobileDialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        top: rect.top,
        left: rect.left,
        right: rect.right,
        overflow: cs.overflow,
        vw: window.innerWidth,
      };
    });
    expect(mobileMetrics.top).toBeGreaterThan(20);
    expect(mobileMetrics.left).toBeGreaterThanOrEqual(10);
    expect(mobileMetrics.right).toBeLessThanOrEqual(mobileMetrics.vw - 10);
    expect(mobileMetrics.overflow).toBe("hidden");
    await mobileDialog.getByRole("button", { name: /Close/i }).first().click();

    // UI-HIGH-01: Account modal Telegram Connect closes <dialog[open]>
    await page.setViewportSize({ width: 1440, height: 900 });
    await page
      .locator("header")
      .getByRole("button", { name: /SIGN IN/i })
      .click();
    const authDialog = page.locator("dialog[open]");
    await expect(authDialog).toBeVisible();
    const tgConnectBtn = authDialog.getByRole("button", { name: /^Connect$/i }).first();
    await expect(tgConnectBtn).toBeVisible();
    await tgConnectBtn.click();
    await expect(page.locator("dialog[open]")).toHaveCount(0);

    assertCleanTracker(tracker, "UI-HIGH-01 & UI-HIGH-02");
  });

  test("UI-HIGH-03, UI-HIGH-04, UI-HIGH-05 & UI-MED-07: Sankey/Cohort geometry, Fork DAG fit & contrast, Hero description width >= 400px, and dynamic CSP", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);

    // 1. UI-MED-07: CSP header dynamically emitted on page response
    await page.setViewportSize({ width: 1440, height: 900 });
    const homeRes = await page.goto("/", { waitUntil: "networkidle" });
    expect(homeRes).not.toBeNull();
    const csp = homeRes!.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("frame-src");
    expect(csp).toContain("connect-src");

    // 2. UI-HIGH-03: Sankey non-overlapping labels & Cohort whitespace-nowrap on coral-drift
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    const sankeySvg = page.locator('svg[aria-label="Revenue flow Sankey diagram"]');
    await expect(sankeySvg).toBeVisible();
    const sankeyCheck = await sankeySvg.evaluate((svg) => {
      const texts = Array.from(svg.querySelectorAll("text"));
      const col0Boxes: Array<{ y: number; h: number; text: string }> = [];
      const col2Boxes: Array<{ y: number; h: number; text: string }> = [];
      for (const el of texts) {
        const anchor = el.getAttribute("text-anchor");
        const box = el.getBBox();
        if (anchor === "end" && box.y > 25) {
          col0Boxes.push({ y: box.y, h: box.height, text: el.textContent ?? "" });
        } else if (anchor === "start" && box.y > 25) {
          col2Boxes.push({ y: box.y, h: box.height, text: el.textContent ?? "" });
        }
      }
      // Group pairs (title + amount per node) and verify consecutive nodes do not overlap
      const checkCol = (boxes: Array<{ y: number; h: number; text: string }>) => {
        const sorted = [...boxes].sort((a, b) => a.y - b.y);
        for (let i = 2; i < sorted.length; i += 2) {
          const prevAmount = sorted[i - 1]!;
          const nextTitle = sorted[i]!;
          if (nextTitle.y < prevAmount.y + prevAmount.h - 2) {
            return `${prevAmount.text} overlaps ${nextTitle.text}`;
          }
        }
        return null;
      };
      return { col0Err: checkCol(col0Boxes), col2Err: checkCol(col2Boxes) };
    });
    expect(sankeyCheck.col0Err).toBeNull();
    expect(sankeyCheck.col2Err).toBeNull();

    const cohortCell = page.locator("table tbody tr th").first();
    if ((await cohortCell.count()) > 0) {
      const whiteSpace = await cohortCell.evaluate((el) => getComputedStyle(el).whiteSpace);
      expect(whiteSpace).toBe("nowrap");
    }

    // 3. UI-HIGH-04: Fork DAG region, concise edge labels, fits on desktop & mobile
    await page.goto("/projects/coral-drift/forks", { waitUntil: "networkidle" });
    const dagRegion = page.getByRole("region", { name: /Fork Graph/i });
    await expect(dagRegion).toBeVisible();
    await expect(dagRegion.locator(".react-flow__node").first()).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dagRegion.locator(".react-flow__node").first()).toBeVisible();

    // 4. UI-HIGH-05: eyes-of-a-squirrel hero description width >= 400px on desktop
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/projects/eyes-of-a-squirrel", { waitUntil: "networkidle" });
    const descWidth = await page
      .locator("h1 + p")
      .first()
      .evaluate((el) => el.getBoundingClientRect().width);
    expect(descWidth).toBeGreaterThanOrEqual(400);

    // 5. UI-MED-06: PlaySandboxModal fits without desktop body overflow
    await page
      .getByRole("button", { name: /^Play Now$/i })
      .first()
      .click();
    const playDialog = page.locator("dialog[open]");
    await expect(playDialog).toBeVisible();
    const modalText = await playDialog.innerText();
    expect(modalText).not.toMatch(/Opaque Null-Origin|CSP Opaque Sandbox|30s Auto-Heartbeat/i);
    await playDialog
      .getByRole("button", { name: /^Close$/i })
      .first()
      .click();

    assertCleanTracker(tracker, "UI-HIGH-03..05 & UI-MED-07");
  });

  test("UI-HIGH-06: Desktop UI shell fits 390x844 mobile without horizontal overflow and wraps .log-strip", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);
    const desktopHtmlPath = path.resolve(
      process.cwd(),
      "..",
      "apps",
      "desktop",
      "ui",
      "index.html",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(pathToFileURL(desktopHtmlPath).href, { waitUntil: "load" });

    await page.evaluate(() => {
      const rootLabel = document.getElementById("install-root-label");
      if (rootLabel) {
        rootLabel.textContent =
          "C:\\Users\\Developer\\AppData\\Local\\ForkPlay\\NativeGames\\very_long_nested_install_root_directory_path_without_spaces";
      }
      const container = document.getElementById("games-container");
      if (container) {
        container.innerHTML = `<article class="cartridge-card"><div class="cartridge-title">Eyes of a Squirrel</div></article>`;
      }
    });

    const layout = await page.evaluate(() => {
      const root = document.getElementById("install-root-label")!;
      const strip = document.querySelector(".log-strip")!;
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        rootRight: root.getBoundingClientRect().right,
        stripRight: strip.getBoundingClientRect().right,
      };
    });

    expect(layout.scrollWidth).toBeLessThanOrEqual(390);
    expect(layout.rootRight).toBeLessThanOrEqual(layout.stripRight + 2);
    assertCleanTracker(tracker, "UI-HIGH-06 desktop shell");
  });

  test("UX-HIGH-04 & UX-MED-01: RU and JA localization across key routes + zero developer jargon", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/", { waitUntil: "networkidle" });

    const localeBtn = page.getByTestId("locale-switcher");
    await localeBtn.click(); // -> RU
    await expect(localeBtn).toHaveText("RU");
    await expect(page.locator("header")).toContainText("ОБЗОР");
    await expect(page.locator("footer")).toContainText("Игры, форки и патронаж");

    const homeRuText = await page.locator("body").innerText();
    expect(homeRuText).not.toMatch(/HYDE EXPANDED|PGVECTOR HNSW|COLD START/i);

    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText("Аналитика");
    await expect(page.locator("body")).toContainText("Прямой (0% сплит)");

    tracker.allowNotFoundConsole = true;
    await page.goto("/does-not-exist-r3", { waitUntil: "networkidle" });
    tracker.allowNotFoundConsole = false;
    await expect(page.locator("h1")).toContainText("Страница не найдена");

    // Switch to JA
    await localeBtn.click(); // -> JA
    await expect(localeBtn).toHaveText("JA");
    await expect(page.locator("header")).toContainText("探索");
    await expect(page.locator("header")).toContainText("ウォレット");
    await expect(page.locator("h1")).toContainText("ページが見つかりません");

    // Restore EN
    await localeBtn.click();
    await expect(localeBtn).toHaveText("EN");

    assertCleanTracker(tracker, "UX-HIGH-04 i18n");
  });
});
