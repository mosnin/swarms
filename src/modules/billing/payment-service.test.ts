import { beforeEach, describe, expect, it } from "vitest";

import { fixedClock } from "@/lib/time";
import {
  bindingDigest,
  decodePaymentHeader,
  issueChallenge,
  settlePayment,
  type PaymentAttemptRecord,
  type PaymentReceiptRecord,
  type PaymentStore,
} from "@/modules/billing/payment-service";
import { reconcile } from "@/modules/billing/reconciliation";
import type { LedgerEntryRecord, LedgerStore } from "@/modules/billing/ledger-service";
import { MockPaymentProvider } from "@/server/payments/mockProvider";
import type { PaymentBinding, PaymentProof } from "@/server/payments/types";

class InMemoryLedgerStore implements LedgerStore {
  readonly entries: LedgerEntryRecord[] = [];
  async insert(record: LedgerEntryRecord) {
    this.entries.push(record);
    return record;
  }
  async findById(id: string) {
    return this.entries.find((e) => e.id === id) ?? null;
  }
  async listByOrganization(organizationId: string) {
    return this.entries.filter((e) => e.organizationId === organizationId);
  }
}

class InMemoryPaymentStore implements PaymentStore {
  readonly attempts: PaymentAttemptRecord[] = [];
  readonly receipts: PaymentReceiptRecord[] = [];

