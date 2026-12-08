/**
 * Ledger reconciliation. Verifies that the append-only usage ledger agrees with
 * the source records it is derived from — every payment receipt has a matching
 * `payment` ledger credit and funds a job, and every succeeded paid job has a
 * `charge`. Surfaces drift for dispute resolution and monitoring. The
 * comparison core is pure.
 *
 * Reading is read-only: {@link reconcileOrganization} reports the missing
 * receipt to job links a repair would append (`linksToRepair`) and writes
 * nothing. {@link repairAndReconcileOrganization} appends those links from the
 * stored idempotency key ({@link repairReceiptJobLinks}), then reconciles. A
 * receipt that still funds no job is reported, since that is money taken with
 * nothing run.
 */

import { and, eq } from "drizzle-orm";

import { getDb } from "@/lib/db";
import * as schema from "@/lib/db/schema";
import {
  planReceiptJobLinkRepairs,
  repairReceiptJobLinks,
  type ReceiptJobLinkRepair,
} from "@/modules/billing/payment-repository";
import { writeAudit } from "@/modules/governance/audit";
import { requirePermission, type AuthContext } from "@/modules/identity/access-control";

export interface Discrepancy {
  kind:
    | "missing_payment_entry"
    | "payment_amount_mismatch"
    | "receipt_without_job"
    | "missing_charge_entry";
  receiptId?: string;
  jobId?: string;
  expectedMinor?: number;
  foundMinor?: number;
}

export interface ReceiptLite {
  id: string;
  jobId: string | null;
  amountMinor: number;
  currency: string;
}
export interface ChargeableJobLite {
  id: string;
  costMinor: number;
  costCurrency: string;
}
export interface LedgerLite {
  kind: string;
  refType: string | null;
  refId: string | null;
  jobId: string | null;
  amountMinor: number;
  currency: string;
}

/** Pure reconciliation of receipts + chargeable jobs against ledger entries. */
export function reconcile(
  receipts: readonly ReceiptLite[],
  chargeableJobs: readonly ChargeableJobLite[],
  ledger: readonly LedgerLite[],
): Discrepancy[] {
  const discrepancies: Discrepancy[] = [];

  for (const receipt of receipts) {
    const entry = ledger.find(
      (e) =>
        e.kind === "payment" &&
        e.refType === "payment_receipt" &&
        e.refId === receipt.id &&
        e.currency === receipt.currency,
    );
    if (!entry) {
      discrepancies.push({ kind: "missing_payment_entry", receiptId: receipt.id });
    } else if (entry.amountMinor !== receipt.amountMinor) {
      discrepancies.push({
        kind: "payment_amount_mismatch",
        receiptId: receipt.id,
        expectedMinor: receipt.amountMinor,
        foundMinor: entry.amountMinor,
      });
    }
    if (!receipt.jobId) {
      discrepancies.push({ kind: "receipt_without_job", receiptId: receipt.id });
    }
  }

  for (const job of chargeableJobs) {
    const charge = ledger.find(
      (e) => e.kind === "charge" && e.jobId === job.id && e.currency === job.costCurrency,
    );
    if (!charge) {
      discrepancies.push({ kind: "missing_charge_entry", jobId: job.id, expectedMinor: job.costMinor });
    }
  }

  return discrepancies;
}

export interface ReconciliationReport {
  ok: boolean;
  /** Receipt to job links this run appended (always 0 on a read). */
  linksRepaired: number;
  /** Missing links a repair would append (empty after a repair). */
  linksToRepair: ReceiptJobLinkRepair[];
  receiptsChecked: number;
  jobsChecked: number;
  discrepancies: Discrepancy[];
}

/**
 * Reconcile an organization's ledger against its receipts and succeeded jobs.
 * Read-only: missing links are reported in `linksToRepair`, never written.
 */
export async function reconcileOrganization(
  ctx: AuthContext,
  db: ReturnType<typeof getDb> = getDb(),
): Promise<ReconciliationReport> {
  requirePermission(ctx, "billing.read");
  return compare(ctx.organizationId, 0, db);
}

/**
 * Append the org's missing receipt to job links, then reconcile. The repair
 * only appends a fact the paid path should already have written, and is
 * idempotent; it is audited when it appends anything.
 */
export async function repairAndReconcileOrganization(
  ctx: AuthContext,
  db: ReturnType<typeof getDb> = getDb(),
): Promise<ReconciliationReport> {
  requirePermission(ctx, "billing.manage");
  const repaired = await repairReceiptJobLinks(ctx.organizationId, db);
  if (repaired.length > 0) {
    await writeAudit(
      ctx,
      {
        action: "billing.receipt_links_repaired",
        resourceType: "payment_receipt",
        after: { links: repaired },
      },
      db,
    );
  }
  return compare(ctx.organizationId, repaired.length, db);
}

async function compare(
  org: string,
  linksRepaired: number,
  db: ReturnType<typeof getDb>,
): Promise<ReconciliationReport> {
  const [receipts, jobs, ledger, linksToRepair] = await Promise.all([
    db
      .select({
        id: schema.x402PaymentReceipts.id,
        // The funded job is derived from the append-only link, never stored on the receipt.
        jobId: schema.x402ReceiptJobLinks.jobId,
        amountMinor: schema.x402PaymentReceipts.amountMinor,
        currency: schema.x402PaymentReceipts.currency,
      })
      .from(schema.x402PaymentReceipts)
      .leftJoin(
        schema.x402ReceiptJobLinks,
        eq(schema.x402ReceiptJobLinks.receiptId, schema.x402PaymentReceipts.id),
      )
      .where(eq(schema.x402PaymentReceipts.organizationId, org)),
    db
      .select({
        id: schema.jobs.id,
        costMinor: schema.jobs.costMinor,
        costCurrency: schema.jobs.costCurrency,
      })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.organizationId, org), eq(schema.jobs.status, "succeeded"))),
    db
      .select({
        kind: schema.usageLedgerEntries.kind,
        refType: schema.usageLedgerEntries.refType,
        refId: schema.usageLedgerEntries.refId,
        jobId: schema.usageLedgerEntries.jobId,
        amountMinor: schema.usageLedgerEntries.amountMinor,
        currency: schema.usageLedgerEntries.currency,
      })
      .from(schema.usageLedgerEntries)
      .where(eq(schema.usageLedgerEntries.organizationId, org)),
    planReceiptJobLinkRepairs(org, db),
  ]);

  const chargeable = jobs.filter((j) => j.costMinor > 0);
  const discrepancies = reconcile(receipts, chargeable, ledger);
  return {
    ok: discrepancies.length === 0,
    linksRepaired,
    linksToRepair,
    receiptsChecked: receipts.length,
    jobsChecked: chargeable.length,
    discrepancies,
  };
}
