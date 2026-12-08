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

import { and, asc, eq, getTableColumns, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { getDb } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import { ErrorCode, Errors, isAppError, uniqueViolation } from "@/lib/errors";
import { logger } from "@/lib/logger";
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
  /** When the funded job was rejected and the payment retained (no refund), else null. */
  retainedAt: schema.x402PaymentRetentions.createdAt,
  /** The approver's rejection reason for a retained payment, if one was given. */
  retentionReason: schema.x402PaymentRetentions.reason,
};

export type ReceiptWithJob = typeof schema.x402PaymentReceipts.$inferSelect & {
  jobId: string | null;
  retainedAt: Date | null;
  retentionReason: string | null;
};

/** `SELECT receipts LEFT JOIN links LEFT JOIN retentions`: add `.where(...)` / `.orderBy(...)` as needed. */
export function selectReceiptsWithJob(db: Db = getDb()) {
  return db
    .select(receiptWithJobColumns)
    .from(schema.x402PaymentReceipts)
    .leftJoin(
      schema.x402ReceiptJobLinks,
      eq(schema.x402ReceiptJobLinks.receiptId, schema.x402PaymentReceipts.id),
    )
    .leftJoin(
      schema.x402PaymentRetentions,
      eq(schema.x402PaymentRetentions.receiptId, schema.x402PaymentReceipts.id),
    );
}

function toReceipt(row: Omit<ReceiptWithJob, "retainedAt" | "retentionReason">): PaymentReceiptRecord {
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
      // conflict, advance the existing attempt to the presented state, unless
      // it is already settled: a challenge that races a settlement (or follows
      // one) must never wind the settled record back to 'pending'.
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
            setWhere: ne(schema.x402PaymentAttempts.status, "settled"),
          })
          .returning()
      )[0];
      if (row) return toAttempt(row);

      // The key's attempt is already settled and was left as it is.
      const settled = await store.findAttemptByKey(record.organizationId, record.idempotencyKey);
      if (!settled) throw Errors.internal("Failed to insert payment attempt");
      if (record.status === "settled" && settled.binding !== record.binding) {
        throw Errors.idempotencyConflict("Idempotency key was already paid for a different request");
      }
      return settled;
    },

    async findAttemptByKey(organizationId, idempotencyKey) {
      const row = (
        await db
          .select()
          .from(schema.x402PaymentAttempts)
          .where(
            and(
              eq(schema.x402PaymentAttempts.organizationId, organizationId),
              eq(schema.x402PaymentAttempts.idempotencyKey, idempotencyKey),
            ),
          )
          .limit(1)
      )[0];
      return row ? toAttempt(row) : null;
    },

    async withPaymentLock(organizationId, idempotencyKey, fn) {
      // A transaction-scoped advisory lock on the (org, key): a second
      // settlement of the same key blocks here until the first commits, then
      // reads its receipt. The lock is released with the transaction, so a
      // crashed request never leaves it held. Holding the transaction across
      // the provider call is bounded by the provider's own timeouts.
      return db.transaction(async (tx) => {
        const lockKey = `x402-settle:${organizationId}:${idempotencyKey}`;
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
        return fn(dbPaymentStore(tx as Db));
      });
    },

    async insertReceipt(record) {
      let row: typeof schema.x402PaymentReceipts.$inferSelect | undefined;
      try {
        row = (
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
      } catch (error) {
        // The only unique key a new receipt can hit is (org, txRef): another
        // request recorded this settlement reference first.
        if (uniqueViolation(error)) {
          throw Errors.conflict("Payment settlement reference has already been used", {
            reason: "txref_reused",
          });
        }
        throw error;
      }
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

      // Append the link. The primary key on receipt_id and the unique index on
      // job_id make it write-once in both directions: a concurrent or repeated
      // bind inserts nothing (and, inside a transaction, aborts nothing).
      const inserted = await db
        .insert(schema.x402ReceiptJobLinks)
        .values({ receiptId, organizationId: receipt.organizationId, jobId })
        .onConflictDoNothing()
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
      if (existing) {
        throw Errors.conflict("Payment receipt already funds another job", {
          reason: "receipt_already_bound",
        });
      }
      // The receipt is free, so the job is what is taken: it is already funded
      // by a different receipt, and one execution is never paid for twice.
      throw Errors.conflict("Job is already funded by another payment receipt", {
        reason: "job_already_funded",
      });
    },
  };
  return store;
}

