import type { FastifyReply, FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ApiErrorCode, createApiError } from "@forkplay/shared";
import { env } from "../config/env.js";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function extractPgErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === "string" && record.code.length > 0) {
      return record.code;
    }
    current = record.cause;
  }
  return undefined;
}

export function sendError(
  reply: FastifyReply,
  err: unknown,
  request?: FastifyRequest,
): FastifyReply {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) {
      (request?.log ?? reply.log).error({ err }, "Application 5xx error");
    }
    return reply.status(err.statusCode).send(createApiError(err.code, err.message, err.details));
  }

  if (err instanceof ZodError) {
    return reply
      .status(400)
      .send(
        createApiError(ApiErrorCode.VALIDATION_ERROR, "Invalid request payload", err.flatten()),
      );
  }

  const fastifyErr = err as { statusCode?: number; code?: string; message?: string } | null;
  if (fastifyErr && typeof fastifyErr.statusCode === "number" && fastifyErr.statusCode === 429) {
    return reply
      .status(429)
      .send(
        createApiError(
          "RATE_LIMIT_EXCEEDED",
          fastifyErr.message || "Too many requests, please try again later",
        ),
      );
  }

  const pgCode = extractPgErrorCode(err);
  if (pgCode === "23505") {
    return reply
      .status(409)
      .send(
        createApiError(
          ApiErrorCode.CONFLICT,
          "Resource already exists or violates a uniqueness constraint",
        ),
      );
  }

  if (pgCode === "22P02" || pgCode === "22003") {
    return reply
      .status(400)
      .send(
        createApiError(
          ApiErrorCode.VALIDATION_ERROR,
          pgCode === "22P02"
            ? "Malformed identifier or syntax in request parameters"
            : "Numeric value out of allowed range",
        ),
      );
  }

  (request?.log ?? reply.log).error({ err }, "Unhandled server error");

  const message =
    env.NODE_ENV === "production"
      ? "Internal server error"
      : err instanceof Error
        ? err.message
        : "Internal server error";
  return reply.status(500).send(createApiError(ApiErrorCode.INTERNAL_ERROR, message));
}
