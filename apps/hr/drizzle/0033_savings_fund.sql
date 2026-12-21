CREATE TABLE "payroll_savings_deductions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"line_id" uuid NOT NULL,
	"due_centavos" bigint NOT NULL,
	"deducted_centavos" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "savings_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_centavos" bigint NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by_user_id" uuid
);
--> statement-breakpoint
CREATE TABLE "savings_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"monthly_centavos" bigint NOT NULL,
	"start_period" text NOT NULL,
	"consent_on" date NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"status_note" text,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payroll_savings_deductions" ADD CONSTRAINT "payroll_savings_deductions_member_id_savings_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."savings_members"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_savings_deductions" ADD CONSTRAINT "payroll_savings_deductions_line_id_payroll_run_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."payroll_run_lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD CONSTRAINT "savings_entries_member_id_savings_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."savings_members"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD CONSTRAINT "savings_entries_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_entries" ADD CONSTRAINT "savings_entries_voided_by_user_id_users_id_fk" FOREIGN KEY ("voided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_members" ADD CONSTRAINT "savings_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_members" ADD CONSTRAINT "savings_members_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_members" ADD CONSTRAINT "savings_members_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_savings_deductions_line_idx" ON "payroll_savings_deductions" USING btree ("line_id");--> statement-breakpoint
CREATE INDEX "payroll_savings_deductions_member_idx" ON "payroll_savings_deductions" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "savings_entries_member_idx" ON "savings_entries" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "savings_members_employee_idx" ON "savings_members" USING btree ("employee_id");--> statement-breakpoint
CREATE INDEX "savings_members_org_idx" ON "savings_members" USING btree ("organization_id");