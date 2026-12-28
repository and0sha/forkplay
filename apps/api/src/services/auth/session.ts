import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, gt, lt } from "drizzle-orm";
import { getAddress, verifyMessage } from "viem";
import { parseSiweMessage, validateSiweMessage } from "viem/siwe";
import { ApiErrorCode, type UserSummary } from "@forkplay/shared";
import { env } from "../../config/env.js";
import { db, siweNonces, users } from "../../db/index.js";
import { AppError } from "../../utils/errors.js";

export const SESSION_COOKIE_NAME = "forkplay_session";
export const CSRF_COOKIE_NAME = "forkplay_csrf";
export const SIWE_NONCE_COOKIE_NAME = "forkplay_siwe_nonce";

export function constantTimeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function generateCsrfToken(): string {
  return randomBytes(32).toString("hex");
}
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const DESKTOP_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_ISSUED_AT_AGE_MS = 15 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

export type AuthTokenScope = "session" | "desktop";

export interface SessionTokenPayload {
  sub: string;
  exp: number;
  ver: number;
  scope: AuthTokenScope;
}

export function getAllowedSiweDomains(): Set<string> {
  const allowed = new Set<string>();
  const addHost = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
      if (url.host) allowed.add(url.host.toLowerCase());
    } catch {
      allowed.add(trimmed.toLowerCase());
    }
  };

  addHost(env.branding.domain);
  addHost(env.WEB_PUBLIC_URL);
  for (const origin of env.CORS_ORIGIN.split(",")) {
    addHost(origin);
  }
  return allowed;
}

export async function issueSiweNonce(): Promise<{ nonce: string; issuedAt: string }> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + NONCE_TTL_MS);

  // Prune expired nonces opportunistically so siwe_nonces stays bounded
  await db.delete(siweNonces).where(lt(siweNonces.expiresAt, now));

  const nonce = randomBytes(16).toString("hex");
  await db.insert(siweNonces).values({
    nonce,
    expiresAt,
  });

  return {
    nonce,
    issuedAt: now.toISOString(),
  };
}

export async function consumeSiweNonce(nonce: string): Promise<boolean> {
  const now = new Date();
  const deleted = await db
    .delete(siweNonces)
    .where(and(eq(siweNonces.nonce, nonce), gt(siweNonces.expiresAt, now)))
    .returning({ nonce: siweNonces.nonce });

  return deleted.length > 0;
}

export async function verifySiweSignature(params: {
  message: string;
  signature: `0x${string}`;
  cookieNonce?: string | null;
}): Promise<{ address: `0x${string}` }> {
  const parsed = parseSiweMessage(params.message);
  if (!parsed.address || !parsed.nonce || !parsed.domain || !parsed.uri) {
    throw new AppError(
      400,
      ApiErrorCode.VALIDATION_ERROR,
      "Invalid EIP-4361 SIWE message: missing required fields (address, domain, uri, nonce)",
    );
  }

  const allowedDomains = getAllowedSiweDomains();
  if (!allowedDomains.has(parsed.domain.toLowerCase())) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      `SIWE domain "${parsed.domain}" is not allowlisted`,
    );
  }

  let parsedUri: URL;
  try {
    parsedUri = new URL(parsed.uri);
  } catch {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "SIWE URI is malformed");
  }
  if (parsedUri.protocol !== "http:" && parsedUri.protocol !== "https:") {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "SIWE URI must use http or https");
  }
  if (!allowedDomains.has(parsedUri.host.toLowerCase())) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      `SIWE URI host "${parsedUri.host}" is not allowlisted`,
    );
  }

  if (parsed.chainId !== env.CHAIN_ID) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      `SIWE chainId (${parsed.chainId ?? "missing"}) does not match server chain (${env.CHAIN_ID})`,
    );
  }

  const now = new Date();
  if (!parsed.issuedAt) {
    throw new AppError(400, ApiErrorCode.VALIDATION_ERROR, "SIWE message must include Issued At");
  }
  const issuedMs = parsed.issuedAt.getTime();
  if (
    now.getTime() - issuedMs > MAX_ISSUED_AT_AGE_MS ||
    issuedMs - now.getTime() > MAX_FUTURE_SKEW_MS
  ) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "SIWE Issued At timestamp is expired or too far in the future",
    );
  }

  if (!params.cookieNonce || !constantTimeTokenEqual(params.cookieNonce, parsed.nonce)) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "Missing or mismatched SIWE nonce cookie",
    );
  }

  const isStructurallyValid = validateSiweMessage({
    message: parsed,
    domain: parsed.domain,
    chainId: env.CHAIN_ID,
    nonce: params.cookieNonce,
    time: now,
  });

  if (!isStructurallyValid) {
    throw new AppError(
      401,
      ApiErrorCode.INVALID_SIGNATURE,
      "SIWE message failed EIP-4361 validation (expired, notBefore, or invalid fields)",
    );
  }

  const nonceOk = await consumeSiweNonce(parsed.nonce);
  if (!nonceOk) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "Invalid or expired SIWE nonce");
  }

  const normalizedAddress = getAddress(parsed.address);

  let valid = false;
  try {
    valid = await verifyMessage({
      address: normalizedAddress,
      message: params.message,
      signature: params.signature,
    });
  } catch {
    valid = false;
  }

  if (!valid) {
    throw new AppError(401, ApiErrorCode.INVALID_SIGNATURE, "SIWE signature verification failed");
  }

  return { address: normalizedAddress.toLowerCase() as `0x${string}` };
}

