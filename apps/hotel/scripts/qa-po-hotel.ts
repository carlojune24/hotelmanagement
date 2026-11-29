/**
 * QA helper (temporary): creates or deletes a throwaway hotel for browser-testing purchase orders,
 * with manager@example.com as its hotel admin, finance defaults, ₱20,000 in petty cash and a few
 * stock items. `tsx scripts/qa-po-hotel.ts up` / `down`. Deleting the hotel cascades everything.
 */
import 'dotenv/config';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { and, eq, like } from 'drizzle-orm';
import * as schema from '../src/lib/server/db/schema/index';
import { seedFinanceDefaults } from '../src/lib/server/finance/seed-defaults';
import { seedDefaultRoles } from '../src/lib/server/auth/seed-roles';
import { mintRef } from '../src/lib/server/ids';

const client = postgres(process.env.DATABASE_URL!, { max: 1 });
const db = drizzle(client, { schema, casing: 'snake_case' });
const SLUG = 'qa-po-browser';

if (process.argv[2] === 'down') {
	await db.delete(schema.hotels).where(like(schema.hotels.slug, `${SLUG}%`));
	console.log('deleted');
} else {
	await db.delete(schema.hotels).where(eq(schema.hotels.slug, SLUG));
	const [h] = await db.insert(schema.hotels).values({ slug: SLUG, name: 'QA PO Browser', orgRef: mintRef('org') }).returning();
	await seedDefaultRoles(db as never, h!.id);
	await seedFinanceDefaults(db as never, h!.id);
	const [mgr] = await db.select().from(schema.users).where(eq(schema.users.email, 'manager@example.com'));
	const [role] = await db.select().from(schema.roles).where(and(eq(schema.roles.hotelId, h!.id), eq(schema.roles.slug, 'hotel_admin')));
	await db.insert(schema.memberships).values({ userId: mgr!.id, hotelId: h!.id, roleId: role!.id });
	const [petty] = await db.select().from(schema.cashAccounts).where(and(eq(schema.cashAccounts.hotelId, h!.id), eq(schema.cashAccounts.kind, 'petty_cash')));
	// Opening balance, no movement: stored balance = opening + movements still holds.
	await db.update(schema.cashAccounts).set({ openingBalanceCentavos: 2_000_000, currentBalanceCentavos: 2_000_000 }).where(eq(schema.cashAccounts.id, petty!.id));
	await db.insert(schema.stockItems).values([
		{ hotelId: h!.id, name: 'Rice', department: 'dining', unit: 'g', reorderLevelMilli: 5_000_000 },
		{ hotelId: h!.id, name: 'Cooking oil', department: 'dining', unit: 'ml', reorderLevelMilli: 2_000_000 },
		{ hotelId: h!.id, name: 'Dish soap', department: 'hotel', unit: 'pcs', reorderLevelMilli: 6_000 },
		{ hotelId: h!.id, name: 'Garlic', department: 'dining', unit: 'g' },
		{ hotelId: h!.id, name: 'Toilet paper', department: 'hotel', unit: 'pcs' }
	]);
	console.log('ready', SLUG);
}
await client.end();
