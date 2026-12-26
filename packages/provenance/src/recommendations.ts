import type {
  InteractionEventType,
  RecommendationReason,
  RecommendationReasonCode,
} from "@forkplay/shared";
import {
  computeConceptOverlap,
  cosineSimilarity,
  getConceptLabel,
  l2Normalize,
} from "./semantic.js";

export const RECOMMENDATION_HALF_LIFE_DAYS = 14;
export const COLLABORATIVE_SHRINKAGE_K = 3;
export const RRF_K = 60;

export const INTERACTION_WEIGHTS: Record<InteractionEventType, number> = {
  SUBSCRIBE: 6.0,
  FORK: 5.5,
  DONATE: 4.5,
  BOOKMARK: 3.0,
  LIKE: 2.5,
  PLAY_HEARTBEAT: 1.5, // Base fallback; duration-scaled via computeEffectiveInteractionWeight
  SHARE: 2.0,
  PLAY_START: 1.5,
  SEARCH_CLICK: 1.2,
  VIEW: 0.5,
  DISMISS: -3.5,
};

export interface RecommendationProjectCandidate {
  id: string;
  slug: string;
  title: string;
  creatorId: string;
  creatorName?: string;
  engine: string;
  language: string;
  genre?: string | null;
  discoveryStatus: string;
  discoveryScore: number;
  createdAt: Date | string;
  totalInteractions?: number;
  curatorLists?: readonly string[];
  vector: readonly number[];
  facets?: Record<string, number>;
}

export interface UserInteractionSignal {
  projectId: string;
  eventType: InteractionEventType;
  weight?: number;
  durationSeconds?: number;
  createdAt: Date | string;
}

export interface ForkGraphEdge {
  parentProjectId: string;
  childProjectId: string;
  forkType?: string;
}

export interface CollaborativeInteractionRow {
  actorKey: string;
  projectId: string;
  weight: number;
}

export function computeEffectiveInteractionWeight(
  eventType: InteractionEventType,
  durationSeconds = 0,
): number {
  if (eventType === "PLAY_HEARTBEAT") {
    const safeDuration = Math.max(0, Number.isFinite(durationSeconds) ? durationSeconds : 0);
    return Number(Math.min(4.0, 0.8 + Math.log2(1 + safeDuration / 60)).toFixed(4));
  }
  return INTERACTION_WEIGHTS[eventType];
}

export function decayInteractionWeight(
  weight: number,
  ageDays: number,
  halfLifeDays = RECOMMENDATION_HALF_LIFE_DAYS,
): number {
  const safeAge = Math.max(0, Number.isFinite(ageDays) ? ageDays : 0);
  const decay = Math.pow(2, -safeAge / Math.max(1, halfLifeDays));
  return weight * decay;
}

