CREATE TABLE "savings_expenses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"spent_on" date NOT NULL,
	"amount_centavos" bigint NOT NULL,
	"note" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by_user_id" uuid,
	"void_reason" text
);
--> statement-breakpoint
CREATE TABLE "savings_shares" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"year_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"basis_centavos" bigint NOT NULL,
	"amount_centavos" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "savings_years" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"interest_centavos" bigint NOT NULL,
	"expenses_centavos" bigint NOT NULL,
	"carried_centavos" bigint NOT NULL,
	"shared_centavos" bigint NOT NULL,
	"paid_on" date NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"voided_at" timestamp with time zone,
	"voided_by_user_id" uuid,
	"void_reason" text
);
--> statement-breakpoint
ALTER TABLE "savings_expenses" ADD CONSTRAINT "savings_expenses_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_expenses" ADD CONSTRAINT "savings_expenses_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_expenses" ADD CONSTRAINT "savings_expenses_voided_by_user_id_users_id_fk" FOREIGN KEY ("voided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_shares" ADD CONSTRAINT "savings_shares_year_id_savings_years_id_fk" FOREIGN KEY ("year_id") REFERENCES "public"."savings_years"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_shares" ADD CONSTRAINT "savings_shares_member_id_savings_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."savings_members"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_years" ADD CONSTRAINT "savings_years_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_years" ADD CONSTRAINT "savings_years_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "savings_years" ADD CONSTRAINT "savings_years_voided_by_user_id_users_id_fk" FOREIGN KEY ("voided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "savings_expenses_org_idx" ON "savings_expenses" USING btree ("organization_id","spent_on");--> statement-breakpoint
CREATE UNIQUE INDEX "savings_shares_year_member_idx" ON "savings_shares" USING btree ("year_id","member_id");--> statement-breakpoint
CREATE INDEX "savings_shares_member_idx" ON "savings_shares" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "savings_years_org_year_idx" ON "savings_years" USING btree ("organization_id","year") WHERE "savings_years"."voided_at" is null;