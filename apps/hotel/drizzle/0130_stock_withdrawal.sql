ALTER TYPE "public"."stock_movement_type" ADD VALUE 'withdrawal';--> statement-breakpoint
ALTER TABLE "stock_movements" ADD COLUMN "taken_by" text;--> statement-breakpoint
-- New hotels get inventory:withdraw from ROLE_CAPS; existing roles that can already write stock
-- keep doing what they did (they could write off supplies before), and the admin can untick it.
INSERT INTO "role_permissions" ("role_id", "capability")
SELECT rp."role_id", 'inventory:withdraw'
FROM "role_permissions" rp
JOIN "roles" r ON r."id" = rp."role_id" AND r."deleted_at" IS NULL
WHERE rp."capability" = 'inventory:write'
ON CONFLICT DO NOTHING;