function toMs(value: Date | string): number {
  if (value instanceof Date) return value.getTime();
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function computeAgeDays(createdAt: Date | string, nowMs: number): number {
  const ts = toMs(createdAt);
  if (ts <= 0) return 0;
  return Math.max(0, (nowMs - ts) / 86_400_000);
}

export interface UserTasteProfileState {
  userVector: number[];
  positiveProjectWeights: Map<string, number>;
  negativeProjectWeights: Map<string, number>;
  dismissedProjectIds: Set<string>;
  engagedProjectIds: Set<string>;
  engineAffinities: Map<string, number>;
  languageAffinities: Map<string, number>;
  genreAffinities: Map<string, number>;
  conceptAffinities: Map<string, number>;
  positiveInteractionCount: number;
}

export function buildUserTasteProfile(params: {
  interactions: readonly UserInteractionSignal[];
  projectsById: ReadonlyMap<string, RecommendationProjectCandidate>;
  moodVector?: readonly number[] | null;
  seedProjectId?: string | null;
  now?: Date | string;
}): UserTasteProfileState {
  const nowMs = params.now ? toMs(params.now) : Date.now();
  const positiveProjectWeights = new Map<string, number>();
  const negativeProjectWeights = new Map<string, number>();
  const dismissedProjectIds = new Set<string>();
  const engagedProjectIds = new Set<string>();
  const engineAffinities = new Map<string, number>();
  const languageAffinities = new Map<string, number>();
  const genreAffinities = new Map<string, number>();
  const conceptAffinities = new Map<string, number>();

  let dim = params.moodVector?.length ?? 0;
  if (dim === 0) {
    for (const proj of params.projectsById.values()) {
      if (proj.vector.length > 0) {
        dim = proj.vector.length;
        break;
      }
    }
  }

  let positiveInteractionCount = 0;

  for (const interaction of params.interactions) {
    const baseWeight =
      interaction.weight !== undefined && Number.isFinite(interaction.weight)
        ? interaction.weight
        : computeEffectiveInteractionWeight(interaction.eventType, interaction.durationSeconds);

    const ageDays = computeAgeDays(interaction.createdAt, nowMs);
    const decayed = decayInteractionWeight(baseWeight, ageDays);

    if (interaction.eventType === "DISMISS" || decayed < 0) {
      if (interaction.eventType === "DISMISS") {
        dismissedProjectIds.add(interaction.projectId);
      }
      const prevNeg = negativeProjectWeights.get(interaction.projectId) ?? 0;
      negativeProjectWeights.set(interaction.projectId, prevNeg + Math.abs(decayed));
      continue;
    }

    positiveInteractionCount += 1;
    if (
      interaction.eventType === "PLAY_START" ||
      interaction.eventType === "PLAY_HEARTBEAT" ||
      interaction.eventType === "SUBSCRIBE"
    ) {
      engagedProjectIds.add(interaction.projectId);
    }

    const prevPos = positiveProjectWeights.get(interaction.projectId) ?? 0;
    positiveProjectWeights.set(interaction.projectId, prevPos + decayed);

    const proj = params.projectsById.get(interaction.projectId);
    if (proj) {
      engineAffinities.set(proj.engine, (engineAffinities.get(proj.engine) ?? 0) + decayed);
      languageAffinities.set(proj.language, (languageAffinities.get(proj.language) ?? 0) + decayed);
      if (proj.genre) {
        genreAffinities.set(proj.genre, (genreAffinities.get(proj.genre) ?? 0) + decayed);
      }
      if (proj.facets) {
        for (const [concept, val] of Object.entries(proj.facets)) {
          conceptAffinities.set(
            concept,
            (conceptAffinities.get(concept) ?? 0) + decayed * Math.max(0, val),
          );
        }
      }
    }
  }

  // Optional seed project acts as strong contextual anchor
  if (params.seedProjectId) {
    const seedProj = params.projectsById.get(params.seedProjectId);
    if (seedProj) {
      positiveProjectWeights.set(seedProj.id, (positiveProjectWeights.get(seedProj.id) ?? 0) + 5.0);
      if (seedProj.facets) {
        for (const [concept, val] of Object.entries(seedProj.facets)) {
          conceptAffinities.set(
            concept,
            (conceptAffinities.get(concept) ?? 0) + 5.0 * Math.max(0, val),
          );
        }
      }
    }
  }

  const rawVec = new Array<number>(dim).fill(0);
  if (dim > 0) {
    for (const [projectId, weight] of positiveProjectWeights.entries()) {
      const proj = params.projectsById.get(projectId);
      if (!proj || proj.vector.length !== dim) continue;
      for (let i = 0; i < dim; i += 1) {
        rawVec[i] = (rawVec[i] ?? 0) + weight * (proj.vector[i] ?? 0);
      }
    }

    for (const [projectId, negWeight] of negativeProjectWeights.entries()) {
      const proj = params.projectsById.get(projectId);
      if (!proj || proj.vector.length !== dim) continue;
      for (let i = 0; i < dim; i += 1) {
        rawVec[i] = (rawVec[i] ?? 0) - 0.35 * negWeight * (proj.vector[i] ?? 0);
      }
    }

    if (params.moodVector && params.moodVector.length === dim) {
      const moodBoost = positiveInteractionCount === 0 ? 1.0 : 3.5;
      for (let i = 0; i < dim; i += 1) {
        rawVec[i] = (rawVec[i] ?? 0) + moodBoost * (params.moodVector[i] ?? 0);
      }
    }
  }

  return {
    userVector: l2Normalize(rawVec),
    positiveProjectWeights,
    negativeProjectWeights,
    dismissedProjectIds,
    engagedProjectIds,
    engineAffinities,
    languageAffinities,
    genreAffinities,
    conceptAffinities,
    positiveInteractionCount,
  };
}

/**
 * Channel 1: Dense Semantic Taste Vector scoring.
 */
export function scoreSemanticTasteChannel(params: {
  candidates: readonly RecommendationProjectCandidate[];
  taste: UserTasteProfileState;
  moodFacets?: Record<string, number>;
}): Map<string, { score: number; matchedConcepts: string[] }> {
  const result = new Map<string, { score: number; matchedConcepts: string[] }>();

  const userFacets: Record<string, number> = { ...(params.moodFacets ?? {}) };
  for (const [concept, weight] of params.taste.conceptAffinities.entries()) {
    userFacets[concept] = (userFacets[concept] ?? 0) + weight;
  }

  const hasUserVector = params.taste.userVector.some((v) => Math.abs(v) > 1e-6);

  for (const cand of params.candidates) {
    if (!hasUserVector) {
      result.set(cand.id, { score: 0, matchedConcepts: [] });
      continue;
    }

    const rawCos = cosineSimilarity(params.taste.userVector, cand.vector);
    const cosNormalized = Math.max(0, rawCos);
    const { overlapScore, matchedConcepts } = computeConceptOverlap(userFacets, cand.facets ?? {});

    const score = Number((0.82 * cosNormalized + 0.18 * overlapScore).toFixed(6));
    result.set(cand.id, { score, matchedConcepts });
  }

  return result;
}

export interface GraphProximitySignal {
  score: number;
  relationType: "FORK_LINEAGE" | "CREATOR_AFFINITY" | "CURATOR_PICK" | null;
  anchorProjectTitle: string | null;
  curatorListName: string | null;
}

/**
 * Channel 2: Provenance / Fork-Lineage, Creator & Curation Graph Proximity.
 */
export function scoreGraphProximityChannel(params: {
  candidates: readonly RecommendationProjectCandidate[];
  projectsById: ReadonlyMap<string, RecommendationProjectCandidate>;
  forkEdges: readonly ForkGraphEdge[];
  positiveProjectWeights: ReadonlyMap<string, number>;
}): Map<string, GraphProximitySignal> {
  const parentsOf = new Map<string, Set<string>>();
  const childrenOf = new Map<string, Set<string>>();

  for (const edge of params.forkEdges) {
    if (!parentsOf.has(edge.childProjectId)) parentsOf.set(edge.childProjectId, new Set());
    parentsOf.get(edge.childProjectId)!.add(edge.parentProjectId);

    if (!childrenOf.has(edge.parentProjectId)) childrenOf.set(edge.parentProjectId, new Set());
    childrenOf.get(edge.parentProjectId)!.add(edge.childProjectId);
  }

  const result = new Map<string, GraphProximitySignal>();

  for (const cand of params.candidates) {
    let totalScore = 0;
    let bestLineageScore = 0;
    let bestLineageAnchor: string | null = null;
    let bestCreatorScore = 0;
    let bestCreatorAnchor: string | null = null;
    let bestCuratorScore = 0;
    let bestCuratorList: string | null = null;

    const candParents = parentsOf.get(cand.id) ?? new Set<string>();
    const candChildren = childrenOf.get(cand.id) ?? new Set<string>();
    const candCuratorSet = new Set(cand.curatorLists ?? []);

    for (const [anchorId, anchorWeight] of params.positiveProjectWeights.entries()) {
      if (anchorId === cand.id || anchorWeight <= 0) continue;
      const anchor = params.projectsById.get(anchorId);
      if (!anchor) continue;

      const anchorParents = parentsOf.get(anchorId) ?? new Set<string>();

      // Direct parent or direct child: +1.0
      const isDirectFork = candParents.has(anchorId) || candChildren.has(anchorId);
      let hopWeight = 0;

      if (isDirectFork) {
        hopWeight = 1.0;
      } else {
        // Sibling fork (shared parent) or 2-hop ancestor/descendant: +0.65
        let isTwoHopOrSibling = false;
        for (const p of candParents) {
          if (anchorParents.has(p) || (parentsOf.get(p)?.has(anchorId) ?? false)) {
            isTwoHopOrSibling = true;
            break;
          }
        }
        if (!isTwoHopOrSibling) {
          for (const c of candChildren) {
            if (childrenOf.get(c)?.has(anchorId) ?? false) {
              isTwoHopOrSibling = true;
              break;
            }
          }
        }
        if (isTwoHopOrSibling) {
          hopWeight = 0.65;
        }
      }

      if (hopWeight > 0) {
        const contrib = hopWeight * anchorWeight;
        totalScore += contrib;
        if (contrib > bestLineageScore) {
          bestLineageScore = contrib;
          bestLineageAnchor = anchor.title;
        }
      }

      // Same creator as positively-engaged game: +0.70
      if (anchor.creatorId === cand.creatorId) {
        const contrib = 0.7 * anchorWeight;
        totalScore += contrib;
        if (contrib > bestCreatorScore) {
          bestCreatorScore = contrib;
          bestCreatorAnchor = anchor.creatorName ?? anchor.title;
        }
      }

      // Co-curated in same curation list: +0.55
      if (candCuratorSet.size > 0 && anchor.curatorLists?.length) {
        for (const listName of anchor.curatorLists) {
          if (candCuratorSet.has(listName)) {
            const contrib = 0.55 * anchorWeight;
            totalScore += contrib;
            if (contrib > bestCuratorScore) {
              bestCuratorScore = contrib;
              bestCuratorList = listName;
            }
            break;
          }
        }
      }
    }

    let relationType: GraphProximitySignal["relationType"] = null;
    let anchorProjectTitle: string | null = null;
    let curatorListName: string | null = null;

    if (
      bestLineageScore >= bestCreatorScore &&
      bestLineageScore >= bestCuratorScore &&
      bestLineageScore > 0
    ) {
      relationType = "FORK_LINEAGE";
      anchorProjectTitle = bestLineageAnchor;
    } else if (bestCreatorScore >= bestCuratorScore && bestCreatorScore > 0) {
      relationType = "CREATOR_AFFINITY";
      anchorProjectTitle = bestCreatorAnchor;
    } else if (bestCuratorScore > 0) {
      relationType = "CURATOR_PICK";
      curatorListName = bestCuratorList;
    }

    result.set(cand.id, {
      score: Number(totalScore.toFixed(6)),
      relationType,
      anchorProjectTitle,
      curatorListName,
    });
  }

  return result;
}

export interface CollaborativeSignal {
  score: number;
  anchorProjectTitle: string | null;
}

/**
 * Channel 3: Item-Item Collaborative Filtering with Bayesian shrinkage
 * `shrink(i, j) = |Ui ∩ Uj| / (|Ui ∩ Uj| + 3)`.
 */
export function scoreCollaborativeChannel(params: {
  candidates: readonly RecommendationProjectCandidate[];
  projectsById: ReadonlyMap<string, RecommendationProjectCandidate>;
  collaborativeRows: readonly CollaborativeInteractionRow[];
  positiveProjectWeights: ReadonlyMap<string, number>;
  negativeProjectWeights: ReadonlyMap<string, number>;
}): Map<string, CollaborativeSignal> {
  // Build item -> Map<actorKey, weight> and item norms
  const itemActorWeights = new Map<string, Map<string, number>>();
  for (const row of params.collaborativeRows) {
    if (row.weight <= 0) continue;
    let actorMap = itemActorWeights.get(row.projectId);
    if (!actorMap) {
      actorMap = new Map<string, number>();
      itemActorWeights.set(row.projectId, actorMap);
    }
    actorMap.set(row.actorKey, (actorMap.get(row.actorKey) ?? 0) + row.weight);
  }

  const itemNorms = new Map<string, number>();
  for (const [projectId, actorMap] of itemActorWeights.entries()) {
    let normSq = 0;
    for (const w of actorMap.values()) {
      normSq += w * w;
    }
    itemNorms.set(projectId, Math.sqrt(normSq));
  }

  const itemSimCache = new Map<string, number>();
  const getItemCfSimilarity = (itemA: string, itemB: string): number => {
    if (itemA === itemB) return 0;
    const key = itemA < itemB ? `${itemA}:${itemB}` : `${itemB}:${itemA}`;
    const cached = itemSimCache.get(key);
    if (cached !== undefined) return cached;

    const mapA = itemActorWeights.get(itemA);
    const mapB = itemActorWeights.get(itemB);
    const normA = itemNorms.get(itemA) ?? 0;
    const normB = itemNorms.get(itemB) ?? 0;

    if (!mapA || !mapB || normA <= 1e-9 || normB <= 1e-9) {
      itemSimCache.set(key, 0);
      return 0;
    }

    let dot = 0;
    let overlapCount = 0;
    const [smaller, larger] = mapA.size <= mapB.size ? [mapA, mapB] : [mapB, mapA];

    for (const [actorKey, wSmall] of smaller.entries()) {
      const wLarge = larger.get(actorKey);
      if (wLarge !== undefined) {
        overlapCount += 1;
        dot += wSmall * wLarge;
      }
    }

    if (overlapCount === 0 || dot <= 0) {
      itemSimCache.set(key, 0);
      return 0;
    }

    const rawCos = dot / (normA * normB);
    const shrinkage = overlapCount / (overlapCount + COLLABORATIVE_SHRINKAGE_K);
    const sim = rawCos * shrinkage;
    itemSimCache.set(key, sim);
    return sim;
  };

  const result = new Map<string, CollaborativeSignal>();

  for (const cand of params.candidates) {
    let score = 0;
    let bestAnchorContrib = 0;
    let bestAnchorTitle: string | null = null;

    for (const [posId, posWeight] of params.positiveProjectWeights.entries()) {
      if (posId === cand.id || posWeight <= 0) continue;
      const sim = getItemCfSimilarity(posId, cand.id);
      if (sim > 0) {
        const contrib = posWeight * sim;
        score += contrib;
        if (contrib > bestAnchorContrib) {
          bestAnchorContrib = contrib;
          bestAnchorTitle = params.projectsById.get(posId)?.title ?? null;
        }
      }
    }

    for (const [negId] of params.negativeProjectWeights.entries()) {
      if (negId === cand.id) continue;
      const sim = getItemCfSimilarity(negId, cand.id);
      if (sim > 0) {
        score -= 0.5 * sim;
      }
    }

    result.set(cand.id, {
      score: Number(Math.max(0, score).toFixed(6)),
      anchorProjectTitle: bestAnchorTitle,
    });
  }

  return result;
}

export interface MomentumExplorationSignal {
  score: number;
  qualityComponent: number;
  freshnessComponent: number;
  explorationComponent: number;
}

/**
 * Channel 4: Anti-Slop Quality Momentum + Freshness + UCB Cold-Start Exploration.
 */
export function scoreMomentumAndExplorationChannel(params: {
  candidates: readonly RecommendationProjectCandidate[];
  now?: Date | string;
}): Map<string, MomentumExplorationSignal> {
  const nowMs = params.now ? toMs(params.now) : Date.now();
  const maxDiscovery = Math.max(1, ...params.candidates.map((c) => Math.max(0, c.discoveryScore)));

  const result = new Map<string, MomentumExplorationSignal>();
  for (const cand of params.candidates) {
    const qualityComponent = Math.max(0, cand.discoveryScore) / maxDiscovery;
    const ageDays = computeAgeDays(cand.createdAt, nowMs);
    const freshnessComponent = Math.exp(-ageDays / 45);
    const interactions = Math.max(0, cand.totalInteractions ?? 0);
    const explorationComponent = 0.25 / Math.sqrt(1 + interactions);

    const score = Number(
      (
        0.62 * qualityComponent +
        0.23 * freshnessComponent +
        0.15 * (explorationComponent / 0.25)
      ).toFixed(6),
    );
    result.set(cand.id, {
      score,
      qualityComponent: Number(qualityComponent.toFixed(4)),
      freshnessComponent: Number(freshnessComponent.toFixed(4)),
      explorationComponent: Number(explorationComponent.toFixed(4)),
    });
  }

  return result;
}

export interface RankRecommendationsInput {
  candidates: readonly RecommendationProjectCandidate[];
  userInteractions: readonly UserInteractionSignal[];
  forkEdges: readonly ForkGraphEdge[];
  collaborativeRows: readonly CollaborativeInteractionRow[];
  limit?: number;
  diversity?: number; // [0..1], default 0.5
  context?: "home" | "play_next" | "similar";
  moodVector?: readonly number[] | null;
  moodFacets?: Record<string, number>;
  seedProjectId?: string | null;
  now?: Date | string;
}

export interface RankedRecommendationOutput {
  project: RecommendationProjectCandidate;
  score: number;
  channels: {
    semantic: number;
    graph: number;
    collaborative: number;
    momentum: number;
  };
  matchedConcepts: string[];
  reasons: RecommendationReason[];
}

export interface RankedRecommendationsResult {
  items: RankedRecommendationOutput[];
  profileSummary: {
    mode: "personalized" | "session" | "cold_start";
    interactionCount: number;
    topConcepts: string[];
    topEngines: string[];
    topGenres: string[];
  };
}

function buildRankMap(entries: Array<{ id: string; value: number }>): Map<string, number> {
  const sorted = [...entries].sort((a, b) => b.value - a.value);
  const rankMap = new Map<string, number>();
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i]!;
    // Zero-signal candidates share tail rank so tie-breaking doesn't fabricate channel preference
    if (entry.value <= 0) {
      rankMap.set(entry.id, sorted.length);
    } else {
      rankMap.set(entry.id, i + 1);
    }
  }
  return rankMap;
}

