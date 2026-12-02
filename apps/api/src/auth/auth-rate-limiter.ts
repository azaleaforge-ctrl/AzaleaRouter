import { createHmac } from "node:crypto";
import type { RequestHandler } from "express";
import type { DatabaseClient } from "@azalea-router/database";
import { HttpError } from "../lib/http-error.js";

export interface AuthRateLimitOptions {
  hashKey: string;
  windowSeconds: number;
  maximumHits: number;
  now?: () => number;
}

export class AuthRateLimiter {
  private readonly now: () => number;

  constructor(
    private readonly database: DatabaseClient,
    private readonly options: AuthRateLimitOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async consume(scope: string, identity: string, maximumHits = this.options.maximumHits): Promise<void> {
    if (!Number.isSafeInteger(maximumHits) || maximumHits < 1) {
      throw new Error("Auth rate-limit maximumHits must be a positive safe integer.");
    }
    const bucketHash = createHmac("sha256", this.options.hashKey)
      .update(`${scope.toLowerCase()}: ${identity.toLowerCase()}`)
      .digest("hex");
    const windowMs = this.options.windowSeconds * 1000;
    const windowStart = new Date(Math.floor(this.now() / windowMs) * windowMs);
    const expiresAt = new Date(windowStart.getTime() + windowMs * 2);

    const rows = await this.database.$queryRaw<Array<{ hit_count: number }>>`
      INSERT INTO "auth_rate_limits"
        ("id", "bucket_hash", "window_start", "hit_count", "expires_at", "created_at")
      VALUES
        (gen_random_uuid(), ${bucketHash}, ${windowStart}, 1, ${expiresAt}, CURRENT_TIMESTAMP)
      ON CONFLICT ("bucket_hash", "window_start")
      DO UPDATE SET "hit_count" = "auth_rate_limits"."hit_count" + 1
      RETURNING "hit_count"
    `;

    if (!rows[0] || Number(rows[0].hit_count) > maximumHits) {
      throw new HttpError(429, "AUTH_RATE_LIMITED", "Too many authentication attempts. Try again later.");
    }
  }
}


const PUBLIC_AUTH_POST_PATHS = new Set([
  "/api/v1/auth/register",
  "/api/v1/auth/login",
  "/api/v1/auth/email/verify",
  "/api/v1/auth/email/resend",
  "/api/v1/auth/password/forgot",
  "/api/v1/auth/password/reset",
]);

/** Match Express' default case-insensitive, non-strict route semantics. */
function normalizeExpressPath(path: string): string {
  let normalized = path.toLowerCase();
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * Enforce the shared public-auth IP bucket before express.json() parses an
 * attacker-controlled body. The route-level helper remains as a fallback for
 * callers/tests that mount createAuthRouter without createApp's early guard.
 */
export function createAuthPreParserRateLimitMiddleware(
  rateLimiter: AuthRateLimiter,
): RequestHandler {
  return (request, _response, next) => {
    if (request.method !== "POST" || !PUBLIC_AUTH_POST_PATHS.has(normalizeExpressPath(request.path))) {
      next();
      return;
    }

    void rateLimiter
      .consume("auth:ip", request.socket.remoteAddress ?? "unknown", 60)
      .then(() => {
        (request as typeof request & { authIpRateLimitConsumed?: boolean }).authIpRateLimitConsumed = true;
        next();
      })
      .catch(next);
  };
}
