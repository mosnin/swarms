/**
 * Integration: a paid job is linked to the receipt that funded it. The x402
 * paid spawn settles the payment (receipt + ledger credit), then creates the
 * job and appends its x402_receipt_job_links row in the job's own transaction.
 * One idempotency key spans challenge, payment, receipt and job, so a retry
 * yields exactly one of each. Reconciliation reports a link that a crash (or a
 * pre-wiring row) left missing, and the repair appends it from the stored
 * idempotency key.
 */

import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { __setTestDb } from "@/lib/db";
import { spawnAgent, spawnPaidAgent, type SpawnAgentRequest } from "@/modules/agents/spawn-service";
import { dbLedgerStore } from "@/modules/billing/ledger-repository";
import { dbPaymentStore } from "@/modules/billing/payment-repository";
import { bindingDigest, settlePayment } from "@/modules/billing/payment-service";
import { reconcileOrganization, repairAndReconcileOrganization } from "@/modules/billing/reconciliation";
import { getJobDetail, listPayments } from "@/modules/dashboard/reads";
import { userContext, type AuthContext } from "@/modules/identity/access-control";
import { SESSION_USER_HEADER } from "@/modules/identity/session";
import { setPaymentProvider } from "@/server/payments/config";
import { MockPaymentProvider } from "@/server/payments/mockProvider";
import type { PaymentBinding, PaymentProof, PaymentRequirements } from "@/server/payments/types";
import { LocalQueue } from "@/server/queue/localQueue";
import { setJobQueue } from "@/server/queue/queue";
import { InMemoryRateLimiter, setRateLimiter } from "@/server/ratelimit/tokenBucket";
import { POST as paidSpawnPost } from "@/app/api/v1/spawn/paid/route";
import { GET as reconcileGet, POST as reconcilePost } from "@/app/api/admin/reconcile/route";
import { createTestDb, enqueueAgentJob, seedOrg, type TestDb } from "./harness";

const provider = new MockPaymentProvider("0xPAYTO", "base-sepolia");
const MODEL = "test/model-a";

function request(key: string, overrides: Partial<SpawnAgentRequest> = {}): SpawnAgentRequest {
  return { task: "Summarize the notes", model: MODEL, budgetMinor: 120, idempotencyKey: key, ...overrides };
}

function proofFor(requirements: PaymentRequirements, txRef: string): PaymentProof {
  return { scheme: "x402-mock", nonce: requirements.nonce, binding: requirements.binding, txRef };
}

/** The 402 then the paid retry, as an agent would drive it. */
async function payAndSpawn(ctx: AuthContext, db: TestDb, req: SpawnAgentRequest, txRef: string) {
  const challenge = await spawnPaidAgent(ctx, req, null, db, provider);
  if (challenge.kind !== "payment_required") throw new Error("expected a 402 challenge");
  const paid = await spawnPaidAgent(ctx, req, proofFor(challenge.requirements, txRef), db, provider);
  if (paid.kind !== "ok") throw new Error("expected a funded job");
  return paid.response;
}