/**
 * Full 2-Stage SOTA Hybrid Recommendation Pipeline:
 * 1. 4-channel candidate scoring (Semantic Taste, Fork/Creator/Curator Graph, Shrinkage CF, Quality+UCB Momentum)
 * 2. Reciprocal Rank Fusion (k=60), contextual cross-feature calibration, DISMISS exclusion,
 *    MMR + creator-cap diversification, and structured explainable reasons.
 */
export function rankRecommendations(input: RankRecommendationsInput): RankedRecommendationsResult {
  const limit = Math.max(1, Math.min(50, input.limit ?? 12));
  const diversity = Math.max(0, Math.min(1, input.diversity ?? 0.5));
  const context = input.context ?? "home";
  const nowMs = input.now ? toMs(input.now) : Date.now();

  const projectsById = new Map<string, RecommendationProjectCandidate>();
  for (const cand of input.candidates) {
    projectsById.set(cand.id, cand);
  }

  const taste = buildUserTasteProfile({
    interactions: input.userInteractions,
    projectsById,
    moodVector: input.moodVector,
    seedProjectId: input.seedProjectId,
    now: new Date(nowMs),
  });

  // Strict public-only + DISMISS exclusion (+ exclude seed project in "similar" context)
  const eligible = input.candidates.filter((cand) => {
    if (cand.discoveryStatus !== "PUBLIC") return false;
    if (taste.dismissedProjectIds.has(cand.id)) return false;
    if (context === "similar" && input.seedProjectId && cand.id === input.seedProjectId) {
      return false;
    }
    return true;
  });

  const topConcepts = [...taste.conceptAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([c]) => c);
  const topEngines = [...taste.engineAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([e]) => e);
  const topGenres = [...taste.genreAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([g]) => g);

  const isColdStart = taste.positiveInteractionCount === 0 && !input.seedProjectId;

  if (eligible.length === 0) {
    return {
      items: [],
      profileSummary: {
        mode: isColdStart ? "cold_start" : "personalized",
        interactionCount: taste.positiveInteractionCount,
        topConcepts,
        topEngines,
        topGenres,
      },
    };
  }

  const semanticMap = scoreSemanticTasteChannel({
    candidates: eligible,
    taste,
    moodFacets: input.moodFacets,
  });
  const graphMap = scoreGraphProximityChannel({
    candidates: eligible,
    projectsById,
    forkEdges: input.forkEdges,
    positiveProjectWeights: taste.positiveProjectWeights,
  });
  const cfMap = scoreCollaborativeChannel({
    candidates: eligible,
    projectsById,
    collaborativeRows: input.collaborativeRows,
    positiveProjectWeights: taste.positiveProjectWeights,
    negativeProjectWeights: taste.negativeProjectWeights,
  });
  const momentumMap = scoreMomentumAndExplorationChannel({
    candidates: eligible,
    now: new Date(nowMs),
  });

  const rankSem = buildRankMap(
    eligible.map((c) => ({ id: c.id, value: semanticMap.get(c.id)?.score ?? 0 })),
  );
  const rankGraph = buildRankMap(
    eligible.map((c) => ({ id: c.id, value: graphMap.get(c.id)?.score ?? 0 })),
  );
  const rankCf = buildRankMap(
    eligible.map((c) => ({ id: c.id, value: cfMap.get(c.id)?.score ?? 0 })),
  );
  const rankMom = buildRankMap(
    eligible.map((c) => ({ id: c.id, value: momentumMap.get(c.id)?.score ?? 0 })),
  );

  const weights = isColdStart
    ? {
        semantic: input.moodVector ? 1.85 : 0.2,
        graph: 0.3,
        cf: 0.2,
        momentum: input.moodVector ? 1.0 : 1.6,
      }
    : {
        semantic: input.moodVector ? 1.65 : 1.35,
        graph: 1.15,
        cf: 1.25,
        momentum: input.moodVector ? 0.8 : 0.9,
      };

  const maxRrf = (weights.semantic + weights.graph + weights.cf + weights.momentum) / (RRF_K + 1);

  const topEngineSet = new Set(topEngines.slice(0, 2));
  const topLanguageSet = new Set(
    [...taste.languageAffinities.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([l]) => l),
  );

  interface ScoredCandidate {
    project: RecommendationProjectCandidate;
    normScore: number;
    rawScore: number;
    channels: {
      semantic: number;
      graph: number;
      collaborative: number;
      momentum: number;
    };
    matchedConcepts: string[];
    reasons: RecommendationReason[];
  }

  const scoredPool: ScoredCandidate[] = eligible.map((cand) => {
    const semSig = semanticMap.get(cand.id) ?? { score: 0, matchedConcepts: [] };
    const grSig = graphMap.get(cand.id) ?? {
      score: 0,
      relationType: null,
      anchorProjectTitle: null,
      curatorListName: null,
    };
    const cfSig = cfMap.get(cand.id) ?? { score: 0, anchorProjectTitle: null };
    const momSig = momentumMap.get(cand.id) ?? {
      score: 0,
      qualityComponent: 0,
      freshnessComponent: 0,
      explorationComponent: 0,
    };

    const rrfScore =
      weights.semantic / (RRF_K + (rankSem.get(cand.id) ?? eligible.length)) +
      weights.graph / (RRF_K + (rankGraph.get(cand.id) ?? eligible.length)) +
      weights.cf / (RRF_K + (rankCf.get(cand.id) ?? eligible.length)) +
      weights.momentum / (RRF_K + (rankMom.get(cand.id) ?? eligible.length));

    let blended = rrfScore / maxRrf;

    // Contextual cross-feature adjustments
    if (!isColdStart && (topEngineSet.has(cand.engine) || topLanguageSet.has(cand.language))) {
      blended += 0.08;
    }

    if (context !== "play_next" && taste.engagedProjectIds.has(cand.id)) {
      blended *= 0.85;
    }

    const reasons: Array<RecommendationReason & { _priority: number }> = [];

    if (grSig.score > 0 && grSig.relationType) {
      if (grSig.relationType === "FORK_LINEAGE" && grSig.anchorProjectTitle) {
        reasons.push({
          code: "FORK_LINEAGE",
          label: `Fork lineage connected to ${grSig.anchorProjectTitle}`,
          weight: Number(Math.min(1, grSig.score / 5).toFixed(3)),
          _priority: grSig.score * 1.15,
        });
      } else if (grSig.relationType === "CREATOR_AFFINITY" && grSig.anchorProjectTitle) {
        reasons.push({
          code: "CREATOR_AFFINITY",
          label: `More from ${cand.creatorName ?? grSig.anchorProjectTitle}`,
          weight: Number(Math.min(1, grSig.score / 5).toFixed(3)),
          _priority: grSig.score,
        });
      } else if (grSig.relationType === "CURATOR_PICK" && grSig.curatorListName) {
        reasons.push({
          code: "CURATOR_PICK",
          label: `Co-curated in ${grSig.curatorListName}`,
          weight: Number(Math.min(1, grSig.score / 5).toFixed(3)),
          _priority: grSig.score * 0.95,
        });
      }
    }

    if (semSig.score > 0.12) {
      const conceptLabels = semSig.matchedConcepts.slice(0, 2).map(getConceptLabel);
      const label =
        conceptLabels.length > 0
          ? `Matches your taste in ${conceptLabels.join(" & ")}`
          : `Matches your preferred ${cand.genre ?? cand.engine} style`;
      reasons.push({
        code: "SEMANTIC_MATCH",
        label,
        weight: Number(Math.min(1, semSig.score).toFixed(3)),
        _priority: semSig.score * 1.25,
      });
    }

    if (cfSig.score > 0.05 && cfSig.anchorProjectTitle) {
      reasons.push({
        code: "COLLABORATIVE_FILTER",
        label: `Popular with players who enjoyed ${cfSig.anchorProjectTitle}`,
        weight: Number(Math.min(1, cfSig.score / 3).toFixed(3)),
        _priority: cfSig.score * 1.1,
      });
    }

    if (momSig.qualityComponent >= 0.45) {
      reasons.push({
        code: "TRENDING_QUALITY",
        label: "High verified retention & active patrons",
        weight: momSig.qualityComponent,
        _priority: momSig.qualityComponent * (isColdStart ? 1.4 : 0.65),
      });
    }

    if (momSig.freshnessComponent >= 0.5 || momSig.explorationComponent >= 0.18) {
      reasons.push({
        code: "FRESH_EXPLORATION",
        label: "New & under-explored open-source release",
        weight: Number(
          Math.max(momSig.freshnessComponent, momSig.explorationComponent * 3).toFixed(3),
        ),
        _priority: momSig.freshnessComponent * (isColdStart ? 1.1 : 0.45),
      });
    }

    if (reasons.length === 0) {
      const fallbackCode: RecommendationReasonCode =
        cand.curatorLists && cand.curatorLists.length > 0 ? "CURATOR_PICK" : "TRENDING_QUALITY";
      reasons.push({
        code: fallbackCode,
        label:
          fallbackCode === "CURATOR_PICK"
            ? `Backed by ${cand.curatorLists?.[0] ?? "community"} curators`
            : "Verified open-source game on ForkPlay",
        weight: Number(Math.max(0.2, momSig.score).toFixed(3)),
        _priority: 0.2,
      });
    }

    reasons.sort((a, b) => b._priority - a._priority);
    const topReasons: RecommendationReason[] = reasons
      .slice(0, 3)
      .map(({ code, label, weight }) => ({ code, label, weight }));

    return {
      project: cand,
      normScore: Math.max(0, Math.min(1, blended)),
      rawScore: Number(blended.toFixed(6)),
      channels: {
        semantic: Number(semSig.score.toFixed(4)),
        graph: Number(Math.min(1, grSig.score / 5).toFixed(4)),
        collaborative: Number(Math.min(1, cfSig.score / 3).toFixed(4)),
        momentum: Number(momSig.score.toFixed(4)),
      },
      matchedConcepts: semSig.matchedConcepts.slice(0, 6),
      reasons: topReasons,
    };
  });

  // Normalize scores to [0..1] across pool for stable MMR tradeoff
  const maxPoolScore = Math.max(1e-6, ...scoredPool.map((s) => s.normScore));
  for (const s of scoredPool) {
    s.normScore = s.normScore / maxPoolScore;
  }

  // Stage 2: MMR + Creator-Cap Re-Ranking
  const lambda = 1 - 0.35 * diversity;
  const remaining = [...scoredPool].sort((a, b) => b.normScore - a.normScore);
  const selected: RankedRecommendationOutput[] = [];
  const creatorCounts = new Map<string, number>();

  while (selected.length < limit && remaining.length > 0) {
    let bestIdx = 0;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i]!;
      let maxSim = 0;
      for (const picked of selected) {
        const sim = Math.max(0, cosineSimilarity(cand.project.vector, picked.project.vector));
        if (sim > maxSim) maxSim = sim;
      }

      const creatorCount = creatorCounts.get(cand.project.creatorId) ?? 0;
      const creatorPenalty = 0.12 * creatorCount;
      const mmr = lambda * cand.normScore - (1 - lambda) * maxSim - creatorPenalty;

      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    if (!chosen) break;

    creatorCounts.set(
      chosen.project.creatorId,
      (creatorCounts.get(chosen.project.creatorId) ?? 0) + 1,
    );

    selected.push({
      project: chosen.project,
      score: Number(chosen.normScore.toFixed(4)),
      channels: chosen.channels,
      matchedConcepts: chosen.matchedConcepts,
      reasons: chosen.reasons,
    });
  }

  return {
    items: selected,
    profileSummary: {
      mode: isColdStart ? "cold_start" : "personalized",
      interactionCount: taste.positiveInteractionCount,
      topConcepts,
      topEngines,
      topGenres,
    },
  };
}

