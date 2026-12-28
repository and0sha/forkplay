import { describe, expect, it } from "vitest";
import {
  BountyStatusSchema,
  buildBountyPrSigningMessage,
  buildCreatorPayoutSigningMessage,
  CheckoutSessionRequestSchema,
  createApiError,
  CreateProjectRequestSchema,
  CreateReleaseRequestSchema,
  CurationStatusSchema,
  DEFAULT_APP_NAME,
  DEFAULT_CHAIN_ID,
  ForkPlayManifestSchema,
  ForkPlayNativeManifestV1Schema,
  getBrandingConfig,
  getChainConfig,
  GitHubIdentifierSchema,
  JoinRoomRequestSchema,
  MultimodalReindexRequestSchema,
  parseForkPlayManifest,
  ProjectRegistrationSigRequestSchema,
  resolveBountyPayoutSplits,
  SafeHttpUrlSchema,
  serializeCanonicalNativeManifestV1,
  SubmitBountyPrRequestSchema,
  SUPPORTED_CHAINS,
  UnfreezeProjectRequestSchema,
  UpdateMeRequestSchema,
  UsdcAmountStringSchema,
  ZERO_ADDRESS,
  ZERO_BYTES32,
} from "../src/index.js";

const AUTHOR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const COAUTHOR_1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const COAUTHOR_2 = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

describe("ForkPlayManifestSchema", () => {
  it("validates a complete forkplay.json manifest with upstream fork", () => {
    const parsed = parseForkPlayManifest({
      schemaVersion: "1.0",
      slug: "neon-hollow-2099",
      title: "Neon Hollow 2099",
      engine: "C++/SDL2",
      language: "C++",
      license: "ForkPlay-RS-1.0",
      minUpstreamBps: 1000,
      upstream: {
        parentSlug: "iron-hollow-coop",
        parentGithub: "forkplay-demos/iron-hollow-coop",
        forkType: "TOTAL_CONVERSION",
        splitBps: 4000,
      },
      agentContext: {
        entrypoint: "src/main.cpp",
        buildCommand: "cmake --build build",
        testCommand: "ctest --test-dir build",
        architectureNotes: "Entity component dungeon crawler with neon shader pipeline.",
        moddingHooks: ["on_level_generate", "on_weapon_spawn"],
      },
    });

    expect(parsed.buildFromScratch).toBe(false);
    expect(parsed.upstream?.forkType).toBe("TOTAL_CONVERSION");
    expect(parsed.agentContext.moddingHooks).toHaveLength(2);
  });

  it("rejects invalid slug, missing upstream parent, or splitBps above 9000", () => {
    expect(
      ForkPlayManifestSchema.safeParse({
        schemaVersion: "1.0",
        slug: "Invalid_Slug!",
        title: "Bad",
        engine: "Godot 4",
        language: "GDScript",
        license: "MIT",
        agentContext: {
          entrypoint: "main.gd",
          buildCommand: "godot --headless",
          testCommand: "godot --test",
          architectureNotes: "Notes",
        },
      }).success,
    ).toBe(false);

    expect(
      ForkPlayManifestSchema.safeParse({
        schemaVersion: "1.0",
        slug: "valid-slug",
        title: "Valid Title",
        engine: "Godot 4",
        language: "GDScript",
        license: "MIT",
        upstream: {
          forkType: "MOD",
          splitBps: 2000,
        },
        agentContext: {
          entrypoint: "main.gd",
          buildCommand: "godot --headless",
          testCommand: "godot --test",
          architectureNotes: "Notes",
        },
      }).success,
    ).toBe(false);
  });
});

