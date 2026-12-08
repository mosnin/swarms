import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

import { __setTestDb } from "@/lib/db";
import { userContext } from "@/modules/identity/access-control";
import { createApiKey } from "@/modules/identity/service";
import { LocalQueue } from "@/server/queue/localQueue";
import { setJobQueue } from "@/server/queue/queue";
import { addressBucket, CREDENTIAL_FAILURE_RULE } from "@/server/ratelimit/enforce";
import { setRateLimiter, InMemoryRateLimiter } from "@/server/ratelimit/tokenBucket";
import { createTestDb, seedOrg, type TestDb } from "./harness";

import { GET as agentsGet } from "@/app/api/v1/agents/route";
import { POST as spawnPost } from "@/app/api/v1/spawn/route";

function req(headers: Record<string, string>): NextRequest {
  return new NextRequest("http://test.local/api/v1/spawn", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ task: "do a thing", idempotencyKey: "k-00000001" }),
  });
}

const BAD = `Bearer sk_live_${"x".repeat(40)}`;

describe("integration: failing API keys per address (ADR 0062)", () => {
  let db: TestDb;
  let organizationId: string;
  let userId: string;

  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    setRateLimiter(new InMemoryRateLimiter());
    ({ db } = await createTestDb());
    __setTestDb(db as never);
    ({ organizationId, userId } = await seedOrg(db));
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
    setRateLimiter(undefined);
  });

  it("answers 401 up to the limit, then 429 with Retry-After for that address only", async () => {
    const from = { "x-forwarded-for": "203.0.113.9", authorization: BAD };
    for (let i = 0; i < CREDENTIAL_FAILURE_RULE.limit; i++) {
      expect((await spawnPost(req(from))).status).toBe(401);
    }
    const refused = await spawnPost(req(from));
    expect(refused.status).toBe(429);
    const wait = Number(refused.headers.get("retry-after"));
    expect(Number.isInteger(wait) && wait >= 1).toBe(true);
    expect((await refused.json()).error.code).toBe("RATE_LIMITED");

    const other = await spawnPost(req({ "x-forwarded-for": "198.51.100.4", authorization: BAD }));
    expect(other.status).toBe(401);
  });

  it("still serves a valid key from an address that has spent its failures", async () => {
    // One address shared by many callers (an office, a carrier NAT): one of them loops on a revoked key.
    const ctx = userContext({ organizationId, userId, membershipId: "m", role: "owner" });
    const { plaintext } = await createApiKey(ctx, { name: "shared office" }, db);
    const from = (authorization: string) =>
      new NextRequest("http://test.local/api/v1/agents", { headers: { "x-forwarded-for": "203.0.113.60", authorization } });
    for (let i = 0; i <= CREDENTIAL_FAILURE_RULE.limit; i++) await agentsGet(from(BAD));
    expect((await agentsGet(from(BAD))).status).toBe(429);
    expect((await agentsGet(from(`Bearer ${plaintext}`))).status).toBe(200);
  });

  it("shares one bucket across an IPv6 /64", () => {
    expect(addressBucket("2001:db8:1:2:aaaa::1")).toBe(addressBucket("2001:db8:1:2:bbbb::9"));
    expect(addressBucket("2001:db8:1:3::1")).not.toBe(addressBucket("2001:db8:1:2::1"));
    expect(addressBucket(null)).toBe("unknown");
  });
});
