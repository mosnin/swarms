/**
 * Integration: concurrent first requests on the paid spawn. Two (or more)
 * requests that carry the same idempotency key, with the same proof or with
 * different proofs, arrive before either has committed anything. Every one of
 * them must answer with the same job and the same receipt: one settlement, one
 * receipt, one ledger credit, one job, one link. The losers are replays, never a
 * raw unique violation.
 *
 * The requests run truly concurrently against the in-process Postgres
 * (`Promise.all`, no awaits between them), and the provider holds every
 * verification open for a moment so the requests overlap inside settlement,
 * where the race used to be.
 */

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { __setTestDb } from "@/lib/db";
import { spawnPaidAgent, type SpawnAgentRequest } from "@/modules/agents/spawn-service";
import { userContext, type AuthContext } from "@/modules/identity/access-control";
import { SESSION_USER_HEADER } from "@/modules/identity/session";
import { setPaymentProvider } from "@/server/payments/config";
import { MockPaymentProvider } from "@/server/payments/mockProvider";
import type {
  PaymentBinding,
  PaymentProof,
  PaymentProvider,
  PaymentRequirements,
  VerificationResult,
} from "@/server/payments/types";
import { LocalQueue } from "@/server/queue/localQueue";
import { setJobQueue } from "@/server/queue/queue";
import { InMemoryRateLimiter, setRateLimiter } from "@/server/ratelimit/tokenBucket";
import { POST as paidSpawnPost } from "@/app/api/v1/spawn/paid/route";
import { createTestDb, seedOrg, type TestDb } from "./harness";

const MODEL = "test/model-a";

/**
 * The mock provider, slowed down and counted: each verification waits a few
 * milliseconds (a facilitator round trip), so concurrent requests are all inside
 * settlement at once; `verified` counts how many payments were actually taken.
 */
class SlowCountingProvider implements PaymentProvider {
  readonly scheme: string;
  verified = 0;
  private readonly inner = new MockPaymentProvider("0xPAYTO", "base-sepolia");

  constructor(private readonly delayMs = 15) {
    this.scheme = this.inner.scheme;
  }
  challenge(binding: PaymentBinding, nonce: string, digest: string): PaymentRequirements {
    return this.inner.challenge(binding, nonce, digest);
  }
  async verify(proof: PaymentProof, requirements: PaymentRequirements): Promise<VerificationResult> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    const result = await this.inner.verify(proof, requirements);
    if (result.ok) this.verified += 1;
    return result;
  }
}

function request(key: string): SpawnAgentRequest {
  return { task: "Summarize the notes", model: MODEL, budgetMinor: 120, idempotencyKey: key };
}

function proofFor(requirements: PaymentRequirements, txRef: string): PaymentProof {
  return { scheme: "x402-mock", nonce: requirements.nonce, binding: requirements.binding, txRef };
}

async function counts(db: TestDb, organizationId: string) {
  const [jobs, receipts, links, ledger] = await Promise.all([
    db.select().from(schema.jobs).where(eq(schema.jobs.organizationId, organizationId)),
    db
      .select()
      .from(schema.x402PaymentReceipts)
      .where(eq(schema.x402PaymentReceipts.organizationId, organizationId)),
    db
      .select()
      .from(schema.x402ReceiptJobLinks)
      .where(eq(schema.x402ReceiptJobLinks.organizationId, organizationId)),
    db
      .select()
      .from(schema.usageLedgerEntries)
      .where(eq(schema.usageLedgerEntries.organizationId, organizationId)),
  ]);
  return {
    jobs: jobs.length,
    receipts: receipts.length,
    links: links.length,
    paymentCredits: ledger.filter((e) => e.kind === "payment").length,
    holds: ledger.filter((e) => e.kind === "hold").length,
  };
}

