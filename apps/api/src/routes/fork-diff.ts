import type { FastifyInstance } from "fastify";
import { ApiErrorCode } from "@forkplay/shared";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { getOrComputeForkDiff } from "../services/fork-diff.js";
import { AppError } from "../utils/errors.js";
import { getProjectBySlugOrThrow } from "./helpers.js";

export async function forkDiffRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/fork-diff", async (request) => {
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.discoveryStatus === "DRAFT") {
      const caller = await optionalAuth(request);
      const allowed = Boolean(caller && (caller.isModerator || caller.id === project.creatorId));
      if (!allowed) {
        throw new AppError(404, ApiErrorCode.NOT_FOUND, `Project "${slug}" not found`);
      }
    }

    return getOrComputeForkDiff(slug);
  });

  app.post("/api/projects/:slug/fork-diff/refresh", async (request) => {
    const user = await requireAuth(request);
    const { slug } = request.params as { slug: string };
    const project = await getProjectBySlugOrThrow(slug);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can refresh fork diff",
      );
    }

    return getOrComputeForkDiff(slug, { forceRefresh: true });
  });
}
