/**
 * Agent spawn service — the product's core. A parent agent spawns a sandboxed
 * worker agent to do a task, handing it the parent's own resources (env, files,
 * MCP tools, context). Compute is rented and paid per GPU-second via x402; the
 * budget is a HARD ceiling on GPU time, so a spawned agent physically cannot
 * overspend. Policy + budget are enforced before anything runs.
 *
 * Two entry points share one plan and one job transaction: {@link spawnAgent}
 * (funded by the org budget) and {@link spawnPaidAgent} (funded by an x402
 * payment, whose receipt is linked to the job inside the job's transaction).
 */

import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { Errors } from "@/lib/errors";
import { requirePermission, type AuthContext } from "@/modules/identity/access-control";
import { writeAudit } from "@/modules/governance/audit";
import { loadPolicyRules } from "@/modules/governance/policy-repository";
import {
  bindingDigest,
  ensurePaymentCredit,
  issueChallenge,
  settlePayment,
  type PaymentReceiptRecord,
} from "@/modules/billing/payment-service";
import { dbLedgerStore } from "@/modules/billing/ledger-repository";
import { dbPaymentStore, findReceiptForJob } from "@/modules/billing/payment-repository";
import {
  createJob as createJobCore,
  jobInputHash,
  publishJob,
  type JobRecord,
  type JobStatus,
} from "@/modules/execution/job-service";
import { dbJobStore } from "@/modules/execution/job-repository";
import {
  storeResourceBundle,
  summarize,
  type ResourceBundle,
} from "@/modules/resources/resource-bundle";
import { checkBudget } from "@/server/budget/checkBudget";
import { checkAndReserveBudget } from "@/server/budget/checkAndReserve";
import { evaluatePolicy } from "@/server/policy/evaluatePolicy";
import { getPaymentProvider } from "@/server/payments/config";
import type { PaymentBinding, PaymentProof, PaymentProvider, PaymentRequirements } from "@/server/payments/types";
import { getJobQueue } from "@/server/queue/queue";

type Db = ReturnType<typeof getDb>;

export interface SpawnAgentRequest {
  task: string;
  resources?: ResourceBundle;
  model?: string;
  /** Hard budget ceiling in minor units (caps GPU time). */
  budgetMinor?: number;
  currency?: string;
  idempotencyKey: string;
  callbackUrl?: string;
}

export interface SpawnResponse {
  jobId: string;
  status: JobStatus;
  model: string;
  /** Max GPU-seconds the spawned agent may consume (derived from budget). */
  maxGpuSeconds: number;
  estimatedCostMinor: number;
  currency: string;
  resources: ReturnType<typeof summarize>;
  executionUrl: string;
  createdAt: string;
}

const DEFAULT_GPU_SECONDS = 60;

/** Everything decided about a spawn before anything is written. */
interface SpawnPlan {
  model: string;
  currency: string;
  rate: number;
  resources: ResourceBundle;
  estimatedCostMinor: number;
  maxGpuSeconds: number;
  requireApproval: boolean;
  context: { apiKeyId: string | null; userId: string | null };
  capability: { kind: "agent"; task: string };
  input: { task: string; maxGpuSeconds: number; rateMinorPerSecond: number; currency: string };
  /** The job this idempotency key already created, if any (a replay). */
  existingJob: JobRecord | null;
}

/**
 * Authorize, validate, price, and gate a spawn. Writes nothing but the audit
 * row for a policy denial, so a paid spawn can run it before charging.
 */
