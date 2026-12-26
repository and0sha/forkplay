import { describe, expect, it } from "vitest";
import {
  CONCEPT_AXES,
  CONCEPT_AXES_DIM,
  EMBEDDING_DIM,
  LOCAL_EMBEDDING_MODEL,
  computeConceptOverlap,
  computeLocalEmbedding,
  cosineSimilarity,
  expandAbstractQuery,
  normalizeAndUnaccentText,
  rerankSearchResultsMMR,
} from "../src/semantic.js";

const SAMPLE_GAMES = [
  {
    id: "iron-hollow",
    title: "Iron Hollow",
    genre: "Action Metroidvania",
    engine: "C++/SDL2",
    language: "C++",
    description:
      "Hardcore subterranean dungeon metroidvania platformer with dark gothic caverns, stamina-based melee combat, and boss encounters.",
  },
  {
    id: "iron-hollow-coop",
    title: "Iron Hollow Co-op",
    genre: "Co-op Action",
    engine: "C++/SDL2",
    language: "C++",
    description:
      "Rollback multiplayer co-op mod for Iron Hollow with synchronized boss encounters and shared stamina pools.",
  },
  {
    id: "neon-hollow-2099",
    title: "Neon Hollow 2099",
    genre: "Cyberpunk Action",
    engine: "C++/SDL2",
    language: "C++",
    description:
      "Cyberpunk total conversion built on Iron Hollow Co-op featuring CRT bloom shaders, synthwave bosses, and rollback co-op.",
  },
  {
    id: "void-engine-rs",
    title: "Void Engine RS",
    genre: "Engine / Sandbox",
    engine: "Rust/wgpu",
    language: "Rust",
    description:
      "Rust wgpu voxel and raymarched indie game engine following a Time-Delayed Open Source release schedule with compute shaders.",
  },
  {
    id: "moss-garden-puzzle",
    title: "Moss Garden",
    genre: "Cozy Puzzle",
    engine: "Godot 4",
    language: "GDScript",
    description:
      "Cozy minimalist nocturnal nature puzzle game about growing moss in quiet botanical gardens.",
  },
];

