import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, or } from "drizzle-orm";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildApp } from "../src/app.js";
import { env, loadEnv } from "../src/config/env.js";
import {
  closeDb,
  curationEntries,
  curationLists,
  db,
  disputes,
  malwareReports,
  notificationChannelConfigs,
  notifications,
  projectFingerprints,
  projectMedia,
  projects,
  projectTiers,
  provenanceReports,
  splitConfigs,
  splitRecipients,
  subscriptions,
  uploadedAssets,
  users,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import {
  assertProjectVisibleToCaller,
  isProjectVisibleToCaller,
  loadProjectCardMetaMap,
} from "../src/routes/helpers.js";
import {
  constantTimeTokenEqual,
  createSessionToken,
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
} from "../src/services/auth/session.js";
import * as blockchainClient from "../src/services/blockchain/client.js";
import * as dispatcher from "../src/services/notifications/dispatcher.js";
import {
  scanProjectProvenance,
  selectWinnowingPrefilterSamples,
} from "../src/services/provenance.js";
import { readSandboxBundleBuffer } from "../src/services/sandbox-builds.js";

function parseCookiePair(
  setCookieHeaders: string | string[] | undefined,
  name: string,
): string | null {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const raw = list.find((c) => c.startsWith(`${name}=`));
  if (!raw) return null;
  return raw.split(";")[0] ?? null;
}

describe("Wave 3 Milestone M3.3a Security Regression Suite (MED-01, MED-03, MED-18, MED-19, MED-22, LOW-03, LOW-06..09)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  const createdProjectIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdAssetIds: string[] = [];
  const createdListIds: string[] = [];
  const createdFiles: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false, rateLimitMax: 10_000 });
    await app.ready();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const filePath of createdFiles) {
      await rm(filePath, { force: true }).catch(() => {});
    }
    if (createdListIds.length > 0) {
      await db.delete(curationEntries).where(inArray(curationEntries.listId, createdListIds));
      await db.delete(curationLists).where(inArray(curationLists.id, createdListIds));
    }
    if (createdAssetIds.length > 0) {
      await db.delete(uploadedAssets).where(inArray(uploadedAssets.id, createdAssetIds));
    }
    if (createdProjectIds.length > 0) {
      await db.delete(notifications).where(inArray(notifications.projectId, createdProjectIds));
      await db.delete(disputes).where(inArray(disputes.projectId, createdProjectIds));
      await db
        .delete(provenanceReports)
        .where(
          or(
            inArray(provenanceReports.candidateProjectId, createdProjectIds),
            inArray(provenanceReports.matchedProjectId, createdProjectIds),
          ),
        );
      await db.delete(malwareReports).where(inArray(malwareReports.projectId, createdProjectIds));
      await db.delete(projectMedia).where(inArray(projectMedia.projectId, createdProjectIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, createdProjectIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, createdProjectIds));
      await db
        .delete(projectFingerprints)
        .where(inArray(projectFingerprints.projectId, createdProjectIds));
      await db
        .delete(splitRecipients)
        .where(inArray(splitRecipients.recipientProjectId, createdProjectIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, createdProjectIds));
      await db.delete(projects).where(inArray(projects.id, createdProjectIds));
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(notificationChannelConfigs)
        .where(inArray(notificationChannelConfigs.userId, createdUserIds));
      await db.delete(notifications).where(inArray(notifications.userId, createdUserIds));
      await db.delete(users).where(inArray(users.id, createdUserIds));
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
    return {
      ...(res.json() as {
        token: string;
        user: { id: string; walletAddress: string | null; githubLogin: string | null };
      }),
      setCookie: res.headers["set-cookie"],
    };
  }

  it("MED-01: issues forkplay_csrf on login/me/csrf and enforces Origin/Sec-Fetch-Site + double-submit CSRF on cookie mutations", async () => {
    const csrfRes = await app.inject({ method: "GET", url: "/api/auth/csrf" });
    expect(csrfRes.statusCode).toBe(200);
    const issuedToken = csrfRes.json().csrfToken as string;
    expect(issuedToken).toMatch(/^[a-f0-9]{64}$/);
    const csrfCookieFromEndpoint = parseCookiePair(csrfRes.headers["set-cookie"], CSRF_COOKIE_NAME);
    expect(csrfCookieFromEndpoint).toBe(`${CSRF_COOKIE_NAME}=${issuedToken}`);

    const alice = await devLogin("nora-reef");
    const sessionPair = parseCookiePair(alice.setCookie, SESSION_COOKIE_NAME);
    const csrfPair = parseCookiePair(alice.setCookie, CSRF_COOKIE_NAME);
    expect(sessionPair).toBeTruthy();
    expect(csrfPair).toBeTruthy();
    const csrfVal = csrfPair!.slice(`${CSRF_COOKIE_NAME}=`.length);
    expect(csrfVal).toMatch(/^[a-f0-9]{64}$/);

    // GET /api/auth/me sets forkplay_csrf if authenticated by session cookie without forkplay_csrf
    const meBackfill = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { cookie: sessionPair! },
    });
    expect(meBackfill.statusCode).toBe(200);
    expect(parseCookiePair(meBackfill.headers["set-cookie"], CSRF_COOKIE_NAME)).toBeTruthy();

    // Missing X-CSRF-Token on cookie-authenticated mutation -> 403 FORBIDDEN
    const missingHeaderRes = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: { cookie: `${sessionPair}; ${csrfPair}` },
      payload: { displayName: "Blocked CSRF" },
    });
    expect(missingHeaderRes.statusCode).toBe(403);
    expect(missingHeaderRes.json().error.code).toBe("FORBIDDEN");

    // Mismatched X-CSRF-Token -> 403 FORBIDDEN
    const wrongHeaderRes = await app.inject({
      method: "PATCH",
      url: "/api/auth/me",
      headers: {
        cookie: `${sessionPair}; ${csrfPair}`,
        "x-csrf-token": "0".repeat(64),
        origin: "http://localhost:3000",
      },
      payload: { displayName: "Blocked CSRF" },
    });
    expect(wrongHeaderRes.statusCode).toBe(403);

    // Sec-Fetch-Site: cross-site -> 403 FORBIDDEN
    const crossSiteRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionPair}; ${csrfPair}`,
        "x-csrf-token": csrfVal,
        "sec-fetch-site": "cross-site",
      },
    });
    expect(crossSiteRes.statusCode).toBe(403);

    // Disallowed Origin -> 403 FORBIDDEN
    const badOriginRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionPair}; ${csrfPair}`,
        "x-csrf-token": csrfVal,
        origin: "https://evil-attacker.example",
      },
    });
    expect(badOriginRes.statusCode).toBe(403);

    // Disallowed Referer (when Origin omitted) -> 403 FORBIDDEN
    const badRefererRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionPair}; ${csrfPair}`,
        "x-csrf-token": csrfVal,
        referer: "https://evil-attacker.example/form.html",
      },
    });
    expect(badRefererRes.statusCode).toBe(403);

    // Valid cookie + X-CSRF-Token + allowed Origin -> 200 OK
    const okRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionPair}; ${csrfPair}`,
        "x-csrf-token": csrfVal,
        origin: "http://localhost:3000",
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().token).toBeTruthy();

    // Bearer Authorization header does not require CSRF token even if session cookie is also sent
    const bearerRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        authorization: `Bearer ${alice.token}`,
        cookie: sessionPair!,
      },
    });
    expect(bearerRes.statusCode).toBe(200);

    // Non-Bearer Authorization (e.g. Authorization: Basic ...) must NOT bypass CSRF and must NOT fall back to session cookie
    const basicCsrfBypassRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        authorization: "Basic dXNlcjpwYXNz",
        cookie: sessionPair!,
      },
    });
    expect(basicCsrfBypassRes.statusCode).toBe(403);
    expect(basicCsrfBypassRes.json().error.code).toBe("FORBIDDEN");

    const basicMeRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: {
        authorization: "Basic dXNlcjpwYXNz",
        cookie: sessionPair!,
      },
    });
    expect(basicMeRes.statusCode).toBe(200);
    expect(basicMeRes.json().user).toBeNull();
  });

  it("MED-03: gates on-chain dispute locking, deduplicates OPEN scan disputes, and enforces target-project subscription / mature rep for malware auto-freeze", async () => {
    const alice = await devLogin("nora-reef");
    const mod = await devLogin("forkplay-mod");

    const [unprivUser] = await db
      .insert(users)
      .values({
        githubId: String(880000 + Math.floor(Math.random() * 100_000)),
        githubLogin: `m33a-fresh-${randomUUID().slice(0, 6)}`,
        displayName: "Fresh GitHub Account",
        walletAddress: privateKeyToAccount(generatePrivateKey()).address.toLowerCase(),
        reputationScore: 20,
      })
      .returning();
    createdUserIds.push(unprivUser!.id);
    const unprivToken = createSessionToken(unprivUser!.id, unprivUser!.tokenVersion);

    const slug = `m33a-med03-${randomUUID().slice(0, 8)}`;
    const projRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "MED-03 Gate Test",
        description: "Testing dispute on-chain lock gate and malware auto-freeze eligibility.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
      },
    });
    expect(projRes.statusCode).toBe(201);
    const proj = projRes.json().project as { id: string; onChainProjectId: string };
    createdProjectIds.push(proj.id);

    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC", listingBondStatus: "BONDED" })
      .where(eq(projects.id, proj.id));

    const lockBondSpy = vi
      .spyOn(blockchainClient, "executeSetListingBondLock")
      .mockResolvedValue(null);

    try {
      // Unprivileged user opening a dispute WITHOUT detector match or stake must NOT lock on-chain
      const unprivDispute = await app.inject({
        method: "POST",
        url: "/api/disputes",
        headers: { authorization: `Bearer ${unprivToken}` },
        payload: {
          projectSlug: slug,
          reason: "Unprivileged griefing dispute attempt without detector proof.",
        },
      });
      expect(unprivDispute.statusCode).toBe(201);
      expect(unprivDispute.json().onChainLocked).toBe(false);
      expect(lockBondSpy).not.toHaveBeenCalled();

      // Moderator opening dispute DOES trigger on-chain lock
      const modDispute = await app.inject({
        method: "POST",
        url: "/api/disputes",
        headers: { authorization: `Bearer ${mod.token}` },
        payload: {
          projectSlug: slug,
          reason: "Moderator verified provenance escalation.",
        },
      });
      expect(modDispute.statusCode).toBe(201);
      expect(modDispute.json().onChainLocked).toBe(true);
      expect(lockBondSpy).toHaveBeenCalledTimes(1);
    } finally {
      lockBondSpy.mockRestore();
    }

    // Malware auto-freeze: 3 ineligible accounts (fresh GitHub, expired target sub, active sub on OTHER project) must NOT freeze
    const otherProjSlug = `m33a-other-${randomUUID().slice(0, 8)}`;
    const otherRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: otherProjSlug,
        title: "Other Sub Project",
        description: "Other project for cross-project subscription rejection.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: otherProjSlug,
      },
    });
    const otherProj = otherRes.json().project as { id: string };
    createdProjectIds.push(otherProj.id);

    const [targetTier] = await db
      .insert(projectTiers)
      .values({
        projectId: proj.id,
        name: "Target Tier",
        description: "Target",
        priceUsdc: "5.000000",
      })
      .returning();
    const [otherTier] = await db
      .insert(projectTiers)
      .values({
        projectId: otherProj.id,
        name: "Other Tier",
        description: "Other",
        priceUsdc: "5.000000",
      })
      .returning();

    const [expiredSubUser] = await db
      .insert(users)
      .values({
        githubId: String(881000 + Math.floor(Math.random() * 100_000)),
        githubLogin: `m33a-exp-${randomUUID().slice(0, 6)}`,
        displayName: "Expired Sub User",
        reputationScore: 20,
      })
      .returning();
    const [otherSubUser] = await db
      .insert(users)
      .values({
        githubId: String(882000 + Math.floor(Math.random() * 100_000)),
        githubLogin: `m33a-oth-${randomUUID().slice(0, 6)}`,
        displayName: "Other Project Sub User",
        reputationScore: 20,
      })
      .returning();
    createdUserIds.push(expiredSubUser!.id, otherSubUser!.id);

    await db.insert(subscriptions).values([
      {
        projectId: proj.id,
        tierId: targetTier!.id,
        subscriberId: expiredSubUser!.id,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "5.000000",
        status: "ACTIVE",
        startedAt: new Date(Date.now() - 40 * 86400_000),
        expiresAt: new Date(Date.now() - 1000),
      },
      {
        projectId: otherProj.id,
        tierId: otherTier!.id,
        subscriberId: otherSubUser!.id,
        paymentRail: "FIAT_ADAPTER",
        amountUsdc: "5.000000",
        status: "ACTIVE",
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 30 * 86400_000),
      },
    ]);

    for (const u of [unprivUser!, expiredSubUser!, otherSubUser!]) {
      const tok = createSessionToken(u.id, u.tokenVersion);
      const r = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/malware-reports`,
        headers: { authorization: `Bearer ${tok}` },
        payload: { category: "MALWARE", reason: "Ineligible fresh/expired/other-sub report." },
      });
      expect(r.statusCode).toBe(201);
      expect(r.json().eligibleOpenReporters).toBe(0);
      expect(r.json().frozen).toBe(false);
    }

    // Now 3 mature reputable users (rep >= 50, age >= 7 days) OR active target-project patrons DO freeze
    const oldDate = new Date(Date.now() - 10 * 86400_000);
    const matureUsers = await db
      .insert(users)
      .values([
        {
          displayName: "Mature Reporter 1",
          reputationScore: 60,
          createdAt: oldDate,
        },
        {
          displayName: "Mature Reporter 2",
          reputationScore: 55,
          createdAt: oldDate,
        },
        {
          displayName: "Active Target Patron",
          reputationScore: 20,
        },
      ])
      .returning();
    createdUserIds.push(...matureUsers.map((u) => u.id));

    await db.insert(subscriptions).values({
      projectId: proj.id,
      tierId: targetTier!.id,
      subscriberId: matureUsers[2]!.id,
      paymentRail: "FIAT_ADAPTER",
      amountUsdc: "5.000000",
      status: "ACTIVE",
      startedAt: new Date(),
      expiresAt: new Date(Date.now() + 30 * 86400_000),
    });

    for (let i = 0; i < matureUsers.length; i += 1) {
      const tok = createSessionToken(matureUsers[i]!.id, matureUsers[i]!.tokenVersion);
      const r = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/malware-reports`,
        headers: { authorization: `Bearer ${tok}` },
        payload: { category: "MALWARE", reason: `Eligible verified report #${i + 1}.` },
      });
      expect(r.statusCode).toBe(201);
      if (i === 2) {
        expect(r.json().eligibleOpenReporters).toBe(3);
        expect(r.json().frozen).toBe(true);
      }
    }
  });

  it("MED-03 + MED-19: deduplicates OPEN scan disputes and defeats boilerplate dilution with proportional per-file sampling", async () => {
    const alice = await devLogin("nora-reef");

    // 1. Verify selectWinnowingPrefilterSamples includes hashes from core files even among 60 boilerplate files
    const coreFiles = [
      {
        path: "src/reef/caustic_sim.ts",
        content: `
export interface ReefEntity {
  id: string;
  position: [number, number, number];
  velocity: [number, number, number];
  buoyancy: number;
  finPhase: number;
}

export class CoralReefSimulation {
  stepSimulation(entities: ReefEntity[], currentVec: [number, number, number], dtSeconds: number): void {
    for (const actor of entities) {
      actor.finPhase += dtSeconds * 3.4;
      const lift = Math.sin(actor.finPhase) * actor.buoyancy * 0.45;
      actor.velocity[0] += (currentVec[0] - actor.velocity[0] * 0.18) * dtSeconds;
      actor.velocity[1] += (lift + currentVec[1] - actor.velocity[1] * 0.22) * dtSeconds;
      actor.velocity[2] += (currentVec[2] - actor.velocity[2] * 0.18) * dtSeconds;
      actor.position[0] += actor.velocity[0] * dtSeconds;
      actor.position[1] += actor.velocity[1] * dtSeconds;
      actor.position[2] += actor.velocity[2] * dtSeconds;
      this.resolveCoralCollider(actor);
    }
  }

  sampleCausticIntensity(x: number, z: number, timeSec: number): number {
    const waveA = Math.sin(x * 0.37 + timeSec * 1.45) * Math.cos(z * 0.29 - timeSec * 1.12);
    const waveB = Math.sin((x + z) * 0.24 - timeSec * 1.85);
    return Math.max(0, Math.min(1, 0.55 + (waveA + waveB) * 0.32));
  }

  private resolveCoralCollider(actor: ReefEntity): void {
    if (actor.position[1] < -18.0) {
      actor.position[1] = -18.0;
      actor.velocity[1] = Math.abs(actor.velocity[1]) * 0.35;
    }
  }
}`,
      },
      {
        path: "src/shaders/underwater_pass.glsl",
        content: `
precision highp float;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uWaterTint;
varying vec3 vWorldPos;
varying vec3 vNormal;

float causticLayer(vec2 uv, float t) {
  vec2 p = mod(uv * 6.283185, 6.283185) - 250.0;
  float c = 1.0;
  for (int n = 0; n < 4; n++) {
    float phase = t * (1.0 - (3.2 / float(n + 1)));
    p = vec2(cos(phase - p.x) + sin(phase + p.y), sin(phase - p.y) + cos(phase + p.x));
    c += 1.0 / max(0.05, length(vec2(p.x / sin(p.x + phase), p.y / cos(p.y + phase))));
  }
  return clamp(1.15 - pow(c / 4.0, 1.4), 0.0, 1.0);
}

void main() {
  float depthFade = exp(-max(0.0, -vWorldPos.y) * 0.045);
  float caustics = causticLayer(vWorldPos.xz * 0.14, uTime * 0.75);
  float diffuse = max(dot(normalize(vNormal), normalize(uSunDir)), 0.15);
  vec3 color = mix(uWaterTint * 0.35, uWaterTint + vec3(0.45, 0.72, 0.85) * caustics, depthFade);
  gl_FragColor = vec4(color * diffuse, 1.0);
}`,
      },
    ];

    const boilerplateFiles = Array.from({ length: 60 }, (_, idx) => ({
      path: `vendor/boilerplate_${String(idx).padStart(3, "0")}.ts`,
      content: Array.from(
        { length: 20 },
        (__, k) =>
          `export function autoGeneratedHelper_${idx}_${k}(arg_${k}: number): number { return (arg_${k} * ${idx + 3}) ^ ${k + 17}; }`,
      ).join("\n"),
    }));

    const samples = selectWinnowingPrefilterSamples({
      files: [...boilerplateFiles, ...coreFiles],
      fallbackHashes: [],
    });
    expect(samples.length).toBeGreaterThanOrEqual(62);

    // Run real scanProjectProvenance against DB (victim coral-drift) even with 60 boilerplate files
    const cloneSlug = `m33a-dilute-${randomUUID().slice(0, 8)}`;
    const cloneRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: cloneSlug,
        title: "Boilerplate Diluted Clone",
        description: "Attempting to dilute 24-hash global prefilter with 60 boilerplate files.",
        engine: "WebGL",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: cloneSlug,
      },
    });
    expect(cloneRes.statusCode).toBe(201);
    const cloneProj = cloneRes.json().project as { id: string };
    createdProjectIds.push(cloneProj.id);

    const dilutedFiles = [...boilerplateFiles, ...coreFiles];
    const scan1 = await scanProjectProvenance({
      candidateProjectId: cloneProj.id,
      files: dilutedFiles,
      triggeredByUserId: alice.user.id,
    });
    expect(scan1.isSuspectedParasite).toBe(true);
    expect(["coral-drift", "coral-reef-rip"]).toContain(scan1.highestMatch?.matchedProjectSlug);
    const [coralDriftRow] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, "coral-drift"))
      .limit(1);
    expect(
      scan1.reports.some(
        (r) => r.matchedProjectId === coralDriftRow!.id && r.verdict === "SUSPECTED_PARASITE",
      ),
    ).toBe(true);

    // Second scan on same candidate must NOT create duplicate OPEN dispute for (cloneProj.id, topSuspect.matchedProjectId)
    const scan2 = await scanProjectProvenance({
      candidateProjectId: cloneProj.id,
      files: dilutedFiles,
      triggeredByUserId: alice.user.id,
    });
    expect(scan2.isSuspectedParasite).toBe(true);

    const openDisputes = await db
      .select()
      .from(disputes)
      .where(and(eq(disputes.projectId, cloneProj.id), eq(disputes.status, "OPEN")));
    expect(openDisputes).toHaveLength(1);
  });

  it("MED-18: validates single EMAIL/TELEGRAM targets, blocks unverified delivery until verified, gates /provenance/check-local with auth, and paginates /disputes", async () => {
    const alice = await devLogin("nora-reef");

    // 1. /api/provenance/check-local requires auth
    const unauthCheckLocal = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      payload: {
        files: [{ path: "src/main.ts", content: "export const x = 42;" }],
      },
    });
    expect(unauthCheckLocal.statusCode).toBe(401);

    const authCheckLocal = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        files: [{ path: "src/main.ts", content: "export const x = 42;" }],
      },
    });
    expect(authCheckLocal.statusCode).toBe(200);

    // 2. GET /api/disputes pagination bounds
    const badLimit = await app.inject({
      method: "GET",
      url: "/api/disputes?limit=101",
    });
    expect(badLimit.statusCode).toBe(400);

    const okPaginated = await app.inject({
      method: "GET",
      url: "/api/disputes?limit=5&offset=0",
    });
    expect(okPaginated.statusCode).toBe(200);
    expect(okPaginated.json().disputes.length).toBeLessThanOrEqual(5);

    // 3. Reject multi-recipient / CRLF / angle-bracket email targets
    const [testUser] = await db
      .insert(users)
      .values({
        displayName: "Channel Verification Tester",
      })
      .returning();
    createdUserIds.push(testUser!.id);
    const userToken = createSessionToken(testUser!.id, testUser!.tokenVersion);

    for (const badEmail of [
      "victim@example.com, attacker@example.com",
      "victim@example.com\r\nBcc: attacker@example.com",
      "Name <victim@example.com>",
      "not-an-email",
    ]) {
      const badRes = await app.inject({
        method: "PUT",
        url: "/api/notifications/channels",
        headers: { authorization: `Bearer ${userToken}` },
        payload: {
          channel: "EMAIL",
          endpointOrTarget: badEmail,
          enabled: true,
        },
      });
      expect(badRes.statusCode).toBe(400);
    }

    // 4. Configure valid EMAIL -> unverified initially; dispatcher skips until verified
    const emailTarget = `verify-${randomUUID().slice(0, 8)}@example.com`;
    const putEmail = await app.inject({
      method: "PUT",
      url: "/api/notifications/channels",
      headers: { authorization: `Bearer ${userToken}` },
      payload: {
        channel: "EMAIL",
        endpointOrTarget: emailTarget,
        enabled: true,
      },
    });
    expect(putEmail.statusCode).toBe(200);
    expect(putEmail.json().channel.verified).toBe(false);
    expect(putEmail.json().verificationRequired).toBe(true);
    const tokenPreview = putEmail.json().verificationTokenPreview as string;
    expect(tokenPreview).toBeTruthy();

    await dispatcher.dispatchNotification({
      userId: testUser!.id,
      type: "SUBSCRIPTION_CREATED",
      title: "Should Not Deliver Unverified",
      body: "Must stay blocked until verified",
    });
    expect(
      dispatcher
        .getLocalNotificationOutbox()
        .some((o) => o.target === emailTarget && o.title === "Should Not Deliver Unverified"),
    ).toBe(false);

    // Wrong verification token rejected 403
    const badVerify = await app.inject({
      method: "POST",
      url: "/api/notifications/channels/EMAIL/verify",
      headers: { authorization: `Bearer ${userToken}` },
      payload: { verificationToken: "wrong-token-00000000" },
    });
    expect(badVerify.statusCode).toBe(403);

    // Correct verification token activates EMAIL channel
    const okVerify = await app.inject({
      method: "POST",
      url: "/api/notifications/channels/EMAIL/verify",
      headers: { authorization: `Bearer ${userToken}` },
      payload: { verificationToken: tokenPreview },
    });
    expect(okVerify.statusCode).toBe(200);
    expect(okVerify.json().channel.verified).toBe(true);

    await dispatcher.dispatchNotification({
      userId: testUser!.id,
      type: "SUBSCRIPTION_CREATED",
      title: "Delivered After Verify",
      body: "Confirmed email target receives message",
    });
    expect(
      dispatcher
        .getLocalNotificationOutbox()
        .some((o) => o.target === emailTarget && o.title === "Delivered After Verify"),
    ).toBe(true);
  });

  it("MED-22, LOW-03, LOW-06, LOW-07, LOW-08, LOW-09 & helpers visibility: enforces all remaining Wave 3 M3.3a invariants", async () => {
    // MED-22: default loadEnv({}) disables dev flags
    const defaults = loadEnv({});
    expect(defaults.ENABLE_DEV_AUTH).toBe(false);
    expect(defaults.ENABLE_WEBHOOK_SIMULATOR).toBe(false);

    // LOW-03: rejects CHAIN_ID=31337 and zero contract addresses in production
    const prodContracts = {
      USDC_ADDRESS: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      REVENUE_SPLIT_DAG_ADDRESS: "0x1000000000000000000000000000000000000001",
      PATRONAGE_VAULT_ADDRESS: "0x2000000000000000000000000000000000000002",
      BOUNTY_ESCROW_ADDRESS: "0x3000000000000000000000000000000000000003",
      LISTING_AND_CURATION_STAKE_ADDRESS: "0x4000000000000000000000000000000000000004",
    };
    const baseProd = {
      NODE_ENV: "production",
      CHAIN_ID: "8453",
      ...prodContracts,
      DEPLOYER_PRIVATE_KEY: `0x${"1".repeat(64)}`,
      ORACLE_PRIVATE_KEY: `0x${"2".repeat(64)}`,
      REGISTRAR_PRIVATE_KEY: `0x${"3".repeat(64)}`,
      LOCKER_PRIVATE_KEY: `0x${"4".repeat(64)}`,
      ARBITRATOR_PRIVATE_KEY: `0x${"5".repeat(64)}`,
      SLASHER_PRIVATE_KEY: `0x${"6".repeat(64)}`,
      RESOLVER_PRIVATE_KEY: `0x${"7".repeat(64)}`,
      MANIFEST_SIGNING_PRIVATE_KEY: "test-prod-ed25519-manifest-key",
      SESSION_SECRET: "a-very-strong-random-production-session-secret-64chars",
      GITHUB_WEBHOOK_SECRET: "prod-github-webhook-secret",
      GITHUB_TOKEN: "ghp_prod_token_1234567890",
      ENABLE_DEV_AUTH: "false",
      ENABLE_WEBHOOK_SIMULATOR: "false",
    };
    expect(() => loadEnv({ ...baseProd, CHAIN_ID: "31337" })).toThrow(/31337/);
    expect(() =>
      loadEnv({
        ...baseProd,
        PATRONAGE_VAULT_ADDRESS: "0x0000000000000000000000000000000000000000",
      }),
    ).toThrow(/contract addresses/i);

    // LOW-06: bounded concurrency in dispatcher
    expect(dispatcher.MAX_CONCURRENT_EXTERNAL_DELIVERIES).toBe(5);
    const stats = dispatcher.getExternalDeliveryConcurrencyStats();
    expect(stats.maxConcurrent).toBe(5);
    expect(stats.active).toBeLessThanOrEqual(5);

    // LOW-08: constant-time token equality
    expect(constantTimeTokenEqual("secret-token-abc", "secret-token-abc")).toBe(true);
    expect(constantTimeTokenEqual("secret-token-abc", "secret-token-abd")).toBe(false);
    expect(constantTimeTokenEqual("short", "much-longer-token")).toBe(false);
    expect(constantTimeTokenEqual("", "")).toBe(false);

    // LOW-07: readSandboxBundleBuffer rejects symlinks inside LOCAL_UPLOAD_DIR
    const uploadRoot = path.resolve(env.LOCAL_UPLOAD_DIR);
    await mkdir(uploadRoot, { recursive: true });
    const outsideTarget = path.resolve(process.cwd(), `m33a-outside-${randomUUID()}.txt`);
    const symlinkKey = `m33a-symlink-${randomUUID()}.zip`;
    const symlinkPath = path.join(uploadRoot, symlinkKey);
    await writeFile(outsideTarget, "outside-secret");
    createdFiles.push(outsideTarget, symlinkPath);
    let symlinkCreated = false;
    try {
      await symlink(outsideTarget, symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      await expect(readSandboxBundleBuffer(symlinkKey)).rejects.toMatchObject({
        statusCode: 400,
        code: "UNSAFE_LINK",
      });
    }

    // LOW-09: /api/projects/:slug/media enforces asset projectId and body.url === asset.publicUrl
    const alice = await devLogin("nora-reef");
    const slugA = `m33a-media-a-${randomUUID().slice(0, 8)}`;
    const slugB = `m33a-media-b-${randomUUID().slice(0, 8)}`;
    const resA = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: slugA,
        title: "Media Project A",
        description: "Testing LOW-09 media ownership and URL match.",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slugA,
      },
    });
    const resB = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: slugB,
        title: "Media Project B",
        description: "Testing LOW-09 media ownership and URL match.",
        engine: "Godot",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slugB,
      },
    });
    const projA = resA.json().project as { id: string; creatorId: string; slug: string };
    const projB = resB.json().project as { id: string };
    createdProjectIds.push(projA.id, projB.id);

    const keyA = `media-a-${randomUUID()}.png`;
    const [assetOnB] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        projectId: projB.id,
        storageBackend: "LOCAL",
        storageKey: keyA,
        publicUrl: `/api/uploads/files/${keyA}`,
        originalFilename: "cover.png",
        mimeType: "image/png",
        sizeBytes: 128,
        sha256: createHash("sha256").update("png").digest("hex"),
        scanStatus: "CLEAN",
        scanEngine: "heuristic",
      })
      .returning();
    createdAssetIds.push(assetOnB!.id);

    const crossProjectMedia = await app.inject({
      method: "POST",
      url: `/api/projects/${slugA}/media`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        kind: "COVER",
        url: assetOnB!.publicUrl,
        storageKey: assetOnB!.storageKey,
        mimeType: "image/png",
      },
    });
    expect(crossProjectMedia.statusCode).toBe(403);

    const keyNull = `media-null-${randomUUID()}.png`;
    const [assetNullProj] = await db
      .insert(uploadedAssets)
      .values({
        uploaderId: alice.user.id,
        projectId: null,
        storageBackend: "LOCAL",
        storageKey: keyNull,
        publicUrl: `/api/uploads/files/${keyNull}`,
        originalFilename: "cover2.png",
        mimeType: "image/png",
        sizeBytes: 128,
        sha256: createHash("sha256").update("png2").digest("hex"),
        scanStatus: "CLEAN",
        scanEngine: "heuristic",
      })
      .returning();
    createdAssetIds.push(assetNullProj!.id);

    const mismatchedUrlMedia = await app.inject({
      method: "POST",
      url: `/api/projects/${slugA}/media`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        kind: "COVER",
        url: "https://evil.example.com/spoofed.png",
        storageKey: assetNullProj!.storageKey,
        mimeType: "image/png",
      },
    });
    expect(mismatchedUrlMedia.statusCode).toBe(400);

    const validMedia = await app.inject({
      method: "POST",
      url: `/api/projects/${slugA}/media`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        kind: "COVER",
        url: assetNullProj!.publicUrl,
        storageKey: assetNullProj!.storageKey,
        mimeType: "image/png",
      },
    });
    expect(validMedia.statusCode).toBe(201);

    // helpers.ts visibility helpers for M3.3b
    expect(
      isProjectVisibleToCaller({ discoveryStatus: "PUBLIC", creatorId: projA.creatorId }, null),
    ).toBe(true);
    expect(
      isProjectVisibleToCaller({ discoveryStatus: "DRAFT", creatorId: projA.creatorId }, null),
    ).toBe(false);
    expect(
      isProjectVisibleToCaller(
        { discoveryStatus: "DRAFT", creatorId: projA.creatorId },
        { id: projA.creatorId, isModerator: false },
      ),
    ).toBe(true);
    expect(
      isProjectVisibleToCaller(
        { discoveryStatus: "FROZEN", creatorId: projA.creatorId },
        { id: "someone-else", isModerator: true },
      ),
    ).toBe(true);
    expect(() =>
      assertProjectVisibleToCaller(
        { discoveryStatus: "DRAFT", creatorId: projA.creatorId, slug: projA.slug },
        { id: "someone-else", isModerator: false },
      ),
    ).toThrow(/not found/i);

    // loadProjectCardMetaMap batch helper
    const metaMap = await loadProjectCardMetaMap([projA.id, projB.id]);
    expect(metaMap.get(projA.id)).toEqual({
      coverMediaUrl: assetNullProj!.publicUrl,
      hasSandbox: false,
    });
    expect(metaMap.get(projB.id)).toEqual({
      coverMediaUrl: null,
      hasSandbox: false,
    });
    expect((await loadProjectCardMetaMap([])).size).toBe(0);
  });

  it("MED-02: enforces PENDING_BOND & DRAFT visibility on /saves, /ghosts, and /curations", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const dave = await devLogin("dave-curator");

    const pendingSlug = `m33a-pend-${randomUUID().slice(0, 8)}`;
    const draftSlug = `m33a-draft-${randomUUID().slice(0, 8)}`;

    const pendingRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: pendingSlug,
        title: "Pending Bond SDK Visibility",
        description: "Testing PENDING_BOND isolation on cloud saves, ghosts, and curations.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: pendingSlug,
      },
    });
    expect(pendingRes.statusCode).toBe(201);
    const pendingProj = pendingRes.json().project as { id: string };
    createdProjectIds.push(pendingProj.id);
    await db
      .update(projects)
      .set({ discoveryStatus: "PENDING_BOND" })
      .where(eq(projects.id, pendingProj.id));

    const draftRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: draftSlug,
        title: "Draft Curation Visibility",
        description: "Testing DRAFT isolation on curations.",
        engine: "Godot 4",
        language: "GDScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: draftSlug,
      },
    });
    expect(draftRes.statusCode).toBe(201);
    const draftProj = draftRes.json().project as { id: string };
    createdProjectIds.push(draftProj.id);

    // Non-creator Bob gets 404 on PENDING_BOND /saves and /ghosts
    const bobSavesRes = await app.inject({
      method: "GET",
      url: `/api/projects/${pendingSlug}/saves`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobSavesRes.statusCode).toBe(404);

    const bobGhostsRes = await app.inject({
      method: "GET",
      url: `/api/projects/${pendingSlug}/ghosts`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(bobGhostsRes.statusCode).toBe(404);

    // Creator Alice can access her own PENDING_BOND /saves and /ghosts
    const aliceSavesRes = await app.inject({
      method: "GET",
      url: `/api/projects/${pendingSlug}/saves`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(aliceSavesRes.statusCode).toBe(200);

    // Curations: Dave cannot add Alice's DRAFT or PENDING_BOND project to a curation list
    const listSlug = `m33a-list-${randomUUID().slice(0, 8)}`;
    const listRes = await app.inject({
      method: "POST",
      url: "/api/curations",
      headers: { authorization: `Bearer ${dave.token}` },
      payload: {
        slug: listSlug,
        title: "M33a Curation Visibility List",
        description: "Testing visibility filtering on curations.",
        isPublic: true,
      },
    });
    expect(listRes.statusCode).toBe(201);
    const listId = listRes.json().curationList.id as string;
    createdListIds.push(listId);

    const addDraftRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${dave.token}` },
      payload: { projectSlug: draftSlug, stakeAmountUsdc: "0" },
    });
    expect(addDraftRes.statusCode).toBe(404);

    const addPendingRes = await app.inject({
      method: "POST",
      url: `/api/curations/${listId}/entries`,
      headers: { authorization: `Bearer ${dave.token}` },
      payload: { projectSlug: pendingSlug, stakeAmountUsdc: "0" },
    });
    expect(addPendingRes.statusCode).toBe(404);

    // Even if a non-PUBLIC project entry exists in DB, GET /api/curations excludes it
    await db.insert(curationEntries).values({
      listId,
      projectId: pendingProj.id,
      curatorId: dave.user.id,
      stakeAmountUsdc: "0",
      curatorSplitBps: 0,
      status: "ACTIVE",
    });

    const getCurationsRes = await app.inject({
      method: "GET",
      url: "/api/curations",
    });
    expect(getCurationsRes.statusCode).toBe(200);
    const targetList = (
      getCurationsRes.json().curations as Array<{
        id: string;
        entries: Array<{ project: { id: string } }>;
      }>
    ).find((c) => c.id === listId);
    expect(targetList).toBeTruthy();
    expect(targetList!.entries.some((e) => e.project.id === pendingProj.id)).toBe(false);
  });
});
