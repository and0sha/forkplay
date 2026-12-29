import type { Page } from "@playwright/test";
import { dictionaries } from "@forkplay/shared";
import {
  ANVIL_ACCOUNTS,
  ApiSessionClient,
  CHAIN_ID,
  RPC_URL,
  WEB_BASE_URL,
  createAnvilWalletClient,
  expect,
  fundEphemeralWallet,
  registerProjectOnChain,
  test,
  uniqueSuffix,
} from "../src/helpers.js";
import { privateKeyToAccount } from "viem/accounts";

interface PageErrorTracker {
  consoleErrors: string[];
  pageErrors: string[];
  serverErrors: Array<{ url: string; status: number }>;
  forbiddenResponses: Array<{ url: string; status: number }>;
  notFoundResponses: Array<{ url: string; status: number }>;
  allowClientErrorConsole: boolean;
}

function attachTrackers(page: Page): PageErrorTracker {
  const tracker: PageErrorTracker = {
    consoleErrors: [],
    pageErrors: [],
    serverErrors: [],
    forbiddenResponses: [],
    notFoundResponses: [],
    allowClientErrorConsole: false,
  };

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (
        tracker.allowClientErrorConsole &&
        /Failed to load resource: the server responded with a status of (400|409)/i.test(text)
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
    if (res.status() === 403) {
      tracker.forbiddenResponses.push({ url: res.url(), status: res.status() });
    }
    if (res.status() === 404) {
      tracker.notFoundResponses.push({ url: res.url(), status: res.status() });
    }
  });
  return tracker;
}

function assertCleanTracker(tracker: PageErrorTracker, label: string): void {
  expect(tracker.pageErrors, `pageerror in ${label}`).toEqual([]);
  expect(tracker.serverErrors, `HTTP 5xx in ${label}`).toEqual([]);
  expect(tracker.consoleErrors, `console.error in ${label}`).toEqual([]);
}

function collectLeafKeys(obj: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === "string") {
    out[prefix] = obj;
    return out;
  }
  if (Array.isArray(obj)) {
    out[prefix] = JSON.stringify(obj);
    return out;
  }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const nextKey = prefix ? `${prefix}.${k}` : k;
      Object.assign(out, collectLeafKeys(v, nextKey));
    }
  }
  return out;
}

