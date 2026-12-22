ALTER TABLE "savings_entries" ADD COLUMN "paid_on" date;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD COLUMN "separation_id" uuid;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD COLUMN "loan_payment_id" uuid;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD CONSTRAINT "savings_entries_separation_id_separations_id_fk" FOREIGN KEY ("separation_id") REFERENCES "public"."separations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD CONSTRAINT "savings_entries_loan_payment_id_employee_loan_payments_id_fk" FOREIGN KEY ("loan_payment_id") REFERENCES "public"."employee_loan_payments"("id") ON DELETE restrict ON UPDATE no action;