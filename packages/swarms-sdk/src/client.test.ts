import { describe, expect, it, vi } from "vitest";

import { SwarmsClient } from "./client";
import { SwarmsError, SwarmsNetworkError } from "./errors";
import { budget, generateIdempotencyKey, toMinorUnits } from "./idempotency";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function client(fetchImpl: typeof fetch) {
  return new SwarmsClient({
    baseUrl: "https://cloud.test/",
    apiKey: "hc_live_secret",
    fetch: fetchImpl,
  });
}

describe("SwarmsClient.spawnAgent", () => {
  it("posts to /spawn with bearer auth and returns the parsed response", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer hc_live_secret");
      return jsonResponse({
        data: {
          jobId: "job_1",
          status: "queued",
          model: "claude-haiku-4-5",
          maxGpuSeconds: 60,
          estimatedCostMinor: 120,
          currency: "USD",
          resources: { envKeys: ["TOKEN"], fileCount: 0, mcpServers: [], hasContext: true },
          executionUrl: "/api/v1/jobs/job_1",
          createdAt: "2026-01-01T00:00:00Z",
        },
      });
    });
    const res = await client(fetchMock as unknown as typeof fetch).spawnAgent({
      task: "Summarize the notes",
      resources: { env: { TOKEN: "x" }, context: "bg" },
      idempotencyKey: "idem-123456",
    });
    expect(res.jobId).toBe("job_1");
    expect(res.maxGpuSeconds).toBe(60);
    expect(res.resources.envKeys).toContain("TOKEN");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://cloud.test/api/v1/spawn");
  });

  it("maps a non-2xx response to a typed SwarmsError", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { code: "VALIDATION", message: "bad input", retryable: false } }, 400),
    );
    await expect(
      client(fetchMock as unknown as typeof fetch).spawnAgent({
        task: "x",
        idempotencyKey: "idem-123456",
      }),
    ).rejects.toBeInstanceOf(SwarmsError);
  });
});

describe("SwarmsClient.spawnSwarm", () => {
  it("posts tasks to /swarms and returns the parsed workforce response", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer hc_live_secret");
      const sent = JSON.parse(init?.body as string);
      expect(sent.tasks).toEqual(["a", "b"]);
      return jsonResponse({
        data: {
          swarmRunId: "swr_1",
          status: "succeeded",
          workerCount: 2,
          costMinor: 8,
          currency: "USD",
          maxGpuSecondsPerWorker: 2,
          workers: [
            { role: "worker-1", status: "succeeded", jobId: "job_a", costMinor: 4, output: {}, error: null },
            { role: "worker-2", status: "succeeded", jobId: "job_b", costMinor: 4, output: {}, error: null },
          ],
          createdAt: "2026-01-01T00:00:00Z",
        },
      }, 201);
    });
    const res = await client(fetchMock as unknown as typeof fetch).spawnSwarm({
      tasks: ["a", "b"],
      budgetMinor: 8,
      idempotencyKey: "idem-swarm-1",
    });
    expect(res.swarmRunId).toBe("swr_1");
    expect(res.workers).toHaveLength(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://cloud.test/api/v1/swarms");
  });
});

describe("transport safety", () => {
  it("wraps fetch failures and never includes the API key", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    try {
      await client(fetchMock as unknown as typeof fetch).getJob("job_1");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(SwarmsNetworkError);
      expect((err as Error).message).not.toContain("hc_live_secret");
    }
  });
});

describe("helpers", () => {
  it("generates unique idempotency keys", () => {
    expect(generateIdempotencyKey()).not.toBe(generateIdempotencyKey());
  });
  it("converts major units to integer minor units", () => {
    expect(toMinorUnits(1.23)).toBe(123);
    expect(toMinorUnits(10)).toBe(1000);
  });
  it("builds a validated budget", () => {
    expect(budget(500)).toEqual({ budgetMinor: 500, currency: "USD" });
    expect(() => budget(-1)).toThrow();
  });
});