test.describe("Round 4 Final Release Audit Remediation E2E", () => {
  test("R4-UX-HIGH-01: shared vouch link routes to /curations?vouch=<slug>, auto-fills #vouch-slug, and verified curator vouches without 404 or 403", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const tracker = attachTrackers(page);

    // 1. Creator creates a draft project on /publish -> Step 2 vouch link points to /curations?vouch=<slug>
    const creatorLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address }, // nora-reef
    });
    expect(creatorLogin.ok()).toBe(true);

    const slug1 = uniqueSuffix("r4-vouch-cur");
    await page.goto("/publish", { waitUntil: "networkidle" });
    await page.locator("#pub-slug").fill(slug1);
    await page.locator("#pub-title").fill("Round 4 Vouch Curations Test");
    await page.locator("#pub-engine").fill("HTML5");
    await page.locator("#pub-lang").fill("TypeScript");
    await page.locator("#pub-gh-owner").fill("nora-reef");
    await page.locator("#pub-gh-repo").fill(slug1);
    await page
      .locator("#pub-desc")
      .fill("Testing R4-UX-HIGH-01 vouch share link routing to /curations?vouch=");
    await page.getByRole("button", { name: /^Continue$/i }).click();

    await expect(page.getByText(/Unlock Public Discovery for/i)).toBeVisible({ timeout: 45_000 });
    await expect(page.locator("body")).toContainText(`/curations?vouch=${slug1}`);
    await expect(page.locator("body")).not.toContainText(`/projects/${slug1}?action=vouch`);

    // 2. Non-creator verified curator (dave-curator, ANVIL_ACCOUNTS[4]) opens /curations?vouch=<slug1>
    const curatorLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[4].address },
    });
    expect(curatorLogin.ok()).toBe(true);

    await page.goto(`/curations?vouch=${encodeURIComponent(slug1)}`, {
      waitUntil: "networkidle",
    });
    const vouchInput = page.locator("#vouch-slug");
    await expect(vouchInput).toBeVisible();
    await expect(vouchInput).toHaveValue(slug1);

    await page.locator("#vouch-comment").fill("Clean verified release via /curations?vouch");
    const vouchSubmit = vouchInput.locator("xpath=ancestor::form").locator('button[type="submit"]');
    await vouchSubmit.click();

    await expect(page.locator('[role="status"]')).toContainText(slug1, { timeout: 15_000 });
    expect(tracker.forbiddenResponses).toEqual([]);
    expect(tracker.notFoundResponses).toEqual([]);

    // Confirm project is now PUBLIC on its Project Hub
    await page.goto(`/projects/${slug1}`, { waitUntil: "networkidle" });
    await expect(page.locator("body")).toContainText(/Public/i);

    // 3. Also test handleVouchFromHub() on a second draft: moderator vouches via Project Hub without calling /publish
    const slug2 = uniqueSuffix("r4-vouch-hub");
    const creatorClient = new ApiSessionClient();
    await creatorClient.devLogin({ walletAddress: ANVIL_ACCOUNTS[1].address });
    const draft2Res = await creatorClient.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug: slug2,
        title: "Round 4 Hub Vouch Test",
        description: "Testing handleVouchFromHub without redundant publishProject call",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "nora-reef",
        githubRepo: slug2,
      }),
    });
    expect(draft2Res.status).toBe(201);

    const modLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[0].address },
    });
    expect(modLogin.ok()).toBe(true);

    let publishCalls = 0;
    page.on("request", (req) => {
      if (req.url().includes(`/api/projects/${slug2}/publish`)) {
        publishCalls += 1;
      }
    });

    await page.goto(`/projects/${slug2}?action=vouch`, { waitUntil: "networkidle" });
    const hubVouchBtn = page.getByRole("button", { name: /Vouch/i }).first();
    await expect(hubVouchBtn).toBeVisible();
    await hubVouchBtn.click();

    await expect(page.locator('[role="status"]').first()).toContainText(/vouched/i, {
      timeout: 15_000,
    });
    expect(publishCalls).toBe(0);
    expect(tracker.forbiddenResponses).toEqual([]);
    expect(tracker.notFoundResponses).toEqual([]);

    assertCleanTracker(tracker, "R4-UX-HIGH-01");
  });

  test("R4-UX-HIGH-02: off-chain fork draft Post Bond on Project Hub passes parentSlug to registration-sig without 400", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const tracker = attachTrackers(page);

    // 1. Fund an ephemeral wallet and register/publish an on-chain parent project
    const parentWallet = await fundEphemeralWallet("100");
    const forkWallet = await fundEphemeralWallet("100");
    const parentClient = new ApiSessionClient();
    const forkClient = new ApiSessionClient();
    await Promise.all([
      parentClient.siweLogin(parentWallet.privateKey),
      forkClient.siweLogin(forkWallet.privateKey),
    ]);

    const parentSlug = uniqueSuffix("r4-p");
    const parentRegTx = await registerProjectOnChain({
      creatorPrivateKey: parentWallet.privateKey,
      slug: parentSlug,
      upstreamBps: 0,
      minUpstreamBps: 1000,
      apiClient: parentClient,
    });
    const parentCreate = await parentClient.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug: parentSlug,
        title: "R4 Parent On-Chain",
        description: "Parent project for off-chain fork Post Bond test",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-e2e",
        githubRepo: parentSlug,
        defaultMinUpstreamBps: 1000,
        txHash: parentRegTx,
      }),
    });
    expect(parentCreate.status).toBe(201);

    // Vouch parent as moderator so forkClient can create an off-chain fork draft under it
    const modClient = new ApiSessionClient();
    await modClient.devLogin({ walletAddress: ANVIL_ACCOUNTS[0].address });
    const vouchRes = await modClient.request(`/api/projects/${parentSlug}/vouch`, {
      method: "POST",
      body: JSON.stringify({ comment: "Approve parent for R4-UX-HIGH-02" }),
    });
    expect(vouchRes.ok).toBe(true);

    // 2. Create an OFF-CHAIN fork draft (no txHash) -> upstreamBps = 1500, parentFork.project.slug = parentSlug
    const forkSlug = uniqueSuffix("r4-f");
    const forkDraftRes = await forkClient.request(`/api/projects/${parentSlug}/forks`, {
      method: "POST",
      body: JSON.stringify({
        slug: forkSlug,
        title: "R4 Off-Chain Fork Draft",
        description: "Off-chain fork draft verifying Post Bond passes parentSlug",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-modder",
        githubRepo: forkSlug,
        forkType: "FORK",
        upstreamBps: 1500,
        defaultMinUpstreamBps: 1000,
      }),
    });
    expect(forkDraftRes.status).toBe(201);

    // 3. Inject an EIP-1193 provider backed by forkWallet on Anvil
    const forkAccount = privateKeyToAccount(forkWallet.privateKey);
    const anvilWallet = createAnvilWalletClient(forkWallet.privateKey);

    await page.exposeFunction(
      "__e2eRpcRequest",
      async (payload: { method: string; params?: unknown[] }) => {
        const { method, params = [] } = payload;
        if (method === "eth_chainId") return `0x${CHAIN_ID.toString(16)}`;
        if (method === "net_version") return String(CHAIN_ID);
        if (method === "eth_accounts" || method === "eth_requestAccounts") {
          return [forkAccount.address];
        }
        if (method === "personal_sign") {
          const msgHex = String(params[0] ?? "");
          const text = msgHex.startsWith("0x")
            ? Buffer.from(msgHex.slice(2), "hex").toString("utf8")
            : msgHex;
          return forkAccount.signMessage({ message: text });
        }
        if (method === "eth_sendTransaction") {
          const tx = (params[0] ?? {}) as {
            to?: `0x${string}`;
            data?: `0x${string}`;
            value?: `0x${string}`;
            gas?: `0x${string}`;
          };
          return anvilWallet.sendTransaction({
            to: tx.to,
            data: tx.data,
            ...(tx.value ? { value: BigInt(tx.value) } : {}),
            ...(tx.gas ? { gas: BigInt(tx.gas) } : {}),
          });
        }
        const rpcRes = await fetch(RPC_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const rpcJson = (await rpcRes.json()) as { result?: unknown; error?: { message: string } };
        if (rpcJson.error) {
          throw new Error(rpcJson.error.message);
        }
        return rpcJson.result;
      },
    );

    await page.addInitScript(() => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      (window as unknown as { ethereum: unknown }).ethereum = {
        isMetaMask: true,
        request: async (args: { method: string; params?: unknown[] }) => {
          return (
            window as unknown as {
              __e2eRpcRequest: (a: { method: string; params?: unknown[] }) => Promise<unknown>;
            }
          ).__e2eRpcRequest(args);
        },
        on: (event: string, cb: (...args: unknown[]) => void) => {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(cb);
        },
        removeListener: (event: string, cb: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(cb);
        },
      };
    });

    // Track POST /api/projects/:forkSlug/registration-sig request body and status
    const regSigPayloads: Array<{ body: Record<string, unknown>; status: number }> = [];
    page.on("response", async (res) => {
      if (
        res.url().includes(`/api/projects/${forkSlug}/registration-sig`) &&
        res.request().method() === "POST"
      ) {
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(res.request().postData() ?? "{}") as Record<string, unknown>;
        } catch {
          parsedBody = {};
        }
        regSigPayloads.push({ body: parsedBody, status: res.status() });
      }
    });

    // Connect & SIWE sign in on "/" before navigating to draft /projects/${forkSlug}
    await page.goto("/", { waitUntil: "networkidle" });
    await page
      .locator("header")
      .getByRole("button", { name: /SIGN IN/i })
      .click();
    const authDialog = page.locator("dialog[open]");
    await expect(authDialog).toBeVisible();
    await authDialog.getByRole("button", { name: /^Sign In$/i }).click();
    await expect(authDialog).toBeHidden({ timeout: 20_000 });

    // Open draft Project Hub as fork owner and click Post Bond
    await page.goto(`/projects/${forkSlug}`, { waitUntil: "networkidle" });
    const postBondBtn = page.getByRole("button", { name: /^Post Bond$/i });
    await expect(postBondBtn).toBeVisible();
    await postBondBtn.click();

    await expect(page.locator('[role="status"]').first()).toContainText(/Listing bond verified/i, {
      timeout: 45_000,
    });
    expect(regSigPayloads).toHaveLength(1);
    expect(regSigPayloads[0]?.body.parentSlug).toBe(parentSlug);
    expect(regSigPayloads[0]?.status).toBe(200);

    assertCleanTracker(tracker, "R4-UX-HIGH-02");
  });

  test("R4-UX-MED-01: invalid form submission inside DialogModal renders [role='alert'] visibly inside dialog[open]", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);

    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

    // 1. Project Hub -> Add Tier modal with invalid price ("invalid-price") triggers 400 error inside dialog[open]
    tracker.allowClientErrorConsole = true;
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /Add Tier/i }).click();
    const tierDialog = page.locator("dialog[open]");
    await expect(tierDialog).toBeVisible();

    await tierDialog.locator("#tier-name").fill("Bad Tier");
    await tierDialog.locator("#tier-price").fill("invalid-price");
    await tierDialog.locator("#tier-desc").fill("Testing inline modal error rendering");
    await tierDialog.locator('button[type="submit"]').click();

    const tierAlert = tierDialog.locator('[role="alert"]');
    await expect(tierAlert).toBeVisible({ timeout: 10_000 });
    const boxes = await tierDialog.evaluate((dialogEl) => {
      const alertEl = dialogEl.querySelector('[role="alert"]');
      if (!alertEl) return null;
      const d = dialogEl.getBoundingClientRect();
      const a = alertEl.getBoundingClientRect();
      return { d, a, vh: window.innerHeight, vw: window.innerWidth };
    });
    expect(boxes).not.toBeNull();
    expect(boxes!.a.height).toBeGreaterThan(10);
    expect(boxes!.a.top).toBeGreaterThanOrEqual(boxes!.d.top);
    expect(boxes!.a.bottom).toBeLessThanOrEqual(boxes!.d.bottom);
    expect(boxes!.a.top).toBeGreaterThanOrEqual(0);
    expect(boxes!.a.bottom).toBeLessThanOrEqual(boxes!.vh);

    await tierDialog.getByRole("button", { name: /Close/i }).first().click();
    await expect(tierDialog).toBeHidden();

    // 2. Curations -> Create List modal with duplicate slug triggers 409 and renders [role="alert"] inside dialog[open]
    const dupListSlug = uniqueSuffix("r4-dup-list");
    const listClient = new ApiSessionClient();
    await listClient.devLogin({ walletAddress: ANVIL_ACCOUNTS[1].address });
    const seedListRes = await listClient.request("/api/curations", {
      method: "POST",
      body: JSON.stringify({
        slug: dupListSlug,
        title: "Existing List",
        description: "Pre-existing list for R4-UX-MED-01 duplicate slug check.",
        isPublic: true,
      }),
    });
    expect(seedListRes.status).toBe(201);

    await page.goto("/curations", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: /New List/i }).click();
    const listDialog = page.locator("dialog[open]");
    await expect(listDialog).toBeVisible();

    await listDialog.locator("#cur-slug").fill(dupListSlug);
    await listDialog.locator("#cur-title").fill("Duplicate List Title");
    await listDialog
      .locator("#cur-desc")
      .fill("Testing inline alert inside Create List DialogModal.");
    await listDialog.locator('button[type="submit"]').click();

    const listAlert = listDialog.locator('[role="alert"]');
    await expect(listAlert).toBeVisible({ timeout: 10_000 });
    tracker.allowClientErrorConsole = false;
    await listDialog.getByRole("button", { name: /Close/i }).first().click();

    assertCleanTracker(tracker, "R4-UX-MED-01");
  });

  test("R4-UX-MED-02 & R4-UX-LOW-02: 100% i18n key parity across EN/RU/JA, localized modals & empty states", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);

    // 1. Static 100% key parity across en, ru, ja
    const enKeys = collectLeafKeys(dictionaries.en);
    const ruKeys = collectLeafKeys(dictionaries.ru);
    const jaKeys = collectLeafKeys(dictionaries.ja);

    expect(Object.keys(ruKeys).sort()).toEqual(Object.keys(enKeys).sort());
    expect(Object.keys(jaKeys).sort()).toEqual(Object.keys(enKeys).sort());
    for (const key of Object.keys(enKeys)) {
      expect(ruKeys[key]!.trim().length, `Empty RU value for ${key}`).toBeGreaterThan(0);
      expect(jaKeys[key]!.trim().length, `Empty JA value for ${key}`).toBeGreaterThan(0);
    }

    // 2. Runtime EN -> RU -> JA translation in Checkout modal & Creator modal + localized empty states
    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });

    const localeBtn = page.getByTestId("locale-switcher");
    await localeBtn.click(); // EN -> RU
    await expect(localeBtn).toHaveText("RU");

    // Open Donate Checkout Modal in RU
    await page.getByRole("button", { name: dictionaries.ru.modals.donate }).click();
    const ruCheckout = page.locator("dialog[open]");
    await expect(ruCheckout).toBeVisible();
    const ruCheckoutText = await ruCheckout.innerText();
    expect(ruCheckoutText).toMatch(/[А-Яа-яЁё]/);
    expect(ruCheckoutText).not.toMatch(/\bAmount \(USDC\)\b|\bCalculating split\b/i);
    await ruCheckout.getByRole("button", { name: dictionaries.ru.common.close }).first().click();

    // Open Edit Project Modal in RU
    await page.getByRole("button", { name: dictionaries.ru.modals.editProject }).click();
    const ruEdit = page.locator("dialog[open]");
    await expect(ruEdit).toBeVisible();
    expect(await ruEdit.innerText()).toMatch(/[А-Яа-яЁё]/);
    await ruEdit.getByRole("button", { name: dictionaries.ru.common.close }).first().click();

    // Switch RU -> JA
    await localeBtn.click();
    await expect(localeBtn).toHaveText("JA");

    await page.getByRole("button", { name: dictionaries.ja.modals.donate }).click();
    const jaCheckout = page.locator("dialog[open]");
    await expect(jaCheckout).toBeVisible();
    const jaCheckoutText = await jaCheckout.innerText();
    expect(jaCheckoutText).toMatch(/[\u3040-\u30ff\u4e00-\u9faf]/);
    expect(jaCheckoutText).not.toMatch(/\bAmount \(USDC\)\b|\bCalculating split\b/i);
    await jaCheckout.getByRole("button", { name: dictionaries.ja.common.close }).first().click();

    // Restore EN
    await localeBtn.click();
    await expect(localeBtn).toHaveText("EN");

    // Empty states on /notifications & /wallet do not render bare "—"
    const freshContext = await page.context().browser()!.newContext();
    const freshPage = await freshContext.newPage();
    const freshWallet = await fundEphemeralWallet("0");
    const nonceRes = await freshPage.request.post(`${WEB_BASE_URL}/api/auth/siwe/nonce`, {
      data: {},
    });
    const { nonce, issuedAt } = (await nonceRes.json()) as { nonce: string; issuedAt: string };
    const host = new URL(WEB_BASE_URL).host;
    const msg = [
      `${host} wants you to sign in with your Ethereum account:`,
      freshWallet.address,
      "",
      "Sign in to ForkPlay E2E session.",
      "",
      `URI: ${WEB_BASE_URL}`,
      "Version: 1",
      `Chain ID: ${CHAIN_ID}`,
      `Nonce: ${nonce}`,
      `Issued At: ${issuedAt}`,
    ].join("\n");
    const sig = await privateKeyToAccount(freshWallet.privateKey).signMessage({ message: msg });
    const verifyRes = await freshPage.request.post(`${WEB_BASE_URL}/api/auth/siwe/verify`, {
      data: { message: msg, signature: sig },
    });
    expect(verifyRes.ok()).toBe(true);

    await freshPage.goto("/notifications", { waitUntil: "networkidle" });
    const notifInboxText = await freshPage.locator("section").first().innerText();
    expect(notifInboxText.trim()).not.toBe("—");
    expect(notifInboxText).not.toMatch(/\n—\s*$/);

    await freshPage.goto("/wallet", { waitUntil: "networkidle" });
    const walletPanelText = await freshPage.locator('[role="tabpanel"]').first().innerText();
    expect(walletPanelText.trim()).not.toBe("—");
    expect(walletPanelText.trim().length).toBeGreaterThan(5);

    await freshContext.close();
    assertCleanTracker(tracker, "R4-UX-MED-02 & R4-UX-LOW-02");
  });

  test("R4-UI-LOW-01: Coral Drift .hint wraps cleanly at 390x844 with scrollWidth <= 390", async ({
    page,
  }) => {
    const tracker = attachTrackers(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });

    await page
      .getByRole("button", { name: /^Play Now$/i })
      .first()
      .click();
    const playDialog = page.locator("dialog[open]");
    await expect(playDialog).toBeVisible();

    const iframe = playDialog.locator("iframe").first();
    await expect(iframe).toBeVisible();
    const sandboxSrc = await iframe.getAttribute("src");
    expect(sandboxSrc).toBeTruthy();

    // Also verify PlaySandboxModal itself does not overflow 390px
    const hostScrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(hostScrollWidth).toBeLessThanOrEqual(390);

    // Load the sandbox build directly at 390x844 to inspect .hint wrapping & scrollWidth
    await page.goto(sandboxSrc!, { waitUntil: "domcontentloaded" });
    const hintMetrics = await page.evaluate(() => {
      const hint = document.querySelector(".hint");
      if (!hint) return null;
      const cs = getComputedStyle(hint);
      const rect = hint.getBoundingClientRect();
      return {
        whiteSpace: cs.whiteSpace,
        width: rect.width,
        left: rect.left,
        right: rect.right,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });

    expect(hintMetrics).not.toBeNull();
    expect(hintMetrics!.whiteSpace).toBe("normal");
    expect(hintMetrics!.scrollWidth).toBeLessThanOrEqual(390);
    expect(hintMetrics!.left).toBeGreaterThanOrEqual(0);
    expect(hintMetrics!.right).toBeLessThanOrEqual(390);

    assertCleanTracker(tracker, "R4-UI-LOW-01");
  });
});
