import { randomBytes, randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeDb,
  db,
  forkEdges,
  playtimeSessions,
  projects,
  projectTiers,
  subscriptions,
  users,
} from "../src/db/index.js";
import { socialRoutes } from "../src/routes/social.js";
import { createSessionToken } from "../src/services/auth/session.js";
import { sendError } from "../src/utils/errors.js";

describe("Social Layer Routes — Devlogs, Playtime-Gated Reviews, Inheritable Leaderboards & Achievements", () => {
  let app: FastifyInstance;
  const suffix = randomBytes(4).toString("hex");

  let creatorId = "";
  let patronId = "";
  let expiredPatronId = "";
  let playerId = "";
  let modId = "";

  let creatorToken = "";
  let patronToken = "";
  let expiredPatronToken = "";
  let playerToken = "";
  let modToken = "";

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];

  let parentSlug = "";
  let childSlug = "";
  let grandchildSlug = "";
  let draftSlug = "";
  let parentProjectId = "";
  let childProjectId = "";
  let grandchildProjectId = "";
  let draftProjectId = "";

  // Depth-9 chain to verify depth <= 8 ancestor walk boundary
  const deepChainProjectIds: string[] = [];
  let deepRootSlug = "";
  let deepLeafSlug = "";

  async function buildTestApp(): Promise<FastifyInstance> {
    const instance = Fastify({ logger: false });
    await instance.register(cookie);
    instance.setErrorHandler((err, request, reply) => {
      return sendError(reply, err, request);
    });
    await instance.register(socialRoutes);
    await instance.ready();
    return instance;
  }

  beforeAll(async () => {
    app = await buildTestApp();

    const [creator] = await db
      .insert(users)
      .values({
        githubLogin: `social-creator-${suffix}`,
        displayName: "Social Creator",
      })
      .returning();
    const [patron] = await db
      .insert(users)
      .values({
        githubLogin: `social-patron-${suffix}`,
        displayName: "Active Patron",
      })
      .returning();
    const [expiredPatron] = await db
      .insert(users)
      .values({
        githubLogin: `social-expired-${suffix}`,
        displayName: "Expired Patron",
      })
      .returning();
    const [player] = await db
      .insert(users)
      .values({
        githubLogin: `social-player-${suffix}`,
        displayName: "Verified Player",
      })
      .returning();
    const [mod] = await db
      .insert(users)
      .values({
        githubLogin: `social-mod-${suffix}`,
        displayName: "Platform Mod",
        isModerator: true,
      })
      .returning();

    creatorId = creator!.id;
    patronId = patron!.id;
    expiredPatronId = expiredPatron!.id;
    playerId = player!.id;
    modId = mod!.id;
    createdUserIds.push(creatorId, patronId, expiredPatronId, playerId, modId);

    creatorToken = createSessionToken(creatorId);
    patronToken = createSessionToken(patronId);
    expiredPatronToken = createSessionToken(expiredPatronId);
    playerToken = createSessionToken(playerId);
    modToken = createSessionToken(modId);

    parentSlug = `social-parent-${suffix}`;
    childSlug = `social-child-${suffix}`;
    grandchildSlug = `social-grandchild-${suffix}`;
    draftSlug = `social-draft-${suffix}`;

    const [parent] = await db
      .insert(projects)
      .values({
        creatorId,
        slug: parentSlug,
        title: "Social Parent Game",
        description: "Parent game for testing social features and inheritance.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-test",
        githubRepo: `parent-${suffix}`,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    const [child] = await db
      .insert(projects)
      .values({
        creatorId: playerId,
        slug: childSlug,
        title: "Social Child Mod",
        description: "Child fork inheriting boards and achievements from parent.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-test",
        githubRepo: `child-${suffix}`,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    const [grandchild] = await db
      .insert(projects)
      .values({
        creatorId: patronId,
        slug: grandchildSlug,
        title: "Social Grandchild Remix",
        description: "Grandchild fork inheriting from child/parent.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-test",
        githubRepo: `grandchild-${suffix}`,
        discoveryStatus: "PUBLIC",
      })
      .returning();
    const [draft] = await db
      .insert(projects)
      .values({
        creatorId,
        slug: draftSlug,
        title: "Social Draft Game",
        description: "Unpublished draft project.",
        engine: "HTML5",
        language: "TypeScript",
        githubOwner: "forkplay-test",
        githubRepo: `draft-${suffix}`,
        discoveryStatus: "DRAFT",
      })
      .returning();

    parentProjectId = parent!.id;
    childProjectId = child!.id;
    grandchildProjectId = grandchild!.id;
    draftProjectId = draft!.id;
    createdProjectIds.push(parentProjectId, childProjectId, grandchildProjectId, draftProjectId);

    await db.insert(forkEdges).values([
      {
        parentProjectId,
        childProjectId,
        forkType: "MOD",
        verifiedLineage: true,
        upstreamBps: 1500,
      },
      {
        parentProjectId: childProjectId,
        childProjectId: grandchildProjectId,
        forkType: "FORK",
        verifiedLineage: true,
        upstreamBps: 1500,
      },
    ]);

    // Active & expired patron subscriptions for parentProjectId
    const [tier] = await db
      .insert(projectTiers)
      .values({
        projectId: parentProjectId,
        name: "Supporter",
        description: "Patron devlog access",
        priceUsdc: "5.000000",
      })
      .returning();

    const now = Date.now();
    await db.insert(subscriptions).values([
      {
        projectId: parentProjectId,
        tierId: tier!.id,
        subscriberId: patronId,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "5.000000",
        status: "ACTIVE",
        startedAt: new Date(now - 3600_000),
        expiresAt: new Date(now + 30 * 86_400_000),
      },
      {
        projectId: parentProjectId,
        tierId: tier!.id,
        subscriberId: expiredPatronId,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "5.000000",
        status: "ACTIVE",
        startedAt: new Date(now - 60 * 86_400_000),
        expiresAt: new Date(now - 86_400_000),
      },
    ]);

    // Build a 10-node chain (depth 9 from leaf to root) to test depth <= 8 bound
    for (let i = 0; i < 10; i += 1) {
      const slug = `deep-${i}-${suffix}`;
      const [node] = await db
        .insert(projects)
        .values({
          creatorId,
          slug,
          title: `Deep Node ${i}`,
          description: "Chain node for depth boundary test",
          engine: "HTML5",
          language: "TypeScript",
          githubOwner: "forkplay-test",
          githubRepo: `deep-${i}-${suffix}`,
          discoveryStatus: "PUBLIC",
        })
        .returning();
      deepChainProjectIds.push(node!.id);
      createdProjectIds.push(node!.id);
      if (i === 0) deepRootSlug = slug;
      if (i === 9) deepLeafSlug = slug;
    }

    for (let i = 0; i < 9; i += 1) {
      await db.insert(forkEdges).values({
        parentProjectId: deepChainProjectIds[i]!,
        childProjectId: deepChainProjectIds[i + 1]!,
        forkType: "FORK",
        upstreamBps: 1000,
      });
    }
  });

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await db.delete(forkEdges).where(inArray(forkEdges.childProjectId, createdProjectIds));
      await db.delete(forkEdges).where(inArray(forkEdges.parentProjectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db
        .delete(playtimeSessions)
        .where(inArray(playtimeSessions.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdUserIds.length > 0) {
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
    await app.close();
    await closeDb();
  });

  // ============================================================================
  // 1. Devlogs & PATRON_ONLY Masking
  // ============================================================================

  describe("Devlogs & PATRON_ONLY gating", () => {
    let publicDevlogId = "";
    let patronDevlogId = "";

    it("allows creator to post PUBLIC and PATRON_ONLY devlogs while rejecting non-creators", async () => {
      const forbiddenRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/devlogs`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: {
          title: "Unauthorized Post",
          bodyMarkdown: "Should not be allowed to publish devlog here.",
          visibility: "PUBLIC",
        },
      });
      expect(forbiddenRes.statusCode).toBe(403);

      const pubRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/devlogs`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          title: "Patch 1.2 Live",
          bodyMarkdown: "Public notes on reef physics and caustics optimization.",
          visibility: "PUBLIC",
          releaseTag: "v1.2.0",
        },
      });
      expect(pubRes.statusCode).toBe(201);
      publicDevlogId = pubRes.json().devlog.id;
      expect(pubRes.json().devlog.locked).toBe(false);

      const patRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/devlogs`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          title: "Secret Boss Concept Art",
          bodyMarkdown: "SECRET_PATRON_ONLY_PAYLOAD: Leviathan phase 2 shader breakdown.",
          visibility: "PATRON_ONLY",
          coverMediaUrl: "/covers/coral-drift.jpg",
        },
      });
      expect(patRes.statusCode).toBe(201);
      patronDevlogId = patRes.json().devlog.id;
    });

    it("masks PATRON_ONLY bodyMarkdown & coverMediaUrl for guests, non-patrons, and expired patrons", async () => {
      for (const headers of [
        undefined,
        { authorization: `Bearer ${playerToken}` },
        { authorization: `Bearer ${expiredPatronToken}` },
      ]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/projects/${parentSlug}/devlogs`,
          ...(headers ? { headers } : {}),
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as {
          devlogs: Array<{
            id: string;
            visibility: string;
            locked: boolean;
            bodyMarkdown: string | null;
            coverMediaUrl: string | null;
          }>;
        };

        const pub = body.devlogs.find((d) => d.id === publicDevlogId)!;
        expect(pub.locked).toBe(false);
        expect(pub.bodyMarkdown).toContain("caustics optimization");

        const pat = body.devlogs.find((d) => d.id === patronDevlogId)!;
        expect(pat.visibility).toBe("PATRON_ONLY");
        expect(pat.locked).toBe(true);
        expect(pat.bodyMarkdown).toBeNull();
        expect(pat.coverMediaUrl).toBeNull();
        expect(JSON.stringify(res.json())).not.toContain("SECRET_PATRON_ONLY_PAYLOAD");
      }
    });

    it("unmasks PATRON_ONLY devlogs for active non-expired patron, creator, and moderator", async () => {
      for (const token of [patronToken, creatorToken, modToken]) {
        const res = await app.inject({
          method: "GET",
          url: `/api/projects/${parentSlug}/devlogs`,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.statusCode).toBe(200);
        const pat = res.json().devlogs.find((d: { id: string }) => d.id === patronDevlogId);
        expect(pat.locked).toBe(false);
        expect(pat.bodyMarkdown).toContain("SECRET_PATRON_ONLY_PAYLOAD");
        expect(pat.coverMediaUrl).toBe("/covers/coral-drift.jpg");
      }
    });

    it("supports PATCH and DELETE devlogs for creator/mod and hides DRAFT projects", async () => {
      const draftRes = await app.inject({
        method: "GET",
        url: `/api/projects/${draftSlug}/devlogs`,
        headers: { authorization: `Bearer ${playerToken}` },
      });
      expect(draftRes.statusCode).toBe(404);

      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/projects/${parentSlug}/devlogs/${publicDevlogId}`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: { title: "Patch 1.2.1 Live" },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().devlog.title).toBe("Patch 1.2.1 Live");

      const delForbidden = await app.inject({
        method: "DELETE",
        url: `/api/projects/${parentSlug}/devlogs/${publicDevlogId}`,
        headers: { authorization: `Bearer ${playerToken}` },
      });
      expect(delForbidden.statusCode).toBe(403);

      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/projects/${parentSlug}/devlogs/${publicDevlogId}`,
        headers: { authorization: `Bearer ${creatorToken}` },
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json().deleted).toBe(true);
    });
  });

  // ============================================================================
  // 2. Playtime-Gated Reviews
  // ============================================================================

  describe("Playtime-Gated Reviews", () => {
    it("rejects reviews below verified playtime threshold with 403 and details, and rejects creator self-review", async () => {
      const now = new Date();
      // Give player 30s verified + 90s UNVERIFIED playtime -> actual verified is only 30s (< 60s)
      await db.insert(playtimeSessions).values([
        {
          userId: playerId,
          sessionToken: `sess-v1-${randomUUID()}`,
          projectId: parentProjectId,
          startedAt: now,
          lastHeartbeatAt: now,
          durationSeconds: 30,
          verified: true,
        },
        {
          userId: playerId,
          sessionToken: `sess-unv-${randomUUID()}`,
          projectId: parentProjectId,
          startedAt: now,
          lastHeartbeatAt: now,
          durationSeconds: 90,
          verified: false,
        },
        {
          userId: creatorId,
          sessionToken: `sess-creator-${randomUUID()}`,
          projectId: parentProjectId,
          startedAt: now,
          lastHeartbeatAt: now,
          durationSeconds: 180,
          verified: true,
        },
      ]);

      const underThresholdRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/reviews`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: {
          rating: 5,
          title: "Too early",
          body: "Trying to review before reaching minimum verified playtime.",
        },
      });
      expect(underThresholdRes.statusCode).toBe(403);
      expect(underThresholdRes.json().error.code).toBe("FORBIDDEN");
      expect(underThresholdRes.json().error.details).toEqual({
        requiredSeconds: 60,
        actualSeconds: 30,
      });

      const selfReviewRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/reviews`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          rating: 5,
          title: "Best game ever",
          body: "Creators should never be able to review their own game.",
        },
      });
      expect(selfReviewRes.statusCode).toBe(403);
    });

    it("allows review once verified playtime >= threshold and supports updating review", async () => {
      const now = new Date();
      // Add 45s more verified playtime -> total 75s >= 60s
      await db.insert(playtimeSessions).values({
        userId: playerId,
        sessionToken: `sess-v2-${randomUUID()}`,
        projectId: parentProjectId,
        startedAt: now,
        lastHeartbeatAt: now,
        durationSeconds: 45,
        verified: true,
      });

      const getBefore = await app.inject({
        method: "GET",
        url: `/api/projects/${parentSlug}/reviews`,
        headers: { authorization: `Bearer ${playerToken}` },
      });
      expect(getBefore.statusCode).toBe(200);
      expect(getBefore.json().viewerVerifiedPlaytimeSeconds).toBe(75);
      expect(getBefore.json().viewerCanReview).toBe(true);

      const postRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/reviews`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: {
          rating: 4,
          title: "Crisp underwater physics",
          body: "Great shader feel and responsive movement across coral arches.",
        },
      });
      expect(postRes.statusCode).toBe(201);
      expect(postRes.json().review.verifiedPlaytimeSecondsAtPost).toBe(75);

      const updateRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/reviews`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: {
          rating: 5,
          title: "Even better after update",
          body: "Updated my rating after playing another round with smooth frame pacing.",
        },
      });
      expect(updateRes.statusCode).toBe(200);
      expect(updateRes.json().updated).toBe(true);

      const getAfter = await app.inject({
        method: "GET",
        url: `/api/projects/${parentSlug}/reviews`,
      });
      expect(getAfter.statusCode).toBe(200);
      expect(getAfter.json().totalReviews).toBe(1);
      expect(getAfter.json().averageRating).toBe(5);
      expect(getAfter.json().viewerCanReview).toBe(false);
    });
  });

  // ============================================================================
  // 3. Inheritable & Extensible Leaderboards
  // ============================================================================

  describe("Fork-Inheritable Leaderboards", () => {
    it("inherits ancestor boards unless overridden locally, enforces personal-best direction, and separates scope=local vs scope=lineage", async () => {
      // Parent creates DESC and ASC boards
      const createDesc = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          boardKey: "distance-m",
          title: "Max Distance",
          unit: "m",
          sortDirection: "DESC",
        },
      });
      expect(createDesc.statusCode).toBe(201);

      const createAsc = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          boardKey: "best-time-ms",
          title: "Speedrun Time",
          unit: "ms",
          sortDirection: "ASC",
        },
      });
      expect(createAsc.statusCode).toBe(201);

      // Child fork inherits both boards
      const childBoardsRes = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/leaderboards`,
      });
      expect(childBoardsRes.statusCode).toBe(200);
      const childBoards = childBoardsRes.json().leaderboards as Array<{
        boardKey: string;
        scope: string;
        originProjectSlug: string;
      }>;
      expect(childBoards.length).toBe(2);
      expect(childBoards.every((b) => b.scope === "INHERITED")).toBe(true);
      expect(childBoards.every((b) => b.originProjectSlug === parentSlug)).toBe(true);

      // Player submits 500m on parent, 300m on child, then 250m (worse, ignored) on child, then 650m (better) on parent
      const p1 = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards/distance-m/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 500 },
      });
      expect(p1.statusCode).toBe(201);
      expect(p1.json().improved).toBe(true);

      const c1 = await app.inject({
        method: "POST",
        url: `/api/projects/${childSlug}/leaderboards/distance-m/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 300 },
      });
      expect(c1.statusCode).toBe(201);
      expect(c1.json().improved).toBe(true);

      const cWorse = await app.inject({
        method: "POST",
        url: `/api/projects/${childSlug}/leaderboards/distance-m/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 250 },
      });
      expect(cWorse.statusCode).toBe(200);
      expect(cWorse.json().improved).toBe(false);
      expect(cWorse.json().entry.score).toBe(300);

      // Patron sets 720m on grandchild
      const gc1 = await app.inject({
        method: "POST",
        url: `/api/projects/${grandchildSlug}/leaderboards/distance-m/scores`,
        headers: { authorization: `Bearer ${patronToken}` },
        payload: { score: 720 },
      });
      expect(gc1.statusCode).toBe(201);

      // Beating score on parent must NOT overwrite player's scope=local score on child
      const pBetter = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards/distance-m/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 650 },
      });
      expect(pBetter.statusCode).toBe(200);
      expect(pBetter.json().improved).toBe(true);

      const localChildScores = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/leaderboards/distance-m/scores?scope=local`,
      });
      expect(localChildScores.statusCode).toBe(200);
      expect(localChildScores.json().entries).toHaveLength(1);
      expect(localChildScores.json().entries[0].score).toBe(300);
      expect(localChildScores.json().entries[0].projectSlug).toBe(childSlug);

      const lineageScores = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/leaderboards/distance-m/scores?scope=lineage`,
      });
      expect(lineageScores.statusCode).toBe(200);
      expect(lineageScores.json().entries).toHaveLength(3);
      expect(lineageScores.json().entries.map((e: { score: number }) => e.score)).toEqual([
        720, 650, 300,
      ]);
      expect(lineageScores.json().entries[0].projectSlug).toBe(grandchildSlug);

      // ASC sortDirection check on best-time-ms: 1200ms then 1500ms (worse) then 950ms (better)
      await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards/best-time-ms/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 1200 },
      });
      const ascWorse = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards/best-time-ms/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 1500 },
      });
      expect(ascWorse.json().improved).toBe(false);
      const ascBetter = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/leaderboards/best-time-ms/scores`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: { score: 950 },
      });
      expect(ascBetter.json().improved).toBe(true);
      expect(ascBetter.json().entry.score).toBe(950);

      // Child overrides best-time-ms locally -> scope becomes LOCAL on child
      const overrideRes = await app.inject({
        method: "POST",
        url: `/api/projects/${childSlug}/leaderboards`,
        headers: { authorization: `Bearer ${playerToken}` },
        payload: {
          boardKey: "best-time-ms",
          title: "Mod Speedrun",
          unit: "ms",
          sortDirection: "ASC",
        },
      });
      expect(overrideRes.statusCode).toBe(201);

      const afterOverride = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/leaderboards`,
      });
      const overridden = afterOverride
        .json()
        .leaderboards.find((b: { boardKey: string }) => b.boardKey === "best-time-ms");
      expect(overridden.scope).toBe("LOCAL");
      expect(overridden.originProjectSlug).toBe(childSlug);
      expect(overridden.entries).toHaveLength(0);
    });

    it("enforces depth <= 8 boundary on ancestor inheritance", async () => {
      await app.inject({
        method: "POST",
        url: `/api/projects/${deepRootSlug}/leaderboards`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          boardKey: "deep-root-score",
          title: "Deep Root Board",
          unit: "pts",
          sortDirection: "DESC",
        },
      });

      const leafBoardsRes = await app.inject({
        method: "GET",
        url: `/api/projects/${deepLeafSlug}/leaderboards`,
      });
      expect(leafBoardsRes.statusCode).toBe(200);
      expect(leafBoardsRes.json().leaderboards).toHaveLength(0);
    });
  });

  // ============================================================================
  // 4. Inheritable & Extensible Achievements
  // ============================================================================

  describe("Fork-Inheritable Achievements", () => {
    it("inherits parent achievements on child forks and unlocks idempotently", async () => {
      const defRes = await app.inject({
        method: "POST",
        url: `/api/projects/${parentSlug}/achievements`,
        headers: { authorization: `Bearer ${creatorToken}` },
        payload: {
          code: "first-dive",
          title: "First Dive",
          description: "Reach the sunlit coral trench.",
          iconBadge: "TROPHY",
          points: 25,
        },
      });
      expect(defRes.statusCode).toBe(201);

      const listChild = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/achievements`,
        headers: { authorization: `Bearer ${patronToken}` },
      });
      expect(listChild.statusCode).toBe(200);
      expect(listChild.json().achievements).toHaveLength(1);
      expect(listChild.json().achievements[0].scope).toBe("INHERITED");
      expect(listChild.json().achievements[0].originProjectSlug).toBe(parentSlug);
      expect(listChild.json().achievements[0].unlocked).toBe(false);

      const unlock1 = await app.inject({
        method: "POST",
        url: `/api/projects/${childSlug}/achievements/first-dive/unlock`,
        headers: { authorization: `Bearer ${patronToken}` },
      });
      expect(unlock1.statusCode).toBe(200);
      expect(unlock1.json().unlocked).toBe(true);
      expect(unlock1.json().alreadyUnlocked).toBe(false);

      const unlock2 = await app.inject({
        method: "POST",
        url: `/api/projects/${childSlug}/achievements/first-dive/unlock`,
        headers: { authorization: `Bearer ${patronToken}` },
      });
      expect(unlock2.statusCode).toBe(200);
      expect(unlock2.json().unlocked).toBe(true);
      expect(unlock2.json().alreadyUnlocked).toBe(true);

      const listAfter = await app.inject({
        method: "GET",
        url: `/api/projects/${childSlug}/achievements`,
        headers: { authorization: `Bearer ${patronToken}` },
      });
      expect(listAfter.json().achievements[0].unlocked).toBe(true);
      expect(listAfter.json().achievements[0].unlockedAt).toBeTruthy();
    });
  });
});
