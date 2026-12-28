import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ApiErrorCode, SlugSchema } from "@forkplay/shared";
import { optionalAuth, requireAuth } from "../services/auth/session.js";
import { getOrComputeForkDiff } from "../services/fork-diff.js";
import { AppError } from "../utils/errors.js";
import { assertProjectVisibleToCaller, getProjectBySlugOrThrow } from "./helpers.js";

const SlugParamSchema = z.object({
  slug: SlugSchema,
});

const REFRESH_RATE_WINDOW_MS = 60_000;
const REFRESH_RATE_MAX = 5;
const MAX_RATE_ENTRIES = 1_000;
const refreshRateBuckets = new Map<string, number[]>();

export function resetForkDiffRefreshRateLimits(): void {
  refreshRateBuckets.clear();
}

function enforceForkDiffRefreshRateLimit(userId: string, slug: string): void {
  const now = Date.now();
  const cutoff = now - REFRESH_RATE_WINDOW_MS;
  const key = `${userId}:${slug}`;

  if (refreshRateBuckets.size >= MAX_RATE_ENTRIES && !refreshRateBuckets.has(key)) {
    for (const [k, stamps] of refreshRateBuckets.entries()) {
      const fresh = stamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        refreshRateBuckets.delete(k);
      } else {
        refreshRateBuckets.set(k, fresh);
      }
    }
    if (refreshRateBuckets.size >= MAX_RATE_ENTRIES) {
      const oldest = refreshRateBuckets.keys().next().value;
      if (oldest !== undefined) refreshRateBuckets.delete(oldest);
    }
  }

  const recent = (refreshRateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= REFRESH_RATE_MAX) {
    throw new AppError(
      429,
      "RATE_LIMIT_EXCEEDED",
      `Too many fork-diff refresh requests; limit is ${REFRESH_RATE_MAX} per minute`,
    );
  }
  recent.push(now);
  refreshRateBuckets.set(key, recent);
}

export async function forkDiffRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/projects/:slug/fork-diff", async (request) => {
    const { slug } = SlugParamSchema.parse(request.params);
    const caller = await optionalAuth(request);

    return getOrComputeForkDiff(slug, { viewer: caller });
  });

  app.post("/api/projects/:slug/fork-diff/refresh", async (request) => {
    const user = await requireAuth(request);
    const { slug } = SlugParamSchema.parse(request.params);
    const project = await getProjectBySlugOrThrow(slug);

    assertProjectVisibleToCaller(project, user);

    if (project.creatorId !== user.id && !user.isModerator) {
      throw new AppError(
        403,
        ApiErrorCode.FORBIDDEN,
        "Only the project creator or a moderator can refresh fork diff",
      );
    }

    enforceForkDiffRefreshRateLimit(user.id, slug);

    return getOrComputeForkDiff(slug, { forceRefresh: true, viewer: user });
  });
}
