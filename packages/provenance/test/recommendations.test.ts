import { describe, expect, it } from "vitest";
import {
  INTERACTION_WEIGHTS,
  computeEffectiveInteractionWeight,
  decayInteractionWeight,
  rankRecommendations,
  scoreCollaborativeChannel,
  scoreGraphProximityChannel,
  summarizeTasteProfile,
  type CollaborativeInteractionRow,
  type ForkGraphEdge,
  type RecommendationProjectCandidate,
} from "../src/recommendations.js";
import { computeLocalEmbedding } from "../src/semantic.js";

function makeCandidate(params: {
  id: string;
  slug: string;
  title: string;
  creatorId: string;
  creatorName: string;
  engine: string;
  language: string;
  genre: string;
  description: string;
  discoveryStatus?: string;
  discoveryScore?: number;
  ageDays?: number;
  totalInteractions?: number;
  curatorLists?: string[];
}): RecommendationProjectCandidate {
  const emb = computeLocalEmbedding({
    title: params.title,
    description: params.description,
    engine: params.engine,
    language: params.language,
    genre: params.genre,
  });
  const now = new Date("2026-12-25T12:00:00.000Z");
  const createdAt = new Date(now.getTime() - (params.ageDays ?? 10) * 86_400_000);

  return {
    id: params.id,
    slug: params.slug,
    title: params.title,
    creatorId: params.creatorId,
    creatorName: params.creatorName,
    engine: params.engine,
    language: params.language,
    genre: params.genre,
    discoveryStatus: params.discoveryStatus ?? "PUBLIC",
    discoveryScore: params.discoveryScore ?? 50,
    createdAt,
    totalInteractions: params.totalInteractions ?? 20,
    curatorLists: params.curatorLists,
    vector: emb.vector,
    facets: emb.facets,
  };
}

const NOW = new Date("2026-12-25T12:00:00.000Z");

const FIXTURE_PROJECTS: RecommendationProjectCandidate[] = [
  makeCandidate({
    id: "p-iron",
    slug: "iron-hollow",
    title: "Iron Hollow",
    creatorId: "u-alice",
    creatorName: "Alice",
    engine: "C++/SDL2",
    language: "C++",
    genre: "Action Metroidvania",
    description: "Hardcore subterranean dungeon metroidvania platformer with stamina melee combat.",
    discoveryScore: 110,
    ageDays: 40,
    totalInteractions: 120,
  }),
  makeCandidate({
    id: "p-coop",
    slug: "iron-hollow-coop",
    title: "Iron Hollow Co-op",
    creatorId: "u-bob",
    creatorName: "Bob",
    engine: "C++/SDL2",
    language: "C++",
    genre: "Co-op Action",
    description: "Rollback multiplayer co-op mod for Iron Hollow with synchronized bosses.",
    discoveryScore: 85,
    ageDays: 25,
    totalInteractions: 65,
  }),
  makeCandidate({
    id: "p-neon",
    slug: "neon-hollow-2099",
    title: "Neon Hollow 2099",
    creatorId: "u-carol",
    creatorName: "Carol",
    engine: "C++/SDL2",
    language: "C++",
    genre: "Cyberpunk Action",
    description: "Cyberpunk total conversion with CRT bloom shaders and synth bosses.",
    discoveryScore: 80,
    ageDays: 14,
    totalInteractions: 50,
    curatorLists: ["hidden-indie-gems"],
  }),
  makeCandidate({
    id: "p-void",
    slug: "void-engine-rs",
    title: "Void Engine RS",
    creatorId: "u-alice",
    creatorName: "Alice",
    engine: "Rust/wgpu",
    language: "Rust",
    genre: "Engine / Sandbox",
    description: "Rust wgpu voxel and raymarched indie game engine with compute shaders.",
    discoveryScore: 95,
    ageDays: 18,
    totalInteractions: 75,
  }),
  makeCandidate({
    id: "p-voxel-clone",
    slug: "voxel-ray-fork",
    title: "Voxel Ray Sandbox",
    creatorId: "u-alice",
    creatorName: "Alice",
    engine: "Rust/wgpu",
    language: "Rust",
    genre: "Engine / Sandbox",
    description: "Rust wgpu voxel and raymarched compute shader sandbox fork.",
    discoveryScore: 70,
    ageDays: 6,
    totalInteractions: 10,
  }),
  makeCandidate({
    id: "p-moss",
    slug: "moss-garden",
    title: "Moss Garden",
    creatorId: "u-dave",
    creatorName: "Dave",
    engine: "Godot 4",
    language: "GDScript",
    genre: "Cozy Puzzle",
    description: "Cozy minimalist nocturnal nature puzzle game about growing moss.",
    discoveryScore: 60,
    ageDays: 4,
    totalInteractions: 8,
    curatorLists: ["hidden-indie-gems"],
  }),
  makeCandidate({
    id: "p-parasite",
    slug: "shadow-hollow-rip",
    title: "Shadow Hollow Rip",
    creatorId: "u-eve",
    creatorName: "Eve",
    engine: "C++/SDL2",
    language: "C++",
    genre: "Action Metroidvania",
    description: "Unauthorized rebranded clone of Iron Hollow.",
    discoveryStatus: "SUSPECTED_PARASITE",
    discoveryScore: 200,
    ageDays: 2,
  }),
  makeCandidate({
    id: "p-frozen",
    slug: "frozen-malware",
    title: "Frozen Malware Build",
    creatorId: "u-eve",
    creatorName: "Eve",
    engine: "Unity",
    language: "C#",
    genre: "Action",
    description: "Frozen project.",
    discoveryStatus: "FROZEN",
    discoveryScore: 200,
    ageDays: 2,
  }),
];

