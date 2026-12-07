/**
 * Postgres-backed {@link PaymentStore}: persists x402 payment attempts + receipts
 * to the `x402_payment_attempts` / `x402_payment_receipts` tables. The DB unique
 * indexes (`x402_attempts_org_idem_uq`, `x402_receipts_org_txref_uq`) enforce the
 * single-use guarantees the service relies on. Pairs with `dbLedgerStore` so
 * settlement writes both the receipt and its append-only payment credit.
 *
 * Receipts are append-only: this module only ever INSERTs them. The job a
 * receipt funds is a separate append-only row in `x402_receipt_job_links`, and
 * every read derives `jobId` by joining it ({@link receiptWithJobColumns}).
 */

import { and, eq, getTableColumns } from "drizzle-orm";

import { getDb } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import { Errors } from "@/lib/errors";
import type {
  PaymentAttemptRecord,
  PaymentReceiptRecord,
  PaymentStore,
} from "@/modules/billing/payment-service";

type Db = ReturnType<typeof getDb>;

function toAttempt(row: typeof schema.x402PaymentAttempts.$inferSelect): PaymentAttemptRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    jobId: row.jobId,
    idempotencyKey: row.idempotencyKey,
    amountMinor: row.amountMinor,
    currency: row.currency,
    scheme: row.scheme,
    nonce: row.nonce,
    binding: row.binding,
    status: row.status,
    challenge: row.challenge,
    proof: row.proof,
    providerRef: row.providerRef,
    createdAt: row.createdAt,
  };
}

/**
 * Receipt columns plus the job it funds, derived from the link table. Select
 * with {@link selectReceiptsWithJob} (or the same left join) so every reader
 * sees one answer to "which job did this receipt pay for".
 */
export const receiptWithJobColumns = {
  ...getTableColumns(schema.x402PaymentReceipts),
  jobId: schema.x402ReceiptJobLinks.jobId,
};

export type ReceiptWithJob = typeof schema.x402PaymentReceipts.$inferSelect & { jobId: string | null };

/** `SELECT receipts LEFT JOIN links`: add `.where(...)` / `.orderBy(...)` as needed. */
export function selectReceiptsWithJob(db: Db = getDb()) {
  return db
    .select(receiptWithJobColumns)
    .from(schema.x402PaymentReceipts)
    .leftJoin(
      schema.x402ReceiptJobLinks,
      eq(schema.x402ReceiptJobLinks.receiptId, schema.x402PaymentReceipts.id),
    );
}

function toReceipt(row: ReceiptWithJob): PaymentReceiptRecord {
  return {
    id: row.id,
    organizationId: row.organizationId,
    jobId: row.jobId,
    paymentAttemptId: row.paymentAttemptId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    txRef: row.txRef,
    binding: row.binding,
    providerRef: row.providerRef,
    createdAt: row.createdAt,
  };
}

