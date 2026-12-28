import { describe, expect, it } from "vitest";
import {
  compareCodebases,
  computeFileWinnowingHashes,
  computeSimHash64,
  evaluateHeartbeat,
  fingerprintCodebase,
  generateLicenseDocument,
  MAX_CONTINUOUS_SESSION_SECONDS,
  resolveAndVerifyPublicIp,
  ssrfSafeFetch,
  stripComments,
  validateAssetUrl,
  validateWebhookUrl,
} from "../src/index.js";

const VALID_SHA256 = "b".repeat(64);

const REFERENCE_GAME = [
  {
    path: "src/engine/physics.cpp",
    content: `
      #include <cmath>
      #include "physics.hpp"

      // Integrate rigid body velocity and resolve tilemap collisions
      void integratePlayerBody(RigidBody& body, const TileMap& map, float dt) {
        const float gravity = 980.0f;
        body.velocityY += gravity * dt;
        body.posX += body.velocityX * dt;
        if (map.collidesAABB(body.posX, body.posY, body.width, body.height)) {
          body.posX -= body.velocityX * dt;
          body.velocityX = 0.0f;
        }
        body.posY += body.velocityY * dt;
        if (map.collidesAABB(body.posX, body.posY, body.width, body.height)) {
          body.posY -= body.velocityY * dt;
          body.velocityY = 0.0f;
          body.grounded = true;
        } else {
          body.grounded = false;
        }
      }
    `,
  },
  {
    path: "src/engine/combat.cpp",
    content: `
      #include "combat.hpp"

      int applyMeleeStrike(Actor& attacker, Actor& defender, int baseDamage) {
        if (defender.invulnTimer > 0.0f) {
          return 0;
        }
        int finalDamage = baseDamage + attacker.strengthBonus - defender.armorClass;
        if (finalDamage < 1) {
          finalDamage = 1;
        }
        defender.health -= finalDamage;
        defender.invulnTimer = 0.65f;
        defender.velocityX = (defender.posX >= attacker.posX ? 1.0f : -1.0f) * 240.0f;
        defender.velocityY = -180.0f;
        return finalDamage;
      }
    `,
  },
];

describe("Gate 2 Probe: Provenance Clone Detector", () => {
  it("catches full-repo variable/function-renamed clones across ALL files", () => {
    const allRenamed = [
      {
        path: "src/movement.cpp",
        content: `
          #include <cmath>
          #include "physics.hpp"
          void stepEntityKinematics(RigidBody& avatar, const TileMap& level, float delta) {
            const float gravAccel = 980.0f;
            avatar.velocityY += gravAccel * delta;
            avatar.posX += avatar.velocityX * delta;
            if (level.collidesAABB(avatar.posX, avatar.posY, avatar.width, avatar.height)) {
              avatar.posX -= avatar.velocityX * delta;
              avatar.velocityX = 0.0f;
            }
            avatar.posY += avatar.velocityY * delta;
            if (level.collidesAABB(avatar.posX, avatar.posY, avatar.width, avatar.height)) {
              avatar.posY -= avatar.velocityY * delta;
              avatar.velocityY = 0.0f;
              avatar.grounded = true;
            } else {
              avatar.grounded = false;
            }
          }
        `,
      },
      {
        path: "src/battle.cpp",
        content: `
          #include "combat.hpp"
          int resolveSwordHit(Actor& striker, Actor& target, int rawPower) {
            if (target.invulnTimer > 0.0f) {
              return 0;
            }
            int totalDmg = rawPower + striker.strengthBonus - target.armorClass;
            if (totalDmg < 1) {
              totalDmg = 1;
            }
            target.health -= totalDmg;
            target.invulnTimer = 0.65f;
            target.velocityX = (target.posX >= striker.posX ? 1.0f : -1.0f) * 240.0f;
            target.velocityY = -180.0f;
            return totalDmg;
          }
        `,
      },
    ];

    const res = compareCodebases(allRenamed, REFERENCE_GAME);
    expect(res.isSuspectedParasite).toBe(true);
  });

  it("catches partial-file verbatim copy embedded alongside extra boilerplate files", () => {
    const paddedRef = [
      ...REFERENCE_GAME,
      {
        path: "src/audio/sfx.cpp",
        content: "void playClick() { int x = 1; int y = 2; int z = x + y; }",
      },
      {
        path: "src/ui/hud.cpp",
        content: "void drawHealthBar(int hp, int maxHp) { float pct = (float)hp / (float)maxHp; }",
      },
      {
        path: "src/net/lobby.cpp",
        content:
          "bool connectServer(const char* host, int port) { return port > 0 && host != nullptr; }",
      },
    ];

    // Candidate copies physics.cpp verbatim and adds 3 unrelated UI/menu files
    const partialCopy = [
      REFERENCE_GAME[0]!,
      {
        path: "src/menu/splash.cpp",
        content:
          "void renderSplashLogo(int width, int height) { float aspect = (float)width / (float)height; }",
      },
      {
        path: "src/menu/credits.cpp",
        content: 'const char* getStudioName() { return "Completely Original Studio"; }',
      },
      {
        path: "src/save/profile.cpp",
        content: "int loadSaveSlot(int slotIndex) { return slotIndex >= 0 ? slotIndex : -1; }",
      },
    ];

    const res = compareCodebases(partialCopy, paddedRef);
    expect(res.isSuspectedParasite).toBe(true);
  });

  it("strips comments properly even when Rust lifetime syntax ('a) is present", () => {
    const rustWithLifetime = `
      pub fn parse_header<'a>(buf: &'a str) -> &'a str {
        // secret comment that should be stripped
        buf.trim()
      }
    `;
    const stripped = stripComments(rustWithLifetime);
    expect(stripped).not.toContain("secret comment");
  });
});

