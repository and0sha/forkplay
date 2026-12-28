import { createHash } from "node:crypto";
import { and, desc, eq, ilike, inArray, ne } from "drizzle-orm";
import {
  ApiErrorCode,
  type DiscoveryProjectCard,
  type LineageRelation,
  type MultimodalModelsInfo,
  type SemanticSearchResponse,
  type SemanticSearchResult,
  type SemanticSearchSignals,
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
  projectEmbeddings,
  projects,
  projectVisualEmbeddings,
  sql as pgSql,
  users,
  type DbExecutor,
} from "../db/index.js";
import { AppError } from "../utils/errors.js";
import { loadProjectCardMetaMap } from "../routes/helpers.js";
import {
  cosineSimilarityVectors,
  embedCrossModalTextGemini,
  embedCrossModalTextNeural,
  embedTextGemini,
  embedTextNeural,
  safeExternalApiFetch,
  validateEmbeddingBaseUrl,
} from "./neural-embeddings.js";
import { hasPgvectorSupport } from "./visual-search.js";

export function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

export interface EmbeddingResult {
  vector: number[];
  model: string;
  dim: number;
  provider: string;
  fallbackUsed: boolean;
}

export interface CrossModalTextResult {
  vector: number[];
  model: string;
  dim: number;
  provider: string;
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

  if (provider === "neural-local") {
    const res = await embedTextNeural(text);
    return {
      vector: res.vector,
      model: res.model,
      dim: res.dim,
      provider: "neural-local",
      fallbackUsed: false,
    };
  }

  if (provider === "gemini") {
    const res = await embedTextGemini(text);
    return {
      vector: res.vector,
      model: res.model,
      dim: res.dim,
      provider: "gemini",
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
      if (!env.EMBEDDING_ALLOW_FALLBACK) {
        throw new AppError(503, ApiErrorCode.INTERNAL_ERROR, "ONNX text embedding failed");
      }
    }
    if (!env.EMBEDDING_ALLOW_FALLBACK) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "ONNX embedding pipeline unavailable and EMBEDDING_ALLOW_FALLBACK=false",
      );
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
    const baseUrl = validateEmbeddingBaseUrl(env.EMBEDDING_BASE_URL, "https://api.openai.com/v1");
    const apiKey = env.EMBEDDING_API_KEY.trim();
    const model = env.EMBEDDING_MODEL.trim() || "text-embedding-3-small";

