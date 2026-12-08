/**
 * x402 payment binding + settlement core. Storage- and provider-agnostic so the
 * security-critical rules can be unit-tested exhaustively:
 *
 * 1. A payment is bound to the exact (org, skill version, idempotency key,
 *    price, currency) tuple via {@link bindingDigest}.
 * 2. Settling the same idempotency key again returns the existing receipt
 *    (idempotent — no double charge).
 * 3. A settlement reference (txRef) can fund at most one binding (no reuse for a
 *    different job).
 * 4. A proof must verify against the challenge for the requested binding.
 */

import { createHash } from "node:crypto";

import { Errors } from "@/lib/errors";
import { newId, IdPrefix } from "@/lib/ids";
import { systemClock, type Clock } from "@/lib/time";
import { appendEntry, type LedgerStore } from "@/modules/billing/ledger-service";
import type {
  PaymentBinding,
  PaymentProof,
  PaymentProvider,
  PaymentRequirements,
} from "@/server/payments/types";

/** Deterministic, order-independent digest of a payment binding. */
export function bindingDigest(binding: PaymentBinding): string {
  const canonical = JSON.stringify({
    amountMinor: binding.amountMinor,
    currency: binding.currency.toUpperCase(),
    idempotencyKey: binding.idempotencyKey,
    organizationId: binding.organizationId,
    skillVersionId: binding.skillVersionId,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface PaymentAttemptRecord {
  id: string;
  organizationId: string;
  jobId: string | null;
  idempotencyKey: string;
  amountMinor: number;
  currency: string;
  scheme: string;
  nonce: string;
  binding: string;
  status: "pending" | "settled" | "failed" | "expired";
  challenge: unknown;
  proof: unknown;
  providerRef: string | null;
  createdAt: Date;
}

export interface PaymentReceiptRecord {
  id: string;
  organizationId: string;
  /** The job this receipt funds, derived from its append-only job link (null until linked). */
  jobId: string | null;
  paymentAttemptId: string;
  amountMinor: number;
  currency: string;
  txRef: string;
  binding: string;
  providerRef: string | null;
  createdAt: Date;
}

export interface PaymentStore {
  insertAttempt(record: PaymentAttemptRecord): Promise<PaymentAttemptRecord>;
  insertReceipt(record: PaymentReceiptRecord): Promise<PaymentReceiptRecord>;
  findReceiptByBinding(organizationId: string, binding: string): Promise<PaymentReceiptRecord | null>;
  findReceiptByTxRef(organizationId: string, txRef: string): Promise<PaymentReceiptRecord | null>;
  /**
   * Record which job a receipt funds as a new append-only fact (never an update
   * of the receipt). Re-binding to the same job is a no-op; binding a receipt
   * that already funds a different job is a conflict.
   */
  bindReceiptToJob(receiptId: string, jobId: string): Promise<void>;
  /** The payment attempt recorded for an (org, idempotency key), if any. */
  findAttemptByKey(organizationId: string, idempotencyKey: string): Promise<PaymentAttemptRecord | null>;
  /**
   * Run `fn` while holding the settlement lock for one (org, idempotency key),
   * with a store whose writes commit together when `fn` returns. Settlements
   * of the same key run one at a time, so a concurrent loser sees the winner's
   * receipt and never presents its own proof to the provider.
   */
  withPaymentLock<T>(
    organizationId: string,
    idempotencyKey: string,
    fn: (store: PaymentStore) => Promise<T>,
  ): Promise<T>;
}

/** Build a 402 challenge for a binding and persist the pending attempt. */
export async function issueChallenge(
  store: PaymentStore,
  provider: PaymentProvider,
  binding: PaymentBinding,
  clock: Clock = systemClock,
): Promise<PaymentRequirements> {
  const digest = bindingDigest(binding);
  const nonce = newId(IdPrefix.paymentAttempt);
  const requirements = provider.challenge(binding, nonce, digest);

  await store.insertAttempt({
    id: newId(IdPrefix.paymentAttempt),
    organizationId: binding.organizationId,
    jobId: null,
    idempotencyKey: binding.idempotencyKey,
    amountMinor: binding.amountMinor,
    currency: binding.currency,
    scheme: requirements.scheme,
    nonce,
    binding: digest,
    status: "pending",
    challenge: requirements,
    proof: null,
    providerRef: null,
    createdAt: clock.now(),
  });

  return requirements;
}

export interface SettleResult {
  receipt: PaymentReceiptRecord;
  /** True when an already-settled payment for this binding was returned. */
  replay: boolean;
}

/**
 * Verify and settle a presented proof for a binding. Enforces idempotent replay
 * and txRef single-use. Throws typed errors on every failure path.
 *
 * Concurrency: everything from the replay re-check to the receipt insert runs
 * under the store's settlement lock for the binding's (org, idempotency key).
 * Two first requests for one key (the same proof sent twice, or two different
 * proofs) therefore settle once: the loser waits, finds the winner's receipt
 * and returns it as a replay without calling the provider, so it is charged
 * nothing. The ledger credit is appended after the lock and is exactly-once on
 * its own (see {@link ensurePaymentCredit}).
 */
export async function settlePayment(
  store: PaymentStore,
  provider: PaymentProvider,
  ledger: LedgerStore,
  binding: PaymentBinding,
  proof: PaymentProof,
  clock: Clock = systemClock,
): Promise<SettleResult> {
  const digest = bindingDigest(binding);

  // (2) Idempotent replay: this exact request was already paid. Self-heal the
  // ledger credit if a prior settlement crashed after inserting the receipt but
  // before appending the credit — otherwise that inbound payment would be lost
  // from the balance forever (reconciliation would flag it indefinitely).
  const existingForBinding = await store.findReceiptByBinding(binding.organizationId, digest);
  if (existingForBinding) {
    await ensurePaymentCredit(ledger, existingForBinding, clock);
    return { receipt: existingForBinding, replay: true };
  }

  // (4) The proof must be bound to THIS request.
  if (proof.binding !== digest) {
    throw Errors.paymentRequired("Payment is not bound to this request", { reason: "binding_mismatch" });
  }

  const result = await store.withPaymentLock(
    binding.organizationId,
    binding.idempotencyKey,
    async (locked): Promise<SettleResult> => {
      // A concurrent request for this key settled while this one waited.
      const raced = await locked.findReceiptByBinding(binding.organizationId, digest);
      if (raced) return { receipt: raced, replay: true };

      // The key was already paid for a different request (another price or
      // model): never take a second payment for it.
      const prior = await locked.findAttemptByKey(binding.organizationId, binding.idempotencyKey);
      if (prior && prior.status === "settled" && prior.binding !== digest) {
        throw Errors.idempotencyConflict("Idempotency key was already paid for a different request");
      }

      // (3) A settlement reference can fund at most one binding.
      const existingForTx = await locked.findReceiptByTxRef(binding.organizationId, proof.txRef);
      if (existingForTx) {
        throw Errors.conflict("Payment settlement reference has already been used", {
          reason: "txref_reused",
        });
      }

      // Reconstruct the challenge for verification (amount/nonce/binding bound).
      const requirements = provider.challenge(binding, proof.nonce, digest);
      const verification = await provider.verify(proof, requirements);
      if (!verification.ok) {
        throw Errors.paymentRequired("Payment verification failed", { reason: verification.reason });
      }

      const now = clock.now();
      const attempt = await locked.insertAttempt({
        id: newId(IdPrefix.paymentAttempt),
        organizationId: binding.organizationId,
        jobId: null,
        idempotencyKey: binding.idempotencyKey,
        amountMinor: binding.amountMinor,
        currency: binding.currency,
        scheme: proof.scheme,
        nonce: proof.nonce,
        binding: digest,
        status: "settled",
        challenge: requirements,
        proof,
        providerRef: verification.providerRef ?? null,
        createdAt: now,
      });

      const receipt = await locked.insertReceipt({
        id: newId(IdPrefix.paymentReceipt),
        organizationId: binding.organizationId,
        jobId: null,
        paymentAttemptId: attempt.id,
        amountMinor: binding.amountMinor,
        currency: binding.currency,
        txRef: verification.txRef,
        binding: digest,
        providerRef: verification.providerRef ?? null,
        createdAt: now,
      });
      return { receipt, replay: false };
    },
  );

  // Record inbound funds in the append-only ledger so balances reflect money
  // paid IN (not just charges out) and reconciliation finds a matching credit
  // for every receipt. Idempotent, so the replay path heals a missing credit.
  await ensurePaymentCredit(ledger, result.receipt, clock);

  return result;
}

/**
 * Append the `payment` ledger credit for a receipt unless one already exists.
 * Idempotent: safe to call on both the fresh-settlement and replay paths, so a
 * settlement that crashed after the receipt insert but before the credit heals
 * on the next attempt. The receipt binding (refType/refId) is the idempotency key.
 */
export async function ensurePaymentCredit(
  ledger: LedgerStore,
  receipt: PaymentReceiptRecord,
  clock: Clock = systemClock,
): Promise<void> {
  const creditExists = async () =>
    (await ledger.listByOrganization(receipt.organizationId)).some(
      (e) => e.kind === "payment" && e.refType === "payment_receipt" && e.refId === receipt.id,
    );
  if (await creditExists()) return;

  try {
    await appendEntry(
      ledger,
      {
        organizationId: receipt.organizationId,
        direction: "credit",
        kind: "payment",
        amountMinor: receipt.amountMinor,
        currency: receipt.currency,
        description: "x402 payment settlement",
        refType: "payment_receipt",
        refId: receipt.id,
      },
      clock,
    );
  } catch (err) {
    // The ledger_payment_credit_uq index makes the credit exactly-once at the DB
    // level: a concurrent replay that lost the race hits a unique violation here.
    // If the credit now exists, that's the desired idempotent outcome — swallow;
    // otherwise the failure is real, so rethrow.
    if (!(await creditExists())) throw err;
  }
}

/** Decode the base64 JSON `X-PAYMENT` header into a proof, or `null`. */
export function decodePaymentHeader(raw: string | null): PaymentProof | null {
  if (!raw) return null;
  try {
    const json = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Partial<PaymentProof>;
    if (
      typeof json.scheme === "string" &&
      typeof json.nonce === "string" &&
      typeof json.binding === "string" &&
      typeof json.txRef === "string"
    ) {
      return { scheme: json.scheme, nonce: json.nonce, binding: json.binding, txRef: json.txRef };
    }
    return null;
  } catch {
    return null;
  }
}
