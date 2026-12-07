/**
 * Integration: receipts are append-only. Binding a receipt to the job it funds
 * appends a row to x402_receipt_job_links (migration 0028) instead of updating
 * the receipt, re-binding is a no-op, and every read derives the job from the
 * link. The DB guard makes UPDATE/DELETE on receipts and links impossible.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { __setTestDb } from "@/lib/db";
import { userContext } from "@/modules/identity/access-control";
import { bindingDigest, settlePayment } from "@/modules/billing/payment-service";
import { dbPaymentStore } from "@/modules/billing/payment-repository";
import { dbLedgerStore } from "@/modules/billing/ledger-repository";
import { reconcileOrganization } from "@/modules/billing/reconciliation";
import { getJobDetail, listPayments } from "@/modules/dashboard/reads";
import { MockPaymentProvider } from "@/server/payments/mockProvider";
import type { PaymentBinding } from "@/server/payments/types";
import { createTestDb, enqueueAgentJob, seedOrg, type TestDb } from "./harness";

const provider = new MockPaymentProvider("0xPAYTO", "base-sepolia");

async function settle(db: TestDb, organizationId: string, key: string, txRef: string) {
  const binding: PaymentBinding = {
    organizationId,
    skillVersionId: "skv_1",
    idempotencyKey: key,
    amountMinor: 500,
    currency: "USD",
  };
  const proof = { scheme: "x402-mock", nonce: "n1", binding: bindingDigest(binding), txRef };
  const { receipt } = await settlePayment(
    dbPaymentStore(db),
    provider,
    dbLedgerStore(db),
    binding,
    proof,
  );
  return { receipt, binding };
}

async function receiptRow(db: TestDb, id: string) {
  return (
    await db.select().from(schema.x402PaymentReceipts).where(eq(schema.x402PaymentReceipts.id, id))
  )[0];
}

describe("integration: receipt to job binding is an append-only link", () => {
  let db: TestDb;
  beforeEach(async () => {
    ({ db } = await createTestDb());
    __setTestDb(db as Parameters<typeof __setTestDb>[0]);
  });
  afterEach(() => __setTestDb(undefined));

  it("binds by inserting a link row and leaves the receipt untouched", async () => {
    const { organizationId } = await seedOrg(db, "org-link-1");
    const { jobId } = await enqueueAgentJob(db, {
      organizationId,
      idempotencyKey: "job-link-0001",
    });
    const { receipt, binding } = await settle(db, organizationId, "pay-link-0001", "0xtx_link_1");
    expect(receipt.jobId).toBeNull();

    const before = await receiptRow(db, receipt.id);
    await dbPaymentStore(db).bindReceiptToJob(receipt.id, jobId);

    const links = await db.select().from(schema.x402ReceiptJobLinks);
    expect(links).toEqual([
      expect.objectContaining({ receiptId: receipt.id, organizationId, jobId }),
    ]);
    // The receipt row is byte-for-byte what was issued: nothing was updated.
    expect(await receiptRow(db, receipt.id)).toEqual(before);

    // Reads derive the job from the link.
    const store = dbPaymentStore(db);
    expect((await store.findReceiptByBinding(organizationId, bindingDigest(binding)))?.jobId).toBe(
      jobId,
    );
    expect((await store.findReceiptByTxRef(organizationId, "0xtx_link_1"))?.jobId).toBe(jobId);
  });

  it("re-binding the same receipt to the same job is a no-op", async () => {
    const { organizationId } = await seedOrg(db, "org-link-2");
    const { jobId } = await enqueueAgentJob(db, {
      organizationId,
      idempotencyKey: "job-link-0002",
    });
    const { receipt } = await settle(db, organizationId, "pay-link-0002", "0xtx_link_2");
    const store = dbPaymentStore(db);

    await store.bindReceiptToJob(receipt.id, jobId);
    const first = await db.select().from(schema.x402ReceiptJobLinks);
    await store.bindReceiptToJob(receipt.id, jobId);
    await store.bindReceiptToJob(receipt.id, jobId);

    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual(first);
  });

  it("refuses to let one receipt fund a second job", async () => {
    const { organizationId } = await seedOrg(db, "org-link-3");
    const a = await enqueueAgentJob(db, { organizationId, idempotencyKey: "job-link-0003a" });
    const b = await enqueueAgentJob(db, { organizationId, idempotencyKey: "job-link-0003b" });
    const { receipt } = await settle(db, organizationId, "pay-link-0003", "0xtx_link_3");
    const store = dbPaymentStore(db);

    await store.bindReceiptToJob(receipt.id, a.jobId);
    await expect(store.bindReceiptToJob(receipt.id, b.jobId)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const links = await db.select().from(schema.x402ReceiptJobLinks);
    expect(links.map((l) => l.jobId)).toEqual([a.jobId]);
  });

  it("refuses to bind a receipt to another org's job", async () => {
    const one = await seedOrg(db, "org-link-4a");
    const two = await seedOrg(db, "org-link-4b");
    const foreign = await enqueueAgentJob(db, {
      organizationId: two.organizationId,
      idempotencyKey: "job-link-0004",
    });
    const { receipt } = await settle(db, one.organizationId, "pay-link-0004", "0xtx_link_4");

    await expect(
      dbPaymentStore(db).bindReceiptToJob(receipt.id, foreign.jobId),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await db.select().from(schema.x402ReceiptJobLinks)).toEqual([]);
  });

  it("dashboard reads and reconciliation derive the job from the link", async () => {
    const { organizationId, userId } = await seedOrg(db, "org-link-5");
    const ctx = userContext({ organizationId, userId, membershipId: "m", role: "owner" });
    const { jobId } = await enqueueAgentJob(db, {
      organizationId,
      idempotencyKey: "job-link-0005",
    });
    const { receipt } = await settle(db, organizationId, "pay-link-0005", "0xtx_link_5");

    expect((await listPayments(ctx, db))[0]?.jobId).toBeNull();
    expect((await getJobDetail(ctx, jobId, db))?.receipt).toBeNull();

    await dbPaymentStore(db).bindReceiptToJob(receipt.id, jobId);

    expect((await listPayments(ctx, db))[0]).toMatchObject({ id: receipt.id, jobId });
    expect((await getJobDetail(ctx, jobId, db))?.receipt).toMatchObject({ id: receipt.id, jobId });
    const report = await reconcileOrganization(ctx, db);
    expect(report.receiptsChecked).toBe(1);
    expect(report.discrepancies).toEqual([]);
  });

  it("the database refuses UPDATE and DELETE on receipts and links", async () => {
    const { organizationId } = await seedOrg(db, "org-link-6");
    const { jobId } = await enqueueAgentJob(db, {
      organizationId,
      idempotencyKey: "job-link-0006",
    });
    const { receipt } = await settle(db, organizationId, "pay-link-0006", "0xtx_link_6");
    await dbPaymentStore(db).bindReceiptToJob(receipt.id, jobId);

    // Even a "harmless" timestamp touch is refused: no column of a receipt may change.
    await expect(
      db.execute(sql`UPDATE x402_payment_receipts SET updated_at = now() WHERE id = ${receipt.id}`),
    ).rejects.toThrow(/append-only/i);
    await expect(
      db.execute(sql`DELETE FROM x402_payment_receipts WHERE id = ${receipt.id}`),
    ).rejects.toThrow(/append-only|foreign key/i);
    await expect(
      db.execute(
        sql`UPDATE x402_receipt_job_links SET job_id = job_id WHERE receipt_id = ${receipt.id}`,
      ),
    ).rejects.toThrow(/append-only/i);
    await expect(
      db.execute(sql`DELETE FROM x402_receipt_job_links WHERE receipt_id = ${receipt.id}`),
    ).rejects.toThrow(/append-only/i);
  });
});

describe("migration 0028: existing receipt bindings carry over", () => {
  it("moves x402_payment_receipts.job_id into the link table before dropping it", async () => {
    const dir = fileURLToPath(new URL("../../drizzle", import.meta.url));
    const journal = JSON.parse(readFileSync(`${dir}/meta/_journal.json`, "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    const tags = journal.entries.map((e) => e.tag);
    const at = tags.indexOf("0028_receipt_job_links");
    expect(at).toBeGreaterThan(0);

    // Apply everything before 0028, then write a receipt the old way.
    const client = new PGlite();
    for (const tag of tags.slice(0, at))
      await client.exec(readFileSync(`${dir}/${tag}.sql`, "utf8"));
    const db = drizzle(client, { schema }) as unknown as TestDb;
    const { organizationId } = await seedOrg(db, "org-mig-1");
    const { jobId } = await enqueueAgentJob(db, { organizationId, idempotencyKey: "job-mig-0001" });
    await client.exec(`
      INSERT INTO x402_payment_attempts (id, organization_id, idempotency_key, amount_minor, currency, scheme, nonce, status)
      VALUES ('pat_mig', '${organizationId}', 'pay-mig-0001', 500, 'USD', 'x402-mock', 'n', 'settled');
      INSERT INTO x402_payment_receipts (id, organization_id, job_id, payment_attempt_id, amount_minor, currency, tx_ref)
      VALUES ('rcpt_bound', '${organizationId}', '${jobId}', 'pat_mig', 500, 'USD', '0xtx_mig_1'),
             ('rcpt_free', '${organizationId}', NULL, 'pat_mig', 500, 'USD', '0xtx_mig_2');
    `);

    await client.exec(readFileSync(`${dir}/${tags[at]}.sql`, "utf8"));

    const links = await db.select().from(schema.x402ReceiptJobLinks);
    expect(links).toEqual([
      expect.objectContaining({ receiptId: "rcpt_bound", organizationId, jobId }),
    ]);
    const cols = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'x402_payment_receipts'`,
    );
    expect(cols.rows.map((r) => r.column_name)).not.toContain("job_id");
  });
});
