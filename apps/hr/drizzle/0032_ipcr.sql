CREATE TABLE "ipcr_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ipcr_id" uuid NOT NULL,
	"sort" integer DEFAULT 0 NOT NULL,
	"indicator" text NOT NULL,
	"target" text DEFAULT '' NOT NULL,
	"actual" text DEFAULT '' NOT NULL,
	"quality" integer,
	"efficiency" integer,
	"timeliness" integer,
	"remarks" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ipcrs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"establishment_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"month" date NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"position" text DEFAULT '' NOT NULL,
	"rated_by_user_id" uuid,
	"rated_by_name" text DEFAULT '' NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_by_user_id" uuid,
	"decided_by_name" text DEFAULT '' NOT NULL,
	"decided_at" timestamp with time zone,
	"return_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "employee_id" uuid;--> statement-breakpoint
ALTER TABLE "ipcr_items" ADD CONSTRAINT "ipcr_items_ipcr_id_ipcrs_id_fk" FOREIGN KEY ("ipcr_id") REFERENCES "public"."ipcrs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ipcrs" ADD CONSTRAINT "ipcrs_establishment_id_establishments_id_fk" FOREIGN KEY ("establishment_id") REFERENCES "public"."establishments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ipcrs" ADD CONSTRAINT "ipcrs_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ipcrs" ADD CONSTRAINT "ipcrs_rated_by_user_id_users_id_fk" FOREIGN KEY ("rated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ipcrs" ADD CONSTRAINT "ipcrs_decided_by_user_id_users_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ipcr_items_ipcr_idx" ON "ipcr_items" USING btree ("ipcr_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ipcrs_employee_establishment_month_idx" ON "ipcrs" USING btree ("employee_id","establishment_id","month");--> statement-breakpoint
CREATE INDEX "ipcrs_establishment_month_idx" ON "ipcrs" USING btree ("establishment_id","month");--> statement-breakpoint
CREATE INDEX "ipcrs_status_idx" ON "ipcrs" USING btree ("status");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;