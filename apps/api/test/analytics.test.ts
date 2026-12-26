import { randomUUID } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatBaseUnitsToUsdc, parseUsdcToBaseUnits } from "@forkplay/shared";
import { buildApp } from "../src/app.js";
import {
  closeDb,
  db,
  donations,
  forkEdges,
  playtimeSessions,
  projects,
  splitConfigs,
  splitLedgerEntries,
  splitRecipients,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { recalculateProjectDiscoveryScore } from "../src/services/discovery.js";

describe("Milestone 3 — Creator Analytics (Sankey Revenue Graph + D1/D7/D30 Cohorts)", () => {
  let app: FastifyInstance;
  const createdProjectIds: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    if (createdProjectIds.length > 0) {
      await db
        .delete(playtimeSessions)
        .where(inArray(playtimeSessions.projectId, createdProjectIds));
      await db
        .delete(splitLedgerEntries)
        .where(inArray(splitLedgerEntries.projectId, createdProjectIds));
      await db.delete(donations).where(inArray(donations.projectId, createdProjectIds));
      await db
        .delete(forkEdges)
        .where(
          or(
            inArray(forkEdges.parentProjectId, createdProjectIds),
            inArray(forkEdges.childProjectId, createdProjectIds),
          ),
        );
      await db
        .delete(splitRecipients)
        .where(inArray(splitRecipients.recipientProjectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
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
    return res.json() as {
      token: string;
      user: {
        id: string;
        displayName: string;
        githubLogin: string | null;
        walletAddress: string | null;
      };
    };
  }

  async function createProject(
    token: string,
    slug: string,
    title: string,
    opts?: { publish?: boolean },
  ) {
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        slug,
        title,
        description: `Analytics test project ${title}`,
        engine: "WebGL",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "test-owner",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const project = createRes.json().project as { id: string; slug: string };
    createdProjectIds.push(project.id);
    if (opts?.publish) {
      await db
        .update(projects)
        .set({ discoveryStatus: "PUBLIC", listingBondStatus: "BONDED" })
        .where(eq(projects.id, project.id));
    }
    return project;
  }

  it("computes exact micro-USDC Sankey DAG, isolates multi-hop fork attribution across sibling roots, and separates curator fees from referred gross", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");
    const kevin = await devLogin("kevin-juniwick");
    const dave = await devLogin("dave-curator");

    const suffix = randomUUID().slice(0, 8);
    const rootA1 = await createProject(nora.token, `ana-a1-${suffix}`, "Root A1", {
      publish: true,
    });
    const rootA2 = await createProject(nora.token, `ana-a2-${suffix}`, "Root A2", {
      publish: true,
    });
    const forkB = await createProject(sol.token, `ana-b-${suffix}`, "Fork B", { publish: true });
    const forkC = await createProject(kevin.token, `ana-c-${suffix}`, "Fork C", { publish: true });

    // A1 -> B -> C lineage
    await db.insert(forkEdges).values([
      {
        parentProjectId: rootA1.id,
        childProjectId: forkB.id,
        forkType: "MOD",
        verifiedLineage: true,
        badge: "OFFICIAL_FORK",
        upstreamBps: 3000,
      },
      {
        parentProjectId: forkB.id,
        childProjectId: forkC.id,
        forkType: "TOTAL_CONVERSION",
        verifiedLineage: true,
        badge: "SPLIT_COMPLIANT",
        upstreamBps: 4000,
      },
    ]);

    // 1. Direct micro-USDC donation on A1: 12.345678 USDC
    const donA1Id = randomUUID();
    await db.insert(donations).values({
      id: donA1Id,
      projectId: rootA1.id,
      donorId: sol.user.id,
      paymentRail: "USDC_ONCHAIN",
      amountUsdc: "12.345678",
      status: "CONFIRMED",
    });
    await db.insert(splitLedgerEntries).values({
      paymentType: "DONATION",
      paymentId: donA1Id,
      projectId: rootA1.id,
      recipientAddress: nora.user.walletAddress!.toLowerCase(),
      recipientUserId: nora.user.id,
      role: "CREATOR",
      amountUsdc: "12.345678",
      paymentRail: "USDC_ONCHAIN",
    });

    // 2. Direct donation on A2: 1.000001 USDC (must NOT appear in A1!)
    const donA2Id = randomUUID();
    await db.insert(donations).values({
      id: donA2Id,
      projectId: rootA2.id,
      donorId: sol.user.id,
      paymentRail: "FIAT_ADAPTER",
      amountUsdc: "1.000001",
      status: "CONFIRMED",
    });
    await db.insert(splitLedgerEntries).values({
      paymentType: "DONATION",
      paymentId: donA2Id,
      projectId: rootA2.id,
      recipientAddress: nora.user.walletAddress!.toLowerCase(),
      recipientUserId: nora.user.id,
      role: "CREATOR",
      amountUsdc: "1.000001",
      paymentRail: "FIAT_ADAPTER",
    });

    // 3. Donation on Fork B: 10.000000 USDC -> 7.000000 CREATOR (Sol), 3.000000 UPSTREAM (Nora)
    const donBId = randomUUID();
    await db.insert(donations).values({
      id: donBId,
      projectId: forkB.id,
      donorId: kevin.user.id,
      paymentRail: "USDC_ONCHAIN",
      amountUsdc: "10.000000",
      status: "CONFIRMED",
    });
    await db.insert(splitLedgerEntries).values([
      {
        paymentType: "DONATION",
        paymentId: donBId,
        projectId: forkB.id,
        recipientAddress: sol.user.walletAddress!.toLowerCase(),
        recipientUserId: sol.user.id,
        role: "CREATOR",
        amountUsdc: "7.000000",
        paymentRail: "USDC_ONCHAIN",
      },
      {
        paymentType: "DONATION",
        paymentId: donBId,
        projectId: forkB.id,
        recipientAddress: nora.user.walletAddress!.toLowerCase(),
        recipientUserId: nora.user.id,
        role: "UPSTREAM",
        amountUsdc: "3.000000",
        paymentRail: "USDC_ONCHAIN",
      },
    ]);

    // 4. Curator-referred donation on Fork C: 50.000000 gross -> 1.000000 CURATOR_POOL (Dave),
    // 29.400000 CREATOR (Kevin), 12.250000 UPSTREAM (Sol), 7.350000 UPSTREAM (Nora)
    const donCId = randomUUID();
    await db.insert(donations).values({
      id: donCId,
      projectId: forkC.id,
      donorId: nora.user.id,
      paymentRail: "TELEGRAM_TRIBUTE",
      amountUsdc: "50.000000",
      curatorRefId: dave.user.id,
      status: "CONFIRMED",
    });
    await db.insert(splitLedgerEntries).values([
      {
        paymentType: "DONATION",
        paymentId: donCId,
        projectId: forkC.id,
        recipientAddress: dave.user.walletAddress!.toLowerCase(),
        recipientUserId: dave.user.id,
        role: "CURATOR_POOL",
        amountUsdc: "1.000000",
        paymentRail: "TELEGRAM_TRIBUTE",
      },
      {
        paymentType: "DONATION",
        paymentId: donCId,
        projectId: forkC.id,
        recipientAddress: kevin.user.walletAddress!.toLowerCase(),
        recipientUserId: kevin.user.id,
        role: "CREATOR",
        amountUsdc: "29.400000",
        paymentRail: "TELEGRAM_TRIBUTE",
      },
      {
        paymentType: "DONATION",
        paymentId: donCId,
        projectId: forkC.id,
        recipientAddress: sol.user.walletAddress!.toLowerCase(),
        recipientUserId: sol.user.id,
        role: "UPSTREAM",
        amountUsdc: "12.250000",
        paymentRail: "TELEGRAM_TRIBUTE",
      },
      {
        paymentType: "DONATION",
        paymentId: donCId,
        projectId: forkC.id,
        recipientAddress: nora.user.walletAddress!.toLowerCase(),
        recipientUserId: nora.user.id,
        role: "UPSTREAM",
        amountUsdc: "7.350000",
        paymentRail: "TELEGRAM_TRIBUTE",
      },
    ]);

    // Inspect Root A1 analytics
    const a1Res = await app.inject({
      method: "GET",
      url: `/api/projects/${rootA1.slug}/analytics?window=30d`,
    });
    expect(a1Res.statusCode).toBe(200);
    const a1Body = a1Res.json();

    expect(a1Body.summary.directCreatorUsdc).toBe("12.345678");
    // 3.000000 (Fork B) + 7.350000 (Fork C) = 10.350000
    expect(a1Body.summary.forkUpstreamUsdc).toBe("10.350000");
    // Exact bigint sum: 12.345678 + 10.350000 = 22.695678 (zero curator fee mixed in!)
    const expectedNet = formatBaseUnitsToUsdc(
      parseUsdcToBaseUnits(a1Body.summary.directCreatorUsdc) +
        parseUsdcToBaseUnits(a1Body.summary.forkUpstreamUsdc),
    );
    expect(a1Body.summary.totalCreatorNetUsdc).toBe(expectedNet);
    expect(a1Body.summary.totalCreatorNetUsdc).toBe("22.695678");
    expect(a1Body.summary.curatorFeeUsdc).toBe("1.000000");
    expect(a1Body.summary.curatorReferredGrossUsdc).toBe("50.000000");

    // Verify 3-column acyclic Sankey (all links strictly go column 0 -> 1 or 1 -> 2)
    const nodeColById = new Map<string, number>(
      (a1Body.sankey.nodes as Array<{ id: string; column: number }>).map((n) => [n.id, n.column]),
    );
    expect(a1Body.sankey.links.length).toBeGreaterThanOrEqual(4);
    for (const link of a1Body.sankey.links as Array<{ source: string; target: string }>) {
      const srcCol = nodeColById.get(link.source);
      const tgtCol = nodeColById.get(link.target);
      expect(srcCol).toBeDefined();
      expect(tgtCol).toBeDefined();
      expect(tgtCol).toBe(srcCol! + 1);
    }

    // Inspect Sibling Root A2 analytics — MUST have 0.000000 forkUpstreamUsdc (no misattribution!)
    const a2Res = await app.inject({
      method: "GET",
      url: `/api/projects/${rootA2.slug}/analytics?window=30d`,
    });
    expect(a2Res.statusCode).toBe(200);
    const a2Body = a2Res.json();
    expect(a2Body.summary.directCreatorUsdc).toBe("1.000001");
    expect(a2Body.summary.forkUpstreamUsdc).toBe("0.000000");
    expect(a2Body.summary.totalCreatorNetUsdc).toBe("1.000001");
    expect(a2Body.forkInflows).toEqual([]);
  });

  it("computes real D1/D7/D30 retention cohorts strictly from verified sessions with duration > 0 and returns null rate when eligible === 0", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");
    const kevin = await devLogin("kevin-juniwick");
    const daniel = await devLogin("daniel-zambrini");
    const dave = await devLogin("dave-curator");

    const slug = `ret-${randomUUID().slice(0, 8)}`;
    const proj = await createProject(nora.token, slug, "Retention Test", { publish: true });

    // Empty sessions -> D1/D7/D30 curve rates MUST be null (never NaN)
    const emptyRes = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}/analytics?window=30d`,
    });
    expect(emptyRes.statusCode).toBe(200);
    for (const pt of emptyRes.json().retention.curve as Array<{
      rate: number | null;
      eligible: number;
    }>) {
      expect(pt.eligible).toBe(0);
      expect(pt.rate).toBeNull();
    }

    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    await db.insert(playtimeSessions).values([
      // Nora: 35d span -> retained at D1, D7, D30
      {
        userId: nora.user.id,
        sessionToken: `tok_${randomUUID()}`,
        projectId: proj.id,
        startedAt: new Date(nowMs - 35 * dayMs),
        lastHeartbeatAt: new Date(nowMs - 1 * dayMs),
        durationSeconds: 300,
        heartbeatCount: 10,
        verified: true,
      },
      // Sol: started 34d ago, last heartbeat 20d ago (14d span) -> retained at D1, D7, NOT D30
      {
        userId: sol.user.id,
        sessionToken: `tok_${randomUUID()}`,
        projectId: proj.id,
        startedAt: new Date(nowMs - 34 * dayMs),
        lastHeartbeatAt: new Date(nowMs - 20 * dayMs),
        durationSeconds: 180,
        heartbeatCount: 6,
        verified: true,
      },
      // Kevin: started 10d ago, last heartbeat 10d ago + 5m -> NOT retained at D1 or D7
      {
        userId: kevin.user.id,
        sessionToken: `tok_${randomUUID()}`,
        projectId: proj.id,
        startedAt: new Date(nowMs - 10 * dayMs),
        lastHeartbeatAt: new Date(nowMs - 10 * dayMs + 300_000),
        durationSeconds: 300,
        heartbeatCount: 10,
        verified: true,
      },
      // Daniel: durationSeconds = 0 (unaccepted heartbeat) -> MUST BE IGNORED
      {
        userId: daniel.user.id,
        sessionToken: `tok_${randomUUID()}`,
        projectId: proj.id,
        startedAt: new Date(nowMs - 35 * dayMs),
        lastHeartbeatAt: new Date(nowMs - 1 * dayMs),
        durationSeconds: 0,
        heartbeatCount: 0,
        verified: true,
      },
      // Dave: verified = false (sybil flagged) -> MUST BE IGNORED
      {
        userId: dave.user.id,
        sessionToken: `tok_${randomUUID()}`,
        projectId: proj.id,
        startedAt: new Date(nowMs - 35 * dayMs),
        lastHeartbeatAt: new Date(nowMs - 1 * dayMs),
        durationSeconds: 600,
        heartbeatCount: 20,
        verified: false,
      },
    ]);

    await recalculateProjectDiscoveryScore(db, proj.id);

    const [updatedProj] = await db
      .select({
        retentionD1: projects.retentionD1,
        retentionD7: projects.retentionD7,
        retentionD30: projects.retentionD30,
      })
      .from(projects)
      .where(eq(projects.id, proj.id))
      .limit(1);

    // 3 valid players: D1 = 2/3, D7 = 2/3, D30 = 1/2
    expect(updatedProj?.retentionD1).toBeCloseTo(0.6667, 3);
    expect(updatedProj?.retentionD7).toBeCloseTo(0.6667, 3);
    expect(updatedProj?.retentionD30).toBeCloseTo(0.5, 3);

    const retRes = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}/analytics?window=30d`,
    });
    expect(retRes.statusCode).toBe(200);
    const retention = retRes.json().retention;
    expect(retention.totalVerifiedPlayers).toBe(3);

    const byDay = new Map<number, { rate: number | null; eligible: number; retained: number }>(
      (
        retention.curve as Array<{
          day: number;
          rate: number | null;
          eligible: number;
          retained: number;
        }>
      ).map((c) => [c.day, c]),
    );
    expect(byDay.get(0)?.rate).toBe(1);
    expect(byDay.get(1)).toMatchObject({ eligible: 3, retained: 2, rate: 0.6667 });
    expect(byDay.get(7)).toMatchObject({ eligible: 3, retained: 2, rate: 0.6667 });
    expect(byDay.get(30)).toMatchObject({ eligible: 2, retained: 1, rate: 0.5 });
  });

  it("enforces DRAFT and non-public access controls and aggregates creator-wide + seeded showcase analytics", async () => {
    const nora = await devLogin("nora-reef");
    const sol = await devLogin("sol-whale");

    const draftSlug = `draft-ana-${randomUUID().slice(0, 8)}`;
    const draftProj = await createProject(nora.token, draftSlug, "Secret Draft", {
      publish: false,
    });

    // Record revenue & playtime on the DRAFT project to verify creator endpoint excludes it for external callers
    const draftDonId = randomUUID();
    await db.insert(donations).values({
      id: draftDonId,
      projectId: draftProj.id,
      donorId: sol.user.id,
      paymentRail: "USDC_ONCHAIN",
      amountUsdc: "25.000000",
      status: "CONFIRMED",
    });
    await db.insert(splitLedgerEntries).values({
      paymentType: "DONATION",
      paymentId: draftDonId,
      projectId: draftProj.id,
      recipientAddress: nora.user.walletAddress!.toLowerCase(),
      recipientUserId: nora.user.id,
      role: "CREATOR",
      amountUsdc: "25.000000",
      paymentRail: "USDC_ONCHAIN",
    });

    // Unauthenticated & other user cannot view DRAFT analytics (404)
    const unauthDraft = await app.inject({
      method: "GET",
      url: `/api/projects/${draftSlug}/analytics`,
    });
    expect(unauthDraft.statusCode).toBe(404);

    const otherDraft = await app.inject({
      method: "GET",
      url: `/api/projects/${draftSlug}/analytics`,
      headers: { authorization: `Bearer ${sol.token}` },
    });
    expect(otherDraft.statusCode).toBe(404);

    // Creator CAN view own DRAFT analytics
    const ownerDraft = await app.inject({
      method: "GET",
      url: `/api/projects/${draftSlug}/analytics`,
      headers: { authorization: `Bearer ${nora.token}` },
    });
    expect(ownerDraft.statusCode).toBe(200);

    // External caller on creator analytics MUST exclude DRAFT project from projectBreakdown and summary
    const publicCreatorRes = await app.inject({
      method: "GET",
      url: "/api/analytics/creator/nora-reef?window=all",
    });
    expect(publicCreatorRes.statusCode).toBe(200);
    const publicCreatorBody = publicCreatorRes.json();
    expect(
      (publicCreatorBody.projectBreakdown as Array<{ slug: string }>).some(
        (p) => p.slug === draftSlug,
      ),
    ).toBe(false);

    // Owner caller on creator analytics DOES include own DRAFT project (+25.000000 direct)
    const ownerCreatorRes = await app.inject({
      method: "GET",
      url: "/api/analytics/creator/nora-reef?window=all",
      headers: { authorization: `Bearer ${nora.token}` },
    });
    expect(ownerCreatorRes.statusCode).toBe(200);
    const ownerCreatorBody = ownerCreatorRes.json();
    expect(
      (ownerCreatorBody.projectBreakdown as Array<{ slug: string; directUsdc: string }>).some(
        (p) => p.slug === draftSlug && p.directUsdc === "25.000000",
      ),
    ).toBe(true);
    expect(
      parseUsdcToBaseUnits(ownerCreatorBody.summary.directCreatorUsdc) -
        parseUsdcToBaseUnits(publicCreatorBody.summary.directCreatorUsdc),
    ).toBe(parseUsdcToBaseUnits("25.000000"));

    // SUSPECTED_PARASITE project is blocked (403) for public/other users
    const parasiteRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-reef-rip/analytics",
    });
    expect(parasiteRes.statusCode).toBe(403);

    // Seeded showcase coral-drift has real non-zero D1/D7/D30 retention and Sankey fork inflow
    const coralRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/analytics?window=all",
    });
    expect(coralRes.statusCode).toBe(200);
    const coral = coralRes.json();
    expect(Number(coral.summary.directCreatorUsdc)).toBeGreaterThan(0);
    expect(Number(coral.summary.forkUpstreamUsdc)).toBeGreaterThan(0);
    expect(Number(coral.summary.curatorReferredGrossUsdc)).toBeGreaterThan(0);
    expect(coral.retention.totalVerifiedPlayers).toBeGreaterThanOrEqual(5);
    const coralD30 = (coral.retention.curve as Array<{ day: number; rate: number | null }>).find(
      (p) => p.day === 30,
    );
    expect(coralD30?.rate).not.toBeNull();
    expect(coralD30?.rate).toBeGreaterThan(0);

    // Creator-wide endpoint aggregates across Nora's projects without double-counting
    const creatorRes = await app.inject({
      method: "GET",
      url: "/api/analytics/creator/nora-reef?window=all",
    });
    expect(creatorRes.statusCode).toBe(200);
    const creatorData = creatorRes.json();
    expect(creatorData.scope).toBe("creator");
    expect(creatorData.projectsCount).toBeGreaterThanOrEqual(1);
    const sumCheck = formatBaseUnitsToUsdc(
      parseUsdcToBaseUnits(creatorData.summary.directCreatorUsdc) +
        parseUsdcToBaseUnits(creatorData.summary.forkUpstreamUsdc),
    );
    expect(creatorData.summary.totalCreatorNetUsdc).toBe(sumCheck);
  });
});
