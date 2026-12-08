import { describe, expect, it } from "vitest";

import { AppError, ErrorCode, Errors, toAppError, uniqueViolation } from "@/lib/errors";

describe("uniqueViolation", () => {
  it("recognizes a postgres.js unique violation and its constraint", () => {
    const err = Object.assign(new Error("duplicate key"), { code: "23505", constraint_name: "jobs_org_idempotency_uq" });
    expect(uniqueViolation(err)).toEqual({ constraint: "jobs_org_idempotency_uq" });
  });

  it("recognizes a PGlite unique violation and its constraint", () => {
    const err = Object.assign(new Error("duplicate key"), { code: "23505", constraint: "x402_receipts_org_txref_uq" });
    expect(uniqueViolation(err)).toEqual({ constraint: "x402_receipts_org_txref_uq" });
  });

  it("finds a violation wrapped in a cause chain", () => {
    const inner = Object.assign(new Error("duplicate key"), { code: "23505" });
    const outer = new Error("query failed", { cause: inner });
    expect(uniqueViolation(outer)).toEqual({ constraint: null });
  });

  it("ignores other database errors and non-errors", () => {
    expect(uniqueViolation(Object.assign(new Error("fk"), { code: "23503" }))).toBeNull();
    expect(uniqueViolation(new Error("boom"))).toBeNull();
    expect(uniqueViolation(null)).toBeNull();
    expect(uniqueViolation("23505")).toBeNull();
  });
});

describe("toAppError", () => {
  it("maps an untranslated unique violation to CONFLICT (409), never INTERNAL", () => {
    const err = Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      constraint: "some_uq",
    });
    const mapped = toAppError(err);
    expect(mapped.code).toBe(ErrorCode.CONFLICT);
    expect(mapped.status).toBe(409);
    expect(mapped.toJSON()).toEqual({
      code: "CONFLICT",
      message: "The resource already exists",
      retryable: false,
      details: { reason: "duplicate" },
    });
  });

  it("keeps an AppError and collapses anything else to INTERNAL", () => {
    const conflict = Errors.conflict("x");
    expect(toAppError(conflict)).toBe(conflict);
    const internal = toAppError(new Error("secret detail"));
    expect(internal).toBeInstanceOf(AppError);
    expect(internal.code).toBe(ErrorCode.INTERNAL);
    expect(internal.message).toBe("Internal server error");
  });
});
