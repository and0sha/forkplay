import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { closeDb } from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";

describe("SOTA Recommendations & Bilingual Abstract Similarity Search API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
  });

  async function devLogin(handle: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { token: string; user: { id: string } };
  }

  it("ranks EN & RU abstract similarity queries accurately and strictly excludes SUSPECTED_PARASITE projects", async () => {
    const enReef = await app.inject({
      method: "GET",
      url: "/api/search/semantic?q=sunlit+underwater+coral+reef+with+sea+turtle&limit=6",
    });
    expect(enReef.statusCode).toBe(200);
    const enBody = enReef.json() as {
      results: Array<{
        project: { slug: string; discoveryStatus: string };
        similarityScore: number;
        matchedConcepts: string[];
        explanation: string;
      }>;
      expandedConcepts: string[];
    };
    expect(enBody.results.length).toBeGreaterThanOrEqual(3);
    expect(enBody.results[0]!.project.slug).toBe("coral-drift");
    expect(enBody.results.every((r) => r.project.discoveryStatus === "PUBLIC")).toBe(true);
    expect(enBody.results.some((r) => r.project.slug === "coral-reef-rip")).toBe(false);
    expect(enBody.results[0]!.explanation.length).toBeGreaterThan(5);

    const ruReef = await app.inject({
      method: "POST",
      url: "/api/search/semantic",
      payload: {
        q: "подводный коралловый риф с черепахой",
        limit: 6,
      },
    });
    expect(ruReef.statusCode).toBe(200);
    const ruBody = ruReef.json();
    expect(ruBody.results[0].project.slug).toBe("coral-drift");
    expect(
      ruBody.results.some(
        (r: { project: { slug: string } }) => r.project.slug === "coral-reef-rip",
      ),
    ).toBe(false);

    const squirrelQuery = await app.inject({
      method: "GET",
      url: `/api/search/semantic?q=${encodeURIComponent("procedural autumn forest through the eyes of a squirrel in python")}&limit=5`,
    });
    expect(squirrelQuery.statusCode).toBe(200);
    expect(squirrelQuery.json().results[0].project.slug).toBe("eyes-of-a-squirrel");

    const ruWhale = await app.inject({
      method: "POST",
      url: "/api/search/semantic",
      payload: {
        q: "яркая аркада про кита и волны",
        limit: 5,
      },
    });
    expect(ruWhale.statusCode).toBe(200);
    const topWhaleSlugs = ruWhale
      .json()
      .results.slice(0, 2)
      .map((r: { project: { slug: string } }) => r.project.slug);
    expect(topWhaleSlugs).toContain("whale-slam");

    const planetQuery = await app.inject({
      method: "GET",
      url: `/api/search/semantic?q=${encodeURIComponent("cozy pastel mini-planet diorama builder")}&limit=5`,
    });
    expect(planetQuery.statusCode).toBe(200);
    expect(planetQuery.json().results[0].project.slug).toBe("juniwick-planets");
  });

  it("returns lineage-aware similar projects from GET /api/projects/:slug/similar excluding parasites", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/projects/juniwick-planets/similar?limit=5",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      anchorSlug: string;
      results: Array<{
        project: { slug: string; discoveryStatus: string };
        lineageRelation: string;
        similarityScore: number;
      }>;
    };
    expect(body.anchorSlug).toBe("juniwick-planets");
    expect(body.results.length).toBeGreaterThanOrEqual(3);
    expect(body.results.every((r) => r.project.discoveryStatus === "PUBLIC")).toBe(true);
    expect(body.results.some((r) => r.project.slug === "coral-reef-rip")).toBe(false);

    const parentItem = body.results.find((r) => r.project.slug === "whale-slam");
    expect(parentItem?.lineageRelation).toBe("PARENT");

    const ancestorItem = body.results.find((r) => r.project.slug === "coral-drift");
    expect(ancestorItem?.lineageRelation).toBe("ANCESTOR");
  });

  it("validates client interaction restrictions, adapts recommendations in real time, suppresses DISMISS, and serves taste profile", async () => {
    // 1. Reject server-only event types in POST /api/interactions
    for (const forbiddenEvent of ["DONATE", "FORK", "SUBSCRIBE", "PLAY_HEARTBEAT"]) {
      const badRes = await app.inject({
        method: "POST",
        url: "/api/interactions",
        payload: {
          projectSlug: "coral-drift",
          eventType: forbiddenEvent,
        },
      });
      expect(badRes.statusCode).toBe(400);
    }

    // 2. Reject interactions targeting non-PUBLIC projects
    const parasiteInteract = await app.inject({
      method: "POST",
      url: "/api/interactions",
      payload: {
        projectSlug: "coral-reef-rip",
        eventType: "LIKE",
      },
    });
    expect(parasiteInteract.statusCode).toBe(404);

    // 3. Anonymous session cold-start -> session personalization
    const anonLike = await app.inject({
      method: "POST",
      url: "/api/interactions",
      payload: {
        projectSlug: "juniwick-planets",
        eventType: "LIKE",
        active: true,
      },
    });
    expect(anonLike.statusCode).toBe(200);
    const setCookieHeader = anonLike.headers["set-cookie"];
    const recCookie = Array.isArray(setCookieHeader)
      ? setCookieHeader.find((c) => c.startsWith("forkplay_rec_session="))
      : setCookieHeader;
    expect(recCookie).toBeDefined();
    const cookiePair = recCookie!.split(";")[0]!;

    const sessionRecs = await app.inject({
      method: "GET",
      url: "/api/recommendations?limit=6",
      headers: { cookie: cookiePair },
    });
    expect(sessionRecs.statusCode).toBe(200);
    expect(sessionRecs.json().profileSummary.mode).toBe("session");

    // 4. Unauthenticated taste-profile returns 401
    const unauthTaste = await app.inject({
      method: "GET",
      url: "/api/users/me/taste-profile",
    });
    expect(unauthTaste.statusCode).toBe(401);

    // 5. Fresh authenticated user interacts with void-engine-rs -> taste shifts & DISMISS suppresses
    const freshWallet = `0x72000000000000000000000000000000${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { walletAddress: freshWallet, handle: `rec-tester-${randomUUID().slice(0, 6)}` },
    });
    expect(loginRes.statusCode).toBe(200);
    const freshToken = loginRes.json().token as string;

    const coldRecs = await app.inject({
      method: "GET",
      url: "/api/recommendations?limit=10",
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(coldRecs.statusCode).toBe(200);
    expect(coldRecs.json().profileSummary.mode).toBe("cold_start");

    // Like & PLAY_START on eyes-of-a-squirrel
    await app.inject({
      method: "POST",
      url: "/api/interactions",
      headers: { authorization: `Bearer ${freshToken}` },
      payload: { projectSlug: "eyes-of-a-squirrel", eventType: "LIKE", active: true },
    });
    await app.inject({
      method: "POST",
      url: "/api/interactions",
      headers: { authorization: `Bearer ${freshToken}` },
      payload: { projectSlug: "eyes-of-a-squirrel", eventType: "PLAY_START" },
    });

    const warmRecs = await app.inject({
      method: "GET",
      url: "/api/recommendations?limit=10",
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(warmRecs.statusCode).toBe(200);
    const warmBody = warmRecs.json() as {
      profileSummary: { mode: string; interactionCount: number; topEngines: string[] };
      items: Array<{
        project: { slug: string; discoveryStatus: string };
        reasons: Array<{ code: string; label: string }>;
      }>;
    };
    expect(warmBody.profileSummary.mode).toBe("personalized");
    expect(warmBody.profileSummary.interactionCount).toBeGreaterThanOrEqual(2);
    expect(warmBody.profileSummary.topEngines).toContain("Python / Procedural 3D");
    expect(warmBody.items.every((i) => i.project.discoveryStatus === "PUBLIC")).toBe(true);
    expect(warmBody.items.some((i) => i.project.slug === "coral-reef-rip")).toBe(false);
    expect(warmBody.items.every((i) => i.reasons.length >= 1)).toBe(true);

    // Dismiss coral-drift -> immediately suppressed from recommendations
    const dismissRes = await app.inject({
      method: "POST",
      url: "/api/interactions",
      headers: { authorization: `Bearer ${freshToken}` },
      payload: { projectSlug: "coral-drift", eventType: "DISMISS", active: true },
    });
    expect(dismissRes.statusCode).toBe(200);

    const afterDismissRecs = await app.inject({
      method: "GET",
      url: "/api/recommendations?limit=20",
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(afterDismissRecs.statusCode).toBe(200);
    expect(
      afterDismissRecs
        .json()
        .items.some((i: { project: { slug: string } }) => i.project.slug === "coral-drift"),
    ).toBe(false);

    // Taste profile reflects Python / Procedural 3D + eyes-of-a-squirrel anchor + dismissedSlugs
    const tasteRes = await app.inject({
      method: "GET",
      url: "/api/users/me/taste-profile",
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(tasteRes.statusCode).toBe(200);
    const taste = tasteRes.json();
    expect(
      taste.positiveAnchors.some(
        (a: { projectSlug: string }) => a.projectSlug === "eyes-of-a-squirrel",
      ),
    ).toBe(true);
    expect(taste.dismissedSlugs).toContain("coral-drift");

    // Verify Nora's seeded personalized feed works cleanly too
    const nora = await devLogin("nora-reef");
    const noraRecs = await app.inject({
      method: "GET",
      url: "/api/recommendations?limit=8",
      headers: { authorization: `Bearer ${nora.token}` },
    });
    expect(noraRecs.statusCode).toBe(200);
    expect(noraRecs.json().profileSummary.mode).toBe("personalized");

    // R2-MED-17: /api/projects/:slug/similar hides non-PUBLIC (FROZEN/PENDING_BOND) anchors from anonymous callers
    const parasiteSimilar = await app.inject({
      method: "GET",
      url: "/api/projects/coral-reef-rip/similar?limit=4",
    });
    expect(parasiteSimilar.statusCode).toBe(404);
  });
});
