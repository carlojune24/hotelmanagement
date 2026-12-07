import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { stationIdFor } from '$lib/server/test-station';
import { computeDiningDiscount, promoShares } from '$lib/dining-discount';

describe('promoShares (pure)', () => {
	it('takes a % off each order', () => {
		expect(promoShares({ discountType: 'percentage', discountBps: 1000, discountAmountCentavos: null }, [10_000, 5_050])).toEqual([1_000, 505]);
	});
	it('splits a fixed amount across the orders, adding up exactly, never above the total', () => {
		const shares = promoShares({ discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: 10_000 }, [20_000, 10_000]);
		expect(shares.reduce((a, b) => a + b, 0)).toBe(10_000);
		expect(shares).toEqual([6_667, 3_333]);
		expect(promoShares({ discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: 99_999 }, [500])).toEqual([500]);
	});
	it('a promo shrinks the VAT with the order, like the staff discount', () => {
		const r = computeDiningDiscount({ totalCentavos: 11_200, vatCentavos: 1_200 }, 'promo', 0, 1, 1, 1_120);
		expect(r).toMatchObject({ discountCentavos: 1_120, netCentavos: 10_080, netVatCentavos: 1_080, vatRemovedCentavos: 0 });
	});
});

/**
 * Live-DB tests for promo codes on dining: scope (Rooms / Dining / Both), paying with a promo, the
 * usage limit shared per table check, voiding giving the use back, and a promo on a room charge.
 * Own throwaway hotel; skipped without a database.
 */
const hasDb = Boolean(process.env.DATABASE_URL) || (await hasEnvFile());

async function hasEnvFile(): Promise<boolean> {
	try {
		const { env } = await import('$env/dynamic/private');
		return Boolean(env.DATABASE_URL);
	} catch {
		return false;
	}
}

