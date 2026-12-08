/**
 * Route-facing rate-limit helpers: standard rules per surface + a key derived
 * from the principal (API key for agents, organization for human sessions).
 *
 * Backend is selected by `RATE_LIMIT_BACKEND`: `memory` (in-process token
 * bucket; single-instance) or `postgres` (shared fixed-window; multi-instance).
 */

import { env } from "@/lib/env";
import { Errors } from "@/lib/errors";
import { logger } from "@/lib/logger";
import type { AuthContext } from "@/modules/identity/access-control";
import { pgRateLimitCheck } from "@/server/ratelimit/pgRateLimiter";
import { getRateLimiter, type RateLimitRule } from "@/server/ratelimit/tokenBucket";

export const RATE_RULES = {
  execute: { limit: 60, windowMs: 60_000 },
  executePaid: { limit: 30, windowMs: 60_000 },
  swarmRun: { limit: 10, windowMs: 60_000 },
  connectorCall: { limit: 120, windowMs: 60_000 },
} as const satisfies Record<string, RateLimitRule>;

/** Stable rate-limit key for the principal in a given surface. */
export function rateKeyFor(ctx: AuthContext, surface: string): string {
  const principal =
    ctx.actor.kind === "agent" ? `key:${ctx.actor.apiKeyId}` : `org:${ctx.organizationId}`;
  return `${surface}:${principal}`;
}

export async function enforceRateLimit(
  ctx: AuthContext,
  surface: keyof typeof RATE_RULES,
): Promise<void> {
  const key = rateKeyFor(ctx, surface);
  const rule = RATE_RULES[surface];

  const decision =
    env.RATE_LIMIT_BACKEND === "postgres"
      ? await pgRateLimitCheck(key, rule)
      : getRateLimiter().check(key, rule);

  if (!decision.allowed) {
    throw Errors.rateLimited(
      `Rate limit exceeded; retry in ${Math.max(0, Math.ceil((decision.retryAtMs - Date.now()) / 1000))}s`,
      { retryAtMs: decision.retryAtMs },
    );
  }
}

/**
 * Failing credentials per client address (Admetos ADR 0062). API keys are
 * 256-bit random, so this bounds load and flags floods rather than stopping a
 * guess. The address comes from forwarding headers a caller can set, so only
 * failures past the limit are refused: a request with a valid key is never
 * refused here, and nobody can lock a stranger's address out of anything.
 */
export const CREDENTIAL_FAILURE_RULE = { limit: 60, windowMs: 60_000 } as const satisfies RateLimitRule;

/** IPv6 addresses share a /64; anything unreadable shares one bucket. */
export function addressBucket(address: string | null): string {
  const value = address?.trim();
  if (!value) return "unknown";
  if (!value.includes(":")) return value;
  return `${value.split(":").slice(0, 4).join(":")}::/64`;
}

const TRIP_THRESHOLD = 3;
const TRIP_WINDOW_MS = 10 * 60_000;
const trips = new Map<string, { count: number; since: number; reported: number }>();

/** True once per window when a key has been refused repeatedly. */
export function noteRefusal(key: string, now = Date.now()): boolean {
  if (trips.size > 10_000) trips.clear();
  const entry = trips.get(key);
  if (!entry || now - entry.since > TRIP_WINDOW_MS) {
    trips.set(key, { count: 1, since: now, reported: entry?.reported ?? 0 });
    return false;
  }
  entry.count += 1;
  if (entry.count < TRIP_THRESHOLD || now - entry.reported < TRIP_WINDOW_MS) return false;
  entry.reported = now;
  return true;
}

/**
 * Count one failing credential for an address. Throws `RATE_LIMITED` (with
 * `retryAtMs`, which becomes `Retry-After`) once the address is over the rule.
 */
export async function countCredentialFailure(address: string | null): Promise<void> {
  const key = `credential-failure:${addressBucket(address)}`;
  const decision =
    env.RATE_LIMIT_BACKEND === "postgres"
      ? await pgRateLimitCheck(key, CREDENTIAL_FAILURE_RULE)
      : getRateLimiter().check(key, CREDENTIAL_FAILURE_RULE);
  if (decision.allowed) return;
  if (noteRefusal(key)) {
    logger.warn("ratelimit.tripped", { class: "credential_failure", surface: "api" });
  }
  throw Errors.rateLimited("Too many failed credentials", { retryAtMs: decision.retryAtMs });
}
