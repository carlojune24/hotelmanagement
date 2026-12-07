ALTER TABLE "dining_orders" ADD COLUMN "promo_discount_centavos" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "dining_orders" ADD COLUMN "promo_bps" integer;--> statement-breakpoint
ALTER TABLE "dining_orders" ADD COLUMN "promo_placed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A promo used to sit in discount_kind = 'promo'; it now has its own columns so it can stack with
-- Senior / PWD or staff. An online order's promo was placed with the order (the old rule).
UPDATE "dining_orders" SET "promo_discount_centavos" = "discount_centavos", "promo_bps" = "discount_bps", "promo_placed" = ("source" = 'online'), "discount_kind" = NULL, "discount_bps" = NULL, "discount_centavos" = 0 WHERE "discount_kind" = 'promo';