function signPayload(encodedPayload: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(encodedPayload).digest("base64url");
}

export function createSessionToken(userId: string, tokenVersion = 0): string {
  const payload: SessionTokenPayload = {
    sub: userId,
    ver: tokenVersion,
    scope: "session",
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded);
  return `${encoded}.${sig}`;
}

export function createDesktopToken(
  userId: string,
  tokenVersion = 0,
): { token: string; expiresAt: string } {
  const exp = Math.floor(Date.now() / 1000) + DESKTOP_TOKEN_TTL_SECONDS;
  const payload: SessionTokenPayload = {
    sub: userId,
    ver: tokenVersion,
    scope: "desktop",
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded);
  return {
    token: `${encoded}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifySessionToken(token: string): SessionTokenPayload | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;

  const expectedSig = signPayload(encoded);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as Partial<SessionTokenPayload>;
    if (
      !parsed.sub ||
      typeof parsed.sub !== "string" ||
      typeof parsed.exp !== "number" ||
      typeof parsed.ver !== "number" ||
      !Number.isInteger(parsed.ver) ||
      parsed.ver < 0
    ) {
      return null;
    }
    const scope: AuthTokenScope =
      parsed.scope === "desktop" ? "desktop" : parsed.scope === "session" ? "session" : "session";
    if (parsed.scope !== undefined && parsed.scope !== "session" && parsed.scope !== "desktop") {
      return null;
    }
    if (parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      sub: parsed.sub,
      exp: parsed.exp,
      ver: parsed.ver,
      scope,
    };
  } catch {
    return null;
  }
}

export function isDesktopTokenAllowedPath(method: string, rawUrl: string): boolean {
  const upperMethod = method.toUpperCase();
  const pathOnly = (rawUrl.split("?")[0] ?? rawUrl).replace(/\/+$/, "") || "/";

  if (upperMethod === "GET" && pathOnly === "/api/auth/me") {
    return true;
  }
  if (upperMethod === "POST" && /^\/api\/telemetry\/sessions\/[^/]+$/.test(pathOnly)) {
    return true;
  }
  if (upperMethod === "GET" && /^\/api\/releases\/[^/]+\/access$/.test(pathOnly)) {
    return true;
  }
  if (upperMethod === "GET" && /^\/api\/projects\/[^/]+\/native-[^/]+$/.test(pathOnly)) {
    return true;
  }
  if (upperMethod === "GET" && /^\/api\/uploads\/files\/.+$/.test(pathOnly)) {
    return true;
  }
  return false;
}

export function setCsrfCookie(reply: FastifyReply, token: string = generateCsrfToken()): string {
  reply.setCookie(CSRF_COOKIE_NAME, token, {
    httpOnly: false,
    sameSite: "lax",
    path: "/",
    secure: env.NODE_ENV === "production",
    maxAge: SESSION_TTL_SECONDS,
  });
  return token;
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: env.NODE_ENV === "production",
    maxAge: SESSION_TTL_SECONDS,
  });
  setCsrfCookie(reply);
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    path: "/",
    sameSite: "lax",
  });
  reply.clearCookie(CSRF_COOKIE_NAME, {
    path: "/",
    sameSite: "lax",
  });
}

export function toUserSummary(row: typeof users.$inferSelect): UserSummary {
  return {
    id: row.id,
    walletAddress: row.walletAddress,
    githubLogin: row.githubLogin,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    reputationScore: row.reputationScore,
    isVerifiedCreator: row.isVerifiedCreator,
    isVerifiedCurator: row.isVerifiedCurator,
    isModerator: row.isModerator,
    telegramUsername: row.telegramUsername ?? null,
    tonWalletAddress: row.tonWalletAddress ?? null,
  };
}

export function extractTokenFromRequest(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader !== undefined) {
    const normalized = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (typeof normalized === "string") {
      const match = /^Bearer\s+(\S+)$/i.exec(normalized.trim());
      return match?.[1] ?? null;
    }
    return null;
  }
  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  if (cookieToken) return cookieToken;
  return null;
}

export function assertTokenScopeAllowed(
  payload: SessionTokenPayload,
  request: FastifyRequest,
): void {
  if (payload.scope === "desktop" && !isDesktopTokenAllowedPath(request.method, request.url)) {
    throw new AppError(
      403,
      ApiErrorCode.FORBIDDEN,
      "Desktop-scoped tokens are not permitted on this endpoint",
    );
  }
}

export async function optionalAuth(
  request: FastifyRequest,
): Promise<typeof users.$inferSelect | null> {
  const token = extractTokenFromRequest(request);
  if (!token) return null;

  const payload = verifySessionToken(token);
  if (!payload) return null;

  const [user] = await db.select().from(users).where(eq(users.id, payload.sub)).limit(1);
  if (!user || payload.ver !== user.tokenVersion) {
    return null;
  }

  assertTokenScopeAllowed(payload, request);
  return user;
}

export async function requireAuth(request: FastifyRequest): Promise<typeof users.$inferSelect> {
  const user = await optionalAuth(request);
  if (!user) {
    throw new AppError(401, ApiErrorCode.UNAUTHORIZED, "Authentication required");
  }
  return user;
}

export async function requireModerator(
  request: FastifyRequest,
): Promise<typeof users.$inferSelect> {
  const user = await requireAuth(request);
  if (!user.isModerator) {
    throw new AppError(403, ApiErrorCode.FORBIDDEN, "Moderator role required");
  }
  return user;
}
