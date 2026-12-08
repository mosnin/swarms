/**
 * The request body both spawn routes accept (`/api/v1/spawn` and the x402-paid
 * `/api/v1/spawn/paid`), parsed and SSRF-checked into a {@link SpawnAgentRequest}.
 * One parser so the paid route can never accept something the free one refuses.
 */

import type { NextRequest } from "next/server";
import { z } from "zod";

import { readJsonBody } from "@/lib/api";
import { Errors } from "@/lib/errors";
import { deriveIdempotencyKey, idempotencyKeySchema } from "@/lib/idempotency";
import { usdToMinor } from "@/lib/money";
import { assertSafeUrl } from "@/lib/ssrf-guard";
import { requireOrganization, type AuthContext } from "@/modules/identity/access-control";
import type { SpawnAgentRequest } from "@/modules/agents/spawn-service";

const resourcesSchema = z
  .object({
    env: z.record(z.string(), z.string()).optional(),
    files: z.record(z.string(), z.string()).optional(),
    mcpServers: z
      .array(z.object({ name: z.string(), url: z.string().url(), token: z.string().optional() }))
      .optional(),
    context: z.string().optional(),
  })
  .optional();

const body = z
  .object({
    organizationId: z.string().optional(),
    task: z.string().min(1).max(20_000),
    resources: resourcesSchema,
    model: z.string().max(96).optional(),
    budgetMinor: z.number().int().nonnegative().optional(),
    /** Human-friendly alternative to budgetMinor: dollars as a decimal (e.g. 1.50). */
    budgetUsd: z.number().positive().optional(),
    currency: z.string().length(3).transform((c) => c.toUpperCase()).optional(),
    idempotencyKey: idempotencyKeySchema.optional(),
    callbackUrl: z.string().url().optional(),
  })
  .refine((d) => !(d.budgetUsd !== undefined && d.budgetMinor !== undefined), {
    message: "Provide budgetUsd or budgetMinor, not both",
    path: ["budgetUsd"],
  });

export async function readSpawnRequest(
  request: NextRequest,
  ctx: AuthContext,
  opts: { requireIdempotencyKey: boolean },
): Promise<SpawnAgentRequest> {
  const json = await readJsonBody(request);
  const parsed = body.safeParse(json);
  if (!parsed.success) {
    throw Errors.validation("Invalid request body", {
      issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    });
  }
  if (parsed.data.organizationId) requireOrganization(ctx, parsed.data.organizationId);

  // SSRF guard: validate callbackUrl and MCP server URLs before they reach downstream transports.
  if (parsed.data.callbackUrl !== undefined) await assertSafeUrl(parsed.data.callbackUrl, "callbackUrl");
  for (const server of parsed.data.resources?.mcpServers ?? []) {
    await assertSafeUrl(server.url, `mcpServers[${server.name}].url`);
  }

  const { idempotencyKey, budgetUsd, ...rest } = parsed.data;
  if (idempotencyKey === undefined && opts.requireIdempotencyKey) {
    throw Errors.validation("Invalid request body", {
      issues: ["idempotencyKey: required for a paid request"],
    });
  }
  const budgetMinor = rest.budgetMinor ?? (budgetUsd !== undefined ? usdToMinor(budgetUsd) : undefined);
  const currency = rest.currency ?? (budgetUsd !== undefined ? "USD" : undefined);
  const resolvedKey =
    idempotencyKey ?? deriveIdempotencyKey(ctx.organizationId, { task: rest.task, model: rest.model });

  return {
    task: rest.task,
    resources: rest.resources,
    model: rest.model,
    budgetMinor,
    currency,
    idempotencyKey: resolvedKey,
    callbackUrl: rest.callbackUrl,
  };
}
