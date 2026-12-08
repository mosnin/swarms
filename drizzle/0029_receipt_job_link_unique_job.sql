-- A job is funded by at most one receipt. The primary key already stops one
-- receipt funding two jobs; this is the other direction, so two settled
-- payments for the same request (a retry under a different binding, or two
-- racing requests) can never both claim one execution. If this fails on
-- existing data, two receipts already fund one job: reconcile them by hand
-- before migrating, never by deleting a link.
DROP INDEX "x402_receipt_job_links_job_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "x402_receipt_job_links_job_uq" ON "x402_receipt_job_links" USING btree ("job_id");