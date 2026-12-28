import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  closeDb,
  db,
  playtimeSessions,
  projects,
  releaseAssets,
  splitConfigs,
  splitRecipients,
} from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";

const EXPECTED_SQUIRREL_ZIP_SHA256 =
  "9661b1be71e3aec3bc4f7e1aa6ef79b9c282bb5d531212eeee893da06bc32352";

describe("Milestone 4b — Native Desktop Auth, Bundle Streaming & Telemetry", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    const leftover = await db
      .select({ id: projects.id })
      .from(projects)
      .where(like(projects.slug, "frozen-native-%"));
    const projIds = leftover.map((p) => p.id);
    if (projIds.length > 0) {
      await db.delete(releaseAssets).where(inArray(releaseAssets.projectId, projIds));
      await db.delete(splitRecipients).where(inArray(splitRecipients.recipientProjectId, projIds));
      await db.delete(splitConfigs).where(inArray(splitConfigs.projectId, projIds));
      await db.delete(projects).where(inArray(projects.id, projIds));
    }
    await app.close();
    await closeDb();
  });

  it("issues a scoped desktop bearer token from forkplay_session cookie and accepts it for telemetry & release access", async () => {
    const unauthRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
    });
    expect(unauthRes.statusCode).toBe(401);

    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "daniel-zambrini" },
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookieHeader = loginRes.headers["set-cookie"];
    const cookiesList = Array.isArray(setCookieHeader)
      ? setCookieHeader
      : setCookieHeader
        ? [setCookieHeader]
        : [];
    const sessionCookieRaw = cookiesList.find((c) => c.startsWith("forkplay_session="));
    const csrfCookieRaw = cookiesList.find((c) => c.startsWith("forkplay_csrf="));
    expect(sessionCookieRaw).toBeTruthy();
    expect(csrfCookieRaw).toBeTruthy();
    const sessionCookie = sessionCookieRaw!.split(";")[0]!;
    const csrfCookie = csrfCookieRaw!.split(";")[0]!;
    const csrfToken = csrfCookie.slice("forkplay_csrf=".length);

    const dtRes = await app.inject({
      method: "POST",
      url: "/api/auth/desktop-token",
      headers: {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        "x-csrf-token": csrfToken,
        origin: "http://localhost:3000",
      },
    });
    expect(dtRes.statusCode).toBe(200);
    const dtJson = dtRes.json() as {
      token: string;
      expiresAt: string;
      user: { id: string; githubLogin: string | null };
    };
    expect(dtJson.token).toContain(".");
    expect(dtJson.user.githubLogin).toBe("daniel-zambrini");
    expect(new Date(dtJson.expiresAt).getTime()).toBeGreaterThan(Date.now());

    // Bearer token authenticates /api/auth/me
    const meRes = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${dtJson.token}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json().user.id).toBe(dtJson.user.id);

    // Desktop bearer token authenticates telemetry start & heartbeat
    const startRes = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/start",
      headers: { authorization: `Bearer ${dtJson.token}` },
      payload: {
        projectSlug: "eyes-of-a-squirrel",
        clientVersion: "forkplay-desktop/0.1.0",
      },
    });
    expect(startRes.statusCode).toBe(201);
    const startJson = startRes.json() as {
      sessionId: string;
      sessionToken: string;
      heartbeatIntervalSeconds: number;
    };
    expect(startJson.heartbeatIntervalSeconds).toBe(30);

    // Backdate lastHeartbeatAt by 20s so heartbeat accepts delta cleanly
    await db
      .update(playtimeSessions)
      .set({ lastHeartbeatAt: new Date(Date.now() - 20_000) })
      .where(eq(playtimeSessions.sessionToken, startJson.sessionToken));

    const hbRes = await app.inject({
      method: "POST",
      url: "/api/telemetry/sessions/heartbeat",
      headers: { authorization: `Bearer ${dtJson.token}` },
      payload: { sessionToken: startJson.sessionToken },
    });
    expect(hbRes.statusCode).toBe(200);
    const hbJson = hbRes.json() as {
      durationSeconds: number;
      acceptedDeltaSeconds: number;
      verified: boolean;
    };
    expect(hbJson.verified).toBe(true);
    expect(hbJson.acceptedDeltaSeconds).toBeGreaterThanOrEqual(15);
    expect(hbJson.durationSeconds).toBeGreaterThanOrEqual(15);

    // Cleanup synthetic playtime session
    await db
      .delete(playtimeSessions)
      .where(eq(playtimeSessions.sessionToken, startJson.sessionToken));
  });

  it("serves eyes-of-a-squirrel native-manifest, release access, and exact SHA-256 zip bundle", async () => {
    const manifestRes = await app.inject({
      method: "GET",
      url: "/api/projects/eyes-of-a-squirrel/native-manifest",
    });
    expect(manifestRes.statusCode).toBe(200);
    const manifest = manifestRes.json() as {
      projectSlug: string;
      nativeLaunch: {
        runtime: string;
        archiveType: string;
        downloadUrl: string;
        sha256: string;
        entrypoint: string;
        versionTag: string;
      };
      releaseAsset: {
        id: string;
        url: string;
        sha256: string;
        trustTier: string;
      };
    };
    expect(manifest.projectSlug).toBe("eyes-of-a-squirrel");
    expect(manifest.nativeLaunch.runtime).toBe("PYTHON");
    expect(manifest.nativeLaunch.downloadUrl).toBe(
      "/api/projects/eyes-of-a-squirrel/native-bundle",
    );
    expect(manifest.nativeLaunch.sha256).toBe(EXPECTED_SQUIRREL_ZIP_SHA256);
    expect(manifest.releaseAsset.sha256).toBe(EXPECTED_SQUIRREL_ZIP_SHA256);

    // Release access returns relative bundle URL, authoritative SHA-256, and Ed25519 signed manifest
    const accessRes = await app.inject({
      method: "GET",
      url: `/api/releases/${manifest.releaseAsset.id}/access`,
    });
    expect(accessRes.statusCode).toBe(200);
    const accessJson = accessRes.json() as {
      url: string;
      sha256: string;
      manifestPayload: string | null;
      manifestSignature: string | null;
    };
    expect(accessJson.url).toBe("/api/projects/eyes-of-a-squirrel/native-bundle");
    expect(accessJson.sha256).toBe(EXPECTED_SQUIRREL_ZIP_SHA256);
    expect(accessJson.manifestPayload).toBeTruthy();
    expect(accessJson.manifestSignature).toBeTruthy();

    const devPubKey = createPublicKey({
      key: Buffer.from("MCowBQYDK2VwAyEA9Ibyj00rDaxXK7PTlyenntsU2Ynd8OknhzJWGhi/03Y=", "base64"),
      format: "der",
      type: "spki",
    });
    expect(
      verify(
        null,
        Buffer.from(accessJson.manifestPayload!, "utf8"),
        devPubKey,
        Buffer.from(accessJson.manifestSignature!, "base64"),
      ),
    ).toBe(true);

    // Bundle download streams zip matching exact SHA-256
    const bundleRes = await app.inject({
      method: "GET",
      url: "/api/projects/eyes-of-a-squirrel/native-bundle",
    });
    expect(bundleRes.statusCode).toBe(200);
    expect(bundleRes.headers["content-type"]).toContain("application/zip");
    expect(bundleRes.headers["x-forkplay-sha256"]).toBe(EXPECTED_SQUIRREL_ZIP_SHA256);
    const actualSha = createHash("sha256").update(bundleRes.rawPayload).digest("hex");
    expect(actualSha).toBe(EXPECTED_SQUIRREL_ZIP_SHA256);
  });

  it("blocks SUSPECTED_PARASITE, FROZEN, and BLOCKED trustTier projects from native access", async () => {
    // 1. Seeded parasite project
    const parasiteManifest = await app.inject({
      method: "GET",
      url: "/api/projects/coral-reef-rip/native-manifest",
    });
    expect(parasiteManifest.statusCode).toBe(403);
    expect(parasiteManifest.json().error.code).toBe("PARASITE_DETECTED");

    const parasiteBundle = await app.inject({
      method: "GET",
      url: "/api/projects/coral-reef-rip/native-bundle",
    });
    expect(parasiteBundle.statusCode).toBe(403);
    expect(parasiteBundle.json().error.code).toBe("PARASITE_DETECTED");

    // 2. Temporary frozen project
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/dev-login",
      payload: { handle: "daniel-zambrini" },
    });
    const token = loginRes.json().token as string;
    const slug = `frozen-native-${randomUUID().slice(0, 8)}`;
    const createRes = await app.inject({
      method: "POST",
      url: "/api/projects",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        slug,
        title: "Frozen Native Test",
        description: "Temporary frozen native test project",
        engine: "Python",
        language: "Python",
        buildFromScratch: true,
        githubOwner: "test-owner",
        githubRepo: slug,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const projId = createRes.json().project.id as string;

    try {
      await db.update(projects).set({ discoveryStatus: "FROZEN" }).where(eq(projects.id, projId));

      const frozenRes = await app.inject({
        method: "GET",
        url: `/api/projects/${slug}/native-bundle`,
      });
      expect(frozenRes.statusCode).toBe(403);
      expect(frozenRes.json().error.code).toBe("PROJECT_FROZEN");

      // Restore PUBLIC, attach BLOCKED asset
      await db.update(projects).set({ discoveryStatus: "PUBLIC" }).where(eq(projects.id, projId));
      await db.insert(releaseAssets).values({
        projectId: projId,
        versionTag: "v0.1.0",
        title: "Blocked Asset",
        kind: "BUILD_BINARY",
        url: `/api/projects/${slug}/native-bundle`,
        trustTier: "BLOCKED",
        sha256: "0".repeat(64),
        isGated: false,
        unlockConditionType: "NONE",
        unlockStatus: "PUBLIC_FORKABLE",
      });

      const blockedRes = await app.inject({
        method: "GET",
        url: `/api/projects/${slug}/native-bundle`,
      });
      expect(blockedRes.statusCode).toBe(403);
      expect(blockedRes.json().error.code).toBe("UNSAFE_LINK");
    } finally {
      await db.delete(releaseAssets).where(eq(releaseAssets.projectId, projId));
      await db.delete(splitRecipients).where(eq(splitRecipients.recipientProjectId, projId));
      await db.delete(splitConfigs).where(eq(splitConfigs.projectId, projId));
      await db.delete(projects).where(eq(projects.id, projId));
    }
  });
});