describe.skipIf(!hasDb)('promo codes on dining (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const o = await import('./dining-orders');
	const c = await import('./dining-checks');
	const rc = await import('./dining-room-charge');
	const folio = await import('./folio');
	const { seedFinanceDefaults } = await import('./finance/seed-defaults');
	const { businessDateFor } = await import('./finance/shared');
	const { countPromoUses } = await import('./promo-codes');

	const tag = `promo-${Math.random().toString(36).slice(2, 10)}`;
	const today = businessDateFor('Asia/Manila');
	let hotelId = '';
	let venueId = '';
	let tableSeq = 0;
	let dishSeq = 0;

	async function mkPromo(code: string, over: Partial<typeof s.promoCodes.$inferInsert> = {}) {
		const [p] = await db
			.insert(s.promoCodes)
			.values({ hotelId, code, discountType: 'percentage', discountBps: 1000, appliesTo: 'both', ...over })
			.returning();
		return p!;
	}
	/** A dining order for exactly `price` (VAT-inclusive), optionally on a table (which opens a check). */
	async function order(price: number, tableId?: string) {
		const [dish] = await db
			.insert(s.diningMenuItems)
			.values({ hotelId, stationId: await stationIdFor(hotelId), diningItemId: venueId, name: `Dish ${++dishSeq}`, priceCentavos: price })
			.returning();
		return o.createDiningOrder({ hotelId, venueId, orderType: 'dine_in', tableId, lines: [{ menuItemId: dish!.id, quantity: 1 }] });
	}
	async function table() {
		const [t] = await db.insert(s.diningTables).values({ hotelId, diningItemId: venueId, name: `T${++tableSeq}`, seats: 4 }).returning();
		return t!.id;
	}
	const row = async (id: string) => (await db.select().from(s.diningOrders).where(eq(s.diningOrders.id, id)))[0]!;
	const liveUses = (orderId: string) =>
		db.select().from(s.promoRedemptions).where(and(eq(s.promoRedemptions.diningOrderId, orderId), isNull(s.promoRedemptions.voidedAt)));
	const payCard = (orderId: string, promoCode?: string) =>
		o.payDiningOrder({ hotelId, orderId, method: 'card', referenceNo: 'REF-1', documents: 'none', discount: promoCode ? { kind: 'promo', promoCode } : null });

	beforeAll(async () => {
		const [h] = await db.insert(s.hotels).values({ slug: tag, name: 'Promo test', orgRef: mintRef('org') }).returning();
		hotelId = h!.id;
		await seedFinanceDefaults(db, hotelId);
		const [v] = await db.insert(s.diningItems).values({ hotelId, title: 'Cafe' }).returning();
		venueId = v!.id;
	});

	afterAll(async () => {
		if (!hotelId) return;
		const stays = await db.select({ id: s.bookings.id }).from(s.bookings).where(eq(s.bookings.hotelId, hotelId));
		if (stays.length) await db.delete(s.bookingRooms).where(inArray(s.bookingRooms.bookingId, stays.map((b) => b.id)));
		await db.delete(s.promoRedemptions).where(eq(s.promoRedemptions.hotelId, hotelId));
		await db.delete(s.hotels).where(eq(s.hotels.id, hotelId));
	});

	it('pays with a promo: net total, the code on the order, one use recorded', async () => {
		await mkPromo('DINE10');
		const ord = await order(11_200);
		const r = await payCard(ord.id, 'dine10');
		expect(r.totalCentavos).toBe(10_080);
		expect(await row(ord.id)).toMatchObject({ paymentStatus: 'paid', totalCentavos: 10_080, discountKind: 'promo', discountPromoCode: 'DINE10', discountCentavos: 1_120 });
		expect(await liveUses(ord.id)).toHaveLength(1);
	});

	it('refuses a code set to Rooms only, an inactive one, and an unknown one', async () => {
		await mkPromo('ROOMSONLY', { appliesTo: 'rooms' });
		await mkPromo('OFFNOW', { isActive: false });
		const ord = await order(5_000);
		for (const code of ['ROOMSONLY', 'OFFNOW', 'NOPE']) {
			await expect(payCard(ord.id, code)).rejects.toThrow(/isn't valid for dining/);
		}
		expect((await row(ord.id)).paymentStatus).toBe('unpaid');
	});

	it('refuses a promo that would cover the whole bill', async () => {
		await mkPromo('BIGFIXED', { discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: 50_000 });
		const ord = await order(5_000);
		await expect(payCard(ord.id, 'BIGFIXED')).rejects.toThrow(/cover the whole bill/);
	});

	it('enforces the limit, and a voided payment gives the use back', async () => {
		const p = await mkPromo('ONCE', { maxRedemptions: 1 });
		const first = await order(10_000);
		const second = await order(10_000);
		await payCard(first.id, 'ONCE');
		await expect(payCard(second.id, 'ONCE')).rejects.toThrow(/reached its limit/);
		expect((await row(second.id)).paymentStatus).toBe('unpaid');

		await o.voidDiningOrderPayment({ hotelId, orderId: first.id, reason: 'wrong code', actor: null });
		expect(await row(first.id)).toMatchObject({ paymentStatus: 'unpaid', totalCentavos: 10_000, discountKind: null, discountPromoCode: null, discountCentavos: 0 });
		expect(await liveUses(first.id)).toHaveLength(0);
		expect((await countPromoUses([p.id])).get(p.id) ?? 0).toBe(0);

		await payCard(second.id, 'ONCE');
		expect((await countPromoUses([p.id])).get(p.id)).toBe(1);
	});

	it('a whole table settled with one fixed promo is one use, split across its orders', async () => {
		const p = await mkPromo('TABLE100', { discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: 10_000, maxRedemptions: 1 });
		const t = await table();
		const a = await order(20_000, t);
		const b = await order(10_000, t);
		const checkId = (await row(a.id)).checkId!;
		expect((await row(b.id)).checkId).toBe(checkId);

		const r = await c.settleCheck({ hotelId, checkId, method: 'gcash', referenceNo: 'REF-2', documents: 'none', discount: { kind: 'promo', promoCode: 'TABLE100' } });
		expect(r.totalCentavos).toBe(20_000);
		expect((await row(a.id)).discountCentavos + (await row(b.id)).discountCentavos).toBe(10_000);
		expect((await countPromoUses([p.id])).get(p.id)).toBe(1);
	});

	it('a promo on a room charge puts the discounted amount on the room bill; voiding the line restores it', async () => {
		await mkPromo('ROOM20', { discountBps: 2000 });
		const [rt] = await db.insert(s.roomTypes).values({ hotelId, name: 'Room' }).returning();
		const [rp] = await db.insert(s.ratePlans).values({ hotelId, roomTypeId: rt!.id, name: 'Plan', basePriceCentavos: 100_000 }).returning();
		const [g] = await db.insert(s.guests).values({ hotelId, fullName: 'Rhea Room', email: `${tag}@example.test` }).returning();
		const [ord0] = await db
			.insert(s.orders)
			.values({ hotelId, guestId: g!.id, status: 'confirmed', subtotalCentavos: 100_000, feesCentavos: 0, vatCentavos: 0, totalCentavos: 100_000, accessToken: randomUUID() })
			.returning();
		const [bk] = await db
			.insert(s.bookings)
			.values({ hotelId, orderId: ord0!.id, checkIn: today, checkOut: '2099-01-01', occupancy: 2, status: 'checked_in', subtotalCentavos: 100_000, feesCentavos: 0, vatCentavos: 0, totalCentavos: 100_000 })
			.returning();
		const [br] = await db.insert(s.bookingRooms).values({ bookingId: bk!.id, roomTypeId: rt!.id, ratePlanId: rp!.id, quantity: 1 } as never).returning();
		const [room] = await db.insert(s.rooms).values({ hotelId, roomTypeId: rt!.id, roomNumber: '501' }).returning();
		await db.insert(s.roomAssignments).values({ bookingRoomId: br!.id, roomId: room!.id, checkIn: today, checkOut: '2099-01-01' } as never);

		const ord = await order(11_200);
		// Senior / PWD and staff still can't go on a room charge.
		await expect(rc.chargeDiningOrderToRoom({ hotelId, orderId: ord.id, bookingId: bk!.id, discount: { kind: 'staff' }, actor: null })).rejects.toThrow(/Only a promo/);

		await rc.chargeDiningOrderToRoom({ hotelId, orderId: ord.id, bookingId: bk!.id, discount: { kind: 'promo', promoCode: 'ROOM20' }, actor: null });
		const charged = await row(ord.id);
		expect(charged).toMatchObject({ paymentStatus: 'room_charged', totalCentavos: 8_960, discountKind: 'promo', discountPromoCode: 'ROOM20' });
		const [line] = await db.select().from(s.folioCharges).where(eq(s.folioCharges.id, charged.folioChargeId!));
		expect(line).toMatchObject({ totalCentavos: 8_960, taxCentavos: 960, unitPriceCentavos: 8_000 });
		expect(line!.description).toContain('promo ROOM20');
		expect(await liveUses(ord.id)).toHaveLength(1);

		await folio.voidFolioCharge(hotelId, { kind: 'room', bookingId: bk!.id }, charged.folioChargeId!, 'wrong guest', null);
		expect(await row(ord.id)).toMatchObject({ paymentStatus: 'unpaid', totalCentavos: 11_200, vatCentavos: 1_200, discountKind: null, folioChargeId: null });
		expect(await liveUses(ord.id)).toHaveLength(0);
	});
});