describe("SwarmsClient.spawnAgentPaid", () => {
  const spawned = {
    jobId: "job_paid",
    status: "queued",
    model: "m",
    maxGpuSeconds: 60,
    estimatedCostMinor: 120,
    currency: "USD",
    resources: { envKeys: [], fileCount: 0, mcpServers: [], hasContext: false },
    executionUrl: "/api/v1/jobs/job_paid",
    createdAt: "2026-01-01T00:00:00Z",
    receiptId: "rcpt_1",
  };
  const requirements = {
    scheme: "x402-mock",
    network: "base-sepolia",
    payTo: "0xPAYTO",
    amountMinor: 120,
    currency: "USD",
    nonce: "nonce-1",
    binding: "abc123",
    expiresAt: "2026-01-01T00:05:00Z",
  };
  const paymentRequired = () =>
    jsonResponse(
      { error: { code: "PAYMENT_REQUIRED", message: "Payment required", retryable: false }, accepts: [requirements] },
      402,
    );
  const params = { task: "Summarize the notes", budgetMinor: 120, idempotencyKey: "paid-idem-0001" };
  const headerOf = (init?: RequestInit) => (init?.headers as Record<string, string>)["x-payment"];

  it("handles the 402, pays through the caller's signer, and retries with the same key", async () => {
    const calls: Array<{ url: string; body: unknown; payment: string | undefined }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)), payment: headerOf(init) });
      return calls.length === 1 ? paymentRequired() : jsonResponse({ data: spawned }, 201);
    });
    const sign = vi.fn(async () => "cHJvb2Y=");

    const res = await client(fetchMock as unknown as typeof fetch).spawnAgentPaid(params, { signer: { sign } });

    expect(res).toMatchObject({ jobId: "job_paid", receiptId: "rcpt_1" });
    expect(sign).toHaveBeenCalledOnce();
    expect(sign).toHaveBeenCalledWith(requirements);
    expect(calls.map((c) => c.url)).toEqual([
      "https://cloud.test/api/v1/spawn/paid",
      "https://cloud.test/api/v1/spawn/paid",
    ]);
    expect(calls[0]?.payment).toBeUndefined();
    expect(calls[1]?.payment).toBe("cHJvb2Y=");
    expect(calls[0]?.body).toEqual(params);
    expect(calls[1]?.body).toEqual(params);
  });

  it("does not ask the signer when the key is already paid for", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: spawned }, 201));
    const sign = vi.fn(async () => "unused");
    const res = await client(fetchMock as unknown as typeof fetch).spawnAgentPaid(params, { signer: { sign } });
    expect(res.receiptId).toBe("rcpt_1");
    expect(sign).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("surfaces a refused proof as a SwarmsError and does not sign twice", async () => {
    let n = 0;
    const fetchMock = vi.fn(async () =>
      ++n === 1
        ? paymentRequired()
        : jsonResponse({ error: { code: "PAYMENT_REQUIRED", message: "Payment proof rejected" } }, 402),
    );
    const sign = vi.fn(async () => "cHJvb2Y=");
    await expect(
      client(fetchMock as unknown as typeof fetch).spawnAgentPaid(params, { signer: { sign } }),
    ).rejects.toMatchObject({ name: "SwarmsError", status: 402, code: "PAYMENT_REQUIRED" });
    expect(sign).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces a refusal without payment requirements (e.g. a 409) without signing", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { code: "IDEMPOTENCY_CONFLICT", message: "key reused" } }, 409),
    );
    const sign = vi.fn(async () => "unused");
    await expect(
      client(fetchMock as unknown as typeof fetch).spawnAgentPaid(params, { signer: { sign } }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    expect(sign).not.toHaveBeenCalled();
  });

  it("resends the same proof after a network error, never signing again", async () => {
    vi.useFakeTimers();
    try {
      const payments: Array<string | undefined> = [];
      const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        payments.push(headerOf(init));
        if (payments.length === 1) return paymentRequired();
        if (payments.length === 2) throw new TypeError("socket hang up");
        return jsonResponse({ data: spawned }, 201);
      });
      const sign = vi.fn(async () => "cHJvb2Y=");
      const pending = client(fetchMock as unknown as typeof fetch).spawnAgentPaid(params, { signer: { sign } });
      await vi.runAllTimersAsync();
      await expect(pending).resolves.toMatchObject({ receiptId: "rcpt_1" });
      expect(sign).toHaveBeenCalledOnce();
      expect(payments).toEqual([undefined, "cHJvb2Y=", "cHJvb2Y="]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("requires an idempotency key and a signer", async () => {
    const fetchMock = vi.fn();
    const c = client(fetchMock as unknown as typeof fetch);
    await expect(
      c.spawnAgentPaid({ task: "x", idempotencyKey: "" }, { signer: { sign: async () => "p" } }),
    ).rejects.toThrow(/idempotencyKey/);
    await expect(
      c.spawnAgentPaid(params, undefined as unknown as { signer: { sign: () => Promise<string> } }),
    ).rejects.toThrow(/signer/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
