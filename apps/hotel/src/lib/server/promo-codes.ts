import { and, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db/index';
import {
	bookings,
	diningOrders,
	guests,
	orders,
	promoCodes,
	promoRedemptions,
	type PromoCode
} from '$lib/server/db/schema/index';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];


/** The discount a code gives on `eligibleCentavos` of room charges, never more than that
 *  amount. Pure — shared by checkout and the tests. */
export function computePromoDiscountCentavos(
	promo: Pick<PromoCode, 'discountType' | 'discountBps' | 'discountAmountCentavos'>,
	eligibleCentavos: number
): number {
	const raw =
		promo.discountType === 'percentage'
			? Math.round((eligibleCentavos * (promo.discountBps ?? 0)) / 10000)
			: (promo.discountAmountCentavos ?? 0);
	return Math.max(0, Math.min(eligibleCentavos, raw));
}

/** A code has hit its total or per-email limit. Checkout treats it like any other invalid
 *  code, so it never confirms that the code exists. */
export class PromoLimitError extends Error {}

/**
 * Enforces a code's `maxRedemptions` / `maxPerEmail` — call it inside the checkout
 * transaction, before inserting the redemption (RATES-002).
 *
 * It first locks the code's row (`FOR UPDATE`), so two checkouts racing for the last use
 * queue up: the second one waits for the first to commit, then counts it. A "use" is one
 * order, however many rooms it covers; voided redemptions and cancelled/expired orders
 * don't count, so an abandoned unpaid booking gives the use back.
 */
export async function assertPromoWithinLimits(
	tx: Tx,
	promoCodeId: string,
	guestEmail: string
): Promise<void> {
	await assertLimits(tx, promoCodeId, { email: guestEmail });
}

/**
 * A code's uses so far, rooms and dining together: one per online room order, one per dining table
 * check (an order without a check counts on its own). With `email`, only that guest's uses (the
 * room order's guest email, or the online dining order's). `exceptUseKey` leaves one dining check out,
 * so the other rounds of a table already redeeming the code aren't a second use.
 * Voided redemptions and cancelled orders don't count, so an abandoned unpaid order gives the use back.
 */
async function usesSoFar(tx: Tx, promoCodeId: string, opts: { email?: string; exceptUseKey?: string } = {}): Promise<number> {
	const email = opts.email?.trim().toLowerCase();
	const [rooms] = await tx
		.select({ n: sql<number>`count(distinct ${bookings.orderId})` })
		.from(promoRedemptions)
		.innerJoin(bookings, eq(bookings.id, promoRedemptions.bookingId))
		.innerJoin(orders, eq(orders.id, bookings.orderId))
		.innerJoin(guests, eq(guests.id, orders.guestId))
		.where(
			and(
				eq(promoRedemptions.promoCodeId, promoCodeId),
				isNull(promoRedemptions.voidedAt),
				ne(orders.status, 'cancelled'),
				email ? sql`lower(${guests.email}) = ${email}` : undefined
			)
		);
	const key = sql`coalesce(${diningOrders.checkId}, ${diningOrders.id})`;
	const [dining] = await tx
		.select({ n: sql<number>`count(distinct ${key})` })
		.from(promoRedemptions)
		.innerJoin(diningOrders, eq(diningOrders.id, promoRedemptions.diningOrderId))
		.where(
			and(
				eq(promoRedemptions.promoCodeId, promoCodeId),
				isNull(promoRedemptions.voidedAt),
				ne(diningOrders.status, 'cancelled'),
				email ? sql`lower(${diningOrders.guestEmail}) = ${email}` : undefined,
				opts.exceptUseKey ? sql`${key} <> ${opts.exceptUseKey}` : undefined
			)
		);
	return Number(rooms?.n ?? 0) + Number(dining?.n ?? 0);
}

/** Locks the code's row (`FOR UPDATE`) so two redemptions racing for the last use queue up, then
 *  checks `maxRedemptions` and, when an email is given, `maxPerEmail`. */
