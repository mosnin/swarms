-- A paid job rejected at approval keeps its payment: no refund is issued, and
-- the payment's ledger credit (appended at settlement) stays in the org's
-- balance. This table is the explicit, append-only note of that outcome: one
-- row per receipt and per job, written in the rejection's transaction.
CREATE TABLE "x402_payment_retentions" (
	"receipt_id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"job_id" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "x402_payment_retentions" ADD CONSTRAINT "x402_payment_retentions_receipt_id_x402_payment_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."x402_payment_receipts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_payment_retentions" ADD CONSTRAINT "x402_payment_retentions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "x402_payment_retentions" ADD CONSTRAINT "x402_payment_retentions_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "x402_payment_retentions_job_uq" ON "x402_payment_retentions" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "x402_payment_retentions_org_idx" ON "x402_payment_retentions" USING btree ("organization_id");--> statement-breakpoint
CREATE TRIGGER x402_payment_retentions_append_only
  BEFORE UPDATE OR DELETE ON x402_payment_retentions
  FOR EACH ROW EXECUTE FUNCTION swarms_forbid_mutation();
