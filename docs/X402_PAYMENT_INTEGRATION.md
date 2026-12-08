# x402 Payment Integration

> Status: **testnet/mock provider**. The real on-chain provider is selected via
> config and **fails closed** until wired. Mainnet is gated — see
> [`KNOWN_RISKS.md`](./KNOWN_RISKS.md) (KR-2) and the mainnet checklist in
> [`DEPLOYMENT_TOPOLOGY.md`](./DEPLOYMENT_TOPOLOGY.md).

## Flow

```
agent ──POST /api/v1/spawn/paid (no X-PAYMENT)──▶ 402 + { accepts: [requirements] }
agent ──sign(requirements) -> X-PAYMENT header──▶ POST again (same idempotencyKey)
server ──verify + settle, then job + link in one tx──▶ 201 { jobId, receiptId, ... }
```

1. The server computes a **binding digest** over
   `(organizationId, skillVersionId, idempotencyKey, amount, currency)` (for a
   spawn, `skillVersionId` is `agent:<model>` and the amount is the budget) and
   returns `PaymentRequirements` (scheme, network, payTo, amount, nonce,
   binding, expiresAt) with HTTP **402**.
2. The client signs the requirements into an `X-PAYMENT` header (base64 JSON
   proof: `{ scheme, nonce, binding, txRef }`).
3. The server verifies via the configured provider, then enforces:
   - proof bound to **this** request (binding match),
   - settlement reference (`txRef`) used **at most once** (unique `(org, txRef)`),
   - idempotent settle (same request → same receipt, no double charge).
4. On success the receipt and its `payment` ledger credit commit on their own
   (a real payment is never rolled back). Then, in ONE transaction, the job is
   created idempotently on the same key, its budget hold is reserved, and the
   receipt is linked to it in `x402_receipt_job_links`. The job is enqueued
   after commit.

## Idempotency and exactly-once

One idempotency key spans the challenge, the paid retry, the receipt and the
job, so a retried request yields exactly one job, one receipt and one link:

- A retry of a paid request (with the same proof, another proof, or none)
  returns the same job and receipt and settles nothing.
- A settlement whose job never committed (a crash between the two) is funded
  by the retry without a second charge.
- A key already used for a different request, for an unpaid spawn, or for a
  job another payment already funds is refused **before** anything is settled.
- A receipt funds at most one job (link primary key) and a job is funded by at
  most one receipt (unique `job_id`). A link that cannot be written rolls the
  job back with it.
- Reconciliation (`GET /api/admin/reconcile`) first repairs missing links from
  the stored idempotency key (`x402_payment_attempts.idempotency_key` =
  `jobs.idempotency_key`, same org), then reports any receipt that still funds
  no job as `receipt_without_job`.

## Configuration (env)

| Var | Default | Notes |
|---|---|---|
| `X402_PROVIDER` | `mock` | `mock` (dev/testnet stand-in) or `x402` (real). |
| `X402_NETWORK` | `base-sepolia` | Testnet by default. |
| `X402_PAY_TO_ADDRESS` | — | Receiving address. **Never hardcoded.** Required for `x402`. |
| `X402_FACILITATOR_URL` | — | Required for `x402`. |

`mock` is refused in production; `x402` without address/facilitator fails closed.

## Security properties (tested)

- Same payment cannot fund two jobs (`tests/security/payments.test.ts`,
  `tests/integration/paid-spawn.test.ts`).
- Same idempotency key does not double-charge.
- Proof bound to wrong amount/skill version is rejected.
- Failed verification creates no executable job.

## SDK

`SwarmsClient.executePaidSkill(params, { signer })` handles the 402
challenge/retry. Implement `PaymentSigner.sign(requirements) -> string`
(base64 proof). The SDK never holds wallet keys.