  async insertAttempt(record: PaymentAttemptRecord) {
    this.attempts.push(record);
    return record;
  }
  async insertReceipt(record: PaymentReceiptRecord) {
    if (this.receipts.some((r) => r.organizationId === record.organizationId && r.txRef === record.txRef)) {
      throw new Error("duplicate txRef"); // mirrors the DB unique index
    }
    this.receipts.push(record);
    return record;
  }
  async findReceiptByBinding(organizationId: string, binding: string) {
    return this.receipts.find((r) => r.organizationId === organizationId && r.binding === binding) ?? null;
  }
  async findReceiptByTxRef(organizationId: string, txRef: string) {
    return this.receipts.find((r) => r.organizationId === organizationId && r.txRef === txRef) ?? null;
  }
  // Mirrors x402_receipt_job_links: receipts are never mutated; the job a
  // receipt funds is a separate write-once fact keyed by receipt id.
  readonly links = new Map<string, string>();
  async bindReceiptToJob(receiptId: string, jobId: string) {
    const existing = this.links.get(receiptId);
    if (existing === undefined) this.links.set(receiptId, jobId);
    else if (existing !== jobId) throw new Error("receipt already funds another job");
  }
  async findAttemptByKey(organizationId: string, idempotencyKey: string) {
    const matches = this.attempts.filter((a) => a.organizationId === organizationId && a.idempotencyKey === idempotencyKey);
    return matches.find((a) => a.status === "settled") ?? matches.at(-1) ?? null;
  }
  // Mirrors the advisory lock: settlements of one (org, key) run one at a time.
  private readonly locks = new Map<string, Promise<unknown>>();
  async withPaymentLock<T>(
    organizationId: string,
    idempotencyKey: string,
    fn: (s: PaymentStore) => Promise<T>,
  ): Promise<T> {
    const key = `${organizationId}:${idempotencyKey}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run: Promise<T> = previous.catch(() => undefined).then(() => fn(this));
    this.locks.set(key, run);
    return run;
  }
}

const clock = fixedClock(new Date("2026-04-01T00:00:00Z"));
const provider = new MockPaymentProvider("0xPAYTO", "base-sepolia");

const binding: PaymentBinding = {
  organizationId: "org_1",
  skillVersionId: "skv_1",
  idempotencyKey: "idem-pay-0001",
  amountMinor: 500,
  currency: "USD",
};

function validProof(b = binding, txRef = "0xtx_abcdef12"): PaymentProof {
  return { scheme: "x402-mock", nonce: "nonce_x", binding: bindingDigest(b), txRef };
}

describe("bindingDigest", () => {
  it("is stable and request-specific", () => {
    expect(bindingDigest(binding)).toBe(bindingDigest({ ...binding }));
    expect(bindingDigest({ ...binding, amountMinor: 501 })).not.toBe(bindingDigest(binding));
    expect(bindingDigest({ ...binding, skillVersionId: "skv_2" })).not.toBe(bindingDigest(binding));
  });
});

describe("issueChallenge (unpaid path)", () => {
  it("returns requirements bound to the request and records a pending attempt", async () => {
    const store = new InMemoryPaymentStore();
    const req = await issueChallenge(store, provider, binding, clock);
    expect(req.amountMinor).toBe(500);
    expect(req.binding).toBe(bindingDigest(binding));
    expect(req.payTo).toBe("0xPAYTO");
    expect(store.attempts[0]?.status).toBe("pending");
  });
});

describe("settlePayment", () => {
  let store: InMemoryPaymentStore;
  let ledger: InMemoryLedgerStore;
  beforeEach(() => {
    store = new InMemoryPaymentStore();
    ledger = new InMemoryLedgerStore();
  });

  it("settles a valid proof and issues a receipt", async () => {
    const { receipt, replay } = await settlePayment(store, provider, ledger, binding, validProof(), clock);
    expect(replay).toBe(false);
    expect(receipt.amountMinor).toBe(500);
    expect(receipt.txRef).toBe("0xtx_abcdef12");
    expect(store.receipts).toHaveLength(1);
  });

  it("writes a payment ledger credit that reconciles against the receipt", async () => {
    const { receipt } = await settlePayment(store, provider, ledger, binding, validProof(), clock);

    // Exactly one payment credit, bound to the receipt, for the right amount.
    expect(ledger.entries).toHaveLength(1);
    const entry = ledger.entries[0]!;
    expect(entry).toMatchObject({
      direction: "credit",
      kind: "payment",
      amountMinor: 500,
      currency: "USD",
      refType: "payment_receipt",
      refId: receipt.id,
    });

    // Reconciliation finds no drift for this receipt once the job it funds is linked.
    const discrepancies = reconcile(
      [{ id: receipt.id, jobId: "job_1", amountMinor: receipt.amountMinor, currency: receipt.currency }],
      [],
      ledger.entries.map((e) => ({
        kind: e.kind,
        refType: e.refType,
        refId: e.refId,
        jobId: e.jobId,
        amountMinor: e.amountMinor,
        currency: e.currency,
      })),
    );
    expect(discrepancies).toEqual([]);
  });

  it("is idempotent: re-settling the same binding returns the same receipt and no extra ledger entry", async () => {
    const first = await settlePayment(store, provider, ledger, binding, validProof(), clock);
    const second = await settlePayment(store, provider, ledger, binding, validProof(binding, "0xDIFFERENTtx"), clock);
    expect(second.replay).toBe(true);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(store.receipts).toHaveLength(1);
    expect(ledger.entries).toHaveLength(1); // no double credit on replay
  });

  it("rejects a proof not bound to this request", async () => {
    const wrong = { ...validProof(), binding: "deadbeef" };
    await expect(settlePayment(store, provider, ledger, binding, wrong, clock)).rejects.toMatchObject({
      code: "PAYMENT_REQUIRED",
    });
    expect(ledger.entries).toHaveLength(0);
  });

  it("rejects reusing a settlement reference for a different request (duplicate)", async () => {
    await settlePayment(store, provider, ledger, binding, validProof(binding, "0xshared_tx"), clock);
    const otherBinding = { ...binding, idempotencyKey: "idem-pay-0002" };
    await expect(
      settlePayment(store, provider, ledger, otherBinding, validProof(otherBinding, "0xshared_tx"), clock),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("concurrent settlements of one key verify once; the losers replay the winner's receipt", async () => {
    let verified = 0;
    const counting = {
      scheme: provider.scheme,
      challenge: provider.challenge.bind(provider),
      async verify(...args: Parameters<typeof provider.verify>) {
        await new Promise((r) => setTimeout(r, 5));
        verified += 1;
        return provider.verify(...args);
      },
    };
    const results = await Promise.all([
      settlePayment(store, counting, ledger, binding, validProof(binding, "0xtx_race_a"), clock),
      settlePayment(store, counting, ledger, binding, validProof(binding, "0xtx_race_b"), clock),
      settlePayment(store, counting, ledger, binding, validProof(binding, "0xtx_race_a"), clock),
    ]);
    expect(verified).toBe(1);
    expect(new Set(results.map((r) => r.receipt.id)).size).toBe(1);
    expect(results.filter((r) => !r.replay)).toHaveLength(1);
    expect(store.receipts).toHaveLength(1);
    expect(ledger.entries.filter((e) => e.kind === "payment")).toHaveLength(1);
  });

  it("refuses to take a second payment for a key already paid under another binding", async () => {
    await settlePayment(store, provider, ledger, binding, validProof(), clock);
    const repriced = { ...binding, amountMinor: 900 };
    await expect(
      settlePayment(store, provider, ledger, repriced, validProof(repriced, "0xtx_second_1"), clock),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(store.receipts).toHaveLength(1);
  });

  it("rejects an unverifiable proof (bad scheme)", async () => {
    const badScheme = { ...validProof(), scheme: "not-x402" };
    await expect(settlePayment(store, provider, ledger, binding, badScheme, clock)).rejects.toMatchObject({
      code: "PAYMENT_REQUIRED",
    });
  });
});

describe("decodePaymentHeader", () => {
  it("decodes a base64 JSON proof", () => {
    const proof = validProof();
    const header = Buffer.from(JSON.stringify(proof)).toString("base64");
    expect(decodePaymentHeader(header)).toEqual(proof);
  });

  it("returns null for missing/garbage headers", () => {
    expect(decodePaymentHeader(null)).toBeNull();
    expect(decodePaymentHeader("not-base64-json!!")).toBeNull();
  });
});
