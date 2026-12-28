import { createHash } from "node:crypto";
import type { Page } from "@playwright/test";
import {
  ANVIL_ACCOUNTS,
  API_BASE_URL,
  ApiSessionClient,
  WEB_BASE_URL,
  expect,
  test,
  uniqueSuffix,
} from "../src/helpers.js";

const EXPECTED_SQUIRREL_SHA256 = "9661b1be71e3aec3bc4f7e1aa6ef79b9c282bb5d531212eeee893da06bc32352";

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

function connectWs(
  url: string,
  token?: string,
): Promise<{
  ws: WebSocket;
  nextMessage: (
    predicate?: (msg: Record<string, unknown>) => boolean,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: Record<string, unknown>[] = [];
    const waiters: Array<{
      predicate?: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
      reject: (err: Error) => void;
    }> = [];

    const timer = setTimeout(() => {
      reject(new Error(`WebSocket connect timeout: ${url}`));
    }, 10_000);

    ws.addEventListener("open", () => {
      clearTimeout(timer);
      if (token) {
        ws.send(JSON.stringify({ type: "AUTH", token }));
      }
      resolve({
        ws,
        nextMessage(predicate) {
          const idx = queue.findIndex((m) => (predicate ? predicate(m) : true));
          if (idx >= 0) {
            const [hit] = queue.splice(idx, 1);
            return Promise.resolve(hit!);
          }
          return new Promise((res, rej) => {
            const msgTimer = setTimeout(() => {
              const pos = waiters.findIndex((w) => w.resolve === res);
              if (pos >= 0) waiters.splice(pos, 1);
              rej(new Error("Timed out waiting for WebSocket message"));
            }, 10_000);
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(msgTimer);
                res(m);
              },
              reject: (err) => {
                clearTimeout(msgTimer);
                rej(err);
              },
            });
          });
        },
        close() {
          try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close(1000, "E2E done");
            }
          } catch {
            // ignore close error
          }
        },
      });
    });

    ws.addEventListener("message", (event) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const waiterIdx = waiters.findIndex((w) => (w.predicate ? w.predicate(parsed) : true));
      if (waiterIdx >= 0) {
        const [waiter] = waiters.splice(waiterIdx, 1);
        waiter!.resolve(parsed);
      } else {
        queue.push(parsed);
      }
    });

    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`WebSocket error on ${url}`));
    });
  });
}

async function assertSvgHasNoNaN(page: Page, selector: string, label: string): Promise<void> {
  const svg = page.locator(selector).first();
  await expect(svg, `Expected ${label} SVG to be visible`).toBeVisible();

  const inspection = await svg.evaluate((el) => {
    const badAttrs: string[] = [];
    const attrsToCheck = [
      "d",
      "x",
      "y",
      "cx",
      "cy",
      "r",
      "width",
      "height",
      "x1",
      "x2",
      "y1",
      "y2",
    ];
    const elements = [el, ...Array.from(el.querySelectorAll("*"))];
    for (const node of elements) {
      for (const attr of attrsToCheck) {
        const val = node.getAttribute(attr);
        if (val && /nan|undefined|infinity/i.test(val)) {
          badAttrs.push(`${node.tagName}[${attr}=${val}]`);
        }
      }
    }
    return {
      badAttrs,
      pathCount: el.querySelectorAll("path").length,
      shapeCount: el.querySelectorAll("rect, circle, path").length,
    };
  });

  expect(
    inspection.badAttrs,
    `Invalid SVG attributes in ${label}: ${JSON.stringify(inspection.badAttrs)}`,
  ).toEqual([]);
  expect(inspection.shapeCount, `Expected rendered shapes in ${label}`).toBeGreaterThan(0);
}

