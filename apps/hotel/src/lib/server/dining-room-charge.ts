import { and, asc, eq, sql } from 'drizzle-orm';
import { db } from './db/index';
import {
	bookingRooms,
	bookings,
	diningItems,
	diningOrders,
	folioCharges,
	folios,
	guests,
	orders,
	roomAssignments,
	rooms
} from './db/schema/index';
import { writeAudit } from './audit';
import type { SessionUser } from './auth/session';
import { businessDateFor } from './finance/shared';
import { ensureFolio, voidFolioCharge, FolioError } from './folio';
import { hotels } from './db/schema/index';
import { OrderError, promoCodeOf, type DiningDiscountChoice } from './dining-orders';
import { priceDiningOrders, type DiningPromoTerms } from '$lib/dining-discount';
import { fullPrice, pricedFields, redeemDiningPromo, resolveDiningPromo } from './dining-promo';
import { vatPortion } from '$lib/dining-orders';
import { parseModules } from '$lib/modules';

type Actor = SessionUser | null;

/** A restaurant (rooms module off) has no room bills: refuse here so every charge path is covered. */
async function assertRoomsOn(hotelId: string) {
	const [h] = await db.select({ config: hotels.config }).from(hotels).where(eq(hotels.id, hotelId)).limit(1);
	if (!parseModules(h?.config).rooms) throw new OrderError('This property has no rooms, so nothing can be charged to a room.');
}

export interface InHouseGuest {
	bookingId: string;
	roomNumber: string;
	guestName: string;
	/** Same short code the front desk shows for the booking. */
	bookingCode: string;
	checkOut: string;
}

/** Guests staying right now (checked in), with their room, for the "charge to room" picker.
 *  Only this hotel's checked-in room stays; a checked-out or merely confirmed booking never appears. */
export async function listInHouseGuests(hotelId: string): Promise<InHouseGuest[]> {
	const rows = await db
		.select({
			bookingId: bookings.id,
			orderId: bookings.orderId,
			checkOut: bookings.checkOut,
			guestName: guests.fullName,
			roomNumber: rooms.roomNumber
		})
		.from(bookings)
		.innerJoin(orders, eq(orders.id, bookings.orderId))
		.innerJoin(guests, eq(guests.id, orders.guestId))
		.innerJoin(bookingRooms, eq(bookingRooms.bookingId, bookings.id))
		.innerJoin(roomAssignments, eq(roomAssignments.bookingRoomId, bookingRooms.id))
		.innerJoin(rooms, eq(rooms.id, roomAssignments.roomId))
		.where(and(eq(bookings.hotelId, hotelId), eq(bookings.status, 'checked_in')))
		.orderBy(asc(rooms.roomNumber));

	const byBooking = new Map<string, InHouseGuest>();
	for (const r of rows) {
		const existing = byBooking.get(r.bookingId);
		if (existing) {
			if (!existing.roomNumber.split(', ').includes(r.roomNumber)) existing.roomNumber += `, ${r.roomNumber}`;
		} else {
			byBooking.set(r.bookingId, {
				bookingId: r.bookingId,
				roomNumber: r.roomNumber,
				guestName: r.guestName,
				bookingCode: r.orderId.slice(0, 8).toUpperCase(),
				checkOut: r.checkOut
			});
		}
	}
	return [...byBooking.values()];
}

const isDuplicate = (e: unknown) =>
	(e as { code?: string })?.code === '23505' || (e as { cause?: { code?: string } })?.cause?.code === '23505';

/**
 * Charges a dining order to an in-house guest's room: ONE line on their room folio, for the order's
 * VAT-inclusive total (the VAT is split out of it so the invoice shows the right tax). The order is
 * marked `room_charged` and carries the room, booking and guest so staff can trace it. Nothing is
 * paid now: the guest settles it with the rest of the bill, and Finance books the dining income at
 * that point. Only a checked-in guest with an open folio can be charged; an order that is waiting
 * for online payment, already paid, cancelled or already on a bill cannot.
 */
