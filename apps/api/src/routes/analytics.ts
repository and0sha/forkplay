import type { FastifyInstance } from "fastify";
import { AnalyticsQuerySchema } from "@forkplay/shared";
import { getCreatorAnalytics, getProjectAnalytics } from "../services/analytics.js";
import { optionalAuth } from "../services/auth/session.js";

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/analytics", async (request) => {
    const caller = await optionalAuth(request);
    const { slug } = request.params as { slug: string };
    const query = AnalyticsQuerySchema.parse(request.query);

    return getProjectAnalytics({
      slug,
      window: query.window,
      caller: caller ? { id: caller.id, isModerator: caller.isModerator } : null,
    });
  });

  app.get("/api/analytics/creator/:handleOrId", async (request) => {
    const caller = await optionalAuth(request);
    const { handleOrId } = request.params as { handleOrId: string };
    const query = AnalyticsQuerySchema.parse(request.query);

    return getCreatorAnalytics({
      handleOrId,
      window: query.window,
      caller: caller ? { id: caller.id, isModerator: caller.isModerator } : null,
    });
  });
}
