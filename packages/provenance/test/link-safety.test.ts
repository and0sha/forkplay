import { describe, expect, it } from "vitest";
import { Agent, MockAgent } from "undici";
import {
  checkSsrfSafety,
  createSsrfSafeDispatcher,
  DANGEROUS_EXECUTABLE_EXTENSIONS,
  isPrivateOrReservedIp,
  isTrustedHost,
  resolveAndVerifyPublicIp,
  ssrfSafeFetch,
  TRUSTED_ASSET_HOSTS,
  validateAssetUrl,
  validateWebhookUrl,
} from "../src/link-safety.js";

const VALID_SHA256 = "a".repeat(64);

describe("SSRF & Link-Safety Validator", () => {
  it("blocks dangerous URL schemes", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://github.com/release.zip",
    ]) {
      const asset = validateAssetUrl(bad);
      expect(asset.safe).toBe(false);
      expect(asset.trustTier).toBe("BLOCKED");

      const webhook = validateWebhookUrl(bad);
      expect(webhook.valid).toBe(false);
    }
  });

  it("blocks localhost, private IPv4/IPv6 ranges, link-local metadata, and .local/.internal hosts", () => {
    const ssrfTargets = [
      "http://localhost:3001/secret",
      "http://api.localhost/internal",
      "http://anvil:8545",
      "http://redis:6379",
      "http://postgres/db",
      "http://127.0.0.1:8080/hook",
      "http://127.42.0.1/hook",
      "http://10.0.0.5/hook",
      "http://100.64.0.1/hook",
      "http://100.100.100.200/latest/meta-data/",
      "http://172.16.0.1/hook",
      "http://172.31.255.254/hook",
      "http://192.168.1.50/hook",
      "http://198.18.0.1/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0:3000/admin",
      "http://[::1]:3001/hook",
      "http://[fc00::1]/hook",
      "http://[fd12:3456:789a::1]/hook",
      "http://[fe80::1]/hook",
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:8.8.8.8]/hook",
      "http://[64:ff9b::127.0.0.1]/hook",
      "http://[2002:7f00:0001::1]/hook",
      "http://[2001:0000:4136:e378::1]/hook",
      "http://[2001:db8::1]/hook",
      "https://printer.local/firmware",
      "https://vault.internal/token",
      "http://metadata.google.internal/computeMetadata/v1/",
    ];

    for (const target of ssrfTargets) {
      const asset = validateAssetUrl(target);
      expect(asset.safe, `Expected asset URL to be blocked: ${target}`).toBe(false);
      expect(asset.trustTier).toBe("BLOCKED");

      const webhook = validateWebhookUrl(target);
      expect(webhook.valid, `Expected webhook URL to be blocked: ${target}`).toBe(false);
    }

    expect(isPrivateOrReservedIp("172.15.255.255")).toBe(false);
    expect(isPrivateOrReservedIp("172.32.0.1")).toBe(false);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);
  });

  it("grants TRUSTED_OFFICIAL only to verified GitHub repositories and downgrades unverified github.com/itch.io URLs", () => {
    for (const host of TRUSTED_ASSET_HOSTS) {
      expect(isTrustedHost(host)).toBe(true);
      // Without verifiedRepo, even allowlisted hosts MUST NOT receive TRUSTED_OFFICIAL
      const unverified = validateAssetUrl(
        `https://${host}/org/repo/releases/download/v1/game.tar.gz`,
        {
          kind: "BUILD_BINARY",
          sha256: VALID_SHA256,
        },
      );
      expect(unverified.safe).toBe(true);
      expect(unverified.trustTier).toBe("UNVERIFIED_WARNING");
      expect(unverified.isTrustedHost).toBe(false);
      expect(unverified.warnings.length).toBeGreaterThan(0);
    }

    // Verified matching GitHub repo grants TRUSTED_OFFICIAL
    const verifiedGithub = validateAssetUrl(
      "https://github.com/Org/My-Game/releases/download/v1.0/game.tar.gz",
      {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
        verifiedRepo: { owner: "org", repo: "my-game" },
      },
    );
    expect(verifiedGithub.safe).toBe(true);
    expect(verifiedGithub.trustTier).toBe("TRUSTED_OFFICIAL");
    expect(verifiedGithub.isTrustedHost).toBe(true);
    expect(verifiedGithub.warnings).toEqual([]);

    // Mismatched owner/repo on github.com MUST NOT receive TRUSTED_OFFICIAL
    for (const mismatchedUrl of [
      "https://github.com/attacker/my-game/releases/download/v1.0/game.tar.gz",
      "https://github.com/org/other-game/releases/download/v1.0/game.tar.gz",
      "https://github.com/org/my-game-evil/releases/download/v1.0/game.tar.gz",
      "https://gist.github.com/org/my-game/raw/game.tar.gz",
    ]) {
      const mismatched = validateAssetUrl(mismatchedUrl, {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
        verifiedRepo: { owner: "org", repo: "my-game" },
      });
      expect(mismatched.safe).toBe(true);
      expect(mismatched.trustTier).toBe("UNVERIFIED_WARNING");
      expect(mismatched.isTrustedHost).toBe(false);
    }

    // itch.io is NOT trusted and MUST NEVER receive TRUSTED_OFFICIAL
    expect(isTrustedHost("itch.io")).toBe(false);
    const itchRes = validateAssetUrl("https://indie-dev.itch.io/game-v1.0.tar.gz", {
      kind: "BUILD_BINARY",
      sha256: VALID_SHA256,
      verifiedRepo: { owner: "org", repo: "my-game" },
    });
    expect(itchRes.safe).toBe(true);
    expect(itchRes.trustTier).toBe("UNVERIFIED_WARNING");
    expect(itchRes.isTrustedHost).toBe(false);

    for (const unverifiedMirror of [
      "drive.google.com",
      "ipfs.io",
      "arweave.net",
      "dweb.link",
      "huggingface.co",
    ]) {
      expect(isTrustedHost(unverifiedMirror)).toBe(false);
      const mirrorRes = validateAssetUrl(`https://${unverifiedMirror}/file/build.tar.gz`, {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
      });
      expect(mirrorRes.safe).toBe(true);
      expect(mirrorRes.trustTier).toBe("UNVERIFIED_WARNING");
    }

    expect(isTrustedHost("evil-github.com")).toBe(false);
    const lookalike = validateAssetUrl("https://evil-github.com/org/game.zip", {
      kind: "SOURCE_ARCHIVE",
    });
    expect(lookalike.safe).toBe(true);
    expect(lookalike.trustTier).toBe("UNVERIFIED_WARNING");
    expect(lookalike.warnings.length).toBeGreaterThan(0);
  });

  it("blocks dangerous executable suffixes (including .com/.pif/.wsf/.vbe/.cpl/.reg/.jse/.jar and trailing dots/spaces) on unverified hosts and warns on verified GitHub repos", () => {
    for (const ext of [
      ...DANGEROUS_EXECUTABLE_EXTENSIONS,
      ".com",
      ".pif",
      ".wsf",
      ".vbe",
      ".cpl",
      ".reg",
      ".jse",
      ".jar",
    ]) {
      const untrusted = validateAssetUrl(`https://cdn.random-host.example/build${ext}`, {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
      });
      expect(untrusted.safe).toBe(false);
      expect(untrusted.trustTier).toBe("BLOCKED");
      expect(untrusted.dangerousExtension).toBe(ext);

      const viaQuery = validateAssetUrl(
        `https://cdn.random-host.example/download?filename=installer${ext}`,
        { kind: "BUILD_BINARY", sha256: VALID_SHA256 },
      );
      expect(viaQuery.safe).toBe(false);
      expect(viaQuery.trustTier).toBe("BLOCKED");
      expect(viaQuery.dangerousExtension).toBe(ext);

      // Unverified github.com / itch.io executables are also BLOCKED
      const unverifiedGithub = validateAssetUrl(
        `https://github.com/attacker/malware/releases/download/v1/build${ext}`,
        {
          kind: "BUILD_BINARY",
          sha256: VALID_SHA256,
          verifiedRepo: { owner: "org", repo: "repo" },
        },
      );
      expect(unverifiedGithub.safe).toBe(false);
      expect(unverifiedGithub.trustTier).toBe("BLOCKED");

      // Verified project GitHub repository warns rather than blocking
      const verified = validateAssetUrl(
        `https://github.com/org/repo/releases/download/v1/build${ext}`,
        {
          kind: "BUILD_BINARY",
          sha256: VALID_SHA256,
          verifiedRepo: { owner: "org", repo: "repo" },
        },
      );
      expect(verified.safe).toBe(true);
      expect(verified.trustTier).toBe("UNVERIFIED_WARNING");
      expect(verified.warnings.length).toBeGreaterThan(0);
    }

    // Trailing dot / space bypass vectors (MED-19)
    for (const bypassUrl of [
      "https://cdn.random-host.example/payload.exe.",
      "https://cdn.random-host.example/payload.exe..",
      "https://cdn.random-host.example/payload.exe%20",
      "https://cdn.random-host.example/payload.exe.%20/",
      "https://cdn.random-host.example/dl?filename=payload.pif.",
      "https://cdn.random-host.example/dl?filename=payload.wsf%20",
      "https://cdn.random-host.example/blob?response-content-disposition=attachment%3B%20filename%3D%22payload.exe.%20%22",
      "https://attacker.itch.io/payload.exe.",
    ]) {
      const res = validateAssetUrl(bypassUrl, {
        kind: "BUILD_BINARY",
        sha256: VALID_SHA256,
      });
      expect(res.safe, `Expected trailing dot/space executable to be blocked: ${bypassUrl}`).toBe(
        false,
      );
      expect(res.trustTier).toBe("BLOCKED");
      expect(res.dangerousExtension).not.toBeNull();
    }

    const viaDisposition = validateAssetUrl(
      "https://cdn.random-host.example/blob?response-content-disposition=attachment%3B%20filename%3D%22mod.jar%22",
      { kind: "SOURCE_ARCHIVE" },
    );
    expect(viaDisposition.safe).toBe(false);
    expect(viaDisposition.dangerousExtension).toBe(".jar");
  });

  it("enforces valid 64-char SHA-256 checksum for BUILD_BINARY", () => {
    const missing = validateAssetUrl(
      "https://github.com/org/repo/releases/download/v1/game-linux.tar.gz",
      { kind: "BUILD_BINARY" },
    );
    expect(missing.safe).toBe(false);
    expect(missing.sha256Valid).toBe(false);

    const malformed = validateAssetUrl(
      "https://github.com/org/repo/releases/download/v1/game-linux.tar.gz",
      { kind: "BUILD_BINARY", sha256: "not-a-sha256" },
    );
    expect(malformed.safe).toBe(false);
    expect(malformed.sha256Valid).toBe(false);

    const valid = validateAssetUrl(
      "https://github.com/org/repo/releases/download/v1/game-linux.tar.gz",
      { kind: "BUILD_BINARY", sha256: VALID_SHA256 },
    );
    expect(valid.safe).toBe(true);
    expect(valid.sha256Valid).toBe(true);
  });

  it("validates public notification webhook URLs and enforces HTTPS by default", () => {
    const ok = validateWebhookUrl("https://hooks.my-studio.dev/forkplay/events");
    expect(ok.valid).toBe(true);
    expect(ok.hostname).toBe("hooks.my-studio.dev");

    const insecure = validateWebhookUrl("http://hooks.my-studio.dev/forkplay/events");
    expect(insecure.valid).toBe(false);

    expect(checkSsrfSafety("http://hooks.my-studio.dev/a", { requireHttps: true }).ok).toBe(false);
    expect(checkSsrfSafety("https://hooks.my-studio.dev/a", { requireHttps: true }).ok).toBe(true);
  });

  it("resolves DNS records against SSRF rebinding and constructs an undici SSRF-safe dispatcher", async () => {
    const publicIp = await resolveAndVerifyPublicIp("hooks.my-studio.dev", async () => [
      { address: "93.184.216.34", family: 4 },
    ]);
    expect(publicIp).toBe("93.184.216.34");

    await expect(
      resolveAndVerifyPublicIp("rebind.my-studio.dev", async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "100.100.100.200", family: 4 },
      ]),
    ).rejects.toThrow(/private\/reserved/i);

    await expect(resolveAndVerifyPublicIp("anvil")).rejects.toThrow(/Blocked SSRF hostname/);

    const dispatcher = createSsrfSafeDispatcher({
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect(dispatcher).toBeInstanceOf(Agent);

    // Calling ssrfSafeFetch with the undici@8 Agent must invoke safeLookup cleanly
    // (never failing with Node global fetch's `invalid onRequestStart method`)
    let caughtCauseMessage = "";
    try {
      await ssrfSafeFetch("https://rebind.my-studio.dev/hook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
        dispatcher,
      });
    } catch (err) {
      const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
      caughtCauseMessage =
        cause instanceof Error ? cause.message : err instanceof Error ? err.message : String(err);
    }
    expect(caughtCauseMessage).toContain("SSRF protection blocked resolved private/reserved IP");
    expect(caughtCauseMessage).not.toContain("onRequestStart");
    await dispatcher.close();

    // Verify full 200 OK roundtrip through ssrfSafeFetch with undici MockAgent
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent
      .get("https://hooks.my-studio.dev")
      .intercept({ path: "/forkplay/events", method: "POST" })
      .reply(200, { received: true });

    const res = await ssrfSafeFetch("https://hooks.my-studio.dev/forkplay/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "FORK_REGISTERED" }),
      dispatcher: mockAgent as unknown as Agent,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    await mockAgent.close();
  });
});