export interface RoomChargeLine {
	description: string;
	quantity: number;
	/** VAT-**inclusive**, the price the cashier quoted — menu and till prices both include it. */
	unitPriceCentavos: number;
	amenityItemId?: string | null;
}

/**
 * Puts loose lines — a Quick sale cart, not a dining order — on a staying guest's room bill.
 *
 * No money moves here and no shift is involved: the till takes nothing, it posts a claim the
 * front desk collects at checkout. Recording it as a sale *and* letting the guest pay it later
 * would count the same money twice. When the folio is settled, `recordFolioMovements` splits the
 * `source: 'dining'` share back out to `dining_revenue`, so dining still gets its revenue even
 * though the cash landed at the counter.
 */
export async function chargeDiningLinesToRoom(args: {
	hotelId: string;
	bookingId: string;
	lines: RoomChargeLine[];
	/** Shown on the folio line after the item name, e.g. the venue or "Quick sale". */
	memo?: string | null;
	actor: Actor;
}): Promise<{ chargeIds: string[]; totalCentavos: number; roomLabel: string; guestName: string; bookingCode: string }> {
	if (args.lines.length === 0) throw new OrderError('Add at least one item to charge.');
	for (const l of args.lines) {
		if (!Number.isInteger(l.quantity) || l.quantity <= 0) throw new OrderError('Quantity must be a positive whole number.');
		if (!Number.isInteger(l.unitPriceCentavos) || l.unitPriceCentavos <= 0) throw new OrderError('Every line needs a positive price.');
	}

	await assertRoomsOn(args.hotelId);
	const inHouse = (await listInHouseGuests(args.hotelId)).find((g) => g.bookingId === args.bookingId);
	if (!inHouse) throw new OrderError('That guest is not checked in, so their room cannot be charged.');

	const [hotel] = await db
		.select({ timezone: hotels.timezone, vatRateBps: hotels.vatRateBps })
		.from(hotels)
		.where(eq(hotels.id, args.hotelId))
		.limit(1);
	const vatRateBps = hotel?.vatRateBps ?? 0;

	try {
		return await db.transaction(async (tx) => {
			const folioId = await ensureFolio(tx, args.hotelId, { kind: 'room', bookingId: args.bookingId });
			const [folio] = await tx.select({ status: folios.status }).from(folios).where(eq(folios.id, folioId)).limit(1);
			if (folio?.status !== 'open') throw new OrderError("This guest's bill is closed. Charge it another way.");

			// Split per unit, not per line: the VAT-exclusive base and the VAT then multiply back to
			// exactly what the cashier quoted, with no rounding drift on a quantity.
			const rows = args.lines.map((l) => {
				const unitVat = vatPortion(l.unitPriceCentavos, vatRateBps);
				return {
					folioId,
					amenityItemId: l.amenityItemId ?? null,
					description: args.memo ? `${l.description} (${args.memo})` : l.description,
					quantity: l.quantity,
					unitPriceCentavos: l.unitPriceCentavos - unitVat,
					taxCentavos: unitVat * l.quantity,
					totalCentavos: l.unitPriceCentavos * l.quantity,
					source: 'dining' as const,
					addedByUserId: args.actor?.id ?? null
				};
			});
			const charges = await tx.insert(folioCharges).values(rows).returning({ id: folioCharges.id });
			const totalCentavos = rows.reduce((s, r) => s + r.totalCentavos, 0);

			await writeAudit({
				tx,
				hotelId: args.hotelId,
				actor: args.actor,
				action: 'dining_quick_sale.room_charge',
				entityType: 'folio',
				entityId: folioId,
				refCode: inHouse.bookingCode,
				after: {
					bookingId: args.bookingId,
					room: inHouse.roomNumber,
					folioId,
					chargeIds: charges.map((c) => c.id),
					totalCentavos
				}
			});

			return {
				chargeIds: charges.map((c) => c.id),
				totalCentavos,
				roomLabel: inHouse.roomNumber,
				guestName: inHouse.guestName,
				bookingCode: inHouse.bookingCode
			};
		});
	} catch (e) {
		if (e instanceof FolioError) throw new OrderError(e.message);
		throw e;
	}
}