export function dbPaymentStore(db: Db = getDb()): PaymentStore {
  const store: PaymentStore = {
    async insertAttempt(record) {
      // Upsert on (organizationId, idempotencyKey): issueChallenge creates the
      // 'pending' attempt and settlePayment settles the SAME (org, key) binding.
      // A plain insert would violate x402_attempts_org_idem_uq on settle, so the
      // whole settlement path could never complete against the real store. On
      // conflict, advance the existing attempt to the presented state.
      const row = (
        await db
          .insert(schema.x402PaymentAttempts)
          .values({
            id: record.id,
            organizationId: record.organizationId,
            jobId: record.jobId,
            idempotencyKey: record.idempotencyKey,
            amountMinor: record.amountMinor,
            currency: record.currency,
            scheme: record.scheme,
            nonce: record.nonce,
            binding: record.binding,
            status: record.status,
            challenge: record.challenge ?? null,
            proof: record.proof ?? null,
            providerRef: record.providerRef,
            settledAt: record.status === "settled" ? record.createdAt : null,
            createdAt: record.createdAt,
          })
          .onConflictDoUpdate({
            target: [schema.x402PaymentAttempts.organizationId, schema.x402PaymentAttempts.idempotencyKey],
            set: {
              status: record.status,
              scheme: record.scheme,
              nonce: record.nonce,
              binding: record.binding,
              challenge: record.challenge ?? null,
              proof: record.proof ?? null,
              providerRef: record.providerRef,
              settledAt: record.status === "settled" ? record.createdAt : null,
              updatedAt: record.createdAt,
            },
          })
          .returning()
      )[0];
      if (!row) throw Errors.internal("Failed to insert payment attempt");
      return toAttempt(row);
    },

    async insertReceipt(record) {
      const row = (
        await db
          .insert(schema.x402PaymentReceipts)
          .values({
            id: record.id,
            organizationId: record.organizationId,
            paymentAttemptId: record.paymentAttemptId,
            amountMinor: record.amountMinor,
            currency: record.currency,
            txRef: record.txRef,
            binding: record.binding,
            providerRef: record.providerRef,
            issuedAt: record.createdAt,
            createdAt: record.createdAt,
          })
          .returning()
      )[0];
      if (!row) throw Errors.internal("Failed to insert payment receipt");
      // The job a receipt funds is never a column on the receipt. When the
      // caller already knows it, record it as the link fact right away.
      if (record.jobId) await store.bindReceiptToJob(row.id, record.jobId);
      return toReceipt({ ...row, jobId: record.jobId });
    },

    async findReceiptByBinding(organizationId, binding) {
      const row = (
        await selectReceiptsWithJob(db)
          .where(
            and(
              eq(schema.x402PaymentReceipts.organizationId, organizationId),
              eq(schema.x402PaymentReceipts.binding, binding),
            ),
          )
          .limit(1)
      )[0];
      return row ? toReceipt(row) : null;
    },

    async findReceiptByTxRef(organizationId, txRef) {
      const row = (
        await selectReceiptsWithJob(db)
          .where(
            and(
              eq(schema.x402PaymentReceipts.organizationId, organizationId),
              eq(schema.x402PaymentReceipts.txRef, txRef),
            ),
          )
          .limit(1)
      )[0];
      return row ? toReceipt(row) : null;
    },

    async bindReceiptToJob(receiptId, jobId) {
      // Both sides must exist and belong to the same org: a receipt can never
      // fund another tenant's job.
      const receipt = (
        await db
          .select({ organizationId: schema.x402PaymentReceipts.organizationId })
          .from(schema.x402PaymentReceipts)
          .where(eq(schema.x402PaymentReceipts.id, receiptId))
          .limit(1)
      )[0];
      const job = (
        await db
          .select({ organizationId: schema.jobs.organizationId })
          .from(schema.jobs)
          .where(eq(schema.jobs.id, jobId))
          .limit(1)
      )[0];
      if (!receipt || !job || receipt.organizationId !== job.organizationId) {
        throw Errors.notFound("Payment receipt or job not found");
      }

      // Append the link. The primary key on receipt_id makes it write-once: a
      // concurrent or repeated bind inserts nothing.
      const inserted = await db
        .insert(schema.x402ReceiptJobLinks)
        .values({ receiptId, organizationId: receipt.organizationId, jobId })
        .onConflictDoNothing({ target: schema.x402ReceiptJobLinks.receiptId })
        .returning({ jobId: schema.x402ReceiptJobLinks.jobId });
      if (inserted[0]) return;

      // Already linked: the same job is an idempotent no-op; a different job
      // would make one payment fund two executions, so it is refused.
      const existing = (
        await db
          .select({ jobId: schema.x402ReceiptJobLinks.jobId })
          .from(schema.x402ReceiptJobLinks)
          .where(eq(schema.x402ReceiptJobLinks.receiptId, receiptId))
          .limit(1)
      )[0];
      if (existing?.jobId === jobId) return;
      throw Errors.conflict("Payment receipt already funds another job", {
        reason: "receipt_already_bound",
      });
    },
  };
  return store;
}
