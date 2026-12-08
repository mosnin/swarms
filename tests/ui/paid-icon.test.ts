import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createElement, forwardRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Rocket, type JiggiconComponent } from "jiggicons-react";

import { PaidIcon, isDrawn } from "@/components/paid-icon";

// The same shape scripts/sync-jiggicons.mjs emits for a paid icon without a licence.
const Placeholder = Object.assign(
  forwardRef<SVGSVGElement>(function Placeholder(_, ref) {
    return createElement("svg", { ref });
  }),
  { jiggiconsPlaceholder: true as const },
) as unknown as JiggiconComponent;

describe("PaidIcon", () => {
  it("draws an icon the build drew, hidden from assistive technology", () => {
    expect(isDrawn(Rocket)).toBe(true);
    const html = renderToStaticMarkup(createElement(PaidIcon, { icon: Rocket, className: "h-4 w-4" }));
    expect(html).toContain("<svg");
    expect(html).toContain('aria-hidden="true"');
  });

  it("renders nothing for a placeholder", () => {
    expect(isDrawn(Placeholder)).toBe(false);
    expect(renderToStaticMarkup(createElement(PaidIcon, { icon: Placeholder }))).toBe("");
  });

  it("reads the marker the icon generator writes, not the licence key", () => {
    const script = readFileSync("scripts/sync-jiggicons.mjs", "utf8");
    expect(script).toContain("jiggiconsPlaceholder: true");
    expect(readFileSync("src/components/paid-icon.ts", "utf8")).not.toMatch(/JIGGICONS_LICENSE_KEY|process\.env/);
  });
});
