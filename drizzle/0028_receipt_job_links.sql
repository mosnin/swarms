-- Receipts become fully append-only. The job a receipt funds used to be set
-- after issuance by an UPDATE of x402_payment_receipts.job_id (the one exception
-- 0019 carved out of the receipts guard). That binding is now its own
-- append-only fact in x402_receipt_job_links: one row per receipt, inserted once,
-- never changed. Reads derive a receipt's job by joining the link table.
CREATE TABLE "x402_receipt_job_links" (
	"receipt_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint

-- Carry every existing binding over before the column goes, so no receipt loses
-- its job. The receipt's own timestamp is the best record of when it was bound.
INSERT INTO "x402_receipt_job_links" ("receipt_id", "organization_id", "job_id", "created_at", "updated_at")
SELECT "id", "organization_id", "job_id", "created_at", "created_at"
FROM "x402_payment_receipts"
WHERE "job_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "x402_payment_receipts" DROP CONSTRAINT "x402_payment_receipts_job_id_jobs_id_fk";
--> statement-breakpoint
DROP INDEX "x402_receipts_job_idx";--> statement-breakpoint
ALTER TABLE "x402_receipt_job_links" ADD CONSTRAINT "x402_receipt_job_links_receipt_id_x402_payment_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."x402_payment_receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_receipt_job_links" ADD CONSTRAINT "x402_receipt_job_links_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_receipt_job_links" ADD CONSTRAINT "x402_receipt_job_links_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "x402_receipt_job_links_job_idx" ON "x402_receipt_job_links" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "x402_receipt_job_links_org_idx" ON "x402_receipt_job_links" USING btree ("organization_id");--> statement-breakpoint
ALTER TABLE "x402_payment_receipts" DROP COLUMN "job_id";--> statement-breakpoint

-- With job_id gone nothing on a receipt may change, so the receipts guard drops
-- its exception and uses the plain append-only guard from 0017. The link table
-- gets the same guard.
DROP TRIGGER IF EXISTS x402_payment_receipts_append_only ON x402_payment_receipts;--> statement-breakpoint
DROP FUNCTION IF EXISTS swarms_receipts_append_only();--> statement-breakpoint
CREATE TRIGGER x402_payment_receipts_append_only
  BEFORE UPDATE OR DELETE ON x402_payment_receipts
  FOR EACH ROW EXECUTE FUNCTION swarms_forbid_mutation();--> statement-breakpoint
DROP TRIGGER IF EXISTS x402_receipt_job_links_append_only ON x402_receipt_job_links;--> statement-breakpoint
CREATE TRIGGER x402_receipt_job_links_append_only
  BEFORE UPDATE OR DELETE ON x402_receipt_job_links
  FOR EACH ROW EXECUTE FUNCTION swarms_forbid_mutation();