async function counts(db: TestDb, organizationId: string) {
  const [jobs, receipts, links, credits] = await Promise.all([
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
    links,
    paymentCredits: credits.filter((e) => e.kind === "payment").length,
  };
}

describe("integration: paid spawn links the job to its receipt", () => {
  let db: TestDb;
  let ctx: AuthContext;
  let organizationId: string;

  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    ({ db } = await createTestDb());
    __setTestDb(db as Parameters<typeof __setTestDb>[0]);
    const seeded = await seedOrg(db, "org-paid-1");
    organizationId = seeded.organizationId;
    ctx = userContext({ organizationId, userId: seeded.userId, membershipId: "m", role: "owner" });
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
  });

  it("happy path: challenge, pay, one job linked to one receipt", async () => {
    const challenge = await spawnPaidAgent(ctx, request("paid-key-0001"), null, db, provider);
    expect(challenge.kind).toBe("payment_required");
    if (challenge.kind !== "payment_required") return;
    expect(challenge.requirements.amountMinor).toBe(120);
    // Nothing is created or charged by the challenge.
    expect(await counts(db, organizationId)).toMatchObject({ jobs: 0, receipts: 0, paymentCredits: 0 });

    const paid = await spawnPaidAgent(
      ctx,
      request("paid-key-0001"),
      proofFor(challenge.requirements, "0xtx_paid_0001"),
      db,
      provider,
    );
    expect(paid.kind).toBe("ok");
    if (paid.kind !== "ok") return;
    expect(paid.response.status).toBe("queued");

    const c = await counts(db, organizationId);
    expect(c).toMatchObject({ jobs: 1, receipts: 1, paymentCredits: 1 });
    expect(c.links).toEqual([
      expect.objectContaining({ receiptId: paid.response.receiptId, jobId: paid.response.jobId, organizationId }),
    ]);
    // The receipt read derives the job from the link.
    const receipt = await dbPaymentStore(db).findReceiptByTxRef(organizationId, "0xtx_paid_0001");
    expect(receipt?.jobId).toBe(paid.response.jobId);
  });

  it("a retry with the same key yields one job, one receipt, one link and one charge", async () => {
    const first = await payAndSpawn(ctx, db, request("paid-key-0002"), "0xtx_paid_0002");

    // Same proof again (a network retry of the paid request).
    const again = await spawnPaidAgent(
      ctx,
      request("paid-key-0002"),
      { scheme: "x402-mock", nonce: "n", binding: "ignored-on-replay", txRef: "0xtx_paid_0002" },
      db,
      provider,
    );
    // No proof at all: the request is already paid, so no 402 either.
    const bare = await spawnPaidAgent(ctx, request("paid-key-0002"), null, db, provider);
    // A second, different payment for the same request is not taken.
    const second = await spawnPaidAgent(
      ctx,
      request("paid-key-0002"),
      { scheme: "x402-mock", nonce: "n2", binding: "x", txRef: "0xtx_paid_0002_b" },
      db,
      provider,
    );

    for (const r of [again, bare, second]) {
      expect(r).toMatchObject({ kind: "ok", response: { jobId: first.jobId, receiptId: first.receiptId } });
    }
    const c = await counts(db, organizationId);
    expect(c).toMatchObject({ jobs: 1, receipts: 1, paymentCredits: 1 });
    expect(c.links).toHaveLength(1);
    expect(await dbPaymentStore(db).findReceiptByTxRef(organizationId, "0xtx_paid_0002_b")).toBeNull();
  });

  it("refuses, before charging, a key whose job another payment already funds", async () => {
    const first = await payAndSpawn(ctx, db, request("paid-key-0003"), "0xtx_paid_0003");

    // Same task and budget (same job fingerprint) on another model: a different
    // binding for the same job. It must not be charged a second time.
    const other = request("paid-key-0003", { model: "test/model-b" });
    await expect(spawnPaidAgent(ctx, other, null, db, provider)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "job_already_funded" },
    });
    const digest = bindingDigest({
      organizationId,
      skillVersionId: "agent:test/model-b",
      idempotencyKey: "paid-key-0003",
      amountMinor: 120,
      currency: "USD",
    });
    await expect(
      spawnPaidAgent(
        ctx,
        other,
        { scheme: "x402-mock", nonce: "n", binding: digest, txRef: "0xtx_paid_0003_b" },
        db,
        provider,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const c = await counts(db, organizationId);
    expect(c).toMatchObject({ jobs: 1, receipts: 1, paymentCredits: 1 });
    expect(c.links.map((l) => l.jobId)).toEqual([first.jobId]);
  });

  it("refuses, before charging, a key already used by an unpaid spawn or another request", async () => {
    await spawnAgent(ctx, request("paid-key-0004"), db);
    await expect(spawnPaidAgent(ctx, request("paid-key-0004"), null, db, provider)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });
    await expect(
      spawnPaidAgent(ctx, request("paid-key-0004", { task: "Something else" }), null, db, provider),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(await counts(db, organizationId)).toMatchObject({ jobs: 1, receipts: 0, paymentCredits: 0 });
  });

  it("a settlement whose job never committed is funded by the retry, not charged again", async () => {
    // The process dies after settlement commits and before the job transaction:
    // the receipt and its credit exist, the job does not.
    const binding: PaymentBinding = {
      organizationId,
      skillVersionId: `agent:${MODEL}`,
      idempotencyKey: "paid-key-0005",
      amountMinor: 120,
      currency: "USD",
    };
    const digest = bindingDigest(binding);
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: digest,
      txRef: "0xtx_paid_0005",
    });

    const before = await reconcileOrganization(ctx, db);
    expect(before.discrepancies).toEqual([{ kind: "receipt_without_job", receiptId: receipt.id }]);

    // The agent retries with the same key; it is not asked to pay again.
    const retried = await spawnPaidAgent(ctx, request("paid-key-0005"), null, db, provider);
    expect(retried).toMatchObject({ kind: "ok", response: { receiptId: receipt.id } });

    const c = await counts(db, organizationId);
    expect(c).toMatchObject({ jobs: 1, receipts: 1, paymentCredits: 1 });
    expect(c.links).toHaveLength(1);
    expect((await reconcileOrganization(ctx, db)).ok).toBe(true);
  });

  it("the job and its link commit together: a link that cannot be written leaves no job", async () => {
    // A receipt for this request's binding that already funds another job.
    const binding: PaymentBinding = {
      organizationId,
      skillVersionId: `agent:${MODEL}`,
      idempotencyKey: "paid-key-0009",
      amountMinor: 120,
      currency: "USD",
    };
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: bindingDigest(binding),
      txRef: "0xtx_paid_0009",
    });
    const elsewhere = await enqueueAgentJob(db, { organizationId, idempotencyKey: "paid-key-0009-x" });
    await dbPaymentStore(db).bindReceiptToJob(receipt.id, elsewhere.jobId);

    await expect(spawnPaidAgent(ctx, request("paid-key-0009"), null, db, provider)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "receipt_already_bound" },
    });
    // The job insert rolled back with the refused link: only the other job exists.
    const jobs = await db.select().from(schema.jobs).where(eq(schema.jobs.organizationId, organizationId));
    expect(jobs.map((j) => j.id)).toEqual([elsewhere.jobId]);
    const holds = await db
      .select()
      .from(schema.usageLedgerEntries)
      .where(eq(schema.usageLedgerEntries.kind, "hold"));
    expect(holds).toEqual([]);
  });

  it("reconciliation reports a missing link; the repair appends it from the stored idempotency key", async () => {
    // A crash between the job insert and the link (or a row from before the
    // link was wired): the job and the receipt share the key, with no link.
    const { jobId } = await enqueueAgentJob(db, { organizationId, idempotencyKey: "paid-key-0006" });
    const binding: PaymentBinding = {
      organizationId,
      skillVersionId: "skv_legacy",
      idempotencyKey: "paid-key-0006",
      amountMinor: 500,
      currency: "USD",
    };
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: bindingDigest(binding),
      txRef: "0xtx_paid_0006",
    });
    expect((await listPayments(ctx, db))[0]?.jobId).toBeNull();

    // A read reports what a repair would do and writes nothing.
    const read = await reconcileOrganization(ctx, db);
    expect(read).toMatchObject({
      ok: false,
      linksRepaired: 0,
      linksToRepair: [{ receiptId: receipt.id, jobId }],
      discrepancies: [{ kind: "receipt_without_job", receiptId: receipt.id }],
    });
    expect((await counts(db, organizationId)).links).toEqual([]);

    const report = await repairAndReconcileOrganization(ctx, db);
    expect(report).toMatchObject({ ok: true, linksRepaired: 1, linksToRepair: [], discrepancies: [] });
    expect((await counts(db, organizationId)).links).toEqual([
      expect.objectContaining({ receiptId: receipt.id, jobId }),
    ]);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.action, "billing.receipt_links_repaired"));
    expect(audits).toHaveLength(1);

    // Idempotent: a second run finds nothing to repair.
    expect(await repairAndReconcileOrganization(ctx, db)).toMatchObject({ ok: true, linksRepaired: 0 });
    expect(await reconcileOrganization(ctx, db)).toMatchObject({ ok: true, linksToRepair: [] });
  });

  it("dashboard reads show the job for the payment", async () => {
    const paid = await payAndSpawn(ctx, db, request("paid-key-0007"), "0xtx_paid_0007");

    expect((await listPayments(ctx, db))[0]).toMatchObject({ id: paid.receiptId, jobId: paid.jobId });
    expect((await getJobDetail(ctx, paid.jobId, db))?.receipt).toMatchObject({
      id: paid.receiptId,
      jobId: paid.jobId,
    });
    expect(await reconcileOrganization(ctx, db)).toMatchObject({ ok: true, linksRepaired: 0 });
  });

  it("the database refuses a second receipt for a job that is already funded", async () => {
    const paid = await payAndSpawn(ctx, db, request("paid-key-0008"), "0xtx_paid_0008");
    const binding: PaymentBinding = {
      organizationId,
      skillVersionId: "skv_other",
      idempotencyKey: "paid-key-0008-b",
      amountMinor: 120,
      currency: "USD",
    };
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: bindingDigest(binding),
      txRef: "0xtx_paid_0008_b",
    });

    await expect(dbPaymentStore(db).bindReceiptToJob(receipt.id, paid.jobId)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "job_already_funded" },
    });
    await expect(
      db.execute(
        sql`INSERT INTO x402_receipt_job_links (receipt_id, organization_id, job_id) VALUES (${receipt.id}, ${organizationId}, ${paid.jobId})`,
      ),
    ).rejects.toThrow(/unique|duplicate/i);
  });
});