/** The receipt that funds a job, if any, scoped to the caller's org. */
export async function findReceiptForJob(
  organizationId: string,
  jobId: string,
  db: Db = getDb(),
): Promise<PaymentReceiptRecord | null> {
  const row = (
    await selectReceiptsWithJob(db)
      .where(
        and(
          eq(schema.x402ReceiptJobLinks.jobId, jobId),
          eq(schema.x402PaymentReceipts.organizationId, organizationId),
        ),
      )
      .limit(1)
  )[0];
  return row ? toReceipt(row) : null;
}

/**
 * Record that a receipt's payment is retained because the job it funded was
 * rejected before it ran. Append-only and exactly-once: the receipt id is the
 * primary key and the job id is unique, so a repeated or concurrent call
 * inserts nothing. Returns true when this call wrote the note. Call it in the
 * rejection's transaction so the note and the cancelled job commit together.
 */
export async function recordPaymentRetained(
  receipt: Pick<PaymentReceiptRecord, "id" | "organizationId">,
  jobId: string,
  reason: string | null,
  db: Db = getDb(),
): Promise<boolean> {
  const inserted = await db
    .insert(schema.x402PaymentRetentions)
    .values({ receiptId: receipt.id, organizationId: receipt.organizationId, jobId, reason })
    .onConflictDoNothing()
    .returning({ receiptId: schema.x402PaymentRetentions.receiptId });
  return inserted.length > 0;
}

/** A receipt to job link that a repair would append. */
export interface ReceiptJobLinkRepair {
  receiptId: string;
  jobId: string;
}

/**
 * The missing receipt to job links one org's repair would append, derived from
 * the stored idempotency key. Read-only. A paid request carries one key
 * through the 402 challenge, the settled attempt
 * (x402_payment_attempts.idempotency_key) and the job it creates
 * (jobs.idempotency_key), so an unlinked receipt whose attempt key names a job
 * in the same org is that job's payment. The paid spawn path links both in the
 * job's own transaction; this finds receipts that missed it (a crash between
 * settlement and the link, or rows written before the link was wired).
 *
 * A job another receipt already funds is left out: the link would be refused,
 * so a repair cannot write it and reconciliation reports the receipt instead.
 */
export async function planReceiptJobLinkRepairs(
  organizationId: string,
  db: Db = getDb(),
): Promise<ReceiptJobLinkRepair[]> {
  const receiptLink = alias(schema.x402ReceiptJobLinks, "receipt_link");
  const jobLink = alias(schema.x402ReceiptJobLinks, "job_link");
  return db
    .select({ receiptId: schema.x402PaymentReceipts.id, jobId: schema.jobs.id })
    .from(schema.x402PaymentReceipts)
    .innerJoin(
      schema.x402PaymentAttempts,
      and(
        eq(schema.x402PaymentAttempts.id, schema.x402PaymentReceipts.paymentAttemptId),
        eq(schema.x402PaymentAttempts.organizationId, schema.x402PaymentReceipts.organizationId),
      ),
    )
    .innerJoin(
      schema.jobs,
      and(
        eq(schema.jobs.organizationId, schema.x402PaymentReceipts.organizationId),
        eq(schema.jobs.idempotencyKey, schema.x402PaymentAttempts.idempotencyKey),
      ),
    )
    .leftJoin(receiptLink, eq(receiptLink.receiptId, schema.x402PaymentReceipts.id))
    .leftJoin(jobLink, eq(jobLink.jobId, schema.jobs.id))
    .where(
      and(
        eq(schema.x402PaymentReceipts.organizationId, organizationId),
        isNull(receiptLink.receiptId),
        isNull(jobLink.receiptId),
      ),
    )
    .orderBy(asc(schema.x402PaymentReceipts.createdAt));
}

/**
 * Append the links {@link planReceiptJobLinkRepairs} finds for one org.
 *
 * Append-only and idempotent: it only inserts links through
 * {@link PaymentStore.bindReceiptToJob}, which refuses a receipt that already
 * funds another job and a job another receipt already funds (a race with the
 * paid path). Those conflicts are skipped and left for reconciliation to
 * report. Returns the links it appended.
 */
export async function repairReceiptJobLinks(
  organizationId: string,
  db: Db = getDb(),
): Promise<ReceiptJobLinkRepair[]> {
  const planned = await planReceiptJobLinkRepairs(organizationId, db);
  const store = dbPaymentStore(db);
  const linked: ReceiptJobLinkRepair[] = [];
  for (const { receiptId, jobId } of planned) {
    try {
      await store.bindReceiptToJob(receiptId, jobId);
      linked.push({ receiptId, jobId });
    } catch (error) {
      if (!isAppError(error) || error.code !== ErrorCode.CONFLICT) throw error;
      logger.warn("Receipt link repair skipped a conflicting link", {
        organizationId,
        receiptId,
        jobId,
        reason: error.details?.reason,
      });
    }
  }
  return linked;
}
