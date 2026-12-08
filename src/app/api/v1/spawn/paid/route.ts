/**
 * POST /api/v1/spawn/paid: spawn a worker agent paid for over x402.
 *
 * Without an `X-PAYMENT` header the answer is 402 with the payment
 * requirements. The caller pays, then repeats the same request (same
 * idempotency key) with the proof in `X-PAYMENT`; the payment is settled and
 * the job is created with its receipt linked in one transaction. Repeating a
 * paid request returns the same job and receipt and charges nothing.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { ok, route } from "@/lib/api";
import { Errors } from "@/lib/errors";
import { authenticateRequest } from "@/modules/identity/service";
import { spawnPaidAgent } from "@/modules/agents/spawn-service";
import { decodePaymentHeader } from "@/modules/billing/payment-service";
import { enforceRateLimit } from "@/server/ratelimit/enforce";

import { readSpawnRequest } from "../spawn-request";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAYMENT_HEADER = "x-payment";

export async function POST(request: NextRequest): Promise<Response> {
  return route(async () => {
    const ctx = await authenticateRequest(request);
    await enforceRateLimit(ctx, "executePaid");
    const spawn = await readSpawnRequest(request, ctx, { requireIdempotencyKey: true });

    const raw = request.headers.get(PAYMENT_HEADER);
    const proof = decodePaymentHeader(raw);
    if (raw !== null && proof === null) {
      throw Errors.validation("X-PAYMENT is not a valid payment proof");
    }

    const result = await spawnPaidAgent(ctx, spawn, proof);
    if (result.kind === "payment_required") {
      return NextResponse.json(
        {
          error: Errors.paymentRequired().toJSON(),
          accepts: [result.requirements],
        },
        { status: 402 },
      );
    }
    return ok(result.response, 201);
  });
}