test.describe("Scenario 9 — ForkPlay v3 Features (Neural Search, SDK v2.0, Analytics, Native Desktop)", () => {
  test("1. Multimodal Neural Search & Health: /api/health, /api/search/semantic, /api/search/visual, and Search UI", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // 1. /api/health exposes features.neuralEmbeddings
    const healthRes = await page.request.get(`${API_BASE_URL}/api/health`);
    expect(healthRes.ok()).toBe(true);
    const health = (await healthRes.json()) as {
      ok: boolean;
      sandboxPublicUrl?: string | null;
      features: {
        sandboxPublicUrl?: string | null;
        neuralEmbeddings?: {
          provider: string;
          visualProvider: string;
          textModel: string;
          visionModel: string;
          pgvectorEnabled: boolean;
          gpuAvailable: boolean;
          status: string;
        };
      };
    };
    expect(health.ok).toBe(true);
    expect("sandboxPublicUrl" in health.features).toBe(true);
    expect(health.features.neuralEmbeddings).toBeDefined();
    expect(typeof health.features.neuralEmbeddings?.provider).toBe("string");
    expect(typeof health.features.neuralEmbeddings?.textModel).toBe("string");
    expect(typeof health.features.neuralEmbeddings?.visionModel).toBe("string");
    expect(["ready", "unavailable", "deterministic", "cloud"]).toContain(
      health.features.neuralEmbeddings?.status,
    );

    // 2. GET /api/search/semantic returns valid results and excludes blocked/parasite/draft projects
    const semanticRes = await page.request.get(
      `${API_BASE_URL}/api/search/semantic?q=${encodeURIComponent("underwater coral reef with sea turtle")}&limit=12`,
    );
    expect(semanticRes.ok()).toBe(true);
    const semanticBody = (await semanticRes.json()) as {
      query: string;
      provider: string;
      results: Array<{
        similarityScore: number;
        project: { slug: string; discoveryStatus: string };
      }>;
    };
    expect(semanticBody.results.length).toBeGreaterThan(0);
    for (const hit of semanticBody.results) {
      expect(hit.project.discoveryStatus).toBe("PUBLIC");
      expect(hit.project.slug).not.toBe("coral-reef-rip");
      expect(Number.isFinite(hit.similarityScore)).toBe(true);
    }

    // 3. POST /api/search/visual returns valid results and excludes blocked/parasite/draft projects
    const visualRes = await page.request.post(`${API_BASE_URL}/api/search/visual`, {
      data: {
        imageUrl: "/covers/coral-drift.jpg",
        query: "coral ocean reef",
        limit: 12,
      },
    });
    expect(visualRes.ok()).toBe(true);
    const visualBody = (await visualRes.json()) as {
      results: Array<{
        visualSimilarity: number;
        project: { slug: string; discoveryStatus: string };
      }>;
    };
    expect(visualBody.results.length).toBeGreaterThan(0);
    for (const hit of visualBody.results) {
      expect(hit.project.discoveryStatus).toBe("PUBLIC");
      expect(hit.project.slug).not.toBe("coral-reef-rip");
      expect(Number.isFinite(hit.visualSimilarity)).toBe(true);
    }

    // 4. Search UI renders cleanly for Semantic and Visual modes
    await page.goto("/", { waitUntil: "networkidle" });
    const catalog = page.locator("#catalog");

    await catalog.getByRole("button", { name: /^Semantic$/i }).click();
    const searchInput = catalog.locator("#catalog-q");
    await searchInput.fill("underwater coral reef with sea turtle");
    await expect(catalog).toContainText(/MATCH/i, { timeout: 15_000 });
    await expect(catalog).toContainText(/Coral Drift/i);
    await expect(catalog).not.toContainText(/coral-reef-rip/i);

    await catalog.getByRole("button", { name: /^Visual$/i }).click();
    await catalog.getByRole("button", { name: /^Coral$/i }).click();
    await expect(catalog).toContainText(/Coral Drift/i, { timeout: 15_000 });
    await expect(catalog).toContainText(/Visual Match/i);
    await expect(catalog).not.toContainText(/coral-reef-rip/i);

    assertCleanTracker(tracker, "neural-search-and-health");
  });

  test("2. Game SDK v2.0: Cloud Saves, cross-fork migration, WS/WebRTC relay & PlaySandboxModal isolation", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // A. Render CloudSavesPanel & MultiplayerLobbyPanel on coral-drift and whale-slam
    const noraClient = new ApiSessionClient();
    await noraClient.devLogin({ walletAddress: ANVIL_ACCOUNTS[1].address });

    const kevinClient = new ApiSessionClient();
    await kevinClient.devLogin({ walletAddress: ANVIL_ACCOUNTS[3].address });

    // Authenticate browser context as Nora
    const loginRes = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(loginRes.ok()).toBe(true);

    // Missing save slot returns 200 { save: null } (never 404 console error)
    const missingSlotKey = uniqueSuffix("missing-slot");
    const missingRes = await noraClient.request<{ save: unknown }>(
      `/api/projects/coral-drift/saves/${missingSlotKey}`,
    );
    expect(missingRes.status).toBe(200);
    expect(missingRes.data.save).toBeNull();

    // Persist a cloud save on coral-drift and migrate coral-drift -> whale-slam
    const testSlotKey = uniqueSuffix("e2e-slot");
    const putSaveRes = await noraClient.request<{
      save: { slotKey: string; revision: number; projectSlug: string };
    }>(`/api/projects/coral-drift/saves/${testSlotKey}`, {
      method: "PUT",
      body: JSON.stringify({
        state: { pearls: 42, depth: 180, stage: "abyss" },
        schemaVersion: 1,
        playtimeSeconds: 120,
      }),
    });
    expect(putSaveRes.ok).toBe(true);
    expect(putSaveRes.data.save.revision).toBe(1);

    // Cross-fork migration coral-drift -> whale-slam succeeds
    const migrateRes = await noraClient.request<{
      save: {
        slotKey: string;
        migratedFromProjectSlug?: string | null;
        stateJson: Record<string, unknown>;
      };
    }>("/api/projects/whale-slam/saves/migrate", {
      method: "POST",
      body: JSON.stringify({
        sourceProjectSlug: "coral-drift",
        sourceSlotKey: testSlotKey,
      }),
    });
    expect(migrateRes.status).toBe(201);
    expect(migrateRes.data.save.migratedFromProjectSlug).toBe("coral-drift");
    expect(migrateRes.data.save.stateJson).toMatchObject({ pearls: 42, depth: 180 });

    // Unrelated project migration (eyes-of-a-squirrel -> whale-slam) fails with 403
    const squirrelSlot = uniqueSuffix("sq-slot");
    const sqPut = await noraClient.request(
      `/api/projects/eyes-of-a-squirrel/saves/${squirrelSlot}`,
      {
        method: "PUT",
        body: JSON.stringify({
          state: { acorns: 9 },
          schemaVersion: 1,
          playtimeSeconds: 15,
        }),
      },
    );
    expect(sqPut.ok).toBe(true);

    const invalidMigrateRes = await noraClient.request(`/api/projects/whale-slam/saves/migrate`, {
      method: "POST",
      body: JSON.stringify({
        sourceProjectSlug: "eyes-of-a-squirrel",
        sourceSlotKey: squirrelSlot,
      }),
    });
    expect(invalidMigrateRes.status).toBe(403);

    // Navigate to /projects/coral-drift and verify CloudSavesPanel + MultiplayerLobbyPanel + PlaySandboxModal
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });

    const savesPanel = page.locator('section[aria-labelledby="cloud-saves-panel-heading"]');
    await expect(savesPanel).toBeVisible();
    await expect(savesPanel).toContainText(/Cloud Saves/i);
    await expect(savesPanel).toContainText(testSlotKey);
    const savesTab = savesPanel.getByRole("tab", { name: /^Cloud Saves$/i });
    const ghostsTab = savesPanel.getByRole("tab", { name: /^Ghosts$/i });
    await expect(savesTab).toHaveAttribute("aria-controls", "cloud-saves-panel-saves");
    await expect(savesPanel.locator('#cloud-saves-panel-saves[role="tabpanel"]')).toBeVisible();
    await ghostsTab.click();
    await expect(ghostsTab).toHaveAttribute("aria-controls", "cloud-saves-panel-ghosts");
    await expect(savesPanel.locator('#cloud-saves-panel-ghosts[role="tabpanel"]')).toBeVisible();
    await expect(savesPanel).toContainText(/Ghosts/i);
    await savesTab.click();

    const lobbyPanel = page.locator('section[aria-labelledby="multiplayer-lobby-heading"]');
    await expect(lobbyPanel).toBeVisible();
    await expect(lobbyPanel).toContainText(/Lobby/i);
    await expect(lobbyPanel.getByRole("button", { name: /Host Room/i })).toBeVisible();

    // PlaySandboxModal sandbox attribute check on coral-drift (allowPointerLock: false -> allow-scripts, NO allow-same-origin)
    const playBtn = page.getByRole("button", { name: /^Play Now$/i }).first();
    await expect(playBtn).toBeVisible();
    await playBtn.click();

    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    const iframe = dialog.locator("iframe[sandbox]");
    await expect(iframe).toBeVisible();
    const sandboxAttr = await iframe.getAttribute("sandbox");
    expect(sandboxAttr).toContain("allow-scripts");
    expect(sandboxAttr).not.toContain("allow-same-origin");
    await dialog
      .getByRole("button", { name: /Close dialog/i })
      .first()
      .click();
    await expect(dialog).toBeHidden();

    // PlaySandboxModal sandbox attribute check on eyes-of-a-squirrel (allowPointerLock: true -> allow-scripts allow-pointer-lock, NO allow-same-origin)
    await page.goto("/projects/eyes-of-a-squirrel", { waitUntil: "networkidle" });
    const sqPlayBtn = page.getByRole("button", { name: /^Play Now$/i }).first();
    await expect(sqPlayBtn).toBeVisible();
    await sqPlayBtn.click();

    const sqDialog = page.locator("dialog[open]");
    await expect(sqDialog).toBeVisible();
    const sqIframe = sqDialog.locator("iframe[sandbox]");
    await expect(sqIframe).toBeVisible();
    const sqSandboxAttr = await sqIframe.getAttribute("sandbox");
    expect(sqSandboxAttr).toContain("allow-scripts");
    expect(sqSandboxAttr).toContain("allow-pointer-lock");
    expect(sqSandboxAttr).not.toContain("allow-same-origin");
    await sqDialog
      .getByRole("button", { name: /Close dialog/i })
      .first()
      .click();
    await expect(sqDialog).toBeHidden();

    // Navigate to /projects/whale-slam and verify migrated save + panels render cleanly
    await page.goto("/projects/whale-slam", { waitUntil: "networkidle" });
    const whaleSavesPanel = page.locator('section[aria-labelledby="cloud-saves-panel-heading"]');
    await expect(whaleSavesPanel).toBeVisible();
    await expect(whaleSavesPanel).toContainText(testSlotKey);
    await expect(whaleSavesPanel).toContainText(/coral-drift/i);

    const whaleLobbyPanel = page.locator('section[aria-labelledby="multiplayer-lobby-heading"]');
    await expect(whaleLobbyPanel).toBeVisible();
    await expect(whaleLobbyPanel).toContainText(/Lobby/i);

    // B. Real API + WebSocket multiplayer room creation, join, and server-stamped fromPeerId relay
    const roomCreateRes = await noraClient.request<{
      room: { roomCode: string; mode: string };
      peerId: string;
      joinToken: string;
      wsUrl: string;
    }>("/api/projects/coral-drift/rooms", {
      method: "POST",
      body: JSON.stringify({
        name: uniqueSuffix("ReefCoop"),
        mode: "HYBRID",
        maxPlayers: 4,
        isPublic: true,
        allowForks: true,
      }),
    });
    expect(roomCreateRes.status).toBe(201);
    const { room, peerId: hostPeerId, joinToken: hostJoinToken, wsUrl } = roomCreateRes.data;

    let hostWs: Awaited<ReturnType<typeof connectWs>> | null = null;
    let guestWs: Awaited<ReturnType<typeof connectWs>> | null = null;

    try {
      const joinRes = await kevinClient.request<{
        room: { roomCode: string };
        peerId: string;
        joinToken: string;
        wsUrl: string;
      }>(`/api/rooms/${room.roomCode}/join`, {
        method: "POST",
        body: JSON.stringify({ peerDisplayName: "KevinPeer" }),
      });
      expect(joinRes.ok).toBe(true);
      const { peerId: guestPeerId, joinToken: guestJoinToken } = joinRes.data;
      expect(guestPeerId).not.toBe(hostPeerId);

      hostWs = await connectWs(wsUrl, hostJoinToken);
      const hostInit = await hostWs.nextMessage((m) => m.type === "ROOM_STATE");
      expect(hostInit.peerId).toBe(hostPeerId);

      guestWs = await connectWs(wsUrl, guestJoinToken);
      const guestInit = await guestWs.nextMessage((m) => m.type === "ROOM_STATE");
      expect(guestInit.peerId).toBe(guestPeerId);

      // Host receives PEER_JOINED for guest
      const peerJoined = await hostWs.nextMessage((m) => m.type === "PEER_JOINED");
      expect((peerJoined.peer as { peerId?: string })?.peerId).toBe(guestPeerId);

      // Relay STATE_SYNC from guest -> host (attempting spoofed fromPeerId must be overwritten by server)
      guestWs.ws.send(
        JSON.stringify({
          type: "STATE_SYNC",
          fromPeerId: "spoofed_attacker_peer",
          payload: { x: 120, y: 240, tick: 7 },
        }),
      );
      const relayedState = await hostWs.nextMessage((m) => m.type === "STATE_SYNC");
      expect(relayedState.fromPeerId).toBe(guestPeerId);
      expect(relayedState.payload).toEqual({ x: 120, y: 240, tick: 7 });

      // Relay targeted RTC_OFFER from host -> guest with server-stamped fromPeerId
      hostWs.ws.send(
        JSON.stringify({
          type: "RTC_OFFER",
          targetPeerId: guestPeerId,
          fromPeerId: "spoofed_host",
          payload: { type: "offer", sdp: "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\n" },
        }),
      );
      const relayedOffer = await guestWs.nextMessage((m) => m.type === "RTC_OFFER");
      expect(relayedOffer.fromPeerId).toBe(hostPeerId);
      expect(relayedOffer.targetPeerId).toBe(guestPeerId);
      expect((relayedOffer.payload as { type?: string })?.type).toBe("offer");
    } finally {
      guestWs?.close();
      hostWs?.close();
      await noraClient.request(`/api/rooms/${room.roomCode}/leave`, {
        method: "POST",
        body: JSON.stringify({ joinToken: hostJoinToken }),
      });
      await noraClient.request(`/api/projects/coral-drift/saves/${testSlotKey}`, {
        method: "DELETE",
      });
      await noraClient.request(`/api/projects/whale-slam/saves/${testSlotKey}`, {
        method: "DELETE",
      });
      await noraClient.request(`/api/projects/eyes-of-a-squirrel/saves/${squirrelSlot}`, {
        method: "DELETE",
      });
    }

    // C. Private room join enforces expectedProjectSlug lineage without listing private rooms (R2-MED-22)
    const privateRoomRes = await noraClient.request<{
      room: { roomCode: string; isPublic: boolean };
      joinToken: string;
    }>("/api/projects/coral-drift/rooms", {
      method: "POST",
      body: JSON.stringify({
        name: uniqueSuffix("PrivateCoop"),
        mode: "WS_RELAY",
        maxPlayers: 4,
        isPublic: false,
        allowForks: true,
      }),
    });
    expect(privateRoomRes.status).toBe(201);
    expect(privateRoomRes.data.room.isPublic).toBe(false);
    const privateCode = privateRoomRes.data.room.roomCode;

    try {
      const publicListRes = await kevinClient.request<{
        rooms?: Array<{ roomCode: string }>;
      }>("/api/projects/coral-drift/rooms");
      expect(publicListRes.ok).toBe(true);
      const listedCodes = (publicListRes.data.rooms ?? []).map((r) => r.roomCode);
      expect(listedCodes).not.toContain(privateCode);

      const wrongSlugJoin = await kevinClient.request(`/api/rooms/${privateCode}/join`, {
        method: "POST",
        body: JSON.stringify({
          peerDisplayName: "KevinPeer",
          expectedProjectSlug: "eyes-of-a-squirrel",
        }),
      });
      expect(wrongSlugJoin.status).toBe(403);

      const matchingSlugJoin = await kevinClient.request<{
        room: { roomCode: string };
        joinToken: string;
      }>(`/api/rooms/${privateCode}/join`, {
        method: "POST",
        body: JSON.stringify({
          peerDisplayName: "KevinPeer",
          expectedProjectSlug: "coral-drift",
        }),
      });
      expect(matchingSlugJoin.ok).toBe(true);
      expect(matchingSlugJoin.data.room.roomCode).toBe(privateCode);

      await kevinClient.request(`/api/rooms/${privateCode}/leave`, {
        method: "POST",
        body: JSON.stringify({ joinToken: matchingSlugJoin.data.joinToken }),
      });
    } finally {
      await noraClient.request(`/api/rooms/${privateCode}/leave`, {
        method: "POST",
        body: JSON.stringify({ joinToken: privateRoomRes.data.joinToken }),
      });
    }

    assertCleanTracker(tracker, "sdk-v2-saves-and-multiplayer");
  });

  test("3. Creator Analytics (Sankey + D1/D7/D30 Retention) & EN / RU / JA i18n translations", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // 1. /projects/coral-drift analytics charts
    await page.goto("/projects/coral-drift", { waitUntil: "networkidle" });

    const analyticsSection = page.locator('section[aria-labelledby="creator-analytics-heading"]');
    await expect(analyticsSection).toBeVisible();

    await assertSvgHasNoNaN(
      page,
      'svg[aria-label="Revenue flow Sankey diagram"]',
      "coral-drift Sankey",
    );
    await assertSvgHasNoNaN(
      page,
      'svg[aria-label="Verified player retention curve D0 through D30"]',
      "coral-drift Retention",
    );

    // Verify D1 / D7 / D30 telemetry labels and percentages
    await expect(analyticsSection).toContainText(/D1/);
    await expect(analyticsSection).toContainText(/D7/);
    await expect(analyticsSection).toContainText(/D30/);
    await expect(analyticsSection).toContainText(/%/);

    // Keyboard focus readout on Sankey node & Retention checkpoint updates aria-live LCD readout
    const sankeyFocusable = analyticsSection
      .locator('svg[aria-label="Revenue flow Sankey diagram"] [role="button"][tabindex="0"]')
      .first();
    await sankeyFocusable.focus();
    const sankeyLive = analyticsSection.locator('[aria-live="polite"]').first();
    await expect(sankeyLive).toContainText(/\$/);

    const retentionFocusable = analyticsSection
      .locator(
        'svg[aria-label="Verified player retention curve D0 through D30"] [role="button"][tabindex="0"]',
      )
      .first();
    await retentionFocusable.focus();
    const retentionLive = analyticsSection.locator('[aria-live="polite"]').nth(1);
    await expect(retentionLive).toContainText(/D\d+/);

    // 2. /dashboard/payouts analytics when signed in as Nora (creator of coral-drift)
    const noraLogin = await page.request.post(`${WEB_BASE_URL}/api/auth/dev-login`, {
      data: { walletAddress: ANVIL_ACCOUNTS[1].address },
    });
    expect(noraLogin.ok()).toBe(true);

    await page.goto("/dashboard/payouts", { waitUntil: "networkidle" });
    const payoutsAnalytics = page.locator('section[aria-labelledby="creator-analytics-heading"]');
    await expect(payoutsAnalytics).toBeVisible();
    await assertSvgHasNoNaN(
      page,
      'svg[aria-label="Revenue flow Sankey diagram"]',
      "payouts Sankey",
    );
    await assertSvgHasNoNaN(
      page,
      'svg[aria-label="Verified player retention curve D0 through D30"]',
      "payouts Retention",
    );

    // 3. EN / RU / JA i18n check on /projects/eyes-of-a-squirrel (has Analytics, SDK, and NativeDeck)
    await page.goto("/projects/eyes-of-a-squirrel", { waitUntil: "networkidle" });
    const localeBtn = page.getByTestId("locale-switcher");
    await expect(localeBtn).toHaveText("EN");

    await expect(page.locator("#creator-analytics-heading")).toHaveText("Analytics");
    await expect(page.locator("#cloud-saves-panel-heading")).toHaveText("Cloud Saves");
    await expect(page.locator("#multiplayer-lobby-heading")).toHaveText("Lobby");
    await expect(page.locator("#native-deck-heading")).toHaveText("Native Deck");
    await expect(page.locator('section[aria-labelledby="native-deck-heading"]')).toContainText(
      "Install",
    );

    // Switch to RU
    await localeBtn.click();
    await expect(localeBtn).toHaveText("RU");
    await expect(page.locator("#creator-analytics-heading")).toHaveText("Аналитика");
    await expect(page.locator("#cloud-saves-panel-heading")).toHaveText("Сохранения");
    await expect(page.locator("#multiplayer-lobby-heading")).toHaveText("Лобби");
    await expect(page.locator("#native-deck-heading")).toHaveText("Десктоп");
    await expect(page.locator('section[aria-labelledby="native-deck-heading"]')).toContainText(
      "Установить",
    );

    // Switch to JA
    await localeBtn.click();
    await expect(localeBtn).toHaveText("JA");
    await expect(page.locator("#creator-analytics-heading")).toHaveText("分析");
    await expect(page.locator("#cloud-saves-panel-heading")).toHaveText("セーブ");
    await expect(page.locator("#multiplayer-lobby-heading")).toHaveText("ロビー");
    await expect(page.locator("#native-deck-heading")).toHaveText("ネイティブ");
    await expect(page.locator('section[aria-labelledby="native-deck-heading"]')).toContainText(
      "導入",
    );

    // Restore EN
    await localeBtn.click();
    await expect(localeBtn).toHaveText("EN");

    assertCleanTracker(tracker, "analytics-and-i18n");
  });

  test("4. Native Desktop Bundle & Manifest (eyes-of-a-squirrel) + Zero TMA / @ForkPlayBot", async ({
    page,
  }) => {
    const tracker = attachErrorTrackers(page);

    // 1. NativeDeckPanel renders on /projects/eyes-of-a-squirrel with exact SHA-256 prefix
    await page.goto("/projects/eyes-of-a-squirrel", { waitUntil: "networkidle" });
    const nativeDeck = page.locator('section[aria-labelledby="native-deck-heading"]');
    await expect(nativeDeck).toBeVisible();
    await expect(nativeDeck).toContainText("PYTHON");
    await expect(nativeDeck).toContainText("squirrel_world/main.py");
    await expect(nativeDeck).toContainText(EXPECTED_SQUIRREL_SHA256.slice(0, 12));

    // 2. GET /api/projects/eyes-of-a-squirrel/native-manifest
    const manifestRes = await page.request.get(
      `${API_BASE_URL}/api/projects/eyes-of-a-squirrel/native-manifest`,
    );
    expect(manifestRes.ok()).toBe(true);
    const manifest = (await manifestRes.json()) as {
      projectSlug: string;
      nativeLaunch: { sha256: string; entrypoint: string; runtime: string } | null;
      releaseAsset: { sha256: string | null; url: string } | null;
    };
    expect(manifest.projectSlug).toBe("eyes-of-a-squirrel");
    expect(manifest.nativeLaunch?.sha256).toBe(EXPECTED_SQUIRREL_SHA256);
    expect(manifest.releaseAsset?.sha256).toBe(EXPECTED_SQUIRREL_SHA256);

    // 3. GET /api/projects/eyes-of-a-squirrel/native-bundle streams zip matching X-ForkPlay-Sha256 & expected hash
    const bundleRes = await page.request.get(
      `${API_BASE_URL}/api/projects/eyes-of-a-squirrel/native-bundle`,
    );
    expect(bundleRes.ok()).toBe(true);
    expect(bundleRes.headers()["content-type"]).toContain("application/zip");
    expect(bundleRes.headers()["x-forkplay-sha256"]).toBe(EXPECTED_SQUIRREL_SHA256);

    const bundleBytes = await bundleRes.body();
    expect(bundleBytes[0]).toBe(0x50); // 'P'
    expect(bundleBytes[1]).toBe(0x4b); // 'K'
    const actualSha256 = createHash("sha256").update(bundleBytes).digest("hex");
    expect(actualSha256).toBe(EXPECTED_SQUIRREL_SHA256);

    // 4. Verify zero Telegram Mini App / @ForkPlayBot references in UI and routes
    for (const route of ["/", "/projects/eyes-of-a-squirrel", "/wallet"]) {
      await page.goto(route, { waitUntil: "networkidle" });
      const html = await page.content();
      expect(html).not.toMatch(/@ForkPlayBot|Telegram Mini App|telegram-webapp/i);
    }

    const tmaRes = await page.request.get(`${WEB_BASE_URL}/tma`);
    expect(tmaRes.status()).toBe(404);
    const miniAppRes = await page.request.get(`${WEB_BASE_URL}/miniapp`);
    expect(miniAppRes.status()).toBe(404);

    assertCleanTracker(tracker, "native-desktop-and-zero-tma");
  });
});