describe("CoAuthor splits and API schemas", () => {
  it("resolves bounty payout splits with author remainder and co-authors", () => {
    const solo = resolveBountyPayoutSplits(AUTHOR, []);
    expect(solo.recipients).toEqual([AUTHOR.toLowerCase()]);
    expect(solo.bps).toEqual([10000]);

    const team = resolveBountyPayoutSplits(AUTHOR, [
      { walletAddress: COAUTHOR_1, bps: 2500, role: "AI Agent Operator" },
      { walletAddress: COAUTHOR_2, bps: 1500, role: "Shader Tests" },
    ]);
    expect(team.recipients).toEqual([
      AUTHOR.toLowerCase(),
      COAUTHOR_1.toLowerCase(),
      COAUTHOR_2.toLowerCase(),
    ]);
    expect(team.bps).toEqual([6000, 2500, 1500]);

    const coalesced = resolveBountyPayoutSplits(AUTHOR, [
      { walletAddress: AUTHOR, bps: 3000 },
      { walletAddress: COAUTHOR_1, bps: 2000 },
    ]);
    expect(coalesced.recipients).toEqual([AUTHOR.toLowerCase(), COAUTHOR_1.toLowerCase()]);
    expect(coalesced.bps).toEqual([8000, 2000]);
  });

  it("rejects duplicate co-authors or total exceeding 10000 bps", () => {
    expect(() =>
      resolveBountyPayoutSplits(AUTHOR, [
        { walletAddress: COAUTHOR_1, bps: 5000 },
        { walletAddress: COAUTHOR_1, bps: 1000 },
      ]),
    ).toThrow();

    expect(() =>
      resolveBountyPayoutSplits(AUTHOR, [
        { walletAddress: COAUTHOR_1, bps: 6000 },
        { walletAddress: COAUTHOR_2, bps: 5000 },
      ]),
    ).toThrow();
  });

  it("validates bounty PR submission schema and canonical signing string", () => {
    const bountyId = "11111111-1111-4111-8111-111111111111";
    const msg = buildBountyPrSigningMessage(bountyId, 17, AUTHOR);
    expect(msg).toBe(`ForkPlayBountyPR:${bountyId}:17:${AUTHOR.toLowerCase()}`);

    const parsed = SubmitBountyPrRequestSchema.parse({
      prNumber: 17,
      prUrl: "https://github.com/forkplay-demos/iron-hollow/pull/17",
      prAuthorWallet: AUTHOR,
      signature: "0x1234abcd",
      aiAgentAssisted: true,
      coAuthorsJson: [{ walletAddress: COAUTHOR_1, bps: 2000 }],
    });
    expect(parsed.aiAgentAssisted).toBe(true);
    expect(parsed.coAuthorsJson).toHaveLength(1);
  });

  it("validates CreateProjectRequestSchema and standardized API error payloads", () => {
    const project = CreateProjectRequestSchema.parse({
      slug: "iron-hollow",
      title: "Iron Hollow",
      description: "A deterministic C++ dungeon crawler with modular combat.",
      engine: "C++/SDL2",
      language: "C++",
      buildFromScratch: true,
      githubOwner: "forkplay-demos",
      githubRepo: "iron-hollow",
    });
    expect(project.defaultBranch).toBe("main");

    const err = createApiError("PENDING_BOND", "Listing bond or vouch required", {
      slug: "iron-hollow",
    });
    expect(err.error.code).toBe("PENDING_BOND");
    expect(err.error.details).toEqual({ slug: "iron-hollow" });
  });

  it("provides configurable branding and chain helpers", () => {
    const defaultBranding = getBrandingConfig({});
    expect(defaultBranding.appName).toBe(DEFAULT_APP_NAME);

    const customBranding = getBrandingConfig({
      NEXT_PUBLIC_APP_NAME: "IndieForge",
      NEXT_PUBLIC_APP_TAGLINE: "Custom Tagline",
    });
    expect(customBranding.appName).toBe("IndieForge");
    expect(customBranding.tagline).toBe("Custom Tagline");

    const defaultChain = getChainConfig({});
    expect(defaultChain.chainId).toBe(DEFAULT_CHAIN_ID);
    expect(defaultChain.isLocal).toBe(true);

    const sepoliaChain = getChainConfig({
      NEXT_PUBLIC_CHAIN_ID: "84532",
      NEXT_PUBLIC_RPC_URL: "https://sepolia.base.org",
    });
    expect(sepoliaChain.chainId).toBe(84532);
    expect(sepoliaChain.name).toBe("Base Sepolia");
    expect(sepoliaChain.isLocal).toBe(false);

    expect(SUPPORTED_CHAINS[8453]?.name).toBe("Base Mainnet");
    expect(SUPPORTED_CHAINS[8453]?.isLocal).toBe(false);
  });

  it("validates hardened URL, USDC, GitHub, release, auth, and v2 enum schemas", () => {
    expect(ZERO_ADDRESS).toHaveLength(42);
    expect(ZERO_BYTES32).toHaveLength(66);

    // SafeHttpUrlSchema rejects dangerous schemes
    expect(SafeHttpUrlSchema.safeParse("https://github.com/org/repo").success).toBe(true);
    expect(SafeHttpUrlSchema.safeParse("http://example.com/a").success).toBe(true);
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
    ]) {
      expect(SafeHttpUrlSchema.safeParse(bad).success).toBe(false);
    }

    // UsdcAmountStringSchema bounds
    expect(UsdcAmountStringSchema.safeParse("10000000").success).toBe(true);
    expect(UsdcAmountStringSchema.safeParse("10000000.000001").success).toBe(false);
    expect(UsdcAmountStringSchema.safeParse("0").success).toBe(false);

    // GitHub identifier regex
    expect(GitHubIdentifierSchema.safeParse("forkplay-demos").success).toBe(true);
    expect(GitHubIdentifierSchema.safeParse("a").success).toBe(true);
    expect(GitHubIdentifierSchema.safeParse("owner/repo").success).toBe(false);
    expect(GitHubIdentifierSchema.safeParse("-leading").success).toBe(false);

    // CreateReleaseRequestSchema conditional fields
    expect(
      CreateReleaseRequestSchema.safeParse({
        versionTag: "v1.0.0",
        title: "Timed Build",
        kind: "BUILD_BINARY",
        url: "https://github.com/org/repo/releases/v1.tar.gz",
        unlockConditionType: "TIME",
      }).success,
    ).toBe(false);

    expect(
      CreateReleaseRequestSchema.safeParse({
        versionTag: "v1.0.0",
        title: "Goal Build",
        kind: "BUILD_BINARY",
        url: "https://github.com/org/repo/releases/v1.tar.gz",
        unlockConditionType: "FUNDING_GOAL",
      }).success,
    ).toBe(false);

    expect(
      CreateReleaseRequestSchema.safeParse({
        versionTag: "v1.0.0",
        title: "Goal Build",
        kind: "BUILD_BINARY",
        url: "https://github.com/org/repo/releases/v1.tar.gz",
        unlockConditionType: "FUNDING_GOAL",
        fundingGoalUsdc: "500",
      }).success,
    ).toBe(true);

    // UpdateMeRequestSchema no longer accepts githubLogin (strictly stripped or absent)
    const updateMeParsed = UpdateMeRequestSchema.parse({
      displayName: "Creator",
      githubLogin: "hijack-attempt",
    }) as Record<string, unknown>;
    expect(updateMeParsed.githubLogin).toBeUndefined();

    // New request schemas and v2 enums
    expect(UnfreezeProjectRequestSchema.parse({}).targetStatus).toBe("PUBLIC");
    expect(CheckoutSessionRequestSchema.safeParse({ kind: "SUBSCRIPTION" }).success).toBe(false);
    expect(
      CheckoutSessionRequestSchema.safeParse({
        kind: "DONATION",
        amountUsdc: "25",
      }).success,
    ).toBe(true);
    expect(
      ProjectRegistrationSigRequestSchema.parse({
        slug: "iron-hollow",
        upstreamBps: 1500,
        minUpstreamBps: 1500,
      }).slug,
    ).toBe("iron-hollow");

    expect(BountyStatusSchema.parse("PENDING_SETTLEMENT")).toBe("PENDING_SETTLEMENT");
    expect(CurationStatusSchema.parse("UNBONDING")).toBe("UNBONDING");
  });

  it("validates Round 2 hardened schemas and signing helpers", () => {
    // R2-MED-19: buildCreatorPayoutSigningMessage canonical lowercase format
    expect(buildCreatorPayoutSigningMessage("user-123", AUTHOR)).toBe(
      `ForkPlayCreatorPayout:user-123:${AUTHOR.toLowerCase()}`,
    );

    // R2-MED-12: FIAT_ADAPTER checkout requires >= 0.50 USDC, non-fiat allows smaller
    expect(
      CheckoutSessionRequestSchema.safeParse({
        kind: "DONATION",
        provider: "FIAT_ADAPTER",
        amountUsdc: "0.49",
      }).success,
    ).toBe(false);
    expect(
      CheckoutSessionRequestSchema.safeParse({
        kind: "DONATION",
        amountUsdc: "0.10",
      }).success,
    ).toBe(false);
    expect(
      CheckoutSessionRequestSchema.safeParse({
        kind: "DONATION",
        provider: "FIAT_ADAPTER",
        amountUsdc: "0.50",
      }).success,
    ).toBe(true);
    expect(
      CheckoutSessionRequestSchema.safeParse({
        kind: "DONATION",
        provider: "TELEGRAM_TRIBUTE",
        amountUsdc: "0.10",
      }).success,
    ).toBe(true);

    // R2-MED-02: MultimodalReindexRequestSchema enforces SafeHttpOrLocalUploadUrlSchema
    expect(
      MultimodalReindexRequestSchema.safeParse({
        imageUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);
    expect(
      MultimodalReindexRequestSchema.safeParse({
        imageUrl: "/api/uploads/files/../../etc/passwd",
      }).success,
    ).toBe(false);
    expect(
      MultimodalReindexRequestSchema.safeParse({
        imageUrl: "/api/uploads/files/cover.png",
      }).success,
    ).toBe(true);

    // R2-MED-22: JoinRoomRequestSchema accepts optional expectedProjectSlug
    expect(
      JoinRoomRequestSchema.safeParse({
        expectedProjectSlug: "iron-hollow",
      }).success,
    ).toBe(true);
    expect(
      JoinRoomRequestSchema.safeParse({
        expectedProjectSlug: "Invalid_Slug!",
      }).success,
    ).toBe(false);

    // R2-HIGH-05: Canonical ForkPlayNativeManifestV1 serialization
    const canonical = serializeCanonicalNativeManifestV1({
      v: 1,
      projectSlug: "eyes-of-a-squirrel",
      assetId: "11111111-1111-4111-8111-111111111111",
      versionTag: "v1.0.0",
      kind: "BUILD_BINARY",
      runtime: "PYTHON",
      archiveType: "zip",
      entrypoint: "squirrel_world/main.py",
      args: ["--play-seconds", "30"],
      sha256: "A".repeat(64),
      downloadUrl: "/api/uploads/files/build.zip",
      trustTier: "TRUSTED_OFFICIAL",
    });
    expect(canonical).toBe(
      `{"v":1,"projectSlug":"eyes-of-a-squirrel","assetId":"11111111-1111-4111-8111-111111111111","versionTag":"v1.0.0","kind":"BUILD_BINARY","runtime":"PYTHON","archiveType":"zip","entrypoint":"squirrel_world/main.py","args":["--play-seconds","30"],"sha256":"${"a".repeat(64)}","downloadUrl":"/api/uploads/files/build.zip","trustTier":"TRUSTED_OFFICIAL"}`,
    );
    expect(ForkPlayNativeManifestV1Schema.safeParse(JSON.parse(canonical)).success).toBe(true);
  });
});