describe("Gate 2 Probe: SSRF & Link-Safety Bypasses", () => {
  it("blocks all classic and obfuscated SSRF IP representations", () => {
    const targets = [
      "http://127.0.0.1",
      "http://0.0.0.0",
      "http://[::ffff:127.0.0.1]",
      "http://[::127.0.0.1]",
      "http://169.254.169.254/latest/meta-data/",
      "http://2130706433",
      "http://0x7f000001",
      "http://0177.0.0.1",
      "http://127.1",
      "http://user@127.0.0.1",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[0:0:0:0:0:ffff:7f00:1]/",
    ];

    for (const url of targets) {
      const asset = validateAssetUrl(url);
      expect(asset.safe, `asset should block SSRF: ${url}`).toBe(false);
      expect(asset.trustTier, `asset trustTier should be BLOCKED: ${url}`).toBe("BLOCKED");

      const webhook = validateWebhookUrl(url);
      expect(webhook.valid, `webhook should block SSRF: ${url}`).toBe(false);
    }
  });

  it("blocks .exe query string and trailing-slash/case tricks on untrusted hosts", () => {
    const trickyExecs = [
      "https://evil.com/game.exe?dl=1",
      "https://evil.com/GAME.EXE?dl=1",
      "https://evil.com/game.exe/",
      "https://evil.com/game.exe#download",
    ];

    for (const url of trickyExecs) {
      const res = validateAssetUrl(url, {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
      });
      expect(res.safe, `executable URL should be blocked: ${url}`).toBe(false);
      expect(res.trustTier, `trustTier should be BLOCKED: ${url}`).toBe("BLOCKED");
    }
  });
});

describe("Gate 2 Probe: Heartbeat Sybil Bursts", () => {
  it("flags and rejects unverified sub-10s burst even without explicit recentFastHeartbeatCount", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");
    const now = new Date("2026-01-01T00:00:02.000Z");

    const burst = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now,
      sessionDurationSeconds: 120,
      activeSessionCountForIp: 1,
    });

    expect(burst.flags).toContain("HEARTBEAT_TOO_FAST");
    expect(burst.verified).toBe(false);
    expect(burst.acceptedDeltaSeconds).toBe(0);
  });

  it("rejects 24/7 bot runs and handles negative/huge clock jumps safely", () => {
    const prev = new Date("2026-01-01T00:00:00.000Z");

    // Negative clock jump
    const negative = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() - 60_000),
      sessionDurationSeconds: 300,
      activeSessionCountForIp: 1,
    });
    expect(negative.flags).toContain("CLOCK_SKEW");
    expect(negative.deltaSeconds).toBe(0);
    expect(negative.acceptedDeltaSeconds).toBe(0);

    // Huge forward clock jump (10 days) clamps to 120s
    const huge = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 10 * 86_400_000),
      sessionDurationSeconds: 300,
      activeSessionCountForIp: 1,
    });
    expect(huge.deltaSeconds).toBe(120);
    expect(huge.acceptedDeltaSeconds).toBe(120);

    // 24/7 continuous bot run (>12h)
    const botRun = evaluateHeartbeat({
      previousHeartbeatAt: prev,
      now: new Date(prev.getTime() + 30_000),
      sessionDurationSeconds: MAX_CONTINUOUS_SESSION_SECONDS,
      activeSessionCountForIp: 1,
    });
    expect(botRun.flags).toContain("CONTINUOUS_BOT_RUN");
    expect(botRun.verified).toBe(false);
    expect(botRun.acceptedDeltaSeconds).toBe(0);
  });
});