describe("integration: paid spawn across orgs", () => {
  let db: TestDb;
  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    ({ db } = await createTestDb());
    __setTestDb(db as Parameters<typeof __setTestDb>[0]);
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
  });

  it("a proof paid for one org cannot fund a job in another", async () => {
    const one = await seedOrg(db, "org-paid-x1");
    const two = await seedOrg(db, "org-paid-x2");
    const ctxOne = userContext({ organizationId: one.organizationId, userId: one.userId, membershipId: "m", role: "owner" });
    const ctxTwo = userContext({ organizationId: two.organizationId, userId: two.userId, membershipId: "m", role: "owner" });

    const challenge = await spawnPaidAgent(ctxOne, request("paid-key-x001"), null, db, provider);
    if (challenge.kind !== "payment_required") throw new Error("expected a 402 challenge");
    const proof = proofFor(challenge.requirements, "0xtx_paid_x001");

    await expect(spawnPaidAgent(ctxTwo, request("paid-key-x001"), proof, db, provider)).rejects.toMatchObject({
      code: "PAYMENT_REQUIRED",
      details: { reason: "binding_mismatch" },
    });
    expect(await counts(db, two.organizationId)).toMatchObject({ jobs: 0, receipts: 0, paymentCredits: 0 });
  });

  it("link repair never reaches another org's job with the same key", async () => {
    const one = await seedOrg(db, "org-paid-x3");
    const two = await seedOrg(db, "org-paid-x4");
    const ctxOne = userContext({ organizationId: one.organizationId, userId: one.userId, membershipId: "m", role: "owner" });
    await enqueueAgentJob(db, { organizationId: two.organizationId, idempotencyKey: "paid-key-x002" });
    const binding: PaymentBinding = {
      organizationId: one.organizationId,
      skillVersionId: "skv_1",
      idempotencyKey: "paid-key-x002",
      amountMinor: 500,
      currency: "USD",
    };
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: bindingDigest(binding),
      txRef: "0xtx_paid_x002",
    });

    expect((await reconcileOrganization(ctxOne, db)).linksToRepair).toEqual([]);
    const report = await repairAndReconcileOrganization(ctxOne, db);
    expect(report.linksRepaired).toBe(0);
    expect(report.discrepancies).toEqual([{ kind: "receipt_without_job", receiptId: receipt.id }]);
    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual([]);
  });
});

