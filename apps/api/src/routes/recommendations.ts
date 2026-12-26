import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  RecommendationQuerySchema,
  RecordInteractionRequestSchema,
  SemanticSearchQuerySchema,
  SemanticSearchRequestSchema,
  SimilarProjectsQuerySchema,
  SlugSchema,
} from "@forkplay/shared";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import {
  getOrCreateRecSessionKey,
  getPersonalizedRecommendations,
  getUserTasteProfile,
  REC_SESSION_COOKIE_NAME,
  recordUserInteraction,
} from "../services/recommendations.js";
import { findSimilarProjects, semanticSearchProjects } from "../services/semantic-search.js";

const SlugParamSchema = z.object({
  slug: SlugSchema,
});

export async function recommendationRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/interactions", async (request, reply) => {
    const caller = await optionalAuth(request);
    const sessionKey = caller ? null : getOrCreateRecSessionKey(request, reply);
    const body = RecordInteractionRequestSchema.parse(request.body);

    return recordUserInteraction({
      userId: caller?.id ?? null,
      sessionKey,
      projectSlug: body.projectSlug,
      eventType: body.eventType,
      active: body.active,
      durationSeconds: body.durationSeconds,
      context: body.context,
      requirePublic: true,
    });
  });

  app.get("/api/recommendations", async (request) => {
    const caller = await optionalAuth(request);
    const sessionKey = request.cookies?.[REC_SESSION_COOKIE_NAME]?.trim() || null;
    const query = RecommendationQuerySchema.parse(request.query);

    return getPersonalizedRecommendations({
      userId: caller?.id ?? null,
      sessionKey,
      limit: query.limit,
      mood: query.mood,
      seedSlug: query.seedSlug,
      diversity: query.diversity,
      context: query.context,
    });
  });

  app.get("/api/users/me/taste-profile", async (request) => {
    const user = await requireAuth(request);
    return getUserTasteProfile(user.id);
  });

  app.get("/api/search/semantic", async (request) => {
    const query = SemanticSearchQuerySchema.parse(request.query);
    return semanticSearchProjects(query);
  });

  app.post("/api/search/semantic", async (request) => {
    const body = SemanticSearchRequestSchema.parse(request.body);
    return semanticSearchProjects(body);
  });

  app.get("/api/projects/:slug/similar", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = SlugParamSchema.parse(request.params);
    const query = SimilarProjectsQuerySchema.parse(request.query);

    return findSimilarProjects({
      slug,
      limit: query.limit,
      viewerUserId: caller?.id ?? null,
      viewerIsModerator: Boolean(caller?.isModerator),
    });
  });
}
