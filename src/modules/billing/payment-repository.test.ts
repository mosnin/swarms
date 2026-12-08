/**
 * The Postgres payment store never mutates a receipt. Every query the store
 * builds is recorded against a fake Drizzle handle, so these tests prove which
 * statements exist: receipts are only ever INSERTed, and binding a receipt to a
 * job is an INSERT into x402_receipt_job_links (no UPDATE path at all).
 * The DB-backed behaviour is covered in tests/integration/receipt-job-links.test.ts.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import { dbPaymentStore } from "@/modules/billing/payment-repository";
import type { PaymentReceiptRecord } from "@/modules/billing/payment-service";

interface Call {
  op: "select" | "insert" | "update" | "delete";
  table: unknown;
  chain: string[];
}

/** A chainable, awaitable stand-in for a Drizzle query builder. */
function builder(call: Call, result: unknown): unknown {
  const proxy: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") {
        return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve(result).then(resolve, reject);
      }
      return (...args: unknown[]) => {
        call.chain.push(String(prop));
        if (call.op === "select" && prop === "from") call.table = args[0];
        return proxy;
      };
    },
  });
  return proxy;
}

/** Fake db: each query pops its result, in order, from `results`. */
function fakeDb(results: unknown[][]) {
  const calls: Call[] = [];
  const start = (op: Call["op"]) => (table?: unknown) => {
    const call: Call = { op, table, chain: [] };
    calls.push(call);
    return builder(call, results.shift() ?? []);
  };
  const db = {
    select: start("select"),
    insert: start("insert"),
    update: start("update"),
    delete: start("delete"),
  };
  return { db: db as unknown as Parameters<typeof dbPaymentStore>[0], calls };
}

const mutations = (calls: Call[]) => calls.filter((c) => c.op !== "select");

describe("dbPaymentStore: receipts are append-only", () => {
  it("exposes no method that updates or deletes a receipt", () => {
    const { db } = fakeDb([]);
    const methods = Object.keys(dbPaymentStore(db)).sort();
    expect(methods).toEqual([
      "bindReceiptToJob",
      "findAttemptByKey",
      "findReceiptByBinding",
      "findReceiptByTxRef",
      "insertAttempt",
      "insertReceipt",
      "withPaymentLock",
    ].sort());
    expect(methods.filter((m) => /update|delete|patch|set/i.test(m))).toEqual([]);
  });

  it("inserts a receipt with a plain INSERT (no upsert) and reports it unlinked", async () => {
    const row = {
      id: "rcpt_1",
      organizationId: "org_1",
      paymentAttemptId: "pat_1",
      amountMinor: 500,
      currency: "USD",
      txRef: "0xtx",
      binding: "b",
      providerRef: null,
      breakdown: null,
      issuedAt: new Date(0),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    const { db, calls } = fakeDb([[row]]);
    const record: PaymentReceiptRecord = {
      ...row,
      jobId: null,
    };
    const out = await dbPaymentStore(db).insertReceipt(record);
    expect(out.jobId).toBeNull();
    expect(mutations(calls)).toEqual([
      { op: "insert", table: schema.x402PaymentReceipts, chain: ["values", "returning"] },
    ]);
  });

  it("binds a receipt to a job by INSERTing a link, never touching the receipt", async () => {
    const { db, calls } = fakeDb([
      [{ organizationId: "org_1" }], // receipt
      [{ organizationId: "org_1" }], // job
      [{ jobId: "job_1" }], // link inserted
    ]);
    await dbPaymentStore(db).bindReceiptToJob("rcpt_1", "job_1");
    expect(mutations(calls)).toEqual([
      {
        op: "insert",
        table: schema.x402ReceiptJobLinks,
        chain: ["values", "onConflictDoNothing", "returning"],
      },
    ]);
  });

  it("re-binding to the same job is an idempotent no-op", async () => {
    const { db, calls } = fakeDb([
      [{ organizationId: "org_1" }],
      [{ organizationId: "org_1" }],
      [], // conflict: link already there, nothing inserted
      [{ jobId: "job_1" }], // the existing link
    ]);
    await expect(dbPaymentStore(db).bindReceiptToJob("rcpt_1", "job_1")).resolves.toBeUndefined();
    expect(mutations(calls).map((c) => [c.op, c.table])).toEqual([
      ["insert", schema.x402ReceiptJobLinks],
    ]);
  });

  it("refuses to re-bind a receipt to a different job", async () => {
    const { db, calls } = fakeDb([
      [{ organizationId: "org_1" }],
      [{ organizationId: "org_1" }],
      [],
      [{ jobId: "job_other" }],
    ]);
    await expect(dbPaymentStore(db).bindReceiptToJob("rcpt_1", "job_1")).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "receipt_already_bound" },
    });
    expect(calls.some((c) => c.op === "update" || c.op === "delete")).toBe(false);
  });

  it("refuses a job in another organization before writing anything", async () => {
    const { db, calls } = fakeDb([[{ organizationId: "org_1" }], [{ organizationId: "org_2" }]]);
    await expect(dbPaymentStore(db).bindReceiptToJob("rcpt_1", "job_1")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(mutations(calls)).toEqual([]);
  });

  it("has no UPDATE, DELETE or upsert statement against receipts or links in its source", () => {
    const file = fileURLToPath(new URL("./payment-repository.ts", import.meta.url));
    const text = readFileSync(file, "utf8");
    expect(text).not.toMatch(
      /\.(update|delete)\(\s*schema\.(x402PaymentReceipts|x402ReceiptJobLinks)\b/,
    );
    expect(text).not.toMatch(
      /\.insert\(\s*schema\.(x402PaymentReceipts|x402ReceiptJobLinks)\)[^;]*onConflictDoUpdate/,
    );
  });
});