describe("integration: POST /api/v1/spawn/paid", () => {
  let db: TestDb;
  let userId: string;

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
    setPaymentProvider(provider);
    ({ db } = await createTestDb());
    __setTestDb(db as never);
    ({ userId } = await seedOrg(db, "org-paid-route"));
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
    setPaymentProvider(undefined);
  });

  it("402 with requirements, then 201 with the job and its receipt", async () => {
    const body = { task: "Summarize the notes", model: MODEL, budgetMinor: 120, idempotencyKey: "route-key-0001" };
    const unpaid = await paidSpawnPost(post(body));
    expect(unpaid.status).toBe(402);
    const challenge = await unpaid.json();
    expect(challenge.error.code).toBe("PAYMENT_REQUIRED");
    const requirements = challenge.accepts[0] as PaymentRequirements;
    expect(requirements.amountMinor).toBe(120);

    const header = Buffer.from(JSON.stringify(proofFor(requirements, "0xtx_route_0001"))).toString("base64");
    const paid = await paidSpawnPost(post(body, { "x-payment": header }));
    expect(paid.status).toBe(201);
    const data = (await paid.json()).data;
    expect(data.receiptId).toMatch(/^\w+/);

    const again = await paidSpawnPost(post(body, { "x-payment": header }));
    expect((await again.json()).data).toMatchObject({ jobId: data.jobId, receiptId: data.receiptId });
    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual([
      expect.objectContaining({ receiptId: data.receiptId, jobId: data.jobId }),
    ]);
  });

  it("400 without an idempotency key or with a malformed X-PAYMENT", async () => {
    const noKey = await paidSpawnPost(post({ task: "Summarize", budgetMinor: 120 }));
    expect(noKey.status).toBe(400);
    const bad = await paidSpawnPost(
      post({ task: "Summarize", budgetMinor: 120, idempotencyKey: "route-key-0002" }, { "x-payment": "not-a-proof" }),
    );
    expect(bad.status).toBe(400);
  });
});