async function planSpawn(ctx: AuthContext, request: SpawnAgentRequest, db: Db): Promise<SpawnPlan> {
  requirePermission(ctx, "jobs.create");
  if (!request.task || request.task.trim().length === 0) {
    throw Errors.validation("task is required");
  }

  // Fallbacks: Zod defaults don't apply under SKIP_ENV_VALIDATION (build/test).
  const currency = request.currency ?? env.GPU_RATE_CURRENCY ?? "USD";
  const rate = env.GPU_RATE_MINOR_PER_SECOND ?? 2;
  const model = request.model ?? env.AGENT_DEFAULT_MODEL ?? "deepseek/deepseek-chat-v4";
  const resources = request.resources ?? {};

  // Budget is a HARD GPU-time ceiling. Without a budget, a default estimate.
  const estimatedCostMinor = request.budgetMinor ?? DEFAULT_GPU_SECONDS * rate;
  // A caller-set budget that can't fund even one GPU-second must be rejected: the
  // worker floors maxGpuSeconds to >=1 and would then charge a full `rate` — more
  // than reserved and past the caller's hard ceiling (and budgetMinor=0 would run
  // with no reservation at all). Mirrors the per-worker guard in the swarm path.
  if (request.budgetMinor !== undefined && rate > 0 && estimatedCostMinor < rate) {
    throw Errors.validation(
      `budgetMinor is too low: at least ${rate} minor units are required to run one GPU-second at the current rate`,
    );
  }
  const maxGpuSeconds = rate > 0 ? Math.max(1, Math.floor(estimatedCostMinor / rate)) : DEFAULT_GPU_SECONDS;

  // Policy gate (deny / require approval / allow) before anything is created.
  const decision = evaluatePolicy(await loadPolicyRules(ctx.organizationId, db), {
    costMinor: estimatedCostMinor,
    requiresExternalWrite: (resources.mcpServers ?? []).length > 0,
  });
  if (decision.effect === "deny") {
    await writeAudit(ctx, { action: "policy.denied", resourceType: "agent", after: { reason: decision.reason } }, db);
    throw Errors.policyDenied(decision.reason, { rule: decision.matchedRule?.name });
  }
  const requireApproval = decision.effect === "require_approval";

  const context = {
    apiKeyId: ctx.actor.kind === "agent" ? ctx.actor.apiKeyId : null,
    userId: ctx.actor.kind === "user" ? ctx.actor.userId : null,
  };
  // A retry of a request that already created its job reserves nothing new, so
  // its own hold must not count against it: replays skip the pre-flight check.
  const existingJob = await dbJobStore(db).findByIdempotencyKey(ctx.organizationId, request.idempotencyKey);
  if (!requireApproval && !existingJob) {
    await checkBudget(ctx.organizationId, estimatedCostMinor, currency, db, context);
  }

  return {
    model,
    currency,
    rate,
    resources,
    estimatedCostMinor,
    maxGpuSeconds,
    requireApproval,
    context,
    capability: { kind: "agent", task: request.task },
    input: { task: request.task, maxGpuSeconds, rateMinorPerSecond: rate, currency },
    existingJob,
  };
}

/**
 * Store the resource bundle, then create the job, reserve its budget, and (for
 * a paid spawn) link the funding receipt, all in ONE transaction; publish and
 * audit after commit.
 */
async function commitSpawn(
  ctx: AuthContext,
  request: SpawnAgentRequest,
  plan: SpawnPlan,
  db: Db,
  fundingReceiptId: string | null,
): Promise<SpawnResponse> {
  // Encrypt + store the inherited resources for sandbox injection.
  const createdByUserId = ctx.actor.kind === "user" ? ctx.actor.userId : null;
  const bundleId = await storeResourceBundle(ctx.organizationId, plan.resources, createdByUserId, db);

  // Create the job WITHOUT enqueuing and reserve its budget in a SINGLE
  // transaction. The DB poller claims by status='queued', so the job's row and
  // its reservation hold must become visible together — otherwise a poller can
  // claim and run (and charge) the job in the window before the hold lands,
  // leaking the reservation forever. If the reservation fails (hard ceiling lost
  // to a concurrent spawn), the whole transaction rolls back: the job never
  // exists and never bills. The queue publish happens only after commit.
  //
  // A paid spawn links its receipt in the same transaction, so a funded job
  // and its link commit together: there is no committed paid job without its
  // receipt. On an idempotent replay the bind is a no-op for the job's own
  // receipt (and repairs a link a pre-wiring row never got); a receipt that
  // funds another job, or a job another receipt funds, rolls the whole
  // transaction back as a conflict.
  const { job, replay } = await db.transaction(async (tx) => {
    const created = await createJobCore(dbJobStore(tx), getJobQueue(), {
      organizationId: ctx.organizationId,
      createdByUserId,
      apiKeyId: plan.context.apiKeyId,
      capability: {
        kind: plan.capability.kind,
        task: plan.capability.task,
        resourceBundleId: bundleId,
        model: plan.model,
        priceMinor: plan.estimatedCostMinor,
        priceCurrency: plan.currency,
      },
      input: plan.input,
      idempotencyKey: request.idempotencyKey,
      budgetMinor: request.budgetMinor,
      currency: plan.currency,
      callbackUrl: request.callbackUrl,
      requireApproval: plan.requireApproval,
      enqueue: false,
    });
    if (!created.replay && !plan.requireApproval) {
      await checkAndReserveBudget(
        {
          organizationId: ctx.organizationId,
          jobId: created.job.id,
          amountMinor: plan.estimatedCostMinor,
          currency: plan.currency,
          context: plan.context,
        },
        tx,
      );
    }
    if (fundingReceiptId) {
      await dbPaymentStore(tx as Db).bindReceiptToJob(fundingReceiptId, created.job.id);
    }
    return created;
  });

  if (!replay) {
    const paid = fundingReceiptId ? { paid: true, receiptId: fundingReceiptId } : {};
    if (plan.requireApproval) {
      await writeAudit(ctx, { action: "policy.approval_required", resourceType: "job", resourceId: job.id, after: paid }, db);
    } else {
      // Hold is committed; now make the job claimable by queue consumers (the DB
      // poller already sees the committed 'queued' row).
      await publishJob(job);
      await writeAudit(
        ctx,
        {
          action: "agent.spawned",
          resourceType: "job",
          resourceId: job.id,
          after: { model: plan.model, maxGpuSeconds: plan.maxGpuSeconds, ...paid },
        },
        db,
      );
    }
  }

  return {
    jobId: job.id,
    status: job.status,
    model: plan.model,
    maxGpuSeconds: plan.maxGpuSeconds,
    estimatedCostMinor: plan.estimatedCostMinor,
    currency: plan.currency,
    resources: summarize(plan.resources),
    executionUrl: `/api/v1/jobs/${job.id}`,
    createdAt: job.createdAt.toISOString(),
  };
}

