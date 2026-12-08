/**
 * Integration: a paid job that needs approval and is then rejected keeps its
 * payment. There is no refund: the receipt stays, its one `payment` ledger
 * credit stays in the org's balance (the job never drew a hold or a charge),
 * and the rejection records the outcome explicitly: an append-only retention
 * note, a job log line and a `payment.retained` audit event, shown on the job
 * detail and the payments list.
 */

import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { __setTestDb } from "@/lib/db";
import { spawnAgent, spawnPaidAgent, type SpawnAgentRequest } from "@/modules/agents/spawn-service";
import { approveGatedJob, rejectGatedJob } from "@/modules/approvals/approval-service";
import { balanceForOrg } from "@/modules/billing/credit-service";
import { reconcileOrganization } from "@/modules/billing/reconciliation";
import { getJobDetail, listPayments } from "@/modules/dashboard/reads";
import { userContext, type AuthContext } from "@/modules/identity/access-control";
import { MockPaymentProvider } from "@/server/payments/mockProvider";
import type { PaymentRequirements } from "@/server/payments/types";
import { LocalQueue } from "@/server/queue/localQueue";
import { setJobQueue } from "@/server/queue/queue";
import { createTestDb, seedOrg, type TestDb } from "./harness";

const provider = new MockPaymentProvider("0xPAYTO", "base-sepolia");

function request(key: string): SpawnAgentRequest {
  return { task: "Summarize the notes", model: "test/model-a", budgetMinor: 120, idempotencyKey: key };
}

async function requireApproval(db: TestDb, organizationId: string): Promise<void> {
  await db.insert(schema.policyRules).values({
    organizationId,
    name: "approve every spend",
    effect: "require_approval",
    action: "*",
    resourcePattern: "*",
    conditions: { costAtLeastMinor: 1 },
    priority: 100,
    enabled: true,
  });
}

async function payAndSpawn(ctx: AuthContext, db: TestDb, key: string, txRef: string) {
  const challenge = await spawnPaidAgent(ctx, request(key), null, db, provider);
  if (challenge.kind !== "payment_required") throw new Error("expected a 402 challenge");
  const requirements: PaymentRequirements = challenge.requirements;
  const paid = await spawnPaidAgent(
    ctx,
    request(key),
    { scheme: "x402-mock", nonce: requirements.nonce, binding: requirements.binding, txRef },
    db,
    provider,
  );
  if (paid.kind !== "ok") throw new Error("expected a funded job");
  return paid.response;
}

describe("integration: a rejected paid job retains its payment", () => {
  let db: TestDb;
  let ctx: AuthContext;
  let organizationId: string;

  beforeEach(async () => {
    setJobQueue(new LocalQueue());
    ({ db } = await createTestDb());
    __setTestDb(db as Parameters<typeof __setTestDb>[0]);
    const seeded = await seedOrg(db, "org-paid-reject");
    organizationId = seeded.organizationId;
    ctx = userContext({ organizationId, userId: seeded.userId, membershipId: "m", role: "owner" });
    await requireApproval(db, organizationId);
  });
  afterEach(() => {
    __setTestDb(undefined);
    setJobQueue(undefined);
  });

  it("records the retention in the payments ledger, the audit log and the job log", async () => {
    const paid = await payAndSpawn(ctx, db, "reject-key-0001", "0xtx_reject_0001");
    expect(paid.status).toBe("awaiting_approval");
    const balanceBefore = await balanceForOrg(organizationId, "USD", db);

    const result = await rejectGatedJob(ctx, paid.jobId, "not needed", db);
    expect(result).toEqual({
      jobId: paid.jobId,
      status: "cancelled",
      payment: { receiptId: paid.receiptId, amountMinor: 120, currency: "USD", disposition: "retained" },
    });

    // One append-only retention note for the receipt and the job.
    const notes = await db.select().from(schema.x402PaymentRetentions);
    expect(notes).toEqual([
      expect.objectContaining({ receiptId: paid.receiptId, jobId: paid.jobId, organizationId, reason: "not needed" }),
    ]);

    // The money is untouched: the receipt, its single payment credit, and the
    // balance it put there all stay; nothing was refunded or credited again.
    const ledger = await db
      .select()
      .from(schema.usageLedgerEntries)
      .where(eq(schema.usageLedgerEntries.organizationId, organizationId));
    expect(ledger.filter((e) => e.kind === "payment")).toHaveLength(1);
    expect(ledger.filter((e) => e.kind === "refund" || e.kind === "credit")).toEqual([]);
    expect(ledger.filter((e) => e.jobId === paid.jobId)).toEqual([]); // no hold, no charge
    expect(await balanceForOrg(organizationId, "USD", db)).toBe(balanceBefore);
    expect(balanceBefore).toBe(120);

    // Audit: the rejection names the retained payment, and the payment has its own event.
    const audit = await db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.organizationId, organizationId));
    expect(audit.find((a) => a.action === "payment.retained")).toMatchObject({
      resourceType: "payment_receipt",
      resourceId: paid.receiptId,
      after: expect.objectContaining({ jobId: paid.jobId, amountMinor: 120, disposition: "retained" }),
    });
    expect(audit.find((a) => a.action === "approval.rejected")).toMatchObject({
      resourceId: paid.jobId,
      after: expect.objectContaining({ payment: expect.objectContaining({ receiptId: paid.receiptId }) }),
    });

    // Reads: job detail and payments list both show it.
    const detail = await getJobDetail(ctx, paid.jobId, db);
    expect(detail?.receipt).toMatchObject({ id: paid.receiptId, retentionReason: "not needed" });
    expect(detail?.receipt?.retainedAt).toBeInstanceOf(Date);
    expect(detail?.logs.map((l) => l.message)).toContain(
      "Payment retained: the job was rejected before it ran and is not refunded",
    );
    const [listed] = await listPayments(ctx, db);
    expect(listed).toMatchObject({ id: paid.receiptId, jobId: paid.jobId });
    expect(listed?.retainedAt).toBeInstanceOf(Date);

    // The books still reconcile: the receipt has its credit and its job.
    expect(await reconcileOrganization(ctx, db)).toMatchObject({ ok: true });
  });

  it("the retention note is append-only and written once", async () => {
    const paid = await payAndSpawn(ctx, db, "reject-key-0002", "0xtx_reject_0002");
    await rejectGatedJob(ctx, paid.jobId, undefined, db);
    await expect(rejectGatedJob(ctx, paid.jobId, "again", db)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.select().from(schema.x402PaymentRetentions)).toHaveLength(1);

    await expect(
      db.execute(sql`UPDATE x402_payment_retentions SET reason = 'edited' WHERE receipt_id = ${paid.receiptId}`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`DELETE FROM x402_payment_retentions WHERE receipt_id = ${paid.receiptId}`),
    ).rejects.toThrow();
  });

  it("an unpaid rejection and a paid approval write no retention note", async () => {
    const unpaid = await spawnAgent(ctx, request("reject-key-0003"), db);
    const rejected = await rejectGatedJob(ctx, unpaid.jobId, undefined, db);
    expect(rejected).toEqual({ jobId: unpaid.jobId, status: "cancelled" });

    const paid = await payAndSpawn(ctx, db, "reject-key-0004", "0xtx_reject_0004");
    await approveGatedJob(ctx, paid.jobId, db);

    expect(await db.select().from(schema.x402PaymentRetentions)).toEqual([]);
    const [listed] = await listPayments(ctx, db);
    expect(listed?.retainedAt).toBeNull();
    const retainedAudit = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, organizationId), eq(schema.auditEvents.action, "payment.retained")));
    expect(retainedAudit).toEqual([]);
  });
});