describe("Gate 2 Challenger: Extended SSRF, Executable Smuggling, Detector & License Probes", () => {
  it("blocks internal Docker hostnames, CGNAT, 6to4, drive.google.com executables, javascript:, .hta/.ps1, and DNS rebinding", async () => {
    const blockedUrls = [
      "http://anvil:8545",
      "http://api:3001",
      "http://100.64.0.1/payload",
      "http://[2002:7f00:0001::]/",
      "https://drive.google.com/uc?file=payload.exe",
      "javascript:alert(1)",
      "https://evil.com/dl?a=evil.hta",
      "https://evil.com/dl?a=evil.ps1",
    ];

    for (const url of blockedUrls) {
      const asset = validateAssetUrl(url, { kind: "BUILD_BINARY", sha256: VALID_SHA256 });
      expect(asset.safe, `asset should block ${url}`).toBe(false);
      expect(asset.trustTier, `asset trustTier should be BLOCKED for ${url}`).toBe("BLOCKED");
    }

    await expect(
      resolveAndVerifyPublicIp("rebind.example.com", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toThrow(/private\/reserved IP/);

    await expect(resolveAndVerifyPublicIp("empty.example.com", async () => [])).rejects.toThrow(
      /no addresses/,
    );
  });

  it("blocks IPv4-translated IPv6 (::ffff:0:0:0/96) SSRF literals and ssrfSafeFetch rejects SSRF/HTTP", async () => {
    const translatedLoopback = "http://[::ffff:0:127.0.0.1]/";
    const asset = validateAssetUrl(translatedLoopback);
    expect(asset.safe, `asset should block ${translatedLoopback}`).toBe(false);
    expect(asset.trustTier).toBe("BLOCKED");

    const webhook = validateWebhookUrl("https://[::ffff:0:127.0.0.1]/hook");
    expect(webhook.valid, "webhook should block ::ffff:0:127.0.0.1").toBe(false);

    await expect(ssrfSafeFetch("http://[::ffff:0:127.0.0.1]/")).rejects.toThrow(/blocked/i);
    await expect(ssrfSafeFetch("http://anvil:8545")).rejects.toThrow(/blocked/i);
    await expect(ssrfSafeFetch("http://example.com/hook", { requireHttps: true })).rejects.toThrow(
      /HTTPS scheme is required/,
    );
  });

  it("blocks executable smuggling via matrix params, null bytes, trailing dots/spaces, and unverified GitHub/itch.io hosts", () => {
    const smuggled = [
      "https://evil.com/dl/payload.exe;v=1",
      "https://evil.com/dl?file=payload.exe%00.txt",
      "https://evil.com/dl?response-content-disposition=attachment%3B%20filename%3D%22my%20payload.exe%22%3B%20size%3D100",
      "https://evil.com/dl/payload.exe.",
      "https://evil.com/dl/payload.exe%20",
      "https://evil.com/dl/payload.wsf.",
      "https://evil.com/dl/payload.pif%20",
      "https://evil.com/dl/payload.com",
      "https://github.com/attacker/malware/releases/download/v1/payload.exe",
      "https://attacker.itch.io/payload.exe.",
    ];

    for (const url of smuggled) {
      const asset = validateAssetUrl(url, { kind: "BUILD_BINARY", sha256: VALID_SHA256 });
      expect(asset.safe, `smuggled executable should be blocked: ${url}`).toBe(false);
      expect(asset.trustTier, `trustTier should be BLOCKED: ${url}`).toBe("BLOCKED");
    }

    const unverifiedGithubZip = validateAssetUrl(
      "https://github.com/attacker/clone/releases/download/v1/game.zip",
      {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
        verifiedRepo: { owner: "legit-org", repo: "real-game" },
      },
    );
    expect(unverifiedGithubZip.safe).toBe(true);
    expect(unverifiedGithubZip.trustTier).toBe("UNVERIFIED_WARNING");

    const verifiedGithubZip = validateAssetUrl(
      "https://github.com/legit-org/real-game/releases/download/v1/game.zip",
      {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
        verifiedRepo: { owner: "legit-org", repo: "real-game" },
      },
    );
    expect(verifiedGithubZip.safe).toBe(true);
    expect(verifiedGithubZip.trustTier).toBe("TRUSTED_OFFICIAL");
  });

  it("handles 0-byte files and huge repetitive inputs safely without false parasite flags", () => {
    const emptyA = [{ path: "emptyA.ts", content: "" }];
    const emptyB = [{ path: "emptyB.ts", content: "" }];
    const emptyFp = fingerprintCodebase(emptyA);
    expect(emptyFp.simhash64).toBe("0000000000000000");
    expect(emptyFp.winnowingHashes).toEqual([]);
    expect(compareCodebases(emptyA, emptyB).isSuspectedParasite).toBe(false);

    const repeated = "a".repeat(200_000);
    expect(computeFileWinnowingHashes(repeated).length).toBe(1);
    expect(computeSimHash64([{ path: "rep.ts", content: repeated }])).toMatch(/^[0-9a-f]{16}$/);
  });

  it("keeps MIT free of revenue-share obligations while rendering ForkPlay-RS-1.0 as Source-Available", () => {
    const mit = generateLicenseDocument({
      title: "OpenMod",
      slug: "open-mod",
      authorName: "Alice",
      minUpstreamBps: 1500,
      licenseId: "MIT",
    });
    expect(mit).toContain("no** ForkPlay-RS-1.0 revenue-sharing obligation");
    expect(mit).not.toContain("Source-Available Revenue-Share");

    const rs = generateLicenseDocument({
      title: "RevMod",
      slug: "rev-mod",
      authorName: "Alice",
      minUpstreamBps: 1500,
      licenseId: "ForkPlay-RS-1.0",
    });
    expect(rs).toContain("Source-Available Revenue-Share");
    expect(rs).not.toContain("Open Source");
  });
});