/** Spawn a sandboxed worker agent (free path: compute funded by the org budget). */
export async function spawnAgent(
  ctx: AuthContext,
  request: SpawnAgentRequest,
  db: Db = getDb(),
): Promise<SpawnResponse> {
  const plan = await planSpawn(ctx, request, db);
  return commitSpawn(ctx, request, plan, db, null);
}

export type PaidSpawnResult =
  | { kind: "payment_required"; requirements: PaymentRequirements }
  | { kind: "ok"; response: SpawnResponse & { receiptId: string } };

/**
 * The x402 binding for a paid spawn: the org, what runs (`agent:<model>`), the
 * idempotency key, and the price. A proof for any other tuple is refused.
 */
function paidSpawnBinding(ctx: AuthContext, request: SpawnAgentRequest, plan: SpawnPlan): PaymentBinding {
  return {
    organizationId: ctx.organizationId,
    skillVersionId: `agent:${plan.model}`,
    idempotencyKey: request.idempotencyKey,
    amountMinor: plan.estimatedCostMinor,
    currency: plan.currency,
  };
}

/**
 * Spawn a worker agent paid for over x402. Without a proof it returns the
 * payment requirements (the caller answers 402). With a valid proof it settles
 * the payment (an append-only receipt plus its ledger credit, committed on its
 * own so a real payment is never rolled back), then creates the job and links
 * the receipt to it in the job's transaction.
 *
 * One idempotency key spans the challenge, the paid retry, the receipt and the
 * job, so a retried request yields exactly one job, one receipt and one link.
 * Anything that would charge for a request this key can no longer create is
 * refused before settlement: a key already used for a different request, or
 * for a job that is unpaid or funded by another payment.
 */
export async function spawnPaidAgent(
  ctx: AuthContext,
  request: SpawnAgentRequest,
  proof: PaymentProof | null,
  db: Db = getDb(),
  provider: PaymentProvider = getPaymentProvider(),
): Promise<PaidSpawnResult> {
  const plan = await planSpawn(ctx, request, db);
  if (plan.estimatedCostMinor <= 0) {
    throw Errors.validation("A paid spawn needs a price above zero");
  }
  const binding = paidSpawnBinding(ctx, request, plan);
  const digest = bindingDigest(binding);
  const payments = dbPaymentStore(db);

  let receipt: PaymentReceiptRecord | null = await payments.findReceiptByBinding(ctx.organizationId, digest);

  const { existingJob } = plan;
  if (existingJob) {
    if (existingJob.inputHash !== jobInputHash(plan.capability, plan.input)) {
      throw Errors.idempotencyConflict("Idempotency key was already used with a different request");
    }
    const funding = await findReceiptForJob(ctx.organizationId, existingJob.id, db);
    if (funding && funding.id !== receipt?.id) {
      throw Errors.conflict("This request's job is already funded by another payment", {
        reason: "job_already_funded",
      });
    }
    if (!funding && !receipt) {
      throw Errors.idempotencyConflict("Idempotency key was already used by an unpaid request");
    }
  }

  if (receipt) {
    // Already paid for (a retry, or a settlement whose job never committed):
    // charge nothing, and heal the ledger credit if that settlement crashed
    // before appending it.
    await ensurePaymentCredit(dbLedgerStore(db), receipt);
  } else {
    if (!proof) {
      const requirements = await issueChallenge(payments, provider, binding);
      await writeAudit(
        ctx,
        {
          action: "payment.required",
          resourceType: "agent",
          after: { amountMinor: binding.amountMinor, currency: binding.currency, binding: digest },
        },
        db,
      );
      return { kind: "payment_required", requirements };
    }
    const settled = await settlePayment(payments, provider, dbLedgerStore(db), binding, proof);
    receipt = settled.receipt;
    if (!settled.replay) {
      await writeAudit(
        ctx,
        {
          action: "payment.verified",
          resourceType: "payment_receipt",
          resourceId: receipt.id,
          after: { amountMinor: receipt.amountMinor, currency: receipt.currency, txRef: receipt.txRef },
        },
        db,
      );
    }
  }

  const response = await commitSpawn(ctx, request, plan, db, receipt.id);
  return { kind: "ok", response: { ...response, receiptId: receipt.id } };
}