export function summarizeTasteProfile(params: {
  interactions: readonly UserInteractionSignal[];
  projectsById: ReadonlyMap<string, RecommendationProjectCandidate>;
  now?: Date | string;
}) {
  const taste = buildUserTasteProfile({
    interactions: params.interactions,
    projectsById: params.projectsById,
    now: params.now,
  });

  const topEngines = [...taste.engineAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, weight]) => ({ name, weight: Number(weight.toFixed(3)) }));

  const topGenres = [...taste.genreAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, weight]) => ({ name, weight: Number(weight.toFixed(3)) }));

  const topConcepts = [...taste.conceptAffinities.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([concept, weight]) => ({
      concept,
      label: getConceptLabel(concept),
      weight: Number(weight.toFixed(3)),
    }));

  const positiveAnchors = [...taste.positiveProjectWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([projectId, weight]) => {
      const p = params.projectsById.get(projectId);
      return {
        projectSlug: p?.slug ?? projectId,
        title: p?.title ?? projectId,
        weight: Number(weight.toFixed(3)),
      };
    });

  const dismissedSlugs = [...taste.dismissedProjectIds].map(
    (id) => params.projectsById.get(id)?.slug ?? id,
  );

  return {
    interactionCount: taste.positiveInteractionCount,
    topEngines,
    topGenres,
    topConcepts,
    positiveAnchors,
    dismissedSlugs,
  };
}
