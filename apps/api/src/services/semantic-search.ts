import { createHash } from "node:crypto";
import { and, eq, ilike, ne } from "drizzle-orm";
import {
  ApiErrorCode,
  type DiscoveryProjectCard,
  type LineageRelation,
  type SemanticSearchResponse,
  type SemanticSearchResult,
  type SimilarProjectsResponse,
} from "@forkplay/shared";
import {
  computeConceptOverlap,
  computeLocalEmbedding,
  cosineSimilarity,
  expandAbstractQuery,
  getConceptLabel,
  l2Normalize,
  LOCAL_EMBEDDING_MODEL,
  normalizeAndUnaccentText,
  rerankSearchResultsMMR,
} from "@forkplay/provenance";
import { env } from "../config/env.js";
import {
  db,
  forkEdges,
  projectEmbeddings,
  projects,
  sql as pgSql,
  users,
  type DbExecutor,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";

export interface EmbeddingResult {
  vector: number[];
  model: string;
  dim: number;
  provider: string;
  fallbackUsed: boolean;
}

type TransformersPipelineFn = (
  text: string,
  options?: { pooling?: string; normalize?: boolean },
) => Promise<{ data?: ArrayLike<number>; tolist?: () => number[][] }>;

let cachedOnnxPipeline: Promise<TransformersPipelineFn | null> | null = null;

async function getOnnxPipeline(): Promise<TransformersPipelineFn | null> {
  if (cachedOnnxPipeline) return cachedOnnxPipeline;

  cachedOnnxPipeline = (async () => {
    try {
      const moduleName = "@huggingface/transformers";
      const dynamicImport = new Function("m", "return import(m)") as (m: string) => Promise<{
        pipeline?: (
          task: string,
          model: string,
          opts?: Record<string, unknown>,
        ) => Promise<TransformersPipelineFn>;
      }>;
      const mod = await dynamicImport(moduleName);
      if (typeof mod.pipeline !== "function") return null;
      const modelId = env.EMBEDDING_MODEL.trim() || "Xenova/multilingual-e5-small";
      return await mod.pipeline("feature-extraction", modelId, { dtype: "q8" });
    } catch {
      return null;
    }
  })();

  return cachedOnnxPipeline;
}

export async function generateProviderEmbedding(text: string): Promise<EmbeddingResult> {
  const provider = env.EMBEDDING_PROVIDER;
  const local = computeLocalEmbedding(text);

  if (provider === "hybrid-local") {
    return {
      vector: local.vector,
      model: local.model,
      dim: local.dim,
      provider: "hybrid-local",
      fallbackUsed: false,
    };
  }

  if (provider === "onnx") {
    try {
      const pipe = await getOnnxPipeline();
      if (pipe) {
        const output = await pipe(`query: ${text}`, { pooling: "mean", normalize: true });
        const rawArr = output.data
          ? Array.from(output.data)
          : output.tolist
            ? (output.tolist()[0] ?? [])
            : [];
        if (rawArr.length > 0) {
          const modelId = env.EMBEDDING_MODEL.trim() || "Xenova/multilingual-e5-small";
          return {
            vector: l2Normalize(rawArr),
            model: modelId,
            dim: rawArr.length,
            provider: "onnx",
            fallbackUsed: false,
          };
        }
      }
    } catch {
      // Fallback gracefully to hybrid-local
    }
    return {
      vector: local.vector,
      model: local.model,
      dim: local.dim,
      provider: "hybrid-local",
      fallbackUsed: true,
    };
  }

  if (provider === "openai") {
    const baseUrl = (env.EMBEDDING_BASE_URL.trim() || "https://api.openai.com/v1").replace(
      /\/+$/,
      "",
    );
    const apiKey = env.EMBEDDING_API_KEY.trim();
    const model = env.EMBEDDING_MODEL.trim() || "text-embedding-3-small";

    if (apiKey || env.EMBEDDING_BASE_URL.trim()) {
      try {
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        const res = await fetch(`${baseUrl}/embeddings`, {
          method: "POST",
          headers,
          body: JSON.stringify({ model, input: text }),
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            data?: Array<{ embedding?: number[] }>;
          };
          const vec = json.data?.[0]?.embedding;
          if (Array.isArray(vec) && vec.length > 0) {
            return {
              vector: l2Normalize(vec),
              model,
              dim: vec.length,
              provider: "openai",
              fallbackUsed: false,
            };
          }
        }
      } catch {
        // Fallback gracefully to hybrid-local
      }
    }
    return {
      vector: local.vector,
      model: local.model,
      dim: local.dim,
      provider: "hybrid-local",
      fallbackUsed: true,
    };
  }

  if (provider === "gemini") {
    const apiKey = env.EMBEDDING_API_KEY.trim();
    const model = env.EMBEDDING_MODEL.trim() || "text-embedding-004";
    if (apiKey) {
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:embedContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              content: { parts: [{ text }] },
            }),
            signal: AbortSignal.timeout(8000),
          },
        );
        if (res.ok) {
          const json = (await res.json()) as { embedding?: { values?: number[] } };
          const vec = json.embedding?.values;
          if (Array.isArray(vec) && vec.length > 0) {
            return {
              vector: l2Normalize(vec),
              model,
              dim: vec.length,
              provider: "gemini",
              fallbackUsed: false,
            };
          }
        }
      } catch {
        // Fallback gracefully to hybrid-local
      }
    }
    return {
      vector: local.vector,
      model: local.model,
      dim: local.dim,
      provider: "hybrid-local",
      fallbackUsed: true,
    };
  }

  return {
    vector: local.vector,
    model: local.model,
    dim: local.dim,
    provider: "hybrid-local",
    fallbackUsed: false,
  };
}