describe("integration: /api/admin/reconcile", () => {
  let db: TestDb;
  let userId: string;
  let organizationId: string;

  function call(method: "GET" | "POST"): NextRequest {
    return new NextRequest("http://test.local/api/admin/reconcile", {
      method,
      headers: { [SESSION_USER_HEADER]: userId },
    });
  }

  beforeEach(async () => {
    setRateLimiter(new InMemoryRateLimiter());
    ({ db } = await createTestDb());
    __setTestDb(db as never);
    ({ userId, organizationId } = await seedOrg(db, "org-reconcile-route"));
  });
  afterEach(() => {
    __setTestDb(undefined);
  });

  it("GET reports the repair without writing; POST appends the link", async () => {
    const { jobId } = await enqueueAgentJob(db, { organizationId, idempotencyKey: "route-reconcile-1" });
    const binding: PaymentBinding = {
      organizationId,
      skillVersionId: "skv_legacy",
      idempotencyKey: "route-reconcile-1",
      amountMinor: 500,
      currency: "USD",
    };
    const { receipt } = await settlePayment(dbPaymentStore(db), provider, dbLedgerStore(db), binding, {
      scheme: "x402-mock",
      nonce: "n",
      binding: bindingDigest(binding),
      txRef: "0xtx_route_reconcile_1",
    });

    for (let i = 0; i < 2; i++) {
      const read = await reconcileGet(call("GET"));
      expect(read.status).toBe(200);
      expect((await read.json()).data).toMatchObject({
        ok: false,
        linksRepaired: 0,
        linksToRepair: [{ receiptId: receipt.id, jobId }],
      });
    }
    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual([]);

    const repaired = await reconcilePost(call("POST"));
    expect(repaired.status).toBe(200);
    expect((await repaired.json()).data).toMatchObject({ ok: true, linksRepaired: 1, linksToRepair: [] });
    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual([
      expect.objectContaining({ receiptId: receipt.id, jobId }),
    ]);
  });
});
