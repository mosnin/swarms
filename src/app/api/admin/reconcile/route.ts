/**
 * Ledger reconciliation for the caller's org (owner only).
 *
 * GET is read-only: it reports discrepancies and the missing receipt to job
 * links a repair would append (`linksToRepair`). POST appends those links from
 * the stored idempotency key, then reports, so writes never ride on a GET.
 */

import type { NextRequest } from "next/server";

import { ok, route } from "@/lib/api";
import { Errors } from "@/lib/errors";
import { roleOf, type AuthContext } from "@/modules/identity/access-control";
import { authenticateRequest } from "@/modules/identity/service";
import {
  reconcileOrganization,
  repairAndReconcileOrganization,
} from "@/modules/billing/reconciliation";
import { enforceRateLimit } from "@/server/ratelimit/enforce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authorizeOwner(request: NextRequest): Promise<AuthContext> {
  const ctx = await authenticateRequest(request);
  if (roleOf(ctx) !== "owner") {
    throw Errors.forbidden("Reconciliation requires the owner role");
  }
  await enforceRateLimit(ctx, "execute");
  return ctx;
}

export async function GET(request: NextRequest): Promise<Response> {
  return route(async () => {
    const ctx = await authorizeOwner(request);
    return ok(await reconcileOrganization(ctx));
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  return route(async () => {
    const ctx = await authorizeOwner(request);
    return ok(await repairAndReconcileOrganization(ctx));
  });
}
