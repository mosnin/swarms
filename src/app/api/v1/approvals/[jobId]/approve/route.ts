import type { NextRequest } from "next/server";

import { ok, route } from "@/lib/api";
import { authenticateRequest } from "@/modules/identity/service";
import { enforceRateLimit } from "@/server/ratelimit/enforce";
import { approveGatedJob } from "@/modules/approvals/approval-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> },
): Promise<Response> {
  return route(async () => {
    const ctx = await authenticateRequest(request);
    await enforceRateLimit(ctx, "mutation");
    const { jobId } = await params;
    const result = await approveGatedJob(ctx, jobId);
    return ok(result);
  });
}