export async function chargeDiningOrderToRoom(args: {
	hotelId: string;
	orderId: string;
	bookingId: string;
	/** Only a promo can go on a room charge (Senior / PWD and staff are given on the room bill). */
	discount?: DiningDiscountChoice | null;
	actor: Actor;
}): Promise<{ chargeId: string; roomLabel: string; guestName: string; bookingCode: string }> {
	await assertRoomsOn(args.hotelId);
	const inHouse = (await listInHouseGuests(args.hotelId)).find((g) => g.bookingId === args.bookingId);
	if (!inHouse) throw new OrderError('That guest is not checked in, so their room cannot be charged.');
	if (args.discount && args.discount.kind !== 'promo') {
		throw new OrderError("Only a promo can go on a room charge. Take payment here for a Senior / PWD or staff discount.");
	}
	const promo = args.discount ? await resolveDiningPromo(args.hotelId, promoCodeOf(args.discount), (m) => new OrderError(m)) : null;

	const [hotel] = await db.select({ timezone: hotels.timezone }).from(hotels).where(eq(hotels.id, args.hotelId)).limit(1);
	const businessDate = businessDateFor(hotel?.timezone ?? 'Asia/Manila');

	let chargeId: string;
	try {
		chargeId = await db.transaction(async (tx) => {
			const [order] = await tx
				.select()
				.from(diningOrders)
				.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
				.for('update');
			if (!order) throw new OrderError('That order could not be found.');
			if (order.status === 'cancelled') throw new OrderError('A cancelled order cannot be charged to a room.');
			if (order.status === 'pending_payment') throw new OrderError('This order is waiting for the guest to pay online.');
			if (order.paymentStatus === 'room_charged') throw new OrderError('This order is already charged to a room.');
			if (order.paymentStatus !== 'unpaid') throw new OrderError('This order has already been paid.');
			if (order.totalCentavos <= 0) throw new OrderError('This order has nothing to charge.');
			if (promo && order.discountPromoCode) throw new OrderError(`This order already has promo ${order.discountPromoCode}. One promo per order.`);
			// A promo is taken off the order here, and the room bill gets the rest. Settled with the rest of a
			// table, a fixed promo's share for this order comes worked out.
			const terms: DiningPromoTerms | null = promo
				? args.discount?.promoCentavos != null
					? { discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: args.discount.promoCentavos }
					: promo
				: null;
			const d = terms ? priceDiningOrders([fullPrice(order)], null, terms)[0]! : null;
			if (d && d.netCentavos <= 0) throw new OrderError('That promo would cover the whole bill. Use a smaller promo, or none.');
			const net = d?.netCentavos ?? order.totalCentavos;
			const netVat = d?.netVatCentavos ?? order.vatCentavos;
			if (promo && d) await redeemDiningPromo(tx, args.hotelId, promo, order, d.promoCentavos, (m) => new OrderError(m));

			const folioId = await ensureFolio(tx, args.hotelId, { kind: 'room', bookingId: args.bookingId });
			const [folio] = await tx.select({ status: folios.status }).from(folios).where(eq(folios.id, folioId)).limit(1);
			if (folio?.status !== 'open') throw new OrderError("This guest's bill is closed. Charge it another way.");

			const [venue] = await tx.select({ title: diningItems.title }).from(diningItems).where(eq(diningItems.id, order.diningItemId)).limit(1);
			const [charge] = await tx
				.insert(folioCharges)
				.values({
					folioId,
					description: `Dining ${order.code}${venue ? `, ${venue.title}` : ''}${promo ? ` (promo ${promo.code})` : ''}`,
					quantity: 1,
					// Menu prices include VAT: show the VAT-exclusive base plus the VAT, so the line still totals the order.
					unitPriceCentavos: net - netVat,
					taxCentavos: netVat,
					totalCentavos: net,
					source: 'dining',
					diningOrderId: order.id,
					addedByUserId: args.actor?.id ?? null
				})
				.returning({ id: folioCharges.id });

			await tx
				.update(diningOrders)
				.set({
					paymentStatus: 'room_charged',
					bookingId: args.bookingId,
					roomLabel: inHouse.roomNumber,
					folioChargeId: charge!.id,
					businessDate,
					guestName: order.guestName ?? inHouse.guestName,
					...(d && promo ? pricedFields(order, d, null, promo) : {}),
					updatedAt: new Date()
				})
				.where(eq(diningOrders.id, order.id));
			await writeAudit({
				tx,
				hotelId: args.hotelId,
				actor: args.actor,
				action: 'dining_order.room_charge',
				entityType: 'dining_order',
				entityId: order.id,
				refCode: order.code,
				after: {
					orderId: order.id,
					bookingId: args.bookingId,
					bookingCode: inHouse.bookingCode,
					room: inHouse.roomNumber,
					folioId,
					chargeId: charge!.id,
					totalCentavos: net,
					...(d && promo ? { grossCentavos: order.totalCentavos, promoCode: promo.code, discountCentavos: d.promoCentavos } : {})
				}
			});
			return charge!.id;
		});
	} catch (e) {
		if (isDuplicate(e)) throw new OrderError('This order is already charged to a room.');
		if (e instanceof FolioError) throw new OrderError(e.message);
		throw e;
	}

	return { chargeId, roomLabel: inHouse.roomNumber, guestName: inHouse.guestName, bookingCode: inHouse.bookingCode };
}

