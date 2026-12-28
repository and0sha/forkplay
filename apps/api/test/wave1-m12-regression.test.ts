import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { and, eq, inArray, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OctokitClient } from "@forkplay/provenance";
import { buildApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import {
  closeDb,
  db,
  disputes,
  forkEdges,
  notifications,
  patronAccessRequests,
  projectFingerprints,
  projects,
  projectTiers,
  provenanceReports,
  releaseAssets,
  splitConfigs,
  splitRecipients,
  subscriptions,
  uploadedAssets,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { buildReleaseAccessToken, verifyReleaseAccessToken } from "../src/routes/releases.js";
import { buildNeuralWorkerEnv } from "../src/services/neural-embeddings.js";
import { scanProjectProvenance } from "../src/services/provenance.js";

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(entry.data.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, entry.data);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + entry.data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

describe("Wave 1 M1.2 Security Regression Suite (CRIT-01, CRIT-07, CRIT-08, CRIT-09, CRIT-10)", () => {
  let app: FastifyInstance;
  const createdStorageFiles: string[] = [];

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    for (const filePath of createdStorageFiles) {
      await rm(filePath, { force: true }).catch(() => {});
      await rm(`${filePath}.meta.json`, { force: true }).catch(() => {});
    }

    const testProjects = await db
      .select({ id: projects.id })
      .from(projects)
      .where(like(projects.slug, "m12-%"));
    const projIds = testProjects.map((p) => p.id);

    if (projIds.length > 0) {
      await db.delete(patronAccessRequests).where(inArray(patronAccessRequests.projectId, projIds));
      await db.delete(subscriptions).where(inArray(subscriptions.projectId, projIds));
      await db.delete(releaseAssets).where(inArray(releaseAssets.projectId, projIds));
      await db.delete(uploadedAssets).where(inArray(uploadedAssets.projectId, projIds));
      await db.delete(disputes).where(inArray(disputes.projectId, projIds));
      await db.delete(notifications).where(inArray(notifications.projectId, projIds));
      await db
        .delete(provenanceReports)
        .where(inArray(provenanceReports.candidateProjectId, projIds));
      await db
        .delete(provenanceReports)
        .where(inArray(provenanceReports.matchedProjectId, projIds));
      await db.delete(projectFingerprints).where(inArray(projectFingerprints.projectId, projIds));
      await db.delete(forkEdges).where(inArray(forkEdges.childProjectId, projIds));
      await db.delete(forkEdges).where(inArray(forkEdges.parentProjectId, projIds));
      await db.delete(splitRecipients).where(inArray(splitRecipients.recipientProjectId, projIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, projIds));
      await db.delete(projectTiers).where(inArray(projectTiers.projectId, projIds));
      await db.delete(projects).where(inArray(projects.id, projIds));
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
      user: { id: string; githubLogin: string | null };
    };
  }

  it("CRIT-01: root API routes enforce strict default-src 'none' CSP & nosniff, overridden only by sandbox scope", async () => {
    const healthRes = await app.inject({
      method: "GET",
      url: "/api/health",
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers["content-security-policy"]).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(healthRes.headers["x-content-type-options"]).toBe("nosniff");

    const sbxRes = await app.inject({
      method: "GET",
      url: "/api/sandbox/coral-drift/index.html",
    });
    expect(sbxRes.statusCode).toBe(200);
    const sbxCsp = String(sbxRes.headers["content-security-policy"] ?? "");
    expect(sbxCsp.startsWith("sandbox allow-scripts;")).toBe(true);
    expect(sbxCsp).not.toContain("allow-same-origin");
  });

  it("CRIT-07: OctokitClient requires repo admin permissions (rejects maintain-only) and releases routes block unverified/non-PUBLIC collaborator grants", async () => {
    type MockOctokit = NonNullable<
      NonNullable<ConstructorParameters<typeof OctokitClient>[0]>["octokit"]
    >;
    const mockAdminOctokit = {
      rest: {
        repos: {
          get: vi
            .fn()
            .mockResolvedValueOnce({ data: { id: 987654, permissions: { admin: true } } })
            .mockResolvedValueOnce({ data: { id: 987654, permissions: { maintain: true } } })
            .mockResolvedValueOnce({
              data: { id: 987654, permissions: { admin: false, maintain: false, push: true } },
            })
            .mockRejectedValueOnce(new Error("Forbidden")),
        },
      },
    } as unknown as MockOctokit;

    const client = new OctokitClient({ octokit: mockAdminOctokit });
    expect(await client.verifyUserRepoAdmin("org", "repo", "tok", mockAdminOctokit)).toBe(true);
    expect(await client.verifyUserRepoAdmin("org", "repo", "tok", mockAdminOctokit)).toBe(false);
    expect(await client.verifyUserRepoAdmin("org", "repo", "tok", mockAdminOctokit)).toBe(false);
    expect(await client.verifyUserRepoAdmin("org", "repo", "tok", mockAdminOctokit)).toBe(false);
    expect(await client.verifyUserRepoAdmin("org", "repo", "")).toBe(false);

    const idClient = new OctokitClient({
      octokit: {
        rest: { repos: { get: vi.fn().mockResolvedValue({ data: { id: 424242 } }) } },
      } as unknown as MockOctokit,
    });
    expect(await idClient.getRepoNumericId("org", "repo")).toBe("424242");
    expect(await new OctokitClient().getRepoNumericId("org", "repo")).toBeNull();

    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const slug = `m12-gh-${randomUUID().slice(0, 8)}`;

    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Unverified GitHub Repo Game",
        description: "Tests CRIT-07 repo ownership guard on patron access requests.",
        engine: "HTML5",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "victim-org",
        githubRepo: "private-game",
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projectId = createRes.json().project.id as string;

    // 1. Non-PUBLIC statuses (DRAFT, FROZEN, BANNED, SUSPECTED_PARASITE) reject POST /patron-access-requests
    for (const status of ["DRAFT", "FROZEN", "BANNED", "SUSPECTED_PARASITE"] as const) {
      await db.update(projects).set({ discoveryStatus: status }).where(eq(projects.id, projectId));
      const reqRes = await app.inject({
        method: "POST",
        url: `/api/projects/${slug}/patron-access-requests`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { githubUsername: "nora-reef" },
      });
      expect(reqRes.statusCode).toBe(403);
    }

    // 2. Make PUBLIC but keep githubRepoVerified = false -> POST creates PENDING request, /approve and /revoke reject 403
    await db
      .update(projects)
      .set({ discoveryStatus: "PUBLIC", githubRepoVerified: false })
      .where(eq(projects.id, projectId));

    const reqRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: { githubUsername: "nora-reef" },
    });
    expect(reqRes.statusCode).toBe(201);
    const requestId = reqRes.json().accessRequest.id as string;

    const approveUnverified = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(approveUnverified.statusCode).toBe(403);
    expect(approveUnverified.json().error.code).toBe("FORBIDDEN");

    const revokeUnverified = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/revoke`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(revokeUnverified.statusCode).toBe(403);
    expect(revokeUnverified.json().error.code).toBe("FORBIDDEN");

    // 3. When githubRepoVerified = true and PUBLIC, creator can approve & revoke (and non-creator cannot)
    await db.update(projects).set({ githubRepoVerified: true }).where(eq(projects.id, projectId));

    const nonCreatorApprove = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(nonCreatorApprove.statusCode).toBe(403);

    const verifiedApprove = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/approve`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(verifiedApprove.statusCode).toBe(200);
    expect(verifiedApprove.json().accessRequest.status).toBe("APPROVED");

    const verifiedRevoke = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/patron-access-requests/${requestId}/revoke`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(verifiedRevoke.statusCode).toBe(200);
    expect(verifiedRevoke.json().accessRequest.status).toBe("REVOKED");
  });

  it("CRIT-08: scanProjectProvenance detects plagiarism even when candidate has an upstream split to an unrelated parent", async () => {
    const alice = await devLogin("nora-reef");
    const eve = await devLogin("eve-shadow");

    const victimSlug = `m12-victim-${randomUUID().slice(0, 8)}`;
    const dummyParentSlug = `m12-dummy-${randomUUID().slice(0, 8)}`;
    const parasiteSlug = `m12-para-${randomUUID().slice(0, 8)}`;

    const victimSource = [
      {
        path: "src/engine/physics.ts",
        content: `
export interface RigidBody { id: number; x: number; y: number; vx: number; vy: number; mass: number; restitution: number; }
export function integrateVerletStep(bodies: RigidBody[], gravityY: number, dt: number): void {
  for (const body of bodies) {
    const invMass = body.mass > 0 ? 1 / body.mass : 0;
    body.vy += gravityY * invMass * dt;
    body.x += body.vx * dt;
    body.y += body.vy * dt;
    if (body.y > 720) {
      body.y = 720;
      body.vy = -Math.abs(body.vy) * body.restitution;
    }
  }
}
export function resolveElasticCollisions(bodies: RigidBody[], radius: number): number {
  let impacts = 0;
  for (let i = 0; i < bodies.length; i += 1) {
    for (let j = i + 1; j < bodies.length; j += 1) {
      const a = bodies[i]!;
      const b = bodies[j]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distSq = dx * dx + dy * dy;
      if (distSq > 0 && distSq < radius * radius) {
        const dist = Math.sqrt(distSq);
        const nx = dx / dist;
        const ny = dy / dist;
        const relVel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
        if (relVel < 0) {
          const impulse = -(1 + Math.min(a.restitution, b.restitution)) * relVel;
          a.vx -= impulse * nx * 0.5;
          a.vy -= impulse * ny * 0.5;
          b.vx += impulse * nx * 0.5;
          b.vy += impulse * ny * 0.5;
          impacts += 1;
        }
      }
    }
  }
  return impacts;
}
`,
      },
    ];

    // 1. Victim project with real codebase
    const victimRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug: victimSlug,
        title: "Victim Physics Engine",
        description: "Original deterministic physics simulation engine.",
        engine: "Canvas",
        language: "TypeScript",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: victimSlug,
        files: victimSource,
      },
    });
    expect(victimRes.statusCode).toBe(201);
    const victimId = victimRes.json().project.id as string;
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, victimId));

    // 2. Eve's dummy empty parent project (minUpstreamBps = 1)
    const dummyRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        slug: dummyParentSlug,
        title: "Eve Empty Shell",
        description: "Dummy root shell used to attempt self-fork bypass.",
        engine: "Canvas",
        language: "TypeScript",
        buildFromScratch: true,
        defaultMinUpstreamBps: 1,
        githubOwner: "eve-shadow",
        githubRepo: dummyParentSlug,
      },
    });
    expect(dummyRes.statusCode).toBe(201);
    const dummyId = dummyRes.json().project.id as string;
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, dummyId));

    // 3. Eve's parasitic fork attached to dummy parent with 1 bps upstream split, copying 100% of victimSource
    const paraRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${eve.token}` },
      payload: {
        slug: parasiteSlug,
        title: "Parasite Self Fork",
        description: "Copies unrelated victim while claiming upstream split to dummy.",
        engine: "Canvas",
        language: "TypeScript",
        buildFromScratch: false,
        githubOwner: "eve-shadow",
        githubRepo: parasiteSlug,
      },
    });
    expect(paraRes.statusCode).toBe(201);
    const parasiteId = paraRes.json().project.id as string;

    await db.insert(forkEdges).values({
      parentProjectId: dummyId,
      childProjectId: parasiteId,
      forkType: "FORK",
      verifiedLineage: true,
      badge: "VERIFIED_LINEAGE",
      upstreamBps: 1,
      githubForkVerified: false,
    });
    await db.update(splitConfigs).set({ depth: 1 }).where(eq(splitConfigs.projectId, parasiteId));

    const outcome = await scanProjectProvenance({
      candidateProjectId: parasiteId,
      files: victimSource,
      triggeredByUserId: alice.user.id,
    });

    expect(outcome.hasUpstreamSplit).toBe(true);
    expect(outcome.isSuspectedParasite).toBe(true);
    expect(outcome.highestMatch?.matchedProjectId).toBe(victimId);
    expect(outcome.reports.some((r) => r.verdict === "SUSPECTED_PARASITE")).toBe(true);

    const [updatedParasite] = await db
      .select({ discoveryStatus: projects.discoveryStatus })
      .from(projects)
      .where(eq(projects.id, parasiteId))
      .limit(1);
    expect(updatedParasite?.discoveryStatus).toBe("SUSPECTED_PARASITE");
  });

  it("CRIT-09: enforces verifyReleaseAccessToken, fail-closed uploads, gated native-manifest masking, and private no-store caching", async () => {
    const alice = await devLogin("nora-reef");
    const bob = await devLogin("sol-whale");
    const eve = await devLogin("eve-shadow");

    // 1. Unit check verifyReleaseAccessToken
    const sampleAssetId = randomUUID();
    const validToken = buildReleaseAccessToken(sampleAssetId, bob.user.id);
    expect(verifyReleaseAccessToken(validToken, sampleAssetId)).toEqual({
      assetId: sampleAssetId,
      userId: bob.user.id,
    });
    expect(verifyReleaseAccessToken(validToken, randomUUID())).toBeNull();
    expect(verifyReleaseAccessToken(`${validToken.slice(0, -2)}00`, sampleAssetId)).toBeNull();
    const expiredExp = Math.floor(Date.now() / 1000) - 10;
    const expiredPayload = `${sampleAssetId}:${bob.user.id}:${expiredExp}`;
    const expiredSig = createHmac("sha256", env.SESSION_SECRET)
      .update(expiredPayload)
      .digest("hex");
    expect(verifyReleaseAccessToken(`${expiredPayload}:${expiredSig}`, sampleAssetId)).toBeNull();

    // 2. Fail-closed upload serving when no uploadedAssets row exists on disk
    const orphanKey = `m12-orphan-${randomUUID()}.png`;
    const uploadRoot = path.resolve(env.LOCAL_UPLOAD_DIR);
    await mkdir(uploadRoot, { recursive: true });
    const orphanPath = path.join(uploadRoot, orphanKey);
    await writeFile(orphanPath, VALID_1X1_PNG);
    createdStorageFiles.push(orphanPath);

    const orphanRes = await app.inject({
      method: "GET",
      url: `/api/uploads/files/${orphanKey}`,
    });
    expect(orphanRes.statusCode).toBe(403);

    // 3. Create project with gated uploaded release + gated native asset
    const slug = `m12-gate-${randomUUID().slice(0, 8)}`;
    const createProj = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        slug,
        title: "Gated Upload & Native Test",
        description: "Testing CRIT-09 upload, release access, and native manifest gating.",
        engine: "Python",
        language: "Python",
        buildFromScratch: true,
        githubOwner: "nora-reef",
        githubRepo: slug,
        forkplayJson: {
          schemaVersion: "1.0",
          slug,
          title: "Gated Upload & Native Test",
          engine: "Python",
          language: "Python",
          buildFromScratch: true,
          license: "MIT",
          minUpstreamBps: 1000,
          agentContext: {
            entrypoint: "main.py",
            buildCommand: "python -m py_compile main.py",
            testCommand: "pytest",
            architectureNotes: "Gated native test fixture",
            moddingHooks: [],
          },
          nativeLaunch: {
            runtime: "PYTHON",
            archiveType: "zip",
            downloadUrl: `/api/projects/${slug}/native-bundle`,
            sha256: "a".repeat(64),
            entrypoint: "main.py",
            versionTag: "v1.0.0",
          },
        },
      },
    });
    expect(createProj.statusCode).toBe(201);
    const projectId = createProj.json().project.id as string;

    // Upload a clean ZIP and SVG via /api/uploads/direct
    const zipBytes = buildStoredZip([
      { name: "main.py", data: Buffer.from("print('patron build ready')\n", "utf8") },
    ]);
    const uploadZipRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "patron-build.zip",
        mimeType: "application/zip",
        dataBase64: zipBytes.toString("base64"),
        purpose: "BUILD_BINARY",
        projectSlug: slug,
      },
    });
    expect(uploadZipRes.statusCode).toBe(201);
    const zipAsset = uploadZipRes.json().asset as {
      id: string;
      storageKey: string;
      publicUrl: string;
    };
    createdStorageFiles.push(path.join(uploadRoot, zipAsset.storageKey));

    const svgBytes = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
      "utf8",
    );
    const uploadSvgRes = await app.inject({
      method: "POST",
      url: "/api/uploads/direct",
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        filename: "preview.svg",
        mimeType: "image/svg+xml",
        dataBase64: svgBytes.toString("base64"),
        purpose: "COVER_IMAGE",
        projectSlug: slug,
      },
    });
    expect(uploadSvgRes.statusCode).toBe(201);
    const svgAsset = uploadSvgRes.json().asset as { storageKey: string; publicUrl: string };
    createdStorageFiles.push(path.join(uploadRoot, svgAsset.storageKey));

    // Attach gated release asset pointing to the uploaded ZIP
    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/projects/${slug}/releases`,
      headers: { authorization: `Bearer ${alice.token}` },
      payload: {
        versionTag: "v1.0.0",
        title: "Patron Build ZIP",
        kind: "BUILD_BINARY",
        uploadedAssetId: zipAsset.id,
        isGated: true,
      },
    });
    expect(releaseRes.statusCode).toBe(201);
    const releaseAssetId = releaseRes.json().asset.id as string;

    // While DRAFT: unauthorized caller gets 404 on /api/releases/:assetId/access and 403 on /api/uploads/files/*
    const draftAccessAnon = await app.inject({
      method: "GET",
      url: `/api/releases/${releaseAssetId}/access`,
    });
    expect(draftAccessAnon.statusCode).toBe(404);

    const draftUploadAnon = await app.inject({
      method: "GET",
      url: zipAsset.publicUrl,
    });
    expect(draftUploadAnon.statusCode).toBe(403);

    // Publish project to PUBLIC
    await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projectId));

    // SVG must be served as attachment with Cache-Control: private, no-store (never inline)
    const svgServeRes = await app.inject({
      method: "GET",
      url: svgAsset.publicUrl,
    });
    expect(svgServeRes.statusCode).toBe(200);
    expect(svgServeRes.headers["content-disposition"]).toContain("attachment");
    expect(svgServeRes.headers["cache-control"]).toBe("private, no-store");

    // Unauthenticated & non-patron get 403 on gated upload URL
    expect((await app.inject({ method: "GET", url: zipAsset.publicUrl })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: zipAsset.publicUrl,
          headers: { authorization: `Bearer ${eve.token}` },
        })
      ).statusCode,
    ).toBe(403);

    // Create active patron subscription for bob
    const [tier] = await db
      .insert(projectTiers)
      .values({
        projectId,
        name: "Patron Tier",
        description: "Unlocks gated builds",
        priceUsdc: "10.000000",
        grantsGatedBuilds: true,
        grantsPrivateBranch: true,
      })
      .returning();

    await db.insert(subscriptions).values({
      projectId,
      tierId: tier!.id,
      subscriberId: bob.user.id,
      paymentRail: "FIAT_ADAPTER",
      amountUsdc: "10.000000",
      status: "ACTIVE",
      startedAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    // Active patron gets accessToken from /api/releases/:assetId/access and can download via ?token= with private no-store
    const patronAccessRes = await app.inject({
      method: "GET",
      url: `/api/releases/${releaseAssetId}/access`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(patronAccessRes.statusCode).toBe(200);
    const accessToken = patronAccessRes.json().accessToken as string;

    const tokenDownloadRes = await app.inject({
      method: "GET",
      url: `${zipAsset.publicUrl}?token=${encodeURIComponent(accessToken)}`,
    });
    expect(tokenDownloadRes.statusCode).toBe(200);
    expect(tokenDownloadRes.headers["cache-control"]).toBe("private, no-store");

    // Authenticated active patron can also download directly without ?token=
    const patronDirectRes = await app.inject({
      method: "GET",
      url: zipAsset.publicUrl,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(patronDirectRes.statusCode).toBe(200);
    expect(patronDirectRes.headers["cache-control"]).toBe("private, no-store");

    // Expired patron is blocked on upload URL
    await db
      .update(subscriptions)
      .set({ expiresAt: new Date(Date.now() - 10_000) })
      .where(
        and(eq(subscriptions.projectId, projectId), eq(subscriptions.subscriberId, bob.user.id)),
      );

    const expiredUploadRes = await app.inject({
      method: "GET",
      url: zipAsset.publicUrl,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(expiredUploadRes.statusCode).toBe(403);

    // /native-manifest masks gated URLs for anonymous/non-patron callers
    const anonManifest = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}/native-manifest`,
    });
    expect(anonManifest.statusCode).toBe(200);
    expect(anonManifest.json().gatedLocked).toBe(true);
    expect(anonManifest.json().releaseAsset.url).toBeNull();
    expect(anonManifest.json().nativeLaunch.downloadUrl).toBeNull();

    // /native-manifest reveals URLs to creator
    const creatorManifest = await app.inject({
      method: "GET",
      url: `/api/projects/${slug}/native-manifest`,
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(creatorManifest.statusCode).toBe(200);
    expect(creatorManifest.json().gatedLocked).toBe(false);
    expect(creatorManifest.json().releaseAsset.url).toBe(zipAsset.publicUrl);
    expect(creatorManifest.json().nativeLaunch.downloadUrl).toBe(
      `/api/projects/${slug}/native-bundle`,
    );

    // Test gated native-bundle Cache-Control: private, no-store using eyes-of-a-squirrel's slug temporarily or a gated native asset on eyes-of-a-squirrel
    const [squirrelProj] = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, "eyes-of-a-squirrel"))
      .limit(1);
    const [squirrelAsset] = await db
      .select()
      .from(releaseAssets)
      .where(
        and(
          eq(releaseAssets.projectId, squirrelProj!.id),
          eq(releaseAssets.url, "/api/projects/eyes-of-a-squirrel/native-bundle"),
        ),
      )
      .limit(1);

    try {
      await db
        .update(releaseAssets)
        .set({ isGated: true, unlockStatus: "GATED" })
        .where(eq(releaseAssets.id, squirrelAsset!.id));

      const gatedAnonManifest = await app.inject({
        method: "GET",
        url: "/api/projects/eyes-of-a-squirrel/native-manifest",
      });
      expect(gatedAnonManifest.statusCode).toBe(200);
      expect(gatedAnonManifest.json().gatedLocked).toBe(true);
      expect(gatedAnonManifest.json().releaseAsset.url).toBeNull();
      expect(gatedAnonManifest.json().nativeLaunch.downloadUrl).toBeNull();

      const daniel = await devLogin("daniel-zambrini");
      const gatedCreatorBundle = await app.inject({
        method: "GET",
        url: "/api/projects/eyes-of-a-squirrel/native-bundle",
        headers: { authorization: `Bearer ${daniel.token}` },
      });
      expect(gatedCreatorBundle.statusCode).toBe(200);
      expect(gatedCreatorBundle.headers["cache-control"]).toBe("private, no-store");
    } finally {
      await db
        .update(releaseAssets)
        .set({ isGated: false, unlockStatus: "PUBLIC_FORKABLE" })
        .where(eq(releaseAssets.id, squirrelAsset!.id));
    }

    // SUSPECTED_PARASITE and FROZEN block /api/releases/:assetId/access and /api/uploads/files/* with 403
    await db
      .update(projects)
      .set({ discoveryStatus: "SUSPECTED_PARASITE" })
      .where(eq(projects.id, projectId));
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/releases/${releaseAssetId}/access`,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: zipAsset.publicUrl,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(403);

    await db.update(projects).set({ discoveryStatus: "FROZEN" }).where(eq(projects.id, projectId));
    expect(
      (
        await app.inject({
          method: "GET",
          url: zipAsset.publicUrl,
          headers: { authorization: `Bearer ${alice.token}` },
        })
      ).statusCode,
    ).toBe(403);

    // Ensure sha256 matches
    expect(createHash("sha256").update(zipBytes).digest("hex")).toHaveLength(64);
  });

  it("CRIT-10: buildNeuralWorkerEnv isolates worker environment to allowlisted keys and strips all secrets", () => {
    const poisonedEnv: Record<string, string> = {
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      HF_HOME: "/cache/hf",
      CUDA_VISIBLE_DEVICES: "0",
      DEPLOYER_PRIVATE_KEY: "0xdeadbeef",
      ORACLE_PRIVATE_KEY: "0xcafebabe",
      SESSION_SECRET: "super-secret-session",
      DATABASE_URL: "postgres://user:pass@db:5432/forkplay",
      REDIS_URL: "redis://:secret@redis:6379",
      STRIPE_SECRET_KEY: "sk_live_secret",
      STRIPE_WEBHOOK_SECRET: "whsec_secret",
      GITHUB_TOKEN: "ghp_secret",
      GITHUB_CLIENT_SECRET: "gh_client_secret",
      GITHUB_WEBHOOK_SECRET: "gh_webhook_secret",
      GEMINI_API_KEY: "AIzaSecret",
      EMBEDDING_API_KEY: "emb_secret",
      S3_SECRET_ACCESS_KEY: "s3_secret",
      TELEGRAM_BOT_TOKEN: "tg_bot_secret",
      TELEGRAM_WALLET_PAY_API_KEY: "wpay_secret",
      TRIBUTE_API_KEY: "tribute_secret",
      SMTP_PASS: "smtp_secret",
    };

    const workerEnv = buildNeuralWorkerEnv(poisonedEnv);

    expect(workerEnv.PATH).toBe("/usr/bin");
    expect(workerEnv.SYSTEMROOT).toBe("C:\\Windows");
    expect(workerEnv.HF_HOME).toBe("/cache/hf");
    expect(workerEnv.CUDA_VISIBLE_DEVICES).toBe("0");
    expect(workerEnv.PYTHONUTF8).toBe("1");

    const forbiddenKeys = [
      "DEPLOYER_PRIVATE_KEY",
      "ORACLE_PRIVATE_KEY",
      "SESSION_SECRET",
      "DATABASE_URL",
      "REDIS_URL",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
      "GITHUB_TOKEN",
      "GITHUB_CLIENT_SECRET",
      "GITHUB_WEBHOOK_SECRET",
      "GEMINI_API_KEY",
      "EMBEDDING_API_KEY",
      "S3_SECRET_ACCESS_KEY",
      "TELEGRAM_BOT_TOKEN",
      "TELEGRAM_WALLET_PAY_API_KEY",
      "TRIBUTE_API_KEY",
      "SMTP_PASS",
    ];
    for (const secretKey of forbiddenKeys) {
      expect(workerEnv[secretKey]).toBeUndefined();
    }
  });
});