describe("Bilingual Semantic Embedding & HyDE Search Engine", () => {
  it("defines exactly 96 unique concept axes covering 0..95", () => {
    expect(CONCEPT_AXES_DIM).toBe(96);
    expect(CONCEPT_AXES).toHaveLength(96);

    const ids = new Set(CONCEPT_AXES.map((a) => a.id));
    expect(ids.size).toBe(96);

    CONCEPT_AXES.forEach((axis, idx) => {
      expect(axis.index).toBe(idx);
      expect(axis.enTerms.length).toBeGreaterThan(0);
      expect(axis.ruTerms.length).toBeGreaterThan(0);
    });
  });

  it("normalizes text, maps Cyrillic ё->е while preserving й, and strips Latin diacritics", () => {
    expect(normalizeAndUnaccentText("Тёмный ночной рогалик в подземелье!")).toBe(
      "темный ночной рогалик в подземелье",
    );
    expect(normalizeAndUnaccentText("Café Naïve Über-Shader (v2.0)")).toBe(
      "cafe naive uber-shader v2 0",
    );
  });

  it("produces deterministic 256-dim L2-normalized embeddings", () => {
    const res1 = computeLocalEmbedding(SAMPLE_GAMES[0]!);
    const res2 = computeLocalEmbedding(SAMPLE_GAMES[0]!);

    expect(res1.model).toBe(LOCAL_EMBEDDING_MODEL);
    expect(res1.dim).toBe(EMBEDDING_DIM);
    expect(res1.vector).toHaveLength(256);
    expect(res1.vector).toEqual(res2.vector);

    const norm = Math.sqrt(res1.vector.reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 4);
    expect(res1.topConcepts).toContain("dark_gothic_subterranean");
    expect(res1.topConcepts).toContain("metroidvania_platformer");
  });

  it("matches English and Russian abstract descriptions to the right games", () => {
    const gameEmbeddings = SAMPLE_GAMES.map((g) => ({
      id: g.id,
      emb: computeLocalEmbedding(g),
    }));

    const rankFor = (query: string) => {
      const qEmb = computeLocalEmbedding(query);
      return [...gameEmbeddings]
        .map((g) => ({
          id: g.id,
          sim: cosineSimilarity(qEmb.vector, g.emb.vector),
        }))
        .sort((a, b) => b.sim - a.sim);
    };

    const enDungeon = rankFor("a nocturnal subterranean dungeon platformer");
    expect(enDungeon[0]!.id).toBe("iron-hollow");

    const ruDungeon = rankFor("мрачный платформер в подземелье");
    expect(ruDungeon[0]!.id).toBe("iron-hollow");

    const enCyberCoop = rankFor("cyberpunk co-op action with crt bloom shaders");
    expect(enCyberCoop[0]!.id).toBe("neon-hollow-2099");

    const ruCyberCoop = rankFor("мрачный киберпанк с коопом и шейдерами");
    expect(ruCyberCoop[0]!.id).toBe("neon-hollow-2099");

    const enVoxel = rankFor("voxel raymarched engine with time delayed open source");
    expect(enVoxel[0]!.id).toBe("void-engine-rs");

    const ruVoxel = rankFor("воксельный движок с отложенным открытым исходным кодом");
    expect(ruVoxel[0]!.id).toBe("void-engine-rs");

    const ruCozy = rankFor("уютная спокойная головоломка про природу и сад");
    expect(ruCozy[0]!.id).toBe("moss-garden-puzzle");
  });

  it("expands abstract queries with bilingual synonyms and extracts anchor hints", () => {
    const enExp = expandAbstractQuery("something like iron hollow");
    expect(enExp.anchorHint).toBe("iron hollow");

    const ruExp = expandAbstractQuery("мрачный киберпанк платформер похожий на neon hollow");
    expect(ruExp.anchorHint).toBe("neon hollow");
    expect(ruExp.matchedConcepts.map((c) => c.id)).toContain("cyberpunk_neon_synth");
    expect(ruExp.matchedConcepts.map((c) => c.id)).toContain("metroidvania_platformer");
    expect(ruExp.expandedEnTerms).toContain("cyberpunk");
    expect(ruExp.expandedRuTerms).toContain("киберпанк");
    expect(ruExp.tsQueryTerms.length).toBeGreaterThan(4);
  });

  it("computes cosine similarity and concept overlap safely", () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([3, 4], [3, 4])).toBeCloseTo(1, 5);

    const overlap = computeConceptOverlap(
      { cyberpunk_neon_synth: 1.5, action_combat: 1.0 },
      { cyberpunk_neon_synth: 1.2, voxel_raymarch_shader: 1.0 },
    );
    expect(overlap.overlapScore).toBeGreaterThan(0.3);
    expect(overlap.matchedConcepts).toEqual(["cyberpunk_neon_synth"]);
  });

  it("applies Stage-2 calibration and MMR reranking to prevent near-duplicate clone flooding", () => {
    const baseEmb = computeLocalEmbedding(SAMPLE_GAMES[0]!);
    const cloneEmb = computeLocalEmbedding({
      ...SAMPLE_GAMES[0]!,
      title: "Shadow Hollow Clone",
    });
    const diverseEmb = computeLocalEmbedding(SAMPLE_GAMES[3]!);

    const reranked = rerankSearchResultsMMR({
      candidates: [
        {
          id: "orig",
          vector: baseEmb.vector,
          facets: baseEmb.facets,
          denseScore: 0.92,
          lexicalScore: 0.85,
          conceptScore: 0.8,
          qualityPrior: 0.9,
          payload: { name: "Original" },
        },
        {
          id: "clone",
          vector: cloneEmb.vector,
          facets: cloneEmb.facets,
          denseScore: 0.9,
          lexicalScore: 0.8,
          conceptScore: 0.78,
          qualityPrior: 0.5,
          payload: { name: "Clone" },
        },
        {
          id: "diverse",
          vector: diverseEmb.vector,
          facets: diverseEmb.facets,
          denseScore: 0.84,
          lexicalScore: 0.75,
          conceptScore: 0.7,
          qualityPrior: 0.85,
          payload: { name: "Diverse" },
        },
      ],
      queryFacets: baseEmb.facets,
      limit: 2,
      lambda: 0.55,
    });

    expect(reranked).toHaveLength(2);
    expect(reranked[0]!.id).toBe("orig");
    // MMR promotes diverse item over near-identical clone
    expect(reranked[1]!.id).toBe("diverse");
  });
});