describe("integration: concurrent first requests on the paid spawn", () => {
  let db: TestDb;
  let ctx: AuthContext;
  let organizationId: string;
  let provider: SlowCountingProvider;

  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    ({ db } = await createTestDb());
    __setTestDb(db as Parameters<typeof __setTestDb>[0]);
    const seeded = await seedOrg(db, "org-paid-race");
    organizationId = seeded.organizationId;
    ctx = userContext({ organizationId, userId: seeded.userId, membershipId: "m", role: "owner" });
    provider = new SlowCountingProvider();
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
  });

  async function challenge(key: string): Promise<PaymentRequirements> {
    const result = await spawnPaidAgent(ctx, request(key), null, db, provider);
    if (result.kind !== "payment_required") throw new Error("expected a 402 challenge");
    return result.requirements;
  }

  it("the same proof, sent twice at once: one settlement, both answered with the same job and receipt", async () => {
    const proof = proofFor(await challenge("race-key-0001"), "0xtx_race_0001");

    const results = await Promise.all([
      spawnPaidAgent(ctx, request("race-key-0001"), proof, db, provider),
      spawnPaidAgent(ctx, request("race-key-0001"), proof, db, provider),
    ]);

    const [a, b] = results;
    expect(a?.kind).toBe("ok");
    expect(b?.kind).toBe("ok");
    if (a?.kind !== "ok" || b?.kind !== "ok") return;
    expect(b.response.jobId).toBe(a.response.jobId);
    expect(b.response.receiptId).toBe(a.response.receiptId);
    expect(provider.verified).toBe(1);
    expect(await counts(db, organizationId)).toEqual({
      jobs: 1,
      receipts: 1,
      links: 1,
      paymentCredits: 1,
      holds: 1,
    });
  });

  it("the same key with different proofs at once: only one payment is taken, the rest replay it", async () => {
    const requirements = await challenge("race-key-0002");

    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        spawnPaidAgent(ctx, request("race-key-0002"), proofFor(requirements, `0xtx_race_0002_${n}`), db, provider),
      ),
    );

    const ok = results.filter((r) => r.kind === "ok");
    expect(ok).toHaveLength(4);
    const jobIds = new Set(ok.map((r) => (r.kind === "ok" ? r.response.jobId : null)));
    const receiptIds = new Set(ok.map((r) => (r.kind === "ok" ? r.response.receiptId : null)));
    expect(jobIds.size).toBe(1);
    expect(receiptIds.size).toBe(1);
    // The losers never reached the provider: nothing was charged for them.
    expect(provider.verified).toBe(1);
    expect(await counts(db, organizationId)).toEqual({
      jobs: 1,
      receipts: 1,
      links: 1,
      paymentCredits: 1,
      holds: 1,
    });
  });

  it("the settled attempt keeps its record when a challenge for the same key races it", async () => {
    const proof = proofFor(await challenge("race-key-0003"), "0xtx_race_0003");

    const [paid, unpaid] = await Promise.all([
      spawnPaidAgent(ctx, request("race-key-0003"), proof, db, provider),
      spawnPaidAgent(ctx, request("race-key-0003"), null, db, provider),
    ]);
    expect(paid?.kind).toBe("ok");
    // The unpaid request either saw the payment (a replay) or was challenged
    // before it landed; it never charged and never broke the settled attempt.
    if (unpaid?.kind === "ok" && paid?.kind === "ok") {
      expect(unpaid.response.jobId).toBe(paid.response.jobId);
    }
    const attempts = await db
      .select()
      .from(schema.x402PaymentAttempts)
      .where(eq(schema.x402PaymentAttempts.organizationId, organizationId));
    expect(attempts).toEqual([expect.objectContaining({ status: "settled", idempotencyKey: "race-key-0003" })]);
    expect(provider.verified).toBe(1);
    expect(await counts(db, organizationId)).toMatchObject({ jobs: 1, receipts: 1, paymentCredits: 1 });
  });
});

describe("integration: concurrent POST /api/v1/spawn/paid", () => {
  let db: TestDb;
  let userId: string;
  let organizationId: string;
  let provider: SlowCountingProvider;

  function post(body: unknown, headers: Record<string, string> = {}): NextRequest {
    return new NextRequest("http://test.local/api/v1/spawn/paid", {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_USER_HEADER]: userId, ...headers },
      body: JSON.stringify(body),
    });
  }

  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    setRateLimiter(new InMemoryRateLimiter());
    provider = new SlowCountingProvider();
    setPaymentProvider(provider);
    ({ db } = await createTestDb());
    __setTestDb(db as never);
    ({ userId, organizationId } = await seedOrg(db, "org-paid-race-route"));
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
    setPaymentProvider(undefined);
  });

  it("two paid requests at once both answer 201 with the same job and receipt", async () => {
    const body = { task: "Summarize the notes", model: MODEL, budgetMinor: 120, idempotencyKey: "race-route-0001" };
    const unpaid = await paidSpawnPost(post(body));
    expect(unpaid.status).toBe(402);
    const requirements = (await unpaid.json()).accepts[0] as PaymentRequirements;
    const header = Buffer.from(JSON.stringify(proofFor(requirements, "0xtx_race_route_1"))).toString("base64");

    const [first, second] = await Promise.all([
      paidSpawnPost(post(body, { "x-payment": header })),
      paidSpawnPost(post(body, { "x-payment": header })),
    ]);
    expect([first?.status, second?.status]).toEqual([201, 201]);
    const a = (await first!.json()).data;
    const b = (await second!.json()).data;
    expect(b).toMatchObject({ jobId: a.jobId, receiptId: a.receiptId });
    expect(provider.verified).toBe(1);
    expect(await counts(db, organizationId)).toMatchObject({ jobs: 1, receipts: 1, links: 1, paymentCredits: 1 });
  });
});