const FORK_EDGES: ForkGraphEdge[] = [
  { parentProjectId: "p-iron", childProjectId: "p-coop", forkType: "MOD" },
  { parentProjectId: "p-coop", childProjectId: "p-neon", forkType: "TOTAL_CONVERSION" },
  { parentProjectId: "p-void", childProjectId: "p-voxel-clone", forkType: "FORK" },
];

describe("SOTA Hybrid Game Recommendation Engine", () => {
  it("computes interaction weights and 14-day exponential half-life decay", () => {
    expect(INTERACTION_WEIGHTS.SUBSCRIBE).toBe(6.0);
    expect(INTERACTION_WEIGHTS.DISMISS).toBe(-3.5);

    const shortPlay = computeEffectiveInteractionWeight("PLAY_HEARTBEAT", 60);
    const longPlay = computeEffectiveInteractionWeight("PLAY_HEARTBEAT", 3600);
    expect(shortPlay).toBeCloseTo(1.8, 3);
    expect(longPlay).toBe(4.0);

    expect(decayInteractionWeight(10, 0)).toBeCloseTo(10, 6);
    expect(decayInteractionWeight(10, 14)).toBeCloseTo(5, 6);
    expect(decayInteractionWeight(10, 28)).toBeCloseTo(2.5, 6);
  });

  it("scores fork lineage, creator affinity, and co-curation in Channel 2", () => {
    const byId = new Map(FIXTURE_PROJECTS.map((p) => [p.id, p]));
    const graphScores = scoreGraphProximityChannel({
      candidates: FIXTURE_PROJECTS.filter((p) => p.discoveryStatus === "PUBLIC"),
      projectsById: byId,
      forkEdges: FORK_EDGES,
      positiveProjectWeights: new Map([["p-iron", 3.0]]),
    });

    // Direct child gets +1.0 * 3.0 = 3.0
    const coop = graphScores.get("p-coop")!;
    expect(coop.score).toBeCloseTo(3.0, 2);
    expect(coop.relationType).toBe("FORK_LINEAGE");

    // 2-hop descendant gets +0.65 * 3.0 = 1.95
    const neon = graphScores.get("p-neon")!;
    expect(neon.score).toBeCloseTo(1.95, 2);

    // Same creator (Alice) gets +0.70 * 3.0 = 2.10
    const voidProj = graphScores.get("p-void")!;
    expect(voidProj.score).toBeCloseTo(2.1, 2);
    expect(voidProj.relationType).toBe("CREATOR_AFFINITY");
  });

  it("applies Bayesian shrinkage to collaborative filtering so 1-user overlap does not dominate", () => {
    const byId = new Map(FIXTURE_PROJECTS.map((p) => [p.id, p]));
    const cfRows: CollaborativeInteractionRow[] = [
      // Strong 6-user overlap between p-iron and p-coop
      ...Array.from({ length: 6 }, (_, i) => [
        { actorKey: `u-${i}`, projectId: "p-iron", weight: 3 },
        { actorKey: `u-${i}`, projectId: "p-coop", weight: 3 },
      ]).flat(),
      // Single noisy 1-user overlap between p-iron and p-moss
      { actorKey: "u-noise", projectId: "p-iron", weight: 5 },
      { actorKey: "u-noise", projectId: "p-moss", weight: 5 },
    ];

    const cfScores = scoreCollaborativeChannel({
      candidates: FIXTURE_PROJECTS.filter((p) => p.discoveryStatus === "PUBLIC"),
      projectsById: byId,
      collaborativeRows: cfRows,
      positiveProjectWeights: new Map([["p-iron", 3.0]]),
      negativeProjectWeights: new Map(),
    });

    const coopScore = cfScores.get("p-coop")!.score;
    const mossScore = cfScores.get("p-moss")!.score;
    expect(coopScore).toBeGreaterThan(mossScore * 2);
  });

  it("excludes SUSPECTED_PARASITE, FROZEN, and DISMISSed projects and provides explainable reasons", () => {
    const res = rankRecommendations({
      candidates: FIXTURE_PROJECTS,
      userInteractions: [
        {
          projectId: "p-iron",
          eventType: "LIKE",
          createdAt: NOW,
        },
        {
          projectId: "p-coop",
          eventType: "DISMISS",
          createdAt: NOW,
        },
      ],
      forkEdges: FORK_EDGES,
      collaborativeRows: [],
      limit: 10,
      now: NOW,
    });

    const slugs = res.items.map((item) => item.project.slug);
    expect(slugs).not.toContain("shadow-hollow-rip");
    expect(slugs).not.toContain("frozen-malware");
    expect(slugs).not.toContain("iron-hollow-coop");
    expect(res.profileSummary.mode).toBe("personalized");

    for (const item of res.items) {
      expect(item.reasons.length).toBeGreaterThanOrEqual(1);
      expect(item.reasons.length).toBeLessThanOrEqual(3);
      expect(item.reasons[0]!.label.length).toBeGreaterThan(5);
    }
  });

  it("adapts recommendations dynamically when user shifts taste toward Rust/voxel engines", () => {
    const rustFocused = rankRecommendations({
      candidates: FIXTURE_PROJECTS,
      userInteractions: [
        { projectId: "p-void", eventType: "SUBSCRIBE", createdAt: NOW },
        { projectId: "p-void", eventType: "PLAY_HEARTBEAT", durationSeconds: 2400, createdAt: NOW },
      ],
      forkEdges: FORK_EDGES,
      collaborativeRows: [],
      limit: 5,
      context: "similar",
      seedProjectId: "p-void",
      now: NOW,
    });

    expect(rustFocused.items[0]!.project.slug).toBe("voxel-ray-fork");
    expect(rustFocused.items[0]!.reasons.some((r) => r.code === "FORK_LINEAGE")).toBe(true);
  });

  it("handles cold-start mode and mood query cleanly", () => {
    const moodEmb = computeLocalEmbedding("cozy minimalist nature puzzle");
    const coldRes = rankRecommendations({
      candidates: FIXTURE_PROJECTS,
      userInteractions: [],
      forkEdges: FORK_EDGES,
      collaborativeRows: [],
      limit: 4,
      moodVector: moodEmb.vector,
      moodFacets: moodEmb.facets,
      now: NOW,
    });

    expect(coldRes.profileSummary.mode).toBe("cold_start");
    expect(coldRes.items[0]!.project.slug).toBe("moss-garden");
  });

  it("applies creator-cap and MMR diversity so one creator does not monopolize all top slots", () => {
    const highDiversity = rankRecommendations({
      candidates: FIXTURE_PROJECTS,
      userInteractions: [{ projectId: "p-void", eventType: "LIKE", createdAt: NOW }],
      forkEdges: FORK_EDGES,
      collaborativeRows: [],
      limit: 4,
      diversity: 1.0,
      now: NOW,
    });

    const top2Creators = highDiversity.items.slice(0, 2).map((i) => i.project.creatorId);
    // With high diversity and creator penalty, second slot should not just stack another Alice game if other strong games exist
    expect(
      new Set(highDiversity.items.map((i) => i.project.creatorId)).size,
    ).toBeGreaterThanOrEqual(2);
    expect(top2Creators.length).toBe(2);
  });

  it("summarizes user taste profile cleanly", () => {
    const byId = new Map(FIXTURE_PROJECTS.map((p) => [p.id, p]));
    const summary = summarizeTasteProfile({
      interactions: [
        { projectId: "p-void", eventType: "SUBSCRIBE", createdAt: NOW },
        { projectId: "p-moss", eventType: "DISMISS", createdAt: NOW },
      ],
      projectsById: byId,
      now: NOW,
    });

    expect(summary.interactionCount).toBe(1);
    expect(summary.topEngines[0]!.name).toBe("Rust/wgpu");
    expect(summary.positiveAnchors[0]!.projectSlug).toBe("void-engine-rs");
    expect(summary.dismissedSlugs).toEqual(["moss-garden"]);
  });
});
