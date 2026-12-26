import type { SourceFileSnapshot } from "@forkplay/shared";
import {
  ApiSessionClient,
  expect,
  fundEphemeralWallet,
  postListingBondOnChain,
  registerProjectOnChain,
  test,
  uniqueSuffix,
} from "../src/helpers.js";

function buildUniqueGameFiles(salt: string): SourceFileSnapshot[] {
  const ns = salt.replace(/[^a-zA-Z0-9_]/g, "_");
  // Derive a per-run deterministic PRNG so each E2E run produces structurally distinct
  // source code that never collides with prior runs persisted in project_fingerprints.
  let state = 0x811c9dc5;
  for (let i = 0; i < salt.length; i += 1) {
    state ^= salt.charCodeAt(i);
    state = Math.imul(state, 0x01000193) >>> 0;
  }
  const nextInt = (mod: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % mod;
  };
  const nextWord = (len = 8): string => {
    const alphabet = "abcdefghijklmnopqrstuvwxyz";
    let out = "";
    for (let i = 0; i < len; i += 1) {
      out += alphabet[nextInt(alphabet.length)]!;
    }
    return out;
  };
  const ops = ["+", "-", "*"];
  const makeUniqueBody = (tag: string): string => {
    const lines: string[] = [`namespace ${ns}_${tag}_${nextWord(6)} {`];
    for (let fn = 0; fn < 14; fn += 1) {
      const fnName = `${nextWord(7)}_${fn}_${nextWord(5)}`;
      const v1 = nextWord(6);
      const v2 = nextWord(6);
      const c1 = 100 + nextInt(9000);
      const c2 = 10 + nextInt(900);
      const op = ops[nextInt(ops.length)]!;
      const guard = 50 + nextInt(500);
      lines.push(
        `  int ${fnName}(int ${v1}, int ${v2}) {`,
        `    int ${v1}_acc = (${v1} ${op} ${c1}) ^ ${c2};`,
        `    if (${v1}_acc > ${guard}) { return ${v1}_acc + ${v2} * ${nextInt(37) + 2}; }`,
        `    return (${v1}_acc - ${v2}) + ${nextInt(99999)};`,
        `  }`,
      );
    }
    lines.push("}");
    return lines.join("\n");
  };

  return [
    { path: `src/${ns}/physics_${nextWord(4)}.cpp`, content: makeUniqueBody("phys") },
    { path: `src/${ns}/combat_${nextWord(4)}.cpp`, content: makeUniqueBody("comb") },
    { path: `src/${ns}/world_${nextWord(4)}.cpp`, content: makeUniqueBody("wrld") },
  ];
}

