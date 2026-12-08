/**
 * The two rules an audit found held back by the baseline are now enforced with
 * no allowance: receipts and other append-only tables are never updated, and
 * configuration is read only through the Zod-validated env module.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { collect } from "../../scripts/lint-arch.mjs";

const ENFORCED = ["ledgers-are-append-only", "config-through-env-module"];

describe("architecture gate", () => {
  it("keeps no baseline allowance for the append-only and config rules", () => {
    const path = fileURLToPath(new URL("../../lint/architecture-baseline.json", import.meta.url));
    const baseline = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      Record<string, number>
    >;
    for (const id of ENFORCED) expect(Object.keys(baseline[id] ?? {})).toEqual([]);
  });

  it("finds no violation of either rule in the tree", () => {
    const results = (collect as () => Map<string, Map<string, unknown[]>>)();
    for (const id of ENFORCED) {
      expect(results.has(id)).toBe(true);
      expect([...(results.get(id)?.keys() ?? [])]).toEqual([]);
    }
  });
});