function extractEmbeddingInputFromProject(project: typeof projects.$inferSelect) {
  const manifest = project.forkplayJson;
  return {
    title: project.title,
    description: project.description,
    engine: project.engine,
    language: project.language,
    genre: project.genre,
    architectureNotes: manifest?.agentContext?.architectureNotes,
    moddingHooks: manifest?.agentContext?.moddingHooks,
    extraText: [
      project.slug.replace(/-/g, " "),
      project.timeDelayedEnabled ? "time delayed open source" : "",
      project.buildFromScratch ? "built from scratch custom engine" : "fork mod derivative",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export async function upsertProjectEmbedding(
  executor: DbExecutor,
  projectId: string,
): Promise<void> {
  const [project] = await executor
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) return;

  const embInput = extractEmbeddingInputFromProject(project);
  const local = computeLocalEmbedding(embInput);
  const rawDocument = [
    embInput.title,
    embInput.genre ?? "",
    embInput.engine,
    embInput.language,
    embInput.description,
    embInput.architectureNotes ?? "",
    ...(embInput.moddingHooks ?? []),
    embInput.extraText,
  ]
    .filter(Boolean)
    .join(" ");

  const providerResult =
    env.EMBEDDING_PROVIDER === "hybrid-local"
      ? {
          vector: local.vector,
          model: local.model,
          dim: local.dim,
        }
      : await generateProviderEmbedding(rawDocument);

  const contentHash = createHash("sha256")
    .update(
      JSON.stringify({
        searchText: local.searchText,
        model: providerResult.model,
        dim: providerResult.dim,
      }),
    )
    .digest("hex");

  const [existing] = await executor
    .select({ contentHash: projectEmbeddings.contentHash })
    .from(projectEmbeddings)
    .where(eq(projectEmbeddings.projectId, project.id))
    .limit(1);

  if (existing && existing.contentHash === contentHash) {
    return;
  }

  await executor
    .insert(projectEmbeddings)
    .values({
      projectId: project.id,
      embeddingModel: providerResult.model,
      embeddingDim: providerResult.dim,
      embeddingVector: providerResult.vector,
      facetsJson: local.facets,
      searchText: local.searchText,
      contentHash,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: projectEmbeddings.projectId,
      set: {
        embeddingModel: providerResult.model,
        embeddingDim: providerResult.dim,
        embeddingVector: providerResult.vector,
        facetsJson: local.facets,
        searchText: local.searchText,
        contentHash,
        updatedAt: new Date(),
      },
    });
}

function toDiscoveryCard(
  project: typeof projects.$inferSelect,
  creator?: typeof users.$inferSelect,
): DiscoveryProjectCard {
  return {
    id: project.id,
    slug: project.slug,
    title: project.title,
    description: project.description,
    engine: project.engine,
    language: project.language,
    genre: project.genre,
    discoveryStatus: project.discoveryStatus,
    listingBondStatus: project.listingBondStatus,
    discoveryScore: project.discoveryScore,
    verifiedPlaytimeSeconds: project.verifiedPlaytimeSeconds,
    activePatronsCount: project.activePatronsCount,
    totalRaisedUsdc: project.totalRaisedUsdc,
    githubCommits30d: project.githubCommits30d,
    ...(creator
      ? {
          creator: {
            id: creator.id,
            displayName: creator.displayName,
            githubLogin: creator.githubLogin,
            avatarUrl: creator.avatarUrl,
          },
        }
      : {}),
  };
}

function sanitizeWebsearchOrQuery(terms: readonly string[]): string {
  const safe = terms
    .map((t) =>
      normalizeAndUnaccentText(t)
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim(),
    )
    .flatMap((t) => t.split(/\s+/))
    .filter((t) => t.length >= 2);
  return Array.from(new Set(safe)).slice(0, 28).join(" OR ");
}

function buildSearchExplanation(params: {
  matchedConcepts: readonly string[];
  dense: number;
  lexical: number;
  lineageRelation?: LineageRelation;
}): string {
  const parts: string[] = [];
  if (params.lineageRelation && params.lineageRelation !== "INDEPENDENT") {
    const lineageText =
      params.lineageRelation === "PARENT"
        ? "Direct upstream parent"
        : params.lineageRelation === "CHILD"
          ? "Direct derivative fork"
          : params.lineageRelation === "SIBLING"
            ? "Sibling fork sharing upstream"
            : `${params.lineageRelation.toLowerCase()} in fork lineage`;
    parts.push(lineageText);
  }
  if (params.matchedConcepts.length > 0) {
    const labels = params.matchedConcepts.slice(0, 3).map(getConceptLabel);
    parts.push(`Concepts: ${labels.join(", ")}`);
  }
  if (params.dense >= 0.35 && params.lexical >= 0.25) {
    parts.push("Strong semantic & bilingual lexical match");
  } else if (params.dense >= 0.25) {
    parts.push("Semantic embedding alignment");
  } else if (params.lexical >= 0.2) {
    parts.push("Bilingual full-text & trigram match");
  }
  return parts.length > 0 ? parts.join(" · ") : "Catalog semantic similarity match";
}

export async function semanticSearchProjects(params: {
  q: string;
  limit: number;
  engine?: string;
  language?: string;
  genre?: string;
}): Promise<SemanticSearchResponse> {
  const q = params.q.trim().slice(0, 500);
  const limit = Math.max(1, Math.min(50, params.limit));

  const expanded = expandAbstractQuery(q);
  const queryLocal = computeLocalEmbedding(q);
  const providerQuery =
    env.EMBEDDING_PROVIDER === "hybrid-local"
      ? {
          vector: queryLocal.vector,
          model: queryLocal.model,
          dim: queryLocal.dim,
          provider: "hybrid-local",
          fallbackUsed: false,
        }
      : await generateProviderEmbedding(q);

  const conditions = [eq(projects.discoveryStatus, "PUBLIC")];
  if (params.engine) conditions.push(ilike(projects.engine, `%${params.engine.trim()}%`));
  if (params.language) conditions.push(ilike(projects.language, `%${params.language.trim()}%`));
  if (params.genre) conditions.push(ilike(projects.genre, `%${params.genre.trim()}%`));

  const rows = await db
    .select({
      project: projects,
      creator: users,
      embedding: projectEmbeddings,
    })
    .from(projects)
    .innerJoin(users, eq(projects.creatorId, users.id))
    .leftJoin(projectEmbeddings, eq(projects.id, projectEmbeddings.projectId))
    .where(and(...conditions))
    .limit(500);

  if (rows.length === 0) {
    return {
      query: q,
      expandedConcepts: expanded.matchedConcepts.map((c) => c.id),
      expandedTerms: expanded.expandedTerms,
      provider: providerQuery.provider,
      results: [],
    };
  }

  // Signal 2: PostgreSQL Bilingual Full-Text (EN + RU) & pg_trgm similarity
  const orQuery = sanitizeWebsearchOrQuery([
    ...expanded.tsQueryTerms,
    ...expanded.normalizedQuery.split(/\s+/),
  ]);
  const lexicalByProjectId = new Map<string, number>();

  if (orQuery) {
    try {
      const lexRows = await pgSql<
        Array<{
          project_id: string;
          en_rank: number;
          ru_rank: number;
          trgm_sim: number;
        }>
      >`
        SELECT
          pe.project_id,
          ts_rank_cd(
            to_tsvector('english', pe.search_text),
            websearch_to_tsquery('english', ${orQuery})
          ) AS en_rank,
          ts_rank_cd(
            to_tsvector('russian', pe.search_text),
            websearch_to_tsquery('russian', ${orQuery})
          ) AS ru_rank,
          similarity(pe.search_text, ${expanded.normalizedQuery}) AS trgm_sim
        FROM project_embeddings pe
        JOIN projects p ON p.id = pe.project_id
        WHERE p.discovery_status = 'PUBLIC'
      `;

      let maxFts = 0;
      for (const lr of lexRows) {
        const rawFts = Number(lr.en_rank ?? 0) + Number(lr.ru_rank ?? 0);
        if (rawFts > maxFts) maxFts = rawFts;
      }

      for (const lr of lexRows) {
        const rawFts = Number(lr.en_rank ?? 0) + Number(lr.ru_rank ?? 0);
        const normFts = maxFts > 0 ? rawFts / maxFts : 0;
        const trgm = Math.max(0, Math.min(1, Number(lr.trgm_sim ?? 0) * 2.2));
        const combinedLex = Math.min(1, 0.72 * normFts + 0.28 * trgm);
        lexicalByProjectId.set(lr.project_id, Number(combinedLex.toFixed(6)));
      }
    } catch {
      // Fallback safely if FTS query cannot be parsed
    }
  }

  // Optional "like <title/slug>" anchor hint resolution
  let anchorFacets: Record<string, number> | null = null;
  let anchorVector: number[] | null = null;
  let anchorProjectId: string | null = null;
  if (expanded.anchorHint) {
    const hint = expanded.anchorHint.toLowerCase();
    const matchedAnchor = rows.find(
      (r) =>
        r.project.slug.toLowerCase().includes(hint) ||
        r.project.title.toLowerCase().includes(hint) ||
        hint.includes(r.project.slug.toLowerCase()),
    );
    if (matchedAnchor) {
      anchorProjectId = matchedAnchor.project.id;
      const localAnchor = computeLocalEmbedding(
        extractEmbeddingInputFromProject(matchedAnchor.project),
      );
      anchorFacets = matchedAnchor.embedding?.facetsJson ?? localAnchor.facets;
      anchorVector = matchedAnchor.embedding?.embeddingVector ?? localAnchor.vector;
    }
  }

  const maxDiscovery = Math.max(1, ...rows.map((r) => Math.max(0, r.project.discoveryScore)));

  const candidates = rows.map((row) => {
    const fallbackLocal = computeLocalEmbedding(extractEmbeddingInputFromProject(row.project));
    const storedVec = row.embedding?.embeddingVector;
    const storedModel = row.embedding?.embeddingModel;
    const facets = row.embedding?.facetsJson ?? fallbackLocal.facets;

    // Never collide incompatible embedding models/dimensions
    let denseScore = 0;
    let vectorForMmr: number[] = fallbackLocal.vector;
    if (
      storedVec &&
      storedModel === providerQuery.model &&
      storedVec.length === providerQuery.vector.length
    ) {
      denseScore = Math.max(0, cosineSimilarity(providerQuery.vector, storedVec));
      vectorForMmr = storedVec;
    } else if (
      storedVec &&
      storedModel === LOCAL_EMBEDDING_MODEL &&
      storedVec.length === queryLocal.vector.length
    ) {
      denseScore = Math.max(0, cosineSimilarity(queryLocal.vector, storedVec));
      vectorForMmr = storedVec;
    } else {
      denseScore = Math.max(0, cosineSimilarity(queryLocal.vector, fallbackLocal.vector));
      vectorForMmr = fallbackLocal.vector;
    }

    if (anchorVector && anchorProjectId && row.project.id !== anchorProjectId) {
      if (vectorForMmr.length === anchorVector.length) {
        const anchorSim = Math.max(0, cosineSimilarity(anchorVector, vectorForMmr));
        denseScore = Math.min(1, 0.55 * denseScore + 0.45 * anchorSim);
      }
    }

    const queryFacetMap: Record<string, number> = { ...queryLocal.facets };
    if (anchorFacets) {
      for (const [k, v] of Object.entries(anchorFacets)) {
        queryFacetMap[k] = (queryFacetMap[k] ?? 0) + v * 0.7;
      }
    }

    const { overlapScore } = computeConceptOverlap(queryFacetMap, facets);
    const lexicalScore = lexicalByProjectId.get(row.project.id) ?? 0;
    const qualityPrior = Math.max(0, row.project.discoveryScore) / maxDiscovery;

    return {
      id: row.project.id,
      vector: vectorForMmr,
      facets,
      denseScore,
      lexicalScore,
      conceptScore: overlapScore,
      qualityPrior,
      payload: {
        card: toDiscoveryCard(row.project, row.creator),
      },
    };
  });

  const queryFacetsCombined: Record<string, number> = { ...queryLocal.facets };
  if (anchorFacets) {
    for (const [k, v] of Object.entries(anchorFacets)) {
      queryFacetsCombined[k] = queryFacetMapVal(queryFacetsCombined, k) + v * 0.7;
    }
  }

  const reranked = rerankSearchResultsMMR({
    candidates,
    queryFacets: queryFacetsCombined,
    limit,
    lambda: 0.84,
  });

  const results: SemanticSearchResult[] = reranked.map((item) => ({
    project: item.payload.card,
    similarityScore: item.similarityScore,
    signals: item.signals,
    matchedConcepts: item.matchedConcepts,
    explanation: buildSearchExplanation({
      matchedConcepts: item.matchedConcepts,
      dense: item.signals.dense,
      lexical: item.signals.lexical,
    }),
  }));

  return {
    query: q,
    expandedConcepts: expanded.matchedConcepts.map((c) => c.id),
    expandedTerms: expanded.expandedTerms,
    provider: providerQuery.provider,
    results,
  };
}

function queryFacetMapVal(map: Record<string, number>, key: string): number {
  return map[key] ?? 0;
}

function resolveLineageRelation(
  anchorId: string,
  candidateId: string,
  edges: ReadonlyArray<{ parentProjectId: string; childProjectId: string }>,
): LineageRelation {
  const parentsOf = new Map<string, string[]>();
  const childrenOf = new Map<string, string[]>();

  for (const e of edges) {
    parentsOf.set(e.childProjectId, [
      ...(parentsOf.get(e.childProjectId) ?? []),
      e.parentProjectId,
    ]);
    childrenOf.set(e.parentProjectId, [
      ...(childrenOf.get(e.parentProjectId) ?? []),
      e.childProjectId,
    ]);
  }

  const anchorParents = parentsOf.get(anchorId) ?? [];
  const anchorChildren = childrenOf.get(anchorId) ?? [];
  const candParents = parentsOf.get(candidateId) ?? [];

  if (anchorParents.includes(candidateId)) return "PARENT";
  if (anchorChildren.includes(candidateId)) return "CHILD";
  if (anchorParents.some((p) => candParents.includes(p))) return "SIBLING";

  // BFS ancestors of anchor
  const ancVisited = new Set<string>();
  const ancQueue = [...anchorParents];
  while (ancQueue.length > 0) {
    const cur = ancQueue.shift()!;
    if (cur === candidateId) return "ANCESTOR";
    if (ancVisited.has(cur)) continue;
    ancVisited.add(cur);
    ancQueue.push(...(parentsOf.get(cur) ?? []));
  }

  // BFS descendants of anchor
  const descVisited = new Set<string>();
  const descQueue = [...anchorChildren];
  while (descQueue.length > 0) {
    const cur = descQueue.shift()!;
    if (cur === candidateId) return "DESCENDANT";
    if (descVisited.has(cur)) continue;
    descVisited.add(cur);
    descQueue.push(...(childrenOf.get(cur) ?? []));
  }

  return "INDEPENDENT";
}

export async function findSimilarProjects(params: {
  slug: string;
  limit: number;
  viewerUserId?: string | null;
  viewerIsModerator?: boolean;
}): Promise<SimilarProjectsResponse> {
  const limit = Math.max(1, Math.min(50, params.limit));

  const [anchor] = await db.select().from(projects).where(eq(projects.slug, params.slug)).limit(1);

  if (!anchor) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${params.slug}" not found`);
  }

  const isCreatorOrMod = Boolean(
    params.viewerIsModerator || (params.viewerUserId && params.viewerUserId === anchor.creatorId),
  );
  if (anchor.discoveryStatus === "DRAFT" && !isCreatorOrMod) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${params.slug}" not found`);
  }

  const [anchorEmbRow] = await db
    .select()
    .from(projectEmbeddings)
    .where(eq(projectEmbeddings.projectId, anchor.id))
    .limit(1);

  const anchorLocal = computeLocalEmbedding(extractEmbeddingInputFromProject(anchor));
  const anchorFacets = anchorEmbRow?.facetsJson ?? anchorLocal.facets;

  const otherRows = await db
    .select({
      project: projects,
      creator: users,
      embedding: projectEmbeddings,
    })
    .from(projects)
    .innerJoin(users, eq(projects.creatorId, users.id))
    .leftJoin(projectEmbeddings, eq(projects.id, projectEmbeddings.projectId))
    .where(and(eq(projects.discoveryStatus, "PUBLIC"), ne(projects.id, anchor.id)))
    .limit(500);

  if (otherRows.length === 0) {
    return { anchorSlug: anchor.slug, results: [] };
  }

  const allEdges = await db
    .select({
      parentProjectId: forkEdges.parentProjectId,
      childProjectId: forkEdges.childProjectId,
    })
    .from(forkEdges);

  const maxDiscovery = Math.max(1, ...otherRows.map((r) => Math.max(0, r.project.discoveryScore)));

  const candidates = otherRows.map((row) => {
    const candLocal = computeLocalEmbedding(extractEmbeddingInputFromProject(row.project));
    const candFacets = row.embedding?.facetsJson ?? candLocal.facets;

    let denseScore = 0;
    let vectorForMmr = candLocal.vector;
    if (
      anchorEmbRow &&
      row.embedding &&
      anchorEmbRow.embeddingModel === row.embedding.embeddingModel &&
      anchorEmbRow.embeddingVector.length === row.embedding.embeddingVector.length
    ) {
      denseScore = Math.max(
        0,
        cosineSimilarity(anchorEmbRow.embeddingVector, row.embedding.embeddingVector),
      );
      vectorForMmr = row.embedding.embeddingVector;
    } else {
      denseScore = Math.max(0, cosineSimilarity(anchorLocal.vector, candLocal.vector));
    }

    const lineageRelation = resolveLineageRelation(anchor.id, row.project.id, allEdges);
    const lineageBoost =
      lineageRelation === "PARENT" || lineageRelation === "CHILD"
        ? 0.25
        : lineageRelation === "SIBLING"
          ? 0.18
          : lineageRelation === "ANCESTOR" || lineageRelation === "DESCENDANT"
            ? 0.12
            : 0;

    const { overlapScore } = computeConceptOverlap(anchorFacets, candFacets);
    const sameEngineOrGenre =
      (row.project.engine === anchor.engine ? 0.35 : 0) +
      (row.project.genre && anchor.genre && row.project.genre === anchor.genre ? 0.35 : 0) +
      lineageBoost;

    const qualityPrior = Math.max(0, row.project.discoveryScore) / maxDiscovery;

    return {
      id: row.project.id,
      vector: vectorForMmr,
      facets: candFacets,
      denseScore: Math.min(1, denseScore + lineageBoost * 0.5),
      lexicalScore: Math.min(1, sameEngineOrGenre),
      conceptScore: overlapScore,
      qualityPrior,
      payload: {
        card: toDiscoveryCard(row.project, row.creator),
        lineageRelation,
      },
    };
  });

  const reranked = rerankSearchResultsMMR({
    candidates,
    queryFacets: anchorFacets,
    limit,
    lambda: 0.85,
  });

  return {
    anchorSlug: anchor.slug,
    results: reranked.map((item) => ({
      project: item.payload.card,
      similarityScore: item.similarityScore,
      signals: item.signals,
      matchedConcepts: item.matchedConcepts,
      lineageRelation: item.payload.lineageRelation,
      explanation: buildSearchExplanation({
        matchedConcepts: item.matchedConcepts,
        dense: item.signals.dense,
        lexical: item.signals.lexical,
        lineageRelation: item.payload.lineageRelation,
      }),
    })),
  };
}
