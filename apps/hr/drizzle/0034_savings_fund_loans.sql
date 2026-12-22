ALTER TABLE "employee_loans" ADD COLUMN "interest_centavos" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "employee_loans" ADD COLUMN "interest_rate_bps" integer;