async function assertLimits(tx: Tx, promoCodeId: string, opts: { email?: string | null; exceptUseKey?: string }): Promise<void> {
	const [locked] = await tx
		.select({ maxRedemptions: promoCodes.maxRedemptions, maxPerEmail: promoCodes.maxPerEmail })
		.from(promoCodes)
		.where(eq(promoCodes.id, promoCodeId))
		.for('update');
	if (!locked) throw new PromoLimitError('Promo code not found.');
	if (locked.maxRedemptions != null && (await usesSoFar(tx, promoCodeId, { exceptUseKey: opts.exceptUseKey })) >= locked.maxRedemptions)
		throw new PromoLimitError('This promo code has reached its limit.');
	const email = opts.email?.trim();
	if (locked.maxPerEmail != null && email && (await usesSoFar(tx, promoCodeId, { email, exceptUseKey: opts.exceptUseKey })) >= locked.maxPerEmail)
		throw new PromoLimitError('This promo code has reached its per-guest limit.');
}

/**
 * The dining twin of `assertPromoWithinLimits`: call it inside the payment / room-charge / online
 * order transaction, before inserting the redemption. `useKey` is the order's table check (or the
 * order itself): another round of the same table is the same use. The per-email limit applies when
 * the order carries the guest's email (online orders); a table has none.
 */
export async function assertDiningPromoWithinLimits(
	tx: Tx,
	promoCodeId: string,
	useKey: string,
	guestEmail?: string | null
): Promise<void> {
	await assertLimits(tx, promoCodeId, { email: guestEmail, exceptUseKey: useKey });
}

/** Uses so far per code (rooms orders + dining checks), for the Promos list. */
export async function countPromoUses(promoCodeIds: string[]): Promise<Map<string, number>> {
	const out = new Map<string, number>();
	if (promoCodeIds.length === 0) return out;
	const rooms = await db
		.select({ id: promoRedemptions.promoCodeId, n: sql<number>`count(distinct ${bookings.orderId})` })
		.from(promoRedemptions)
		.innerJoin(bookings, eq(bookings.id, promoRedemptions.bookingId))
		.innerJoin(orders, eq(orders.id, bookings.orderId))
		.where(and(inArray(promoRedemptions.promoCodeId, promoCodeIds), isNull(promoRedemptions.voidedAt), ne(orders.status, 'cancelled')))
		.groupBy(promoRedemptions.promoCodeId);
	const dining = await db
		.select({
			id: promoRedemptions.promoCodeId,
			n: sql<number>`count(distinct coalesce(${diningOrders.checkId}, ${diningOrders.id}))`
		})
		.from(promoRedemptions)
		.innerJoin(diningOrders, eq(diningOrders.id, promoRedemptions.diningOrderId))
		.where(and(inArray(promoRedemptions.promoCodeId, promoCodeIds), isNull(promoRedemptions.voidedAt), ne(diningOrders.status, 'cancelled')))
		.groupBy(promoRedemptions.promoCodeId);
	for (const r of [...rooms, ...dining]) out.set(r.id, (out.get(r.id) ?? 0) + Number(r.n));
	return out;
}

/** Active, in-window codes a cashier may apply on a dining check, for the Settle / Pay picker. */
export async function listDiningPromos(hotelId: string, now: Date = new Date()) {
	return db
		.select({
			code: promoCodes.code,
			description: promoCodes.description,
			discountType: promoCodes.discountType,
			discountBps: promoCodes.discountBps,
			discountAmountCentavos: promoCodes.discountAmountCentavos
		})
		.from(promoCodes)
		.where(
			and(
				eq(promoCodes.hotelId, hotelId),
				inArray(promoCodes.appliesTo, ['dining', 'both']),
				eq(promoCodes.isActive, true),
				isNull(promoCodes.deletedAt),
				or(isNull(promoCodes.validFrom), lte(promoCodes.validFrom, now)),
				or(isNull(promoCodes.validUntil), gte(promoCodes.validUntil, now))
			)
		)
		.orderBy(promoCodes.code);
}

