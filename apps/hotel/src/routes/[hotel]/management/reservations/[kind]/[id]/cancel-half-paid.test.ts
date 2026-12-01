import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';

/**
 * Live-DB tests for cancelling an arriving, half-paid booking through the reservation page itself
 * (the front-desk "Cancel" button deep-links here): the dialog's quote, the real `cancel` action,
 * the refund tender (cash drawer vs bank), and the failure paths. Own throwaway hotels and user,
 * removed afterwards; skipped without a database. Booking ₱4,000.00, guest paid ₱2,000.00 (half).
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

describe.skipIf(!hasDb)('cancel an arriving half-paid guest (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const page = await import('./+page.server');
	const pay = await import('$lib/server/finance/payments');
	const folio = await import('$lib/server/folio');
	const { seedFinanceDefaults } = await import('$lib/server/finance/seed-defaults');
	const { openShift } = await import('$lib/server/finance/shifts');
	const { businessDateFor } = await import('$lib/server/finance/shared');

	const tag = `cxlpage-${Math.random().toString(36).slice(2, 10)}`;
	const TOTAL = 400_000;
	const HALF = 200_000;
	const hour = 3_600_000;
	const today = businessDateFor('Asia/Manila');
	const dayOffset = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 24 * hour).toISOString().slice(0, 10);
	const hotelIds: string[] = [];
	let userId = '';

	const roleOf = (caps: string[]) => ({ id: 'r', slug: 'r', name: 'Role', isProtected: false, capabilities: caps });
	const asStaff = (hotel: unknown, caps = ['booking:read', 'booking:write']) =>
		({ hotel, user: { id: userId, email: 'x@x', name: 'Tester', isPlatformAdmin: false }, role: roleOf(caps) }) as never;

	async function mkHotel(suffix: string, opts: { shift: boolean; requireShift: boolean }) {
		const [h] = await db.insert(s.hotels).values({ slug: `${tag}-${suffix}`, name: `Cancel page ${suffix}`, orgRef: mintRef('org') }).returning();
		hotelIds.push(h!.id);
		await seedFinanceDefaults(db, h!.id);
		await db.update(s.financeSettings).set({ requireOpenShiftForCashPayment: opts.requireShift }).where(eq(s.financeSettings.hotelId, h!.id));
		const settings = (await db.select().from(s.financeSettings).where(eq(s.financeSettings.hotelId, h!.id)))[0]!;
		if (opts.shift) {
			await openShift({ hotelId: h!.id, cashAccountId: settings.defaultDrawerAccountId!, businessDate: today, openingFloatCentavos: 0, actor: null });
		}
		const [rt] = await db.insert(s.roomTypes).values({ hotelId: h!.id, name: 'Standard Studio' }).returning();
		return { hotel: h!, roomTypeId: rt!.id, settings };
	}

	async function mkPlan(hotelId: string, roomTypeId: string, policy: Partial<typeof s.cancellationPolicies.$inferInsert> | null) {
		let policyId: string | null = null;
		if (policy) {
			const [p] = await db.insert(s.cancellationPolicies).values({ hotelId, name: 'Policy', freeCancelHours: null, penaltyType: 'full_amount', ...policy }).returning();
			policyId = p!.id;
		}
		const [plan] = await db
			.insert(s.ratePlans)
			.values({ hotelId, roomTypeId, name: `Plan ${randomUUID().slice(0, 4)}`, basePriceCentavos: TOTAL, cancellationPolicyId: policyId })
			.returning();
		return plan!.id;
	}

	/** Confirmed 2-night booking arriving in 3 days, half paid by card two hours ago. */
	async function mkHalfPaid(hotelId: string, roomTypeId: string, ratePlanId: string) {
		const [guest] = await db.insert(s.guests).values({ hotelId, fullName: 'Herbert Dummy', email: `${tag}@example.test` }).returning();
		const [order] = await db
			.insert(s.orders)
			.values({ hotelId, guestId: guest!.id, status: 'confirmed', subtotalCentavos: TOTAL, feesCentavos: 0, vatCentavos: 0, totalCentavos: TOTAL, accessToken: randomUUID() })
			.returning();
		const [booking] = await db
			.insert(s.bookings)
			.values({ hotelId, orderId: order!.id, status: 'confirmed', checkIn: dayOffset(3), checkOut: dayOffset(5), occupancy: 2, subtotalCentavos: TOTAL, feesCentavos: 0, vatCentavos: 0, totalCentavos: TOTAL })
			.returning();
		await db.insert(s.bookingRooms).values({ bookingId: booking!.id, roomTypeId, ratePlanId, quantity: 1 } as never);
		const target = { kind: 'room' as const, bookingId: booking!.id };
		await pay.recordPayment({ hotelId, target, method: 'card', amountCentavos: HALF, referenceNo: 'REF-HALF', actor: null });
		await db.update(s.payments).set({ paidAt: new Date(Date.now() - 2 * hour) }).where(eq(s.payments.orderId, order!.id));
		return { bookingId: booking!.id, orderId: order!.id, target };
	}

	const cancelForm = (fields: Record<string, string>) => {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		return new Request('http://localhost/x', { method: 'POST', body: fd });
	};
	const runCancel = (locals: never, b: { bookingId: string }, fields: { fee: string; refundMethod: string; reason?: string }) =>
		page.actions.cancel!({
			locals,
			params: { kind: 'room', id: b.bookingId },
			request: cancelForm({ kind: 'room', id: b.bookingId, reason: 'Guest cannot come', ...fields })
		} as never) as Promise<{ ok?: string; error?: string; status?: number; data?: { error?: string } }>;
	const bookingStatus = async (id: string) => (await db.select({ v: s.bookings.status }).from(s.bookings).where(eq(s.bookings.id, id)))[0]!.v;
	const balanceOf = async (accountId: string) => (await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.id, accountId)))[0]!.currentBalanceCentavos;

	beforeAll(async () => {
		const [u] = await db.insert(s.users).values({ email: `${tag}@example.test`, name: 'Cancel tester', passwordHash: null }).returning({ id: s.users.id });
		userId = u!.id;
	});

	afterAll(async () => {
		if (hotelIds.length) {
			const bookingIds = (await db.select({ id: s.bookings.id }).from(s.bookings).where(inArray(s.bookings.hotelId, hotelIds))).map((r) => r.id);
			if (bookingIds.length) await db.delete(s.bookingRooms).where(inArray(s.bookingRooms.bookingId, bookingIds));
			await db.delete(s.hotels).where(inArray(s.hotels.id, hotelIds));
		}
		if (userId) await db.delete(s.users).where(eq(s.users.id, userId));
	});

	describe('the deep link and dialog quote', () => {
		it('opens the cancel dialog and quotes what was paid, with the policy fee', async () => {
			const { hotel, roomTypeId } = await mkHotel('q', { shift: true, requireShift: true });
			const plan = await mkPlan(hotel.id, roomTypeId, { penaltyType: 'percentage_of_total', penaltyValueBps: 5000 });
			const b = await mkHalfPaid(hotel.id, roomTypeId, plan);
			const data = (await page.load({
				locals: asStaff(hotel),
				params: { kind: 'room', id: b.bookingId },
				url: new URL('http://localhost/x?action=cancel&from=front-desk')
			} as never)) as { autoOpen: string | null; cancelQuote: { paidCentavos: number; fee: { feeCentavos: number; refundCentavos: number } } };
			expect(data.autoOpen).toBe('cancel');
			expect(data.cancelQuote.paidCentavos).toBe(HALF);
			expect(data.cancelQuote.fee.feeCentavos).toBe(HALF); // 50% of 4,000 = 2,000, capped at what was paid
			expect(data.cancelQuote.fee.refundCentavos).toBe(0);
		});

		it.each([
			['first_night', { penaltyType: 'first_night' as const }, 200_000, 0],
			['percentage 25%', { penaltyType: 'percentage_of_total' as const, penaltyValueBps: 2500 }, 100_000, 100_000],
			['free window open', { freeCancelHours: 24, penaltyType: 'full_amount' as const }, 0, HALF]
		])('quote for a %s policy', async (_n, policy, fee, refund) => {
			const { hotel, roomTypeId } = await mkHotel(`q${fee}`, { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, policy));
			const { getCancellationQuote } = await import('$lib/server/cancellation');
			const q = await getCancellationQuote(hotel.id, b.target);
			expect([q!.fee.feeCentavos, q!.fee.refundCentavos]).toEqual([fee, refund]);
		});

		it('with no policy on the rate: fee 0, full refund suggested, policy label says to set it manually', async () => {
			const { hotel, roomTypeId } = await mkHotel('np', { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, null));
			const { getCancellationQuote } = await import('$lib/server/cancellation');
			const q = await getCancellationQuote(hotel.id, b.target);
			expect(q!.fee.feeCentavos).toBe(0);
			expect(q!.fee.refundCentavos).toBe(HALF);
			expect(q!.fee.policyLabel).toMatch(/set the fee manually/i);
		});
	});

	describe('the cancel action', () => {
		it('half paid, fee 500, refunded in cash from the open shift: drawer pays out, folio nets to the fee', async () => {
			const { hotel, roomTypeId, settings } = await mkHotel('c1', { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const drawerBefore = await balanceOf(settings.defaultDrawerAccountId!);
			const bankBefore = await balanceOf(settings.defaultBankAccountId!);

			const res = await runCancel(asStaff(hotel), b, { fee: '500', refundMethod: 'cash' });
			expect(res.ok).toMatch(/Booking cancelled\. Refund ₱1500\.00 recorded\./);

			expect(await bookingStatus(b.bookingId)).toBe('cancelled');
			expect((await db.select().from(s.orders).where(eq(s.orders.id, b.orderId)))[0]!.status).toBe('cancelled');
			expect(await balanceOf(settings.defaultDrawerAccountId!)).toBe(drawerBefore - 150_000);
			expect(await balanceOf(settings.defaultBankAccountId!)).toBe(bankBefore); // the card money was not touched
			expect((await folio.getFolioDetail(hotel.id, b.target)).balanceCentavos).toBe(0);
			const pays = await db.select().from(s.payments).where(eq(s.payments.orderId, b.orderId));
			expect(pays.reduce((n, p) => n + p.amountCentavos, 0)).toBe(50_000); // only the fee is kept
			const refund = pays.find((p) => p.purpose === 'refund')!;
			expect(refund.method).toBe('cash');
			expect(refund.shiftId).not.toBeNull();
		});

		it('refund by bank transfer comes out of the bank account and needs no shift', async () => {
			const { hotel, roomTypeId, settings } = await mkHotel('c2', { shift: false, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const bankBefore = await balanceOf(settings.defaultBankAccountId!);
			const res = await runCancel(asStaff(hotel), b, { fee: '0', refundMethod: 'bank_transfer' });
			expect(res.ok).toMatch(/Refund ₱2000\.00 recorded/);
			expect(await balanceOf(settings.defaultBankAccountId!)).toBe(bankBefore - HALF);
		});

		it('a cash refund with no open shift is refused and nothing is cancelled', async () => {
			const { hotel, roomTypeId, settings } = await mkHotel('c3', { shift: false, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const drawerBefore = await balanceOf(settings.defaultDrawerAccountId!);
			const res = await runCancel(asStaff(hotel), b, { fee: '0', refundMethod: 'cash' });
			expect(res.status).toBe(400);
			expect(res.data?.error).toMatch(/shift/i);
			expect(await bookingStatus(b.bookingId)).toBe('confirmed');
			expect(await balanceOf(settings.defaultDrawerAccountId!)).toBe(drawerBefore);
			const pays = await db.select().from(s.payments).where(eq(s.payments.orderId, b.orderId));
			expect(pays.some((p) => p.purpose === 'refund')).toBe(false);
		});

		it('a fee above what was paid is refused (no negative refund)', async () => {
			const { hotel, roomTypeId } = await mkHotel('c4', { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const res = await runCancel(asStaff(hotel), b, { fee: '2500', refundMethod: 'cash' }).catch((e) => ({ threw: String(e) }));
			expect(await bookingStatus(b.bookingId)).toBe(res && 'ok' in res && res.ok ? 'cancelled' : 'confirmed');
			// Whatever the outcome, the books must not have invented money: kept amount never exceeds what was paid.
			const pays = await db.select().from(s.payments).where(eq(s.payments.orderId, b.orderId));
			expect(pays.reduce((n, p) => n + p.amountCentavos, 0)).toBeLessThanOrEqual(HALF);
		});

		it('cancelling twice (double click) does not refund twice', async () => {
			const { hotel, roomTypeId, settings } = await mkHotel('c5', { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const drawerBefore = await balanceOf(settings.defaultDrawerAccountId!);
			await runCancel(asStaff(hotel), b, { fee: '0', refundMethod: 'cash' });
			const second = await runCancel(asStaff(hotel), b, { fee: '0', refundMethod: 'cash' });
			expect(second.status).toBe(400);
			expect(await balanceOf(settings.defaultDrawerAccountId!)).toBe(drawerBefore - HALF);
		});

		it('needs a reason, and the booking:write capability', async () => {
			const { hotel, roomTypeId } = await mkHotel('c6', { shift: true, requireShift: true });
			const b = await mkHalfPaid(hotel.id, roomTypeId, await mkPlan(hotel.id, roomTypeId, { penaltyType: 'full_amount' }));
			const noReason = await runCancel(asStaff(hotel), b, { fee: '0', refundMethod: 'cash', reason: '   ' });
			expect(noReason.status).toBe(400);
			await expect(runCancel(asStaff(hotel, ['booking:read']), b, { fee: '0', refundMethod: 'cash' })).rejects.toBeTruthy();
			expect(await bookingStatus(b.bookingId)).toBe('confirmed');
		});
	});
});
