CREATE TYPE "public"."purchase_order_status" AS ENUM('draft', 'submitted', 'approved', 'cash_out', 'closed', 'cancelled');--> statement-breakpoint
ALTER TYPE "public"."cash_category" ADD VALUE 'cash_advance';--> statement-breakpoint
ALTER TYPE "public"."cash_category" ADD VALUE 'cash_advance_return';--> statement-breakpoint
ALTER TYPE "public"."journal_source_type" ADD VALUE 'purchase_order';--> statement-breakpoint
CREATE TABLE "purchase_order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"planned_qty_milli" bigint,
	"from_shopping_list" boolean DEFAULT false NOT NULL,
	"bought_qty_milli" bigint,
	"expires_on" date,
	"receipt_id" uuid
);
--> statement-breakpoint
CREATE TABLE "purchase_order_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hotel_id" uuid NOT NULL,
	"purchase_order_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"receipt_date" date NOT NULL,
	"vendor_id" uuid,
	"receipt_no" text,
	"total_centavos" bigint NOT NULL,
	"hotel_centavos" bigint NOT NULL,
	"dining_centavos" bigint NOT NULL,
	"photo_urls" text[] DEFAULT '{}'::text[] NOT NULL,
	"hotel_expense_id" uuid,
	"dining_expense_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_order_receipts_split" CHECK ("purchase_order_receipts"."hotel_centavos" >= 0 and "purchase_order_receipts"."dining_centavos" >= 0 and "purchase_order_receipts"."hotel_centavos" + "purchase_order_receipts"."dining_centavos" = "purchase_order_receipts"."total_centavos" and "purchase_order_receipts"."total_centavos" > 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"hotel_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"status" "purchase_order_status" DEFAULT 'draft' NOT NULL,
	"planned_vendor_id" uuid,
	"planned_vendor_name" text,
	"estimate_centavos" bigint NOT NULL,
	"note" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"submitted_by" uuid,
	"rejected_at" timestamp with time zone,
	"rejected_by" uuid,
	"reject_reason" text,
	"approved_at" timestamp with time zone,
	"approved_by" uuid,
	"buyer_name" text,
	"advance_centavos" bigint,
	"advance_account_id" uuid,
	"released_at" timestamp with time zone,
	"released_by" uuid,
	"change_centavos" bigint,
	"reimbursed_centavos" bigint,
	"settle_account_id" uuid,
	"closed_at" timestamp with time zone,
	"closed_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancel_reason" text,
	CONSTRAINT "purchase_orders_estimate_positive" CHECK ("purchase_orders"."estimate_centavos" > 0)
);
--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "purchase_receipt_id" uuid;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_item_id_stock_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."stock_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_receipt_id_purchase_order_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."purchase_order_receipts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_hotel_id_hotels_id_fk" FOREIGN KEY ("hotel_id") REFERENCES "public"."hotels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_hotel_expense_id_expenses_id_fk" FOREIGN KEY ("hotel_expense_id") REFERENCES "public"."expenses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_dining_expense_id_expenses_id_fk" FOREIGN KEY ("dining_expense_id") REFERENCES "public"."expenses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_hotel_id_hotels_id_fk" FOREIGN KEY ("hotel_id") REFERENCES "public"."hotels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_planned_vendor_id_vendors_id_fk" FOREIGN KEY ("planned_vendor_id") REFERENCES "public"."vendors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_submitted_by_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_rejected_by_users_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_approved_by_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_advance_account_id_cash_accounts_id_fk" FOREIGN KEY ("advance_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_released_by_users_id_fk" FOREIGN KEY ("released_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_settle_account_id_cash_accounts_id_fk" FOREIGN KEY ("settle_account_id") REFERENCES "public"."cash_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_closed_by_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_order_lines_item_uq" ON "purchase_order_lines" USING btree ("purchase_order_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_order_receipts_position_uq" ON "purchase_order_receipts" USING btree ("purchase_order_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_orders_hotel_number_uq" ON "purchase_orders" USING btree ("hotel_id","number");--> statement-breakpoint
CREATE INDEX "purchase_orders_hotel_status_idx" ON "purchase_orders" USING btree ("hotel_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_orders_one_advance_per_buyer_uq" ON "purchase_orders" USING btree ("hotel_id",lower(btrim("buyer_name"))) WHERE "purchase_orders"."status" = 'cash_out';--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_purchase_receipt_id_purchase_order_receipts_id_fk" FOREIGN KEY ("purchase_receipt_id") REFERENCES "public"."purchase_order_receipts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_movements_purchase_receipt_idx" ON "stock_movements" USING btree ("purchase_receipt_id");--> statement-breakpoint
-- Hand-written: the "Cash Advances to Staff" ledger account (coa-seed.ts 1300) for every hotel that already has a chart of accounts.
-- Purchase-order cash movements name this account directly, so no cash_category_accounts row is needed (and a new enum value can't be used inside this migration's transaction anyway).
-- account_ref: 26 hex chars stand in for the ULID mintRef('account') would make — same length, still unique.
INSERT INTO "chart_of_accounts" ("hotel_id", "account_ref", "code", "name", "type", "subtype", "normal_balance", "is_system")
SELECT h."id", 'acct_' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 26)), '1300', 'Cash Advances to Staff', 'asset'::"ledger_account_type", 'prepaid_expense', 'debit'::"ledger_normal_balance", true
FROM "hotels" h
WHERE EXISTS (SELECT 1 FROM "chart_of_accounts" c WHERE c."hotel_id" = h."id")
  AND NOT EXISTS (SELECT 1 FROM "chart_of_accounts" x WHERE x."hotel_id" = h."id" AND x."code" = '1300');