/** A real code is at most this long — capped before it touches anything else (query params,
 *  form fields, DB lookups) so a much longer guess is never worth carrying around uncapped. */
export const MAX_PROMO_CODE_LENGTH = 40;

/** Codes are stored upper-trimmed so uniqueness and matching are a plain equality check, no
 *  functional index or case-insensitive collation needed. */
export function normalizePromoCode(code: string): string {
	return code.trim().toUpperCase().slice(0, MAX_PROMO_CODE_LENGTH);
}

/** The active, in-window promo code matching `rawCode` for this hotel, or null if the code
 *  doesn't exist, belongs to another hotel, is inactive/deleted, or is outside its redemption
 *  window. Never distinguishes *why* a code failed to the caller — same posture as the old
 *  gate model's guessing defense, just without the guess-throttling (a wrong guess here only
 *  ever fails to discount, it can never reveal hidden inventory). */
export async function findRedeemablePromoCode(
	hotelId: string,
	rawCode: string,
	now: Date = new Date(),
	/** Where it's being redeemed; a code set to the other area (not 'both') doesn't match. */
	scope: 'rooms' | 'dining' = 'rooms'
): Promise<PromoCode | null> {
	const code = normalizePromoCode(rawCode);
	if (!code) return null;

	const [row] = await db
		.select()
		.from(promoCodes)
		.where(
			and(
				eq(promoCodes.hotelId, hotelId),
				eq(promoCodes.code, code),
				inArray(promoCodes.appliesTo, [scope, 'both']),
				eq(promoCodes.isActive, true),
				isNull(promoCodes.deletedAt),
				or(isNull(promoCodes.validFrom), lte(promoCodes.validFrom, now)),
				or(isNull(promoCodes.validUntil), gte(promoCodes.validUntil, now))
			)
		)
		.limit(1);
	return row ?? null;
}

/** A code's terms in words — "10% off" or "₱200.00 off" — or null when the code row is gone
 *  or has no usable terms. Shared by the staff folio and the guest-facing pages. */
export function describePromoTerms(
	code: {
		discountType: 'percentage' | 'fixed_amount' | null;
		discountBps: number | null;
		discountAmountCentavos: number | null;
	} | null
): string | null {
	if (!code) return null;
	if (code.discountType === 'percentage' && code.discountBps != null)
		return `${code.discountBps / 100}% off`;
	if (code.discountType === 'fixed_amount' && code.discountAmountCentavos != null)
		return `₱${(code.discountAmountCentavos / 100).toFixed(2)} off`;
	return null;
}

/** What the guest was told about a promo on their order. */
export interface OrderPromo {
	code: string;
	/** "10% off" / "₱200.00 off"; null if the code has since been deleted. */
	terms: string | null;
	/** Total taken off the whole order (sum of every room's share). */
	discountCentavos: number;
}

/** The promo code redeemed on an order, or null. One code per order (see checkout), so the
 *  code + terms come from any one redemption while the amount is the sum across its rooms. */
export async function getOrderPromo(orderId: string): Promise<OrderPromo | null> {
	const rows = await db
		.select({
			code: promoRedemptions.code,
			discountCentavos: promoRedemptions.discountCentavos,
			discountType: promoCodes.discountType,
			discountBps: promoCodes.discountBps,
			discountAmountCentavos: promoCodes.discountAmountCentavos
		})
		.from(promoRedemptions)
		.innerJoin(bookings, eq(bookings.id, promoRedemptions.bookingId))
		.leftJoin(promoCodes, eq(promoCodes.id, promoRedemptions.promoCodeId))
		.where(and(eq(bookings.orderId, orderId), isNull(promoRedemptions.voidedAt)));
	const total = rows.reduce((sum, r) => sum + r.discountCentavos, 0);
	if (rows.length === 0 || total <= 0) return null;
	return { code: rows[0]!.code, terms: describePromoTerms(rows[0]!), discountCentavos: total };
}
