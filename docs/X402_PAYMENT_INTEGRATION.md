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
- Concurrent first requests on one key are serialized per `(org, key)` by a
  transaction-scoped advisory lock taken before the provider is called, so
  exactly one of them verifies and settles. The others wait, then return the
  same job and receipt as a replay (201); nothing is charged
  twice and the org gets one `payment` credit. The lock is held for at most one
  provider call, which the facilitator client bounds with a 10 s timeout per
  attempt. A unique violation that still reaches the API maps to `CONFLICT`
  (409), never to a 500.
- Reconciliation (`GET /api/admin/reconcile`, owner) is read-only: it reports
  any receipt that funds no job as `receipt_without_job`, and lists in
  `linksToRepair` the links a repair would derive from the stored idempotency
  key (`x402_payment_attempts.idempotency_key` = `jobs.idempotency_key`, same
  org). `POST /api/admin/reconcile` appends those links (append-only,
  idempotent, audited as `billing.receipt_links_repaired`), then reports.

## Rejected paid jobs: the payment is retained

Policy today: a paid job that needs approval and is then **rejected** keeps its
payment. Nothing is refunded to the payer's wallet. The money is not lost to
the org either: settlement already appended the `payment` credit to the org's
ledger, and a rejected job never draws a hold or a charge, so the full amount
stays in the org's balance and funds later work.

The outcome is explicit and auditable:

- `x402_payment_retentions` gets one append-only row per rejected paid job
  (receipt, job, reason). The database refuses UPDATE and DELETE on it.
- The audit log gets `payment.retained` (resource `payment_receipt`) and
  `approval.rejected` carries the payment it retained.
- The job log says the payment was retained and not refunded.
- The job detail page and the payments list show the receipt as retained.

No refund or credit entry is appended: the `payment` credit is already the
exactly-once credit for this money, and a second one would count it twice.
Refunding to the payer on chain is not built; see
[`KNOWN_RISKS.md`](./KNOWN_RISKS.md) (KR-12).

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

`SwarmsClient.spawnAgentPaid(params, { signer })` handles the 402, the
payment and the retry with the same idempotency key. Implement
`PaymentSigner.sign(requirements) -> Promise<string>` (the base64 proof for
`X-PAYMENT`). The SDK never holds wallet keys. A key that is already paid for
returns its job and receipt without calling the signer, and a paid request
that fails in transit is resent with the same proof, never re-signed.
