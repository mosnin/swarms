import type { NextRequest } from "next/server";

import { ok, route } from "@/lib/api";
import { authenticateRequest } from "@/modules/identity/service";
import { spawnAgent } from "@/modules/agents/spawn-service";
import { enforceRateLimit } from "@/server/ratelimit/enforce";

import { readSpawnRequest } from "./spawn-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<Response> {
  return route(async () => {
    const ctx = await authenticateRequest(request);
    await enforceRateLimit(ctx, "execute");
    const spawn = await readSpawnRequest(request, ctx, { requireIdempotencyKey: false });
    const response = await spawnAgent(ctx, spawn);
    return ok(response, 201);
  });
}