    if (!apiKey && !env.EMBEDDING_BASE_URL.trim()) {
      if (!env.EMBEDDING_ALLOW_FALLBACK) {
        throw new AppError(
          501,
          ApiErrorCode.NOT_CONFIGURED,
          "OpenAI embedding provider requires EMBEDDING_API_KEY",
        );
      }
      return {
        vector: local.vector,
        model: local.model,
        dim: local.dim,
        provider: "hybrid-local",
        fallbackUsed: true,
      };
    }

    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const res = await safeExternalApiFetch(`${baseUrl}/embeddings`, {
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
    } catch (err) {
      if (!env.EMBEDDING_ALLOW_FALLBACK) {
        if (err instanceof AppError) throw err;
        throw new AppError(502, ApiErrorCode.INTERNAL_ERROR, "OpenAI embedding API request failed");
      }
    }
    if (!env.EMBEDDING_ALLOW_FALLBACK) {
      throw new AppError(
        502,
        ApiErrorCode.INTERNAL_ERROR,
        "OpenAI embedding API returned invalid response",
      );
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

export async function generateCrossModalTextEmbedding(
  text: string,
): Promise<CrossModalTextResult | null> {
  const visualProvider = env.VISUAL_EMBEDDING_PROVIDER;
  const textProvider = env.EMBEDDING_PROVIDER;

  if (
    visualProvider === "neural-local" ||
    (textProvider === "neural-local" && visualProvider === "local-grid")
  ) {
    if (visualProvider === "neural-local") {
      const res = await embedCrossModalTextNeural(text);
      return {
        vector: res.vector,
        model: res.model,
        dim: res.dim,
        provider: "neural-local",
      };
    }
  }

  if (visualProvider === "gemini" || visualProvider === "gemini-vision") {
    const res = await embedCrossModalTextGemini(text);
    return {
      vector: res.vector,
      model: res.model,
      dim: res.dim,
      provider: "gemini",
    };
  }

  return null;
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

let pgvector1536Checked = false;
let pgvector1536Exists = false;

async function hasOrEnsurePgvector1536Column(): Promise<boolean> {
  if (!(await hasPgvectorSupport())) return false;
  if (pgvector1536Checked && pgvector1536Exists) return true;
  try {
    const colRows = await pgSql<Array<{ exists_1536: boolean }>>`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'project_embeddings'
          AND column_name = 'neural_pgvec_1536'
      ) AS exists_1536
    `;
    pgvector1536Exists = Boolean(colRows[0]?.exists_1536);
    pgvector1536Checked = true;
    return pgvector1536Exists;
  } catch {
    return false;
  }
}

async function syncTextPgvectorColumns(params: {
  projectId: string;
  textVector: readonly number[];
  clipTextVector: readonly number[] | null;
}): Promise<void> {
  if (!(await hasPgvectorSupport())) return;
  const textLiteral = `[${params.textVector.join(",")}]`;
  const textDim = params.textVector.length;
  const clipDim = params.clipTextVector?.length ?? 0;
  const clipLiteral = params.clipTextVector ? `[${params.clipTextVector.join(",")}]` : null;

  const vec256 = textDim === 256 ? textLiteral : null;
  const vec384 = textDim === 384 ? textLiteral : null;
  const vec768 = textDim === 768 ? textLiteral : null;
  const vec1024 = textDim === 1024 ? textLiteral : null;
  const clip512 = clipDim === 512 ? clipLiteral : null;
  const clip768 = clipDim === 768 ? clipLiteral : null;

  const has1536 = await hasOrEnsurePgvector1536Column();

  try {
    await pgSql`
      UPDATE project_embeddings
      SET
        embedding_pgvec = ${vec256}::vector,
        neural_pgvec_384 = ${vec384}::vector,
        neural_pgvec_768 = ${vec768}::vector,
        neural_pgvec_1024 = ${vec1024}::vector,
        clip_pgvec_512 = ${clip512}::vector,
        clip_pgvec_768 = ${clip768}::vector
      WHERE project_id = ${params.projectId}::uuid
    `;

    if (has1536) {
      const vec1536 = textDim === 1536 ? textLiteral : null;
      await pgSql`
        UPDATE project_embeddings
        SET neural_pgvec_1536 = ${vec1536}::vector
        WHERE project_id = ${params.projectId}::uuid
      `;
    }
  } catch {
    // Non-fatal if optional pgvector columns are absent
  }
}

export async function upsertProjectEmbedding(
  executor: DbExecutor,
  projectId: string,
  options?: { force?: boolean },
): Promise<typeof projectEmbeddings.$inferSelect | null> {
  const [project] = await executor
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!project) return null;

  const embInput = extractEmbeddingInputFromProject(project);
  const local = computeLocalEmbedding(embInput);
  const rawDocument = [
    `${embInput.title}${embInput.genre ? ` (${embInput.genre})` : ""}: ${embInput.description}`,
    `Engine: ${embInput.engine}, Language: ${embInput.language}.`,
    embInput.architectureNotes ?? "",
    embInput.moddingHooks?.length ? `Modding hooks: ${embInput.moddingHooks.join(", ")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  const providerResult = await generateProviderEmbedding(rawDocument);
  const clipResult = await generateCrossModalTextEmbedding(
    [embInput.title, embInput.genre ?? "", embInput.description.slice(0, 260)]
      .filter(Boolean)
      .join(" "),
  );

  const contentHash = createHash("sha256")
    .update(
      JSON.stringify({
        searchText: local.searchText,
        provider: providerResult.provider,
        model: providerResult.model,
        dim: providerResult.dim,
        clipModel: clipResult?.model ?? null,
        clipDim: clipResult?.dim ?? null,
      }),
    )
    .digest("hex");

  const [existing] = await executor
    .select()
    .from(projectEmbeddings)
    .where(eq(projectEmbeddings.projectId, project.id))
    .limit(1);

  if (!options?.force && existing && existing.contentHash === contentHash) {
    return existing;
  }

  const [upserted] = await executor
    .insert(projectEmbeddings)
    .values({
      projectId: project.id,
      embeddingModel: providerResult.model,
      embeddingDim: providerResult.dim,
      embeddingVector: providerResult.vector,
      provider: providerResult.provider,
      clipModel: clipResult?.model ?? null,
      clipDim: clipResult?.dim ?? null,
      clipTextVector: clipResult?.vector ?? null,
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
        provider: providerResult.provider,
        clipModel: clipResult?.model ?? null,
        clipDim: clipResult?.dim ?? null,
        clipTextVector: clipResult?.vector ?? null,
        facetsJson: local.facets,
        searchText: local.searchText,
        contentHash,
        updatedAt: new Date(),
      },
    })
    .returning();

  await syncTextPgvectorColumns({
    projectId: project.id,
    textVector: providerResult.vector,
    clipTextVector: clipResult?.vector ?? null,
  });

  return upserted ?? null;
}

function toDiscoveryCard(
  project: typeof projects.$inferSelect,
  creator?: typeof users.$inferSelect,
  meta?: { coverMediaUrl: string | null; hasSandbox: boolean },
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
    coverMediaUrl: meta?.coverMediaUrl ?? null,
    hasSandbox: Boolean(
      meta?.hasSandbox || (project.forkplayJson as { sandbox?: unknown } | null)?.sandbox,
    ),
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
  crossModal?: number;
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
  if (params.crossModal && params.crossModal >= 0.18) {
    parts.push("Cross-modal visual+text alignment");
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
}): Promise<
  SemanticSearchResponse & {
    models?: MultimodalModelsInfo;
    pgvectorActive?: boolean;
  }
> {
  const q = params.q.trim().slice(0, 500);
  const limit = Math.max(1, Math.min(50, params.limit));

  const expanded = expandAbstractQuery(q);
  const queryLocal = computeLocalEmbedding(q);
  const providerQuery = await generateProviderEmbedding(q);
  const clipQuery = await generateCrossModalTextEmbedding(q);
  const pgvectorActive = await hasPgvectorSupport();

  const enginePattern = params.engine?.trim()
    ? `%${escapeLikePattern(params.engine.trim())}%`
    : null;
  const languagePattern = params.language?.trim()
    ? `%${escapeLikePattern(params.language.trim())}%`
    : null;
  const genrePattern = params.genre?.trim() ? `%${escapeLikePattern(params.genre.trim())}%` : null;

  const conditions = [eq(projects.discoveryStatus, "PUBLIC")];
  if (enginePattern) conditions.push(ilike(projects.engine, enginePattern));
  if (languagePattern) conditions.push(ilike(projects.language, languagePattern));
  if (genrePattern) conditions.push(ilike(projects.genre, genrePattern));

  const anchoredCandidateIds = new Set<string>();

  // Signal 2: PostgreSQL Bilingual Full-Text (EN + RU) & pg_trgm similarity (indexed candidate anchor)
  const orQuery = sanitizeWebsearchOrQuery([
    ...expanded.tsQueryTerms,
    ...expanded.normalizedQuery.split(/\s+/),
  ]);
  const lexicalByProjectId = new Map<string, number>();

  if (orQuery) {
    try {
      const ftsTopK = Math.max(limit * 6, 120);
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
          AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
          AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
          AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
        ORDER BY (
          ts_rank_cd(to_tsvector('english', pe.search_text), websearch_to_tsquery('english', ${orQuery})) +
          ts_rank_cd(to_tsvector('russian', pe.search_text), websearch_to_tsquery('russian', ${orQuery})) +
          similarity(pe.search_text, ${expanded.normalizedQuery})
        ) DESC
        LIMIT ${ftsTopK}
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
        if (combinedLex > 0) {
          anchoredCandidateIds.add(lr.project_id);
        }
      }
    } catch {
      // Fallback safely if FTS query cannot be parsed
    }
  }

  // Optional pgvector HNSW pre-scored dense similarities (model + dim filtered, anchored before join)
  const pgvecDenseByProjectId = new Map<string, number>();
  if (pgvectorActive && providerQuery.provider !== "hybrid-local") {
    try {
      const vecLiteral = `[${providerQuery.vector.join(",")}]`;
      const dim = providerQuery.dim;
      const topK = Math.max(limit * 6, 120);
      const has1536 = dim === 1536 ? await hasOrEnsurePgvector1536Column() : false;
      const vecRows =
        dim === 1536 && has1536
          ? await pgSql<Array<{ project_id: string; sim: number }>>`
              SELECT pe.project_id, GREATEST(0, LEAST(1, 1 - (pe.neural_pgvec_1536 <=> ${vecLiteral}::vector))) AS sim
              FROM project_embeddings pe
              JOIN projects p ON p.id = pe.project_id
              WHERE p.discovery_status = 'PUBLIC'
                AND pe.embedding_model = ${providerQuery.model}
                AND pe.embedding_dim = ${providerQuery.dim}
                AND pe.neural_pgvec_1536 IS NOT NULL
                AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
              ORDER BY pe.neural_pgvec_1536 <=> ${vecLiteral}::vector ASC
              LIMIT ${topK}
            `
          : dim === 1024
            ? await pgSql<Array<{ project_id: string; sim: number }>>`
                SELECT pe.project_id, GREATEST(0, LEAST(1, 1 - (pe.neural_pgvec_1024 <=> ${vecLiteral}::vector))) AS sim
                FROM project_embeddings pe
                JOIN projects p ON p.id = pe.project_id
                WHERE p.discovery_status = 'PUBLIC'
                  AND pe.embedding_model = ${providerQuery.model}
                  AND pe.embedding_dim = ${providerQuery.dim}
                  AND pe.neural_pgvec_1024 IS NOT NULL
                  AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                  AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                  AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
                ORDER BY pe.neural_pgvec_1024 <=> ${vecLiteral}::vector ASC
                LIMIT ${topK}
              `
            : dim === 768
              ? await pgSql<Array<{ project_id: string; sim: number }>>`
                  SELECT pe.project_id, GREATEST(0, LEAST(1, 1 - (pe.neural_pgvec_768 <=> ${vecLiteral}::vector))) AS sim
                  FROM project_embeddings pe
                  JOIN projects p ON p.id = pe.project_id
                  WHERE p.discovery_status = 'PUBLIC'
                    AND pe.embedding_model = ${providerQuery.model}
                    AND pe.embedding_dim = ${providerQuery.dim}
                    AND pe.neural_pgvec_768 IS NOT NULL
                    AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                    AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                    AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
                  ORDER BY pe.neural_pgvec_768 <=> ${vecLiteral}::vector ASC
                  LIMIT ${topK}
                `
              : dim === 384
                ? await pgSql<Array<{ project_id: string; sim: number }>>`
                    SELECT pe.project_id, GREATEST(0, LEAST(1, 1 - (pe.neural_pgvec_384 <=> ${vecLiteral}::vector))) AS sim
                    FROM project_embeddings pe
                    JOIN projects p ON p.id = pe.project_id
                    WHERE p.discovery_status = 'PUBLIC'
                      AND pe.embedding_model = ${providerQuery.model}
                      AND pe.embedding_dim = ${providerQuery.dim}
                      AND pe.neural_pgvec_384 IS NOT NULL
                      AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                      AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                      AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
                    ORDER BY pe.neural_pgvec_384 <=> ${vecLiteral}::vector ASC
                    LIMIT ${topK}
                  `
                : [];
      for (const vr of vecRows) {
        pgvecDenseByProjectId.set(vr.project_id, Number(vr.sim));
        anchoredCandidateIds.add(vr.project_id);
      }
    } catch {
      // Fallback to in-process cosine similarity
    }
  }

  // Optional cross-modal HNSW pre-fetch when clipQuery + pgvector are active
  if (pgvectorActive && clipQuery) {
    try {
      const clipLiteral = `[${clipQuery.vector.join(",")}]`;
      const topK = Math.max(limit * 4, 80);
      const clipRows =
        clipQuery.dim === 768
          ? await pgSql<Array<{ project_id: string }>>`
              SELECT pve.project_id
              FROM project_visual_embeddings pve
              JOIN projects p ON p.id = pve.project_id
              WHERE p.discovery_status = 'PUBLIC'
                AND pve.embedding_model = ${clipQuery.model}
                AND pve.embedding_dim = ${clipQuery.dim}
                AND pve.clip_pgvec_768 IS NOT NULL
                AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
              ORDER BY pve.clip_pgvec_768 <=> ${clipLiteral}::vector ASC
              LIMIT ${topK}
            `
          : clipQuery.dim === 512
            ? await pgSql<Array<{ project_id: string }>>`
                SELECT pve.project_id
                FROM project_visual_embeddings pve
                JOIN projects p ON p.id = pve.project_id
                WHERE p.discovery_status = 'PUBLIC'
                  AND pve.embedding_model = ${clipQuery.model}
                  AND pve.embedding_dim = ${clipQuery.dim}
                  AND pve.clip_pgvec_512 IS NOT NULL
                  AND (${enginePattern}::text IS NULL OR p.engine ILIKE ${enginePattern} ESCAPE '\\')
                  AND (${languagePattern}::text IS NULL OR p.language ILIKE ${languagePattern} ESCAPE '\\')
                  AND (${genrePattern}::text IS NULL OR p.genre ILIKE ${genrePattern} ESCAPE '\\')
                ORDER BY pve.clip_pgvec_512 <=> ${clipLiteral}::vector ASC
                LIMIT ${topK}
              `
            : [];
      for (const cr of clipRows) {
        anchoredCandidateIds.add(cr.project_id);
      }
    } catch {
      // Fallback safely
    }
  }

  if (expanded.anchorHint) {
    const hintPattern = `%${escapeLikePattern(expanded.anchorHint.trim())}%`;
    const anchorMatches = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(...conditions, ilike(projects.slug, hintPattern)))
      .limit(10);
    for (const am of anchorMatches) {
      anchoredCandidateIds.add(am.id);
    }
  }

  // Supplement with deterministic top-discovery projects so hybrid-local or non-pgvector catalogs
  // still have full dense coverage without unordered .limit(500) truncation
  const useAnchoredOnly =
    pgvectorActive &&
    providerQuery.provider !== "hybrid-local" &&
    anchoredCandidateIds.size >= limit;
  if (!useAnchoredOnly) {
    const topPublic = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(...conditions))
      .orderBy(desc(projects.discoveryScore), desc(projects.updatedAt))
      .limit(
        pgvectorActive && providerQuery.provider !== "hybrid-local"
          ? Math.max(limit * 4, 80)
          : 2000,
      );
    for (const tp of topPublic) {
      anchoredCandidateIds.add(tp.id);
    }
  }

  const candidateIdList = Array.from(anchoredCandidateIds);
  const rows =
    candidateIdList.length > 0
      ? await db
          .select({
            project: projects,
            creator: users,
            embedding: projectEmbeddings,
            visual: projectVisualEmbeddings,
          })
          .from(projects)
          .innerJoin(users, eq(projects.creatorId, users.id))
          .leftJoin(projectEmbeddings, eq(projects.id, projectEmbeddings.projectId))
          .leftJoin(projectVisualEmbeddings, eq(projects.id, projectVisualEmbeddings.projectId))
          .where(and(...conditions, inArray(projects.id, candidateIdList)))
      : [];

  if (rows.length === 0) {
    return {
      query: q,
      expandedConcepts: expanded.matchedConcepts.map((c) => c.id),
      expandedTerms: expanded.expandedTerms,
      provider: providerQuery.provider,
      models: {
        text: providerQuery.model,
        vision: clipQuery?.model ?? "none",
        textDim: providerQuery.dim,
        visionDim: clipQuery?.dim ?? 0,
      },
      pgvectorActive,
      results: [],
    };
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
  const cardMetaMap = await loadProjectCardMetaMap(rows.map((r) => r.project.id));
  const crossModalByProjectId = new Map<string, number>();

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
      denseScore = pgvecDenseByProjectId.has(row.project.id)
        ? pgvecDenseByProjectId.get(row.project.id)!
        : Math.max(0, cosineSimilarityVectors(providerQuery.vector, storedVec));
      vectorForMmr = storedVec;
    } else if (
      providerQuery.provider === "hybrid-local" &&
      storedVec &&
      storedModel === LOCAL_EMBEDDING_MODEL &&
      storedVec.length === queryLocal.vector.length
    ) {
      denseScore = Math.max(0, cosineSimilarity(queryLocal.vector, storedVec));
      vectorForMmr = storedVec;
    } else if (providerQuery.provider === "hybrid-local") {
      denseScore = Math.max(0, cosineSimilarity(queryLocal.vector, fallbackLocal.vector));
      vectorForMmr = fallbackLocal.vector;
    }

    // Cross-modal similarity between query CLIP/SigLIP text and project visual image embedding
    let crossModalScore = 0;
    if (
      clipQuery &&
      row.visual &&
      row.visual.embeddingModel === clipQuery.model &&
      row.visual.embeddingVector.length === clipQuery.dim
    ) {
      const rawCrossModal = Math.max(
        0,
        cosineSimilarityVectors(clipQuery.vector, row.visual.embeddingVector),
      );
      // CLIP/SigLIP image-text cosines live in ~[0.05..0.30]; scale to [0..1] for fusion
      crossModalScore = Math.min(1, rawCrossModal * 3.0);
      crossModalByProjectId.set(row.project.id, Number(rawCrossModal.toFixed(4)));
    }

    const blendedDense =
      crossModalScore > 0 ? Math.min(1, 0.78 * denseScore + 0.22 * crossModalScore) : denseScore;

    let finalDense = blendedDense;
    if (anchorVector && anchorProjectId && row.project.id !== anchorProjectId) {
      if (vectorForMmr.length === anchorVector.length) {
        const anchorSim = Math.max(0, cosineSimilarityVectors(anchorVector, vectorForMmr));
        finalDense = Math.min(1, 0.55 * finalDense + 0.45 * anchorSim);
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
      denseScore: finalDense,
      lexicalScore,
      conceptScore: overlapScore,
      qualityPrior,
      payload: {
        card: toDiscoveryCard(row.project, row.creator, cardMetaMap.get(row.project.id)),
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

  const results: SemanticSearchResult[] = reranked.map((item) => {
    const crossModal = crossModalByProjectId.get(item.id);
    const signals: SemanticSearchSignals = {
      ...item.signals,
      ...(crossModal !== undefined ? { crossModal } : {}),
    };
    return {
      project: item.payload.card,
      similarityScore: item.similarityScore,
      signals,
      matchedConcepts: item.matchedConcepts,
      explanation: buildSearchExplanation({
        matchedConcepts: item.matchedConcepts,
        dense: item.signals.dense,
        lexical: item.signals.lexical,
        crossModal,
      }),
    };
  });

  return {
    query: q,
    expandedConcepts: expanded.matchedConcepts.map((c) => c.id),
    expandedTerms: expanded.expandedTerms,
    provider: providerQuery.provider,
    models: {
      text: providerQuery.model,
      vision: clipQuery?.model ?? "none",
      textDim: providerQuery.dim,
      visionDim: clipQuery?.dim ?? 0,
    },
    pgvectorActive,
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
  if (anchor.discoveryStatus !== "PUBLIC" && !isCreatorOrMod) {
    throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${params.slug}" not found`);
  }

  const [anchorEmbRow] = await db
    .select()
    .from(projectEmbeddings)
    .where(eq(projectEmbeddings.projectId, anchor.id))
    .limit(1);

  const anchorLocal = computeLocalEmbedding(extractEmbeddingInputFromProject(anchor));
  const anchorFacets = anchorEmbRow?.facetsJson ?? anchorLocal.facets;

  const lineageRows = await pgSql<Array<{ parent_project_id: string; child_project_id: string }>>`
    WITH RECURSIVE
      anc AS (
        SELECT fe.parent_project_id, fe.child_project_id, 1 AS depth
        FROM fork_edges fe
        WHERE fe.child_project_id = ${anchor.id}::uuid
        UNION
        SELECT fe.parent_project_id, fe.child_project_id, anc.depth + 1
        FROM fork_edges fe
        JOIN anc ON fe.child_project_id = anc.parent_project_id
        WHERE anc.depth < 16
      ),
      desc_tree AS (
        SELECT fe.parent_project_id, fe.child_project_id, 1 AS depth
        FROM fork_edges fe
        WHERE fe.parent_project_id = ${anchor.id}::uuid
        UNION
        SELECT fe.parent_project_id, fe.child_project_id, desc_tree.depth + 1
        FROM fork_edges fe
        JOIN desc_tree ON fe.parent_project_id = desc_tree.child_project_id
        WHERE desc_tree.depth < 16
      ),
      sibs AS (
        SELECT fe.parent_project_id, fe.child_project_id
        FROM fork_edges fe
        WHERE fe.parent_project_id IN (
          SELECT parent_project_id FROM fork_edges WHERE child_project_id = ${anchor.id}::uuid
        )
      )
    SELECT DISTINCT parent_project_id, child_project_id FROM (
      SELECT parent_project_id, child_project_id FROM anc
      UNION ALL
      SELECT parent_project_id, child_project_id FROM desc_tree
      UNION ALL
      SELECT parent_project_id, child_project_id FROM sibs
    ) rel
  `;

  const allEdges = lineageRows.map((r) => ({
    parentProjectId: r.parent_project_id,
    childProjectId: r.child_project_id,
  }));

  const similarAnchorIds = new Set<string>();
  for (const e of allEdges) {
    if (e.parentProjectId !== anchor.id) similarAnchorIds.add(e.parentProjectId);
    if (e.childProjectId !== anchor.id) similarAnchorIds.add(e.childProjectId);
  }

  const pgvectorActive = await hasPgvectorSupport();
  if (pgvectorActive && anchorEmbRow && anchorEmbRow.embeddingVector.length > 0) {
    try {
      const vecLiteral = `[${anchorEmbRow.embeddingVector.join(",")}]`;
      const dim = anchorEmbRow.embeddingDim;
      const topK = Math.max(limit * 4, 80);
      const has1536 = dim === 1536 ? await hasOrEnsurePgvector1536Column() : false;
      const vecRows =
        dim === 1536 && has1536
          ? await pgSql<Array<{ project_id: string }>>`
              SELECT pe.project_id
              FROM project_embeddings pe
              JOIN projects p ON p.id = pe.project_id
              WHERE p.discovery_status = 'PUBLIC'
                AND p.id <> ${anchor.id}::uuid
                AND pe.embedding_model = ${anchorEmbRow.embeddingModel}
                AND pe.embedding_dim = ${anchorEmbRow.embeddingDim}
                AND pe.neural_pgvec_1536 IS NOT NULL
              ORDER BY pe.neural_pgvec_1536 <=> ${vecLiteral}::vector ASC
              LIMIT ${topK}
            `
          : dim === 1024
            ? await pgSql<Array<{ project_id: string }>>`
              SELECT pe.project_id
              FROM project_embeddings pe
              JOIN projects p ON p.id = pe.project_id
              WHERE p.discovery_status = 'PUBLIC'
                AND p.id <> ${anchor.id}::uuid
                AND pe.embedding_model = ${anchorEmbRow.embeddingModel}
                AND pe.embedding_dim = ${anchorEmbRow.embeddingDim}
                AND pe.neural_pgvec_1024 IS NOT NULL
              ORDER BY pe.neural_pgvec_1024 <=> ${vecLiteral}::vector ASC
              LIMIT ${topK}
            `
            : dim === 768
              ? await pgSql<Array<{ project_id: string }>>`
                SELECT pe.project_id
                FROM project_embeddings pe
                JOIN projects p ON p.id = pe.project_id
                WHERE p.discovery_status = 'PUBLIC'
                  AND p.id <> ${anchor.id}::uuid
                  AND pe.embedding_model = ${anchorEmbRow.embeddingModel}
                  AND pe.embedding_dim = ${anchorEmbRow.embeddingDim}
                  AND pe.neural_pgvec_768 IS NOT NULL
                ORDER BY pe.neural_pgvec_768 <=> ${vecLiteral}::vector ASC
                LIMIT ${topK}
              `
              : dim === 384
                ? await pgSql<Array<{ project_id: string }>>`
                  SELECT pe.project_id
                  FROM project_embeddings pe
                  JOIN projects p ON p.id = pe.project_id
                  WHERE p.discovery_status = 'PUBLIC'
                    AND p.id <> ${anchor.id}::uuid
                    AND pe.embedding_model = ${anchorEmbRow.embeddingModel}
                    AND pe.embedding_dim = ${anchorEmbRow.embeddingDim}
                    AND pe.neural_pgvec_384 IS NOT NULL
                  ORDER BY pe.neural_pgvec_384 <=> ${vecLiteral}::vector ASC
                  LIMIT ${topK}
                `
                : [];
      for (const vr of vecRows) {
        similarAnchorIds.add(vr.project_id);
      }
    } catch {
      // Fallback cleanly
    }
  }

  const topSimilarSupplement = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.discoveryStatus, "PUBLIC"), ne(projects.id, anchor.id)))
    .orderBy(desc(projects.discoveryScore), desc(projects.updatedAt))
    .limit(Math.max(limit * 8, 200));
  for (const row of topSimilarSupplement) {
    similarAnchorIds.add(row.id);
  }

  const similarCandidateList = Array.from(similarAnchorIds);
  const otherRows =
    similarCandidateList.length > 0
      ? await db
          .select({
            project: projects,
            creator: users,
            embedding: projectEmbeddings,
          })
          .from(projects)
          .innerJoin(users, eq(projects.creatorId, users.id))
          .leftJoin(projectEmbeddings, eq(projects.id, projectEmbeddings.projectId))
          .where(
            and(
              eq(projects.discoveryStatus, "PUBLIC"),
              ne(projects.id, anchor.id),
              inArray(projects.id, similarCandidateList),
            ),
          )
      : [];

  if (otherRows.length === 0) {
    return { anchorSlug: anchor.slug, results: [] };
  }

  const maxDiscovery = Math.max(1, ...otherRows.map((r) => Math.max(0, r.project.discoveryScore)));
  const cardMetaMap = await loadProjectCardMetaMap(otherRows.map((r) => r.project.id));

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
        card: toDiscoveryCard(row.project, row.creator, cardMetaMap.get(row.project.id)),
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
