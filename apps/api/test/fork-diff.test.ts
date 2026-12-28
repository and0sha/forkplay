import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authRoutes } from "../src/routes/auth.js";
import { forkDiffRoutes } from "../src/routes/fork-diff.js";
import { provenanceCheckRoutes } from "../src/routes/provenance-check.js";
import { closeDb, db, forkDiffs, projects, provenanceReports } from "../src/db/index.js";
import { runSeed } from "../src/db/seed.js";
import { sendError } from "../src/utils/errors.js";

const COPIED_CORAL_DRIFT_SOURCE = [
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
}
`,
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
}
`,
  },
];

describe("Fork Diff & Pre-Registration Provenance Check API", () => {
  const app = Fastify({ logger: false });

  beforeAll(async () => {
    await runSeed({ withBlockchain: false });
    await app.register(cookie);
    app.setErrorHandler((err, request, reply) => sendError(reply, err, request));
    await app.register(authRoutes);
    await app.register(forkDiffRoutes);
    await app.register(provenanceCheckRoutes);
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

  it("computes, caches, and refreshes AI fork diff for fork projects and returns 404 for root projects", async () => {
    const rootRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/fork-diff",
    });
    expect(rootRes.statusCode).toBe(404);

    const diffRes = await app.inject({
      method: "GET",
      url: "/api/projects/whale-slam/fork-diff",
    });
    expect(diffRes.statusCode).toBe(200);
    const diffBody = diffRes.json() as {
      childSlug: string;
      parentSlug: string;
      summaryText: string;
      provider: string;
      changedFiles: Array<{ path: string; status: string }>;
      hookChanges: { added: string[]; removed: string[]; preserved: string[] };
      beforeScreenshotUrl: string | null;
      afterScreenshotUrl: string | null;
      computedAt: string;
    };
    expect(diffBody.childSlug).toBe("whale-slam");
    expect(diffBody.parentSlug).toBe("coral-drift");
    expect(diffBody.summaryText.length).toBeGreaterThan(10);
    expect(diffBody.changedFiles.length).toBeGreaterThanOrEqual(1);
    expect(diffBody.hookChanges.added).toContain("WhaleSlam::triggerShockwave");
    expect(diffBody.beforeScreenshotUrl).toBeTruthy();
    expect(diffBody.afterScreenshotUrl).toBeTruthy();

    // Cached row exists in fork_diffs
    const [whale] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.slug, "whale-slam"))
      .limit(1);
    const [cachedRow] = await db
      .select()
      .from(forkDiffs)
      .where(eq(forkDiffs.childProjectId, whale!.id))
      .limit(1);
    expect(cachedRow).toBeDefined();

    // Refresh requires auth & creator/moderator role
    const unauthRefresh = await app.inject({
      method: "POST",
      url: "/api/projects/whale-slam/fork-diff/refresh",
    });
    expect(unauthRefresh.statusCode).toBe(401);

    const dave = await devLogin("dave-curator");
    const forbiddenRefresh = await app.inject({
      method: "POST",
      url: "/api/projects/whale-slam/fork-diff/refresh",
      headers: { authorization: `Bearer ${dave.token}` },
    });
    expect(forbiddenRefresh.statusCode).toBe(403);

    const sol = await devLogin("sol-whale");
    const okRefresh = await app.inject({
      method: "POST",
      url: "/api/projects/whale-slam/fork-diff/refresh",
      headers: { authorization: `Bearer ${sol.token}` },
    });
    expect(okRefresh.statusCode).toBe(200);
    expect(new Date(okRefresh.json().computedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(diffBody.computedAt).getTime(),
    );
  });

  it("serves public project fingerprints and checks local code pre-registration without mutating DB", async () => {
    const fpRes = await app.inject({
      method: "GET",
      url: "/api/projects/coral-drift/fingerprint",
    });
    expect(fpRes.statusCode).toBe(200);
    const fpBody = fpRes.json() as {
      slug: string;
      simhash64: string;
      winnowingHashes: string[];
      fileCount: number;
    };
    expect(fpBody.slug).toBe("coral-drift");
    expect(fpBody.simhash64).toMatch(/^[0-9a-f]{16}$/);
    expect(fpBody.winnowingHashes.length).toBeGreaterThan(0);
    expect(fpBody.fileCount).toBe(2);

    const [reportsBefore] = await db.select({ n: count() }).from(provenanceReports);

    // MED-18: Unauthenticated check-local must return 401
    const unauthCheckRes = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      payload: {
        files: COPIED_CORAL_DRIFT_SOURCE,
      },
    });
    expect(unauthCheckRes.statusCode).toBe(401);

    const checker = await devLogin("dave-curator");
    const authHeaders = { authorization: `Bearer ${checker.token}` };

    // Unattributed copy of coral-drift is flagged as suspected parasite
    const parasiteRes = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      headers: authHeaders,
      payload: {
        files: COPIED_CORAL_DRIFT_SOURCE,
      },
    });
    expect(parasiteRes.statusCode).toBe(200);
    const parasiteBody = parasiteRes.json() as {
      isSuspectedParasite: boolean;
      highestMatch: { matchedProjectSlug: string; jaccardScore: number } | null;
    };
    expect(parasiteBody.isSuspectedParasite).toBe(true);
    expect(parasiteBody.highestMatch?.matchedProjectSlug).toBe("coral-drift");
    expect(parasiteBody.highestMatch?.jaccardScore).toBeGreaterThan(0.8);

    // Declaring parentSlug="coral-drift" excludes the parent/ancestors and clears parasite flag
    const declaredRes = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      headers: authHeaders,
      payload: {
        files: COPIED_CORAL_DRIFT_SOURCE,
        parentSlug: "coral-drift",
      },
    });
    expect(declaredRes.statusCode).toBe(200);
    expect(declaredRes.json().isSuspectedParasite).toBe(false);

    // Regression: copying coral-drift while passing an UNRELATED parentSlug must STILL flag coral-drift
    const unrelatedParentRes = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      headers: authHeaders,
      payload: {
        files: COPIED_CORAL_DRIFT_SOURCE,
        parentSlug: "eyes-of-a-squirrel",
      },
    });
    expect(unrelatedParentRes.statusCode).toBe(200);
    const unrelatedBody = unrelatedParentRes.json() as {
      isSuspectedParasite: boolean;
      highestMatch: { matchedProjectSlug: string } | null;
    };
    expect(unrelatedBody.isSuspectedParasite).toBe(true);
    expect(unrelatedBody.highestMatch?.matchedProjectSlug).toBe("coral-drift");

    // Original unrelated code passes cleanly
    const cleanRes = await app.inject({
      method: "POST",
      url: "/api/provenance/check-local",
      headers: authHeaders,
      payload: {
        files: [
          {
            path: "src/hex_grid.rs",
            content: `
pub fn hex_axial_distance(q1: i32, r1: i32, q2: i32, r2: i32) -> i32 {
    let dq = q1 - q2;
    let dr = r1 - r2;
    (dq.abs() + (dq + dr).abs() + dr.abs()) / 2
}
`,
          },
        ],
      },
    });
    expect(cleanRes.statusCode).toBe(200);
    expect(cleanRes.json().isSuspectedParasite).toBe(false);

    const [reportsAfter] = await db.select({ n: count() }).from(provenanceReports);
    expect(reportsAfter?.n).toBe(reportsBefore?.n);
  });
});
