import type { ForkPlayManifestInput } from "@forkplay/shared";
import {
  ApiSessionClient,
  expect,
  fundEphemeralWallet,
  postListingBondOnChain,
  registerProjectOnChain,
  test,
  uniqueSuffix,
} from "../src/helpers.js";

test.describe("Scenario 4: Fork Registration, Monotonic minUpstreamBps & Creator Notification", () => {
  test("enforces monotonic minUpstreamBps, non-bypassable forkplay.json, persists ForkEdge + SplitConfig, and notifies parent creator", async () => {
    const parentWallet = await fundEphemeralWallet("100");
    const forkWallet = await fundEphemeralWallet("100");

    const parentCreator = new ApiSessionClient();
    const forkCreator = new ApiSessionClient();

    await Promise.all([
      parentCreator.siweLogin(parentWallet.privateKey),
      forkCreator.siweLogin(forkWallet.privateKey),
    ]);

    const parentSlug = uniqueSuffix("parent-game");
    const forkSlug = uniqueSuffix("child-mod");

    // 1. Register & create parent project with defaultMinUpstreamBps = 2000 (20%)
    const parentTx = await registerProjectOnChain({
      creatorPrivateKey: parentWallet.privateKey,
      slug: parentSlug,
      upstreamBps: 0,
      minUpstreamBps: 2000,
      apiClient: parentCreator,
    });

    const parentCreateRes = await parentCreator.request("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug: parentSlug,
        title: "Obsidian Core",
        description: "Base C++ tactical RPG engine with modding support.",
        engine: "C++/SDL2",
        language: "C++",
        buildFromScratch: true,
        genre: "RPG",
        githubOwner: "forkplay-e2e",
        githubRepo: parentSlug,
        defaultBranch: "main",
        defaultMinUpstreamBps: 2000,
        txHash: parentTx,
      }),
    });
    expect(parentCreateRes.status).toBeLessThan(300);

    // Bond and publish parent project so non-creator forkCreator can query sigs & fork (R3-SEC-LOW-02 / R3-SEC-LOW-08)
    const parentBondTx = await postListingBondOnChain({
      creatorPrivateKey: parentWallet.privateKey,
      slug: parentSlug,
      amountUsdc: "10",
    });
    const parentBondConfirm = await parentCreator.request(
      `/api/projects/${parentSlug}/bond-confirm`,
      {
        method: "POST",
        body: JSON.stringify({ txHash: parentBondTx }),
      },
    );
    expect(parentBondConfirm.ok).toBe(true);
    const parentPubRes = await parentCreator.request(`/api/projects/${parentSlug}/publish`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(parentPubRes.ok).toBe(true);

    // 2. Attempt to register fork with upstreamBps = 500 (< 2000 minUpstreamBps) -> rejected
    const invalidForkManifest: ForkPlayManifestInput = {
      schemaVersion: "1.0",
      slug: forkSlug,
      title: "Obsidian Tactical Mod",
      engine: "C++/SDL2",
      language: "C++",
      buildFromScratch: false,
      license: "ForkPlay-RS-1.0",
      minUpstreamBps: 2000,
      upstream: {
        parentSlug,
        parentGithub: `forkplay-e2e/${parentSlug}`,
        forkType: "MOD",
        splitBps: 500,
      },
      agentContext: {
        entrypoint: "src/mod_main.cpp",
        buildCommand: "cmake --build build",
        testCommand: "ctest --output-on-failure",
        architectureNotes: "Adds procedural dungeon mutators.",
        moddingHooks: ["onFloorGenerate", "onTurnStart"],
      },
    };

    const lowSplitRes = await forkCreator.request(`/api/projects/${parentSlug}/forks`, {
      method: "POST",
      body: JSON.stringify({
        slug: forkSlug,
        title: "Obsidian Tactical Mod",
        description: "Procedural dungeon mutator mod for Obsidian Core.",
        engine: "C++/SDL2",
        language: "C++",
        genre: "RPG",
        githubOwner: "forkplay-modder",
        githubRepo: forkSlug,
        forkType: "MOD",
        upstreamBps: 500,
        defaultMinUpstreamBps: 2000,
        forkplayJson: invalidForkManifest,
      }),
    });
    expect(lowSplitRes.ok).toBe(false);
    expect([400, 422]).toContain(lowSplitRes.status);

    // 2b. Attempt 2-hop zeroing attack (defaultMinUpstreamBps = 1000 < parent 2000) -> rejected
    const zeroingRes = await forkCreator.request(`/api/projects/${parentSlug}/forks`, {
      method: "POST",
      body: JSON.stringify({
        slug: forkSlug,
        title: "Obsidian Tactical Mod",
        description: "Attempting to lower minUpstreamBps floor below parent 2000.",
        engine: "C++/SDL2",
        language: "C++",
        genre: "RPG",
        githubOwner: "forkplay-modder",
        githubRepo: forkSlug,
        forkType: "MOD",
        upstreamBps: 2500,
        defaultMinUpstreamBps: 1000,
      }),
    });
    expect(zeroingRes.ok).toBe(false);
    expect(zeroingRes.status).toBe(400);

    // 2c. Attempt bypassed forkplayJson.upstream mismatch -> rejected
    const mismatchManifestRes = await forkCreator.request(`/api/projects/${parentSlug}/forks`, {
      method: "POST",
      body: JSON.stringify({
        slug: forkSlug,
        title: "Obsidian Tactical Mod",
        description: "Attempting to declare mismatched forkplayJson.upstream.splitBps.",
        engine: "C++/SDL2",
        language: "C++",
        genre: "RPG",
        githubOwner: "forkplay-modder",
        githubRepo: forkSlug,
        forkType: "MOD",
        upstreamBps: 2500,
        defaultMinUpstreamBps: 2000,
        forkplayJson: {
          ...invalidForkManifest,
          upstream: {
            parentSlug,
            parentGithub: `forkplay-e2e/${parentSlug}`,
            forkType: "MOD",
            splitBps: 100,
          },
        },
      }),
    });
    expect(mismatchManifestRes.ok).toBe(false);
    expect(mismatchManifestRes.status).toBe(400);

    // 3. Register valid fork with upstreamBps = 2500 and monotonic minUpstreamBps = 2000
    const forkTx = await registerProjectOnChain({
      creatorPrivateKey: forkWallet.privateKey,
      slug: forkSlug,
      parentSlug,
      upstreamBps: 2500,
      minUpstreamBps: 2000,
      apiClient: forkCreator,
    });

    const validForkManifest: ForkPlayManifestInput = {
      ...invalidForkManifest,
      minUpstreamBps: 2000,
      upstream: {
        parentSlug,
        parentGithub: `forkplay-e2e/${parentSlug}`,
        forkType: "MOD",
        splitBps: 2500,
      },
    };

    const registerForkRes = await forkCreator.request<{
      project: { id: string; slug: string; discoveryStatus: string; defaultMinUpstreamBps: number };
      forkEdge: {
        parentProjectId: string;
        childProjectId: string;
        forkType: string;
        upstreamBps: number;
      };
      flattenedSplits: Array<{ recipient: string; role: string; bps: number }>;
    }>(`/api/projects/${parentSlug}/forks`, {
      method: "POST",
      body: JSON.stringify({
        slug: forkSlug,
        title: "Obsidian Tactical Mod",
        description: "Procedural dungeon mutator mod for Obsidian Core.",
        engine: "C++/SDL2",
        language: "C++",
        genre: "RPG",
        githubOwner: "forkplay-modder",
        githubRepo: forkSlug,
        forkType: "MOD",
        upstreamBps: 2500,
        defaultMinUpstreamBps: 2000,
        forkplayJson: validForkManifest,
        txHash: forkTx,
      }),
    });
    expect(registerForkRes.status).toBeLessThan(300);
    expect(registerForkRes.data.project.slug).toBe(forkSlug);
    expect(registerForkRes.data.project.discoveryStatus).toBe("PENDING_BOND");
    expect(registerForkRes.data.project.defaultMinUpstreamBps).toBe(2000);
    expect(registerForkRes.data.forkEdge.forkType).toBe("MOD");
    expect(registerForkRes.data.forkEdge.upstreamBps).toBe(2500);

    // 4. Verify SplitConfig recipients (7500 creator / 2500 upstream) & fork-graph endpoint
    const forkDetailRes = await forkCreator.request<{
      splitRecipients: Array<{ recipient: string; role: string; bps: number }>;
    }>(`/api/projects/${forkSlug}`);
    expect(forkDetailRes.ok).toBe(true);
    const { splitRecipients } = forkDetailRes.data;
    const creatorShare = splitRecipients.find((s) => s.role === "CREATOR");
    const upstreamShare = splitRecipients.find((s) => s.role === "UPSTREAM");
    expect(creatorShare?.bps).toBe(7500);
    expect(upstreamShare?.bps).toBe(2500);
    expect(upstreamShare?.recipient.toLowerCase()).toBe(parentWallet.address.toLowerCase());

    const graphRes = await forkCreator.request<{
      nodes: Array<{ id: string; slug?: string; data?: { slug?: string } }>;
      edges: Array<{ source: string; target: string }>;
    }>(`/api/projects/${forkSlug}/fork-graph`);
    expect(graphRes.ok).toBe(true);
    expect(graphRes.data.nodes.length).toBeGreaterThanOrEqual(2);
    expect(graphRes.data.edges.length).toBeGreaterThanOrEqual(1);

    // Verify Agent Context Pack & License generator endpoints
    const agentRes = await forkCreator.request<Record<string, unknown>>(
      `/api/projects/${forkSlug}/agent-context`,
    );
    expect(agentRes.ok).toBe(true);
    expect(JSON.stringify(agentRes.data)).toContain(forkSlug);

    const licenseRes = await forkCreator.request<string>(`/api/projects/${forkSlug}/license`);
    expect(licenseRes.ok).toBe(true);

    // 5. Verify FORK_REGISTERED notification delivered to parent creator
    const notifRes = await parentCreator.request<{
      notifications?: Array<{ type: string; title: string; body: string }>;
    }>("/api/notifications");
    expect(notifRes.ok).toBe(true);
    const notifications = Array.isArray(notifRes.data)
      ? notifRes.data
      : (notifRes.data.notifications ?? []);
    expect(
      notifications.some((n: { type: string }) => n.type === "FORK_REGISTERED"),
      "Expected FORK_REGISTERED notification for parent creator",
    ).toBe(true);
  });
});