test.describe("Scenario 5: Winnowing Provenance Clone Detection & Pessimization", () => {
  test("detects unattributed code clone via Winnowing/SimHash, flags SUSPECTED_PARASITE, hides from PUBLIC discovery, and sends PARASITE_ALERT", async () => {
    // 1. Verify seeded coral-reef-rip parasite is flagged & hidden from default PUBLIC discovery
    const anon = new ApiSessionClient();
    const publicCatalogRes = await anon.request<{
      projects?: Array<{ slug: string; discoveryStatus: string }>;
    }>("/api/projects");
    expect(publicCatalogRes.ok).toBe(true);
    const publicProjects = Array.isArray(publicCatalogRes.data)
      ? publicCatalogRes.data
      : (publicCatalogRes.data.projects ?? []);
    expect(
      publicProjects.some((p: { slug: string }) => p.slug === "coral-reef-rip"),
      "Seeded parasite coral-reef-rip must be excluded from default PUBLIC discovery",
    ).toBe(false);

    // 2. Create original game with source fingerprint & publish to PUBLIC
    const origWallet = await fundEphemeralWallet("100");
    const cloneWallet = await fundEphemeralWallet("100");

    const origCreator = new ApiSessionClient();
    const cloneAuthor = new ApiSessionClient();
    await Promise.all([
      origCreator.siweLogin(origWallet.privateKey),
      cloneAuthor.siweLogin(cloneWallet.privateKey),
    ]);

    const origSlug = uniqueSuffix("orig-roguelike");
    const cloneSlug = uniqueSuffix("clone-rip");
    const originalFiles = buildUniqueGameFiles(origSlug);
    const cloneFiles: SourceFileSnapshot[] = originalFiles.map((file, idx) => ({
      path: `lib/copied_module_${idx}.cpp`,
      content: `// Totally original game module ${idx}\n${file.content}`,
    }));

    const origRegTx = await registerProjectOnChain({
      creatorPrivateKey: origWallet.privateKey,
      slug: origSlug,
      upstreamBps: 0,
      minUpstreamBps: 1500,
      apiClient: origCreator,
    });

    const origCreateRes = await origCreator.request<{ project: { id: string; slug: string } }>(
      "/api/projects",
      {
        method: "POST",
        body: JSON.stringify({
          slug: origSlug,
          title: "Coral Drift Original",
          description: "Original C++ dungeon crawler with deterministic physics and combat.",
          engine: "C++/SDL2",
          language: "C++",
          buildFromScratch: true,
          genre: "Roguelike",
          githubOwner: "forkplay-orig",
          githubRepo: origSlug,
          txHash: origRegTx,
          files: originalFiles,
        }),
      },
    );
    expect(origCreateRes.status).toBeLessThan(300);
    const origProjectId = origCreateRes.data.project.id;

    const origBondTx = await postListingBondOnChain({
      creatorPrivateKey: origWallet.privateKey,
      slug: origSlug,
    });
    const origBondConfirm = await origCreator.request(`/api/projects/${origSlug}/bond-confirm`, {
      method: "POST",
      body: JSON.stringify({ txHash: origBondTx }),
    });
    expect(origBondConfirm.status).toBeLessThan(300);

    const origPublish = await origCreator.request<{
      project: { discoveryStatus: string };
    }>(`/api/projects/${origSlug}/publish`, {
      method: "POST",
      body: JSON.stringify({ files: originalFiles }),
    });
    expect(origPublish.status).toBeLessThan(300);
    expect(origPublish.data.project.discoveryStatus).toBe("PUBLIC");

    // 3. Submit unattributed clone (upstream == null) with matching code files
    const cloneRegTx = await registerProjectOnChain({
      creatorPrivateKey: cloneWallet.privateKey,
      slug: cloneSlug,
      upstreamBps: 0,
      minUpstreamBps: 1000,
      apiClient: cloneAuthor,
    });

    const cloneCreateRes = await cloneAuthor.request<{
      project: { id: string; slug: string; discoveryStatus: string };
    }>("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        slug: cloneSlug,
        title: "Totally Original Dungeon",
        description: "Claiming to be built from scratch without any upstream attribution.",
        engine: "C++/SDL2",
        language: "C++",
        buildFromScratch: true,
        genre: "Roguelike",
        githubOwner: "clone-author",
        githubRepo: cloneSlug,
        txHash: cloneRegTx,
        files: cloneFiles,
      }),
    });
    expect(cloneCreateRes.status).toBeLessThan(300);

    // Post listing bond for clone so only provenance blocks it from PUBLIC
    const cloneBondTx = await postListingBondOnChain({
      creatorPrivateKey: cloneWallet.privateKey,
      slug: cloneSlug,
    });
    await cloneAuthor.request(`/api/projects/${cloneSlug}/bond-confirm`, {
      method: "POST",
      body: JSON.stringify({ txHash: cloneBondTx }),
    });

    // Run explicit provenance scan (and/or publish)
    const scanRes = await cloneAuthor.request<{
      verdict?: string;
      report?: {
        verdict: string;
        matchedProjectId: string;
        jaccardScore: number;
      };
      reports?: Array<{
        verdict: string;
        matchedProjectId: string;
        jaccardScore: number;
      }>;
      project?: { discoveryStatus: string };
    }>("/api/provenance/scan", {
      method: "POST",
      body: JSON.stringify({
        candidateProjectSlug: cloneSlug,
        files: cloneFiles,
      }),
    });
    expect(scanRes.status).toBeLessThan(300);

    // Verify clone is flagged SUSPECTED_PARASITE
    const cloneDetailRes = await cloneAuthor.request<{
      project: { id: string; discoveryStatus: string };
      provenanceReports?: Array<{
        verdict: string;
        matchedProjectId: string;
        jaccardScore: number;
      }>;
    }>(`/api/projects/${cloneSlug}`);
    expect(cloneDetailRes.ok).toBe(true);
    expect(cloneDetailRes.data.project.discoveryStatus).toBe("SUSPECTED_PARASITE");

    // Verify hidden from default PUBLIC discovery
    const afterCatalogRes = await anon.request<{
      projects?: Array<{ slug: string }>;
    }>("/api/projects");
    expect(afterCatalogRes.ok).toBe(true);
    const afterProjects = Array.isArray(afterCatalogRes.data)
      ? afterCatalogRes.data
      : (afterCatalogRes.data.projects ?? []);
    expect(afterProjects.some((p: { slug: string }) => p.slug === cloneSlug)).toBe(false);

    // Verify ProvenanceReport exists (in scan response, project detail, or disputes)
    const reportBlob = JSON.stringify({
      scan: scanRes.data,
      detail: cloneDetailRes.data,
    });
    expect(reportBlob).toContain("SUSPECTED_PARASITE");
    expect(reportBlob).toContain(origProjectId);

    // Verify PARASITE_ALERT notification delivered to original creator
    const notifRes = await origCreator.request<{
      notifications?: Array<{ type: string; body: string }>;
    }>("/api/notifications");
    expect(notifRes.ok).toBe(true);
    const notifications = Array.isArray(notifRes.data)
      ? notifRes.data
      : (notifRes.data.notifications ?? []);
    expect(
      notifications.some((n: { type: string }) => n.type === "PARASITE_ALERT"),
      "Expected PARASITE_ALERT notification for original creator",
    ).toBe(true);
  });
});
