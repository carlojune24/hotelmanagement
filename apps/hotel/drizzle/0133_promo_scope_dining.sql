CREATE TYPE "public"."promo_scope" AS ENUM('rooms', 'dining', 'both');--> statement-breakpoint
ALTER TABLE "promo_redemptions" ALTER COLUMN "booking_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "dining_orders" ADD COLUMN "discount_promo_code" text;--> statement-breakpoint
ALTER TABLE "promo_codes" ADD COLUMN "applies_to" "promo_scope" DEFAULT 'rooms' NOT NULL;--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD COLUMN "dining_order_id" uuid;--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_dining_order_id_dining_orders_id_fk" FOREIGN KEY ("dining_order_id") REFERENCES "public"."dining_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "promo_redemptions_dining_order_idx" ON "promo_redemptions" USING btree ("dining_order_id");--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_one_target" CHECK (num_nonnulls("promo_redemptions"."booking_id", "promo_redemptions"."dining_order_id") = 1);