/**
 * Takes a dining order off a guest's room bill (a mistake, or the guest would rather pay now). The
 * folio line is voided and the order goes back to unpaid. Refused once any part of the guest's dining
 * charges has been paid, or after check-out: those are corrected from the folio by a manager.
 */
export async function undoDiningRoomCharge(args: { hotelId: string; orderId: string; reason: string; actor: Actor }): Promise<void> {
	const reason = args.reason.trim();
	if (!reason) throw new OrderError('Give a reason for taking this off the room bill.');
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
		.limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (order.paymentStatus !== 'room_charged' || !order.folioChargeId || !order.bookingId) {
		throw new OrderError('This order is not charged to a room.');
	}

	const [folio] = await db
		.select({ id: folios.id, status: folios.status })
		.from(folios)
		.where(and(eq(folios.bookingId, order.bookingId), eq(folios.hotelId, args.hotelId)))
		.limit(1);
	if (!folio) throw new OrderError('That guest\'s bill could not be found.');
	if (folio.status !== 'open') throw new OrderError('The guest has checked out. A manager must adjust the bill from the folio.');

	// Part of the dining charges already settled: voiding would leave the folio in credit.
	const [{ settled } = { settled: 0 }] = await db.execute(sql`
		select (
			coalesce((select sum(p.dining_centavos) from payments p where p.folio_id = ${folio.id} and p.voided_at is null), 0) +
			coalesce((select sum(a.dining_centavos) from payment_allocations a join payments p on p.id = a.payment_id where a.booking_id = ${order.bookingId} and p.voided_at is null), 0)
		)::bigint as settled
	`).then((r) => r as unknown as { settled: number }[]);
	if (Number(settled) > 0) {
		throw new OrderError('Part of this guest\'s dining charges has already been paid. A manager must adjust the bill from the folio.');
	}

	try {
		// This also puts the order back to unpaid (see `voidFolioCharge`).
		await voidFolioCharge(args.hotelId, { kind: 'room', bookingId: order.bookingId }, order.folioChargeId, `Dining ${order.code}: ${reason}`, args.actor);
	} catch (e) {
		if (e instanceof FolioError) throw new OrderError(e.message);
		throw e;
	}
	await writeAudit({
		hotelId: args.hotelId,
		actor: args.actor,
		action: 'dining_order.undo_room_charge',
		entityType: 'dining_order',
		entityId: order.id,
		refCode: order.code,
		after: { orderId: order.id, reason, bookingId: order.bookingId, folioChargeId: order.folioChargeId }
	});
}
