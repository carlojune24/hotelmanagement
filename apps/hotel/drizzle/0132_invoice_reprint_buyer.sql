ALTER TABLE "folios" ADD COLUMN "bill_to_name" text;--> statement-breakpoint
ALTER TABLE "folios" ADD COLUMN "bill_to_address" text;--> statement-breakpoint
ALTER TABLE "folios" ADD COLUMN "bill_to_tin" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "first_printed_at" timestamp with time zone;--> statement-breakpoint
-- Documents issued before this change were already printed when issued.
UPDATE "documents" SET "first_printed_at" = "issued_at" WHERE "first_printed_at" IS NULL;
