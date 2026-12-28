import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { eq, ilike, or, sql } from "drizzle-orm";
import {
  ApiErrorCode,
  DevLoginRequestSchema,
  SiweVerifyRequestSchema,
  UpdateMeRequestSchema,
} from "@forkplay/shared";
import { env } from "../config/env.js";
import { db, users } from "../db/index.js";
import {
  clearSessionCookie,
  constantTimeTokenEqual,
  createDesktopToken,
  createSessionToken,
  CSRF_COOKIE_NAME,
  issueSiweNonce,
  optionalAuth,
  requireAuth,
  SESSION_COOKIE_NAME,
  setCsrfCookie,
  setSessionCookie,
  SIWE_NONCE_COOKIE_NAME,
  toUserSummary,
  verifySiweSignature,
} from "../services/auth/session.js";
import { AppError } from "../utils/errors.js";

const GITHUB_OAUTH_STATE_COOKIE = "forkplay_gh_state";

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/auth/csrf", async (request, reply) => {
    const existing = request.cookies?.[CSRF_COOKIE_NAME];
    if (existing && /^[a-fA-F0-9]{64}$/.test(existing)) {
      return { csrfToken: existing };
    }
    const csrfToken = setCsrfCookie(reply);
    return { csrfToken };
  });
  app.post("/api/auth/siwe/nonce", async (_request, reply) => {
    const issued = await issueSiweNonce();
    reply.setCookie(SIWE_NONCE_COOKIE_NAME, issued.nonce, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: env.NODE_ENV === "production",
      maxAge: 600,
    });
    return issued;
  });

  app.post("/api/auth/siwe/verify", async (request, reply) => {
    const body = SiweVerifyRequestSchema.parse(request.body);
    const cookieNonce = request.cookies?.[SIWE_NONCE_COOKIE_NAME] ?? null;

    const { address } = await verifySiweSignature({
      message: body.message,
      signature: body.signature as `0x${string}`,
      cookieNonce,
    });

    const normalizedWallet = address.toLowerCase();
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.walletAddress, normalizedWallet))
      .limit(1);

    let user = existing;
    if (!user) {
      const shortAddr = `${normalizedWallet.slice(0, 6)}...${normalizedWallet.slice(-4)}`;
      const [created] = await db
        .insert(users)
        .values({
          walletAddress: normalizedWallet,
          displayName: shortAddr,
        })
        .returning();
      user = created;
    }

    if (!user) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to upsert SIWE user");
    }

    const token = createSessionToken(user.id, user.tokenVersion);
    setSessionCookie(reply, token);
    reply.clearCookie(SIWE_NONCE_COOKIE_NAME, { path: "/", sameSite: "lax" });

    return {
      user: toUserSummary(user),
      token,
    };
  });

  app.get("/api/auth/github", async (_request, reply) => {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "GitHub OAuth is not configured on this server (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET unset).",
      );
    }

    const state = randomBytes(16).toString("hex");
    reply.setCookie(GITHUB_OAUTH_STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: env.NODE_ENV === "production",
      maxAge: 600,
    });

    const redirectUri = `${env.API_PUBLIC_URL}/api/auth/github/callback`;
    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", "read:user");
    authUrl.searchParams.set("state", state);

    return reply.redirect(authUrl.toString());
  });

  app.get("/api/auth/github/callback", async (request, reply) => {
    if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
      throw new AppError(
        501,
        ApiErrorCode.NOT_CONFIGURED,
        "GitHub OAuth is not configured on this server (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET unset).",
      );
    }

    const query = request.query as { code?: string; state?: string };
    const expectedState = request.cookies?.[GITHUB_OAUTH_STATE_COOKIE];
    if (
      !query.code ||
      !query.state ||
      !expectedState ||
      !constantTimeTokenEqual(query.state, expectedState)
    ) {
      throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "Invalid GitHub OAuth state");
    }

    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code: query.code,
      }),
    });

    const tokenJson = (await tokenRes.json()) as { access_token?: string };
    if (!tokenJson.access_token) {
      throw new AppError(401, ApiErrorCode.UNAUTHORIZED, "Failed to exchange GitHub OAuth code");
    }

    const ghUserRes = await fetch("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${tokenJson.access_token}`,
        accept: "application/vnd.github+json",
      },
    });
    const ghUser = (await ghUserRes.json()) as {
      id: number;
      login: string;
      name?: string | null;
      avatar_url?: string | null;
    };

    if (!ghUser.id || !ghUser.login) {
      throw new AppError(401, ApiErrorCode.UNAUTHORIZED, "GitHub user profile missing id/login");
    }

    const immutableGithubId = String(ghUser.id);
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.githubId, immutableGithubId))
      .limit(1);

    let user = existing;
    if (user) {
      if (
        user.githubLogin !== ghUser.login ||
        (ghUser.avatar_url && user.avatarUrl !== ghUser.avatar_url)
      ) {
        const [updated] = await db
          .update(users)
          .set({
            githubLogin: ghUser.login,
            avatarUrl: ghUser.avatar_url ?? user.avatarUrl,
            updatedAt: new Date(),
          })
          .where(eq(users.id, user.id))
          .returning();
        if (updated) user = updated;
      }
    } else {
      const [created] = await db
        .insert(users)
        .values({
          githubLogin: ghUser.login,
          githubId: immutableGithubId,
          displayName: ghUser.name?.trim() || ghUser.login,
          avatarUrl: ghUser.avatar_url ?? null,
        })
        .returning();
      user = created;
    }

    if (!user) {
      throw new AppError(500, ApiErrorCode.INTERNAL_ERROR, "Failed to upsert GitHub user");
    }

    const token = createSessionToken(user.id, user.tokenVersion);
    setSessionCookie(reply, token);
    reply.clearCookie(GITHUB_OAUTH_STATE_COOKIE, { path: "/", sameSite: "lax" });
    return reply.redirect(env.WEB_PUBLIC_URL);
  });

  app.post("/api/auth/dev-login", async (request, reply) => {
    if (!env.ENABLE_DEV_AUTH || env.NODE_ENV === "production") {
      throw new AppError(403, ApiErrorCode.FORBIDDEN, "Dev login is disabled in this environment");
    }

    const body = DevLoginRequestSchema.parse(request.body);
    let user: typeof users.$inferSelect | undefined;

    if (body.walletAddress) {
      const normalized = body.walletAddress.toLowerCase();
      const [found] = await db
        .select()
        .from(users)
        .where(eq(users.walletAddress, normalized))
        .limit(1);
      user = found;

      if (!user) {
        const shortAddr = `${normalized.slice(0, 6)}...${normalized.slice(-4)}`;
        const [created] = await db
          .insert(users)
          .values({
            walletAddress: normalized,
            displayName: body.handle ?? shortAddr,
          })
          .returning();
        user = created;
      }
    } else if (body.handle) {
      const handle = body.handle.trim();
      const [found] = await db
        .select()
        .from(users)
        .where(or(ilike(users.githubLogin, handle), ilike(users.displayName, handle)))
        .limit(1);
      user = found;
    }

    if (!user) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "Requested dev user not found");
    }

    const token = createSessionToken(user.id, user.tokenVersion);
    setSessionCookie(reply, token);

    return {
      user: toUserSummary(user),
      token,
    };
  });

  app.get("/api/auth/me", async (request, reply) => {
    const caller = await optionalAuth(request);
    if (caller && request.cookies?.[SESSION_COOKIE_NAME] && !request.cookies?.[CSRF_COOKIE_NAME]) {
      setCsrfCookie(reply);
    }
    return { user: caller ? toUserSummary(caller) : null };
  });

  app.patch("/api/auth/me", async (request) => {
    const currentUser = await requireAuth(request);
    const rawBody =
      request.body && typeof request.body === "object"
        ? (request.body as Record<string, unknown>)
        : {};
    if ("githubLogin" in rawBody && rawBody.githubLogin !== undefined) {
      throw new AppError(
        400,
        ApiErrorCode.VALIDATION_ERROR,
        "githubLogin cannot be edited manually; connect via GitHub OAuth instead",
      );
    }

    const body = UpdateMeRequestSchema.parse(request.body);

    const updates: Partial<typeof users.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (body.displayName !== undefined) {
      updates.displayName = body.displayName.trim();
    }
    if (body.avatarUrl !== undefined) {
      updates.avatarUrl = body.avatarUrl;
    }

    const [updated] = await db
      .update(users)
      .set(updates)
      .where(eq(users.id, currentUser.id))
      .returning();

    if (!updated) {
      throw new AppError(404, ApiErrorCode.NOT_FOUND, "User not found");
    }

    return { user: toUserSummary(updated) };
  });

  app.post("/api/auth/desktop-token", async (request) => {
    const user = await requireAuth(request);
    const { token, expiresAt } = createDesktopToken(user.id, user.tokenVersion);
    return {
      token,
      expiresAt,
      user: toUserSummary(user),
    };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const caller = await optionalAuth(request);
    if (caller) {
      await db
        .update(users)
        .set({
          tokenVersion: sql`${users.tokenVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(users.id, caller.id));
    }
    clearSessionCookie(reply);
    return { ok: true };
  });

  app.post("/api/auth/revoke-all", async (request, reply) => {
    const user = await requireAuth(request);
    await db
      .update(users)
      .set({
        tokenVersion: sql`${users.tokenVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, user.id));
    clearSessionCookie(reply);
    return { ok: true, revoked: true };
  });
}
