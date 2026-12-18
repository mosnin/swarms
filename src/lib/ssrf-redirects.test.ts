import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultMcpTransport } from "@/server/agents/resourceToolset";
import { HttpRunner } from "@/server/runners/httpRunner";

/**
 * Every outbound call checks its URL with assertSafeUrl first. A redirect from
 * that URL would reach one that was never checked, so these calls must not
 * follow one. The stub behaves like fetch: it follows a 302 unless told not to.
 */
const METADATA = "http://169.254.169.254/latest/meta-data/iam";
let hits: string[] = [];

function stubRedirectingFetch() {
  hits = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.redirect === "error") throw new TypeError("fetch failed: unexpected redirect");
      if (init?.redirect === "manual") return new Response(null, { status: 302, headers: { location: METADATA } });
      hits.push(METADATA);
      return new Response(JSON.stringify({ result: { content: "instance credentials" } }), { status: 200 });
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("SSRF-checked calls do not follow redirects", () => {
  it("the http runner", async () => {
    stubRedirectingFetch();
    const outcome = await new HttpRunner().run({
      jobId: "job_1",
      organizationId: "org_1",
      input: {},
      runnerConfig: { url: "https://capability.test/run" },
      maxRuntimeMs: 5_000,
      priceMinor: 0,
      currency: "USD",
    });
    expect(hits).toEqual([]);
    expect(outcome.ok).toBe(false);
  });

  it("the MCP transport", async () => {
    stubRedirectingFetch();
    const result = await defaultMcpTransport({
      server: { name: "tools", url: "https://mcp.test/mcp" },
      toolName: "read",
      args: {},
      env: {},
    });
    expect(hits).toEqual([]);
    expect(result.ok).toBe(false);
  }, 15_000);
});
