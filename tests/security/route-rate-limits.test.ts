/**
 * Security invariant: every state-changing v1 route enforces a rate limit.
 *
 * This is a structural test — it reads the route files rather than exercising
 * them — because the failure mode it guards against is *omission*: a new
 * mutation route that simply forgets `enforceRateLimit`. A behavioural test
 * can only cover routes someone remembered to write a test for; this one
 * covers every route that exists, including ones added tomorrow.
 *
 * Deliberate exclusions must be listed in ALLOWED_WITHOUT_LIMIT with a reason,
 * so skipping the limit is always a conscious, reviewed decision.
 */

import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const API_ROOT = join(process.cwd(), "src/app/api/v1");
const MUTATION_RE = /export async function (POST|PUT|PATCH|DELETE)\b/;
/**
 * Match an actual *call*, not the bare identifier — otherwise a leftover
 * `import { enforceRateLimit }` with the call deleted would still pass.
 */
const ENFORCE_CALL_RE = /enforceRateLimit\s*\(/;

/**
 * Routes intentionally exempt. Key is the path relative to src/app/api/v1.
 * Each entry needs a reason that justifies why no principal-keyed limit applies.
 */
const ALLOWED_WITHOUT_LIMIT: Record<string, string> = {
  "swarms/templates/[templateId]/preview/route.ts":
    "Unauthenticated pure function over the static template catalog: no DB, no spend, no tenant data, bounded input.",
};

function findRouteFiles(dir: string, base = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = base ? `${base}/${entry}` : entry;
    if (statSync(full).isDirectory()) out.push(...findRouteFiles(full, rel));
    else if (entry === "route.ts") out.push(rel);
  }
  return out;
}

describe("security: v1 mutation routes enforce a rate limit", () => {
  const routes = findRouteFiles(API_ROOT);

  it("finds the v1 route tree", () => {
    expect(routes.length).toBeGreaterThan(20);
  });

  it("every mutation route calls enforceRateLimit (or is an approved exception)", () => {
    const offenders: string[] = [];
    for (const rel of routes) {
      const source = readFileSync(join(API_ROOT, rel), "utf8");
      if (!MUTATION_RE.test(source)) continue;
      if (ENFORCE_CALL_RE.test(source)) continue;
      if (rel in ALLOWED_WITHOUT_LIMIT) continue;
      offenders.push(rel);
    }
    expect(offenders, `Unrate-limited mutation routes:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("keeps the exception list honest — every exemption still exists and is still exempt", () => {
    for (const [rel, reason] of Object.entries(ALLOWED_WITHOUT_LIMIT)) {
      expect(routes, `stale exemption: ${rel}`).toContain(rel);
      expect(reason.length).toBeGreaterThan(20);
      // If someone later adds a limit, the exemption should be removed.
      const source = readFileSync(join(API_ROOT, rel), "utf8");
      expect(ENFORCE_CALL_RE.test(source), `${rel} now has a limit — drop the exemption`).toBe(false);
    }
  });

  it("money- and credential-granting routes use the tight 'sensitive' tier", () => {
    const sensitive = [
      "keys/route.ts",
      "billing/credits/route.ts",
      "billing/auto-reload/route.ts",
    ];
    for (const rel of sensitive) {
      const source = readFileSync(join(API_ROOT, rel), "utf8");
      expect(source, `${rel} should use the sensitive tier`).toContain('enforceRateLimit(ctx, "sensitive")');
    }
  });
});
