import { and, asc, desc, eq, gte, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { randomInt } from 'node:crypto';
import { db } from './db/index';
import {
	cashMovements,
	diningAddonGroups,
	diningAddons,
	diningItems,
	diningMenuItemAddonGroups,
	diningMenuItems,
	diningOrderItemAddons,
	diningOrderItems,
	diningOrderMessages,
	diningOrders,
	diningPayments,
	diningReservationTables,
	diningReservations,
	diningStations,
	diningTableChecks,
	diningTables,
	hotels,
	type DiningOrder,
	type DiningOrderStatus,
	type DiningOrderType
} from './db/schema/index';
import { writeAudit } from './audit';
import { syncDiningOrderStock } from './stock';
import type { SessionUser } from './auth/session';
import { FinanceError, businessDateFor } from './finance/shared';
import { changeFor } from './finance/calc';
import { recordCashMovement, voidCashMovement } from './finance/cash';
import { diningDrawerId, resolvePaymentAccount, type PaymentMethod } from './finance/payments';
import {
	cancelDiningReceipt,
	getBirSettings,
	issueDiningDocument,
	listDiningOrderDocuments
} from './finance/documents';
import type { BillTo, IssuedDocument, PayDocuments } from '../print-batch';
import { venueBelongsToHotel } from './dining-menu';
import { diningDiscountRates } from './dining';
import { priceDiningOrders, type DiningClaimant, type DiningDiscountKind, type DiningPromoTerms } from '../dining-discount';
import { fullPrice, heldPromoOf, kindTerms, pricedFields, redeemDiningPromo, resolveDiningPromo, undoTillDiscountFields, voidDiningPromoUse, type KindChoice } from './dining-promo';
import { heldForReservation, releasedToKitchen } from './dining-hold';
import { sendDiningOrderEmail } from './email/send-dining-order';
import {
	canMoveOrder,
	checkAddonSelection,
	groupByStation,
	linePrices,
	orderStateFromStations,
	priceLine,
	sumLines,
	vatPortion,
	type AddonGroupRule
} from '../dining-orders';

/** A rule or conflict to show the user (an unavailable dish, a missing choice), not a bug. */
export class OrderError extends Error {}

type Actor = SessionUser | null;

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const makeCode = () => 'DN-' + Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');

export interface OrderLineInput {
	menuItemId: string;
	quantity: number;
	remarks?: string | null;
	addonIds?: string[];
}

export interface CreateOrderInput {
	hotelId: string;
	venueId: string;
	orderType: DiningOrderType;
	lines: OrderLineInput[];
	tableId?: string | null;
	reservationId?: string | null;
	bookingId?: string | null;
	guestName?: string | null;
	guestPhone?: string | null;
	guestEmail?: string | null;
	remarks?: string | null;
	source?: 'staff' | 'online' | 'qr';
	/** Takeaway pickup time (or the table time of a pre-order). */
	pickupAt?: Date | null;
	/** How an online order is being paid: 'online' (PayMongo) or 'venue' (at pickup). */
	payMode?: 'online' | 'venue' | null;
	/** An online takeaway order that is delivered rather than collected. Set only by the online
	 *  ordering flow, which takes the fee from the venue's own setting, never from the guest. */
	fulfilment?: 'pickup' | 'delivery';
	deliveryAddress?: string | null;
	/** VAT-inclusive, added on top of the dishes. Zero or absent for everything but a delivery. */
	deliveryFeeCentavos?: number;
	/** `pending_payment` for an online order that must be paid before the kitchen sees it;
	 *  `pending_acceptance` for a table-QR order that staff must accept first. */
	initialStatus?: 'new' | 'pending_payment' | 'pending_acceptance';
	actor?: Actor;
}

const MAX_LINES = 40;
const MAX_QTY = 50;

/**
 * Creates an order. Every line is re-priced from the live menu (a client-sent price is never
 * trusted), the dish must be on this venue's menu, active and not sold out, and the add-on picks
 * must satisfy each group's rules. Item names, prices and stations are snapshotted so later menu
 * edits never rewrite a past order. Prices are VAT-inclusive: the total is the sum of lines.
 */
export async function createDiningOrder(
	input: CreateOrderInput
): Promise<{ id: string; code: string; accessToken: string; totalCentavos: number }> {
	const { hotelId, venueId } = input;
	if (!(await venueBelongsToHotel(hotelId, venueId))) throw new OrderError('That venue could not be found.');
	if (input.lines.length === 0) throw new OrderError('Add at least one item.');
	if (input.lines.length > MAX_LINES) throw new OrderError(`An order can have up to ${MAX_LINES} lines.`);
	for (const l of input.lines) {
		if (!Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QTY) {
			throw new OrderError(`Quantity must be a whole number from 1 to ${MAX_QTY}.`);
		}
	}

	const [hotel] = await db
		.select({ vatRateBps: hotels.vatRateBps })
		.from(hotels)
		.where(eq(hotels.id, hotelId))
		.limit(1);
	if (!hotel) throw new OrderError('Hotel not found.');

	// --- dishes ---
	const itemIds = [...new Set(input.lines.map((l) => l.menuItemId))];
	const items = await db
		.select({
			id: diningMenuItems.id,
			name: diningMenuItems.name,
			priceCentavos: diningMenuItems.priceCentavos,
			taxable: diningMenuItems.taxable,
			isActive: diningMenuItems.isActive,
			isAvailable: diningMenuItems.isAvailable,
			stationId: diningMenuItems.stationId,
			stationName: diningStations.name
		})
		.from(diningMenuItems)
		.leftJoin(diningStations, eq(diningStations.id, diningMenuItems.stationId))
		.where(
			and(
				inArray(diningMenuItems.id, itemIds),
				eq(diningMenuItems.hotelId, hotelId),
				eq(diningMenuItems.diningItemId, venueId),
				isNull(diningMenuItems.deletedAt)
			)
		);
	const itemById = new Map(items.map((i) => [i.id, i]));
	for (const id of itemIds) {
		const it = itemById.get(id);
		if (!it || !it.isActive) throw new OrderError('One of the items is no longer on the menu.');
		if (!it.isAvailable) throw new OrderError(`${it.name} is sold out.`);
	}

	// --- add-ons: which groups each dish offers, and the add-ons on offer ---
	const links = await db
		.select({ menuItemId: diningMenuItemAddonGroups.menuItemId, groupId: diningMenuItemAddonGroups.addonGroupId })
		.from(diningMenuItemAddonGroups)
		.where(inArray(diningMenuItemAddonGroups.menuItemId, itemIds));
	const groupIds = [...new Set(links.map((l) => l.groupId))];
	const groups = groupIds.length
		? await db
				.select()
				.from(diningAddonGroups)
				.where(and(inArray(diningAddonGroups.id, groupIds), eq(diningAddonGroups.hotelId, hotelId)))
		: [];
	const addons = groupIds.length
		? await db
				.select()
				.from(diningAddons)
				.where(and(inArray(diningAddons.groupId, groupIds), eq(diningAddons.hotelId, hotelId)))
		: [];
	const addonById = new Map(addons.map((a) => [a.id, a]));

	const resolved = input.lines.map((line, sortOrder) => {
		const item = itemById.get(line.menuItemId)!;
		const offered = links.filter((l) => l.menuItemId === item.id).map((l) => l.groupId);
		const chosenIds = [...new Set(line.addonIds ?? [])];
		const chosen = chosenIds.map((id) => {
			const a = addonById.get(id);
			if (!a || !offered.includes(a.groupId)) throw new OrderError(`${item.name}: that option is not offered.`);
			if (!a.isAvailable) throw new OrderError(`${item.name}: ${a.name} is sold out.`);
			return a;
		});
		const chosenByGroup: Record<string, number> = {};
		for (const a of chosen) chosenByGroup[a.groupId] = (chosenByGroup[a.groupId] ?? 0) + 1;
		const rules: AddonGroupRule[] = offered
			.map((gid) => groups.find((g) => g.id === gid))
			.filter((g): g is NonNullable<typeof g> => !!g)
			.map((g) => ({ id: g.id, name: g.name, minChoices: g.minChoices, maxChoices: g.maxChoices }));
		const problem = checkAddonSelection(item.name, rules, chosenByGroup);
		if (problem) throw new OrderError(problem);

		const sizeGroupIds = new Set(groups.filter((g) => g.setsPrice).map((g) => g.id));
		const chosenTagged = chosen.map((a) => ({ ...a, setsPrice: sizeGroupIds.has(a.groupId) }));
		const prices = linePrices(item.priceCentavos, chosenTagged);
		const priced = priceLine({
			...prices,
			quantity: line.quantity,
			taxable: item.taxable,
			vatRateBps: hotel.vatRateBps
		});
		return { line, item, chosen: chosenTagged, unitPriceCentavos: prices.unitPriceCentavos, priced, sortOrder };
	});
	const lineTotals = sumLines(resolved.map((r) => r.priced));
	if (lineTotals.totalCentavos <= 0) throw new OrderError('This order has nothing to charge.');

	// --- delivery: the fee is part of what the guest pays, VAT included, like any menu price ---
	const fulfilment = input.fulfilment ?? 'pickup';
	const deliveryFee = fulfilment === 'delivery' ? (input.deliveryFeeCentavos ?? 0) : 0;
	if (!Number.isInteger(deliveryFee) || deliveryFee < 0) throw new OrderError('The delivery fee is not valid.');
	if (fulfilment === 'delivery') {
		if (input.orderType !== 'takeaway') throw new OrderError('Only a takeaway order can be delivered.');
		if (!input.deliveryAddress?.trim()) throw new OrderError('Enter the address to deliver to.');
	}
	const totals = {
		totalCentavos: lineTotals.totalCentavos + deliveryFee,
		vatCentavos: lineTotals.vatCentavos + vatPortion(deliveryFee, hotel.vatRateBps)
	};

	// --- table / reservation links ---
	let tableLabel: string | null = null;
	if (input.tableId) {
		const [t] = await db
			.select({ name: diningTables.name })
			.from(diningTables)
			.where(
				and(
					eq(diningTables.id, input.tableId),
					eq(diningTables.hotelId, hotelId),
					eq(diningTables.diningItemId, venueId),
					eq(diningTables.isActive, true)
				)
			)
			.limit(1);
		if (!t) throw new OrderError('Pick a table from this venue.');
		tableLabel = t.name;
	}
	if (input.reservationId) {
		const [res] = await db
			.select({ id: diningReservations.id })
			.from(diningReservations)
			.where(
				and(
					eq(diningReservations.id, input.reservationId),
					eq(diningReservations.hotelId, hotelId),
					eq(diningReservations.diningItemId, venueId)
				)
			)
			.limit(1);
		if (!res) throw new OrderError('That reservation could not be found.');
	}

	const created = await db.transaction(async (tx) => {
		let order: { id: string; code: string; accessToken: string } | null = null;
		for (let attempt = 0; attempt < 6 && !order; attempt++) {
			const code = makeCode();
			const [row] = await tx
				.insert(diningOrders)
				.values({
					hotelId,
					diningItemId: venueId,
					code,
					orderType: input.orderType,
					tableId: input.tableId ?? null,
					tableLabel,
					reservationId: input.reservationId ?? null,
					bookingId: input.bookingId ?? null,
					guestName: input.guestName?.trim() || null,
					guestPhone: input.guestPhone?.trim() || null,
					guestEmail: input.guestEmail?.trim() || null,
					remarks: input.remarks?.trim() || null,
					pickupAt: input.pickupAt ?? null,
					payMode: input.payMode ?? null,
					fulfilment,
					deliveryFeeCentavos: deliveryFee,
					deliveryAddress: fulfilment === 'delivery' ? input.deliveryAddress!.trim().slice(0, 300) : null,
					status: input.initialStatus ?? 'new',
					source: input.source ?? 'staff',
					totalCentavos: totals.totalCentavos,
					vatCentavos: totals.vatCentavos,
					createdByUserId: input.actor?.id ?? null
				})
				.onConflictDoNothing({ target: [diningOrders.hotelId, diningOrders.code] })
				.returning({ id: diningOrders.id, code: diningOrders.code, accessToken: diningOrders.accessToken });
			if (row) order = row;
		}
		if (!order) throw new Error('Could not allocate an order code');

		// A dine-in order on a table joins that table's check, so the table can be settled and
		// freed as one. A QR order waits for staff to accept it first (see `acceptQrOrder`).
		if (input.tableId && input.orderType === 'dine_in' && (input.initialStatus ?? 'new') === 'new') {
			const checkId = await ensureOpenCheck(tx, { hotelId, venueId, tableId: input.tableId });
			await tx.update(diningOrders).set({ checkId }).where(eq(diningOrders.id, order.id));
		}

		for (const r of resolved) {
			const [oi] = await tx
				.insert(diningOrderItems)
				.values({
					orderId: order.id,
					menuItemId: r.item.id,
					name: r.item.name,
					stationId: r.item.stationId,
					stationName: r.item.stationName,
					taxable: r.item.taxable,
					quantity: r.line.quantity,
					unitPriceCentavos: r.unitPriceCentavos,
					addonsCentavos: r.priced.addonsCentavos,
					lineTotalCentavos: r.priced.lineTotalCentavos,
					vatCentavos: r.priced.vatCentavos,
					remarks: r.line.remarks?.trim() || null,
					sortOrder: r.sortOrder
				})
				.returning({ id: diningOrderItems.id });
			if (r.chosen.length) {
				await tx.insert(diningOrderItemAddons).values(
					r.chosen.map((a) => ({
						orderItemId: oi!.id,
						addonId: a.id,
						name: a.name,
						priceCentavos: a.setsPrice ? 0 : a.priceCentavos // a size is already the unit price; never count it twice
					}))
				);
			}
		}

		await syncDiningOrderStock(tx, hotelId, order.id, input.actor?.id ?? null);
		await writeAudit({
			tx,
			hotelId,
			actor: input.actor ?? null,
			action: 'dining_order.create',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: {
				code: order.code,
				orderId: order.id,
				venueId,
				orderType: input.orderType,
				reservationId: input.reservationId ?? null,
				tableId: input.tableId ?? null,
				tableLabel,
				payMode: input.payMode ?? null,
				fulfilment,
				deliveryFeeCentavos: deliveryFee,
				guestName: input.guestName?.trim() || null,
				guestPhone: input.guestPhone?.trim() || null,
				lines: resolved.length,
				lineNames: resolved.map((r) => `${r.line.quantity}× ${r.item.name}`),
				totalCentavos: totals.totalCentavos,
				source: input.source ?? 'staff'
			}
		});
		return order;
	});

	return { ...created, totalCentavos: totals.totalCentavos };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The table's open check, opened if there isn't one. A seated reservation on the table is linked
 * so closing the check can complete it. The partial unique index guarantees one open check per
 * table, so two orders arriving together share the same one.
 */
export async function ensureOpenCheck(
	tx: Tx,
	args: { hotelId: string; venueId: string; tableId: string }
): Promise<string> {
	const find = async () => {
		const [c] = await tx
			.select({ id: diningTableChecks.id })
			.from(diningTableChecks)
			.where(and(eq(diningTableChecks.tableId, args.tableId), eq(diningTableChecks.status, 'open')))
			.limit(1);
		return c?.id ?? null;
	};
	const existing = await find();
	if (existing) return existing;

	const [seated] = await tx
		.select({ id: diningReservations.id })
		.from(diningReservations)
		.innerJoin(diningReservationTables, eq(diningReservationTables.reservationId, diningReservations.id))
		.where(
			and(
				eq(diningReservationTables.tableId, args.tableId),
				eq(diningReservations.hotelId, args.hotelId),
				eq(diningReservations.status, 'seated')
			)
		)
		.orderBy(desc(diningReservations.startsAt))
		.limit(1);
	await tx
		.insert(diningTableChecks)
		.values({ hotelId: args.hotelId, diningItemId: args.venueId, tableId: args.tableId, reservationId: seated?.id ?? null })
		.onConflictDoNothing();
	const opened = await find();
	if (!opened) throw new Error('Could not open a table check');
	return opened;
}

async function loadOrderForUpdate(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], hotelId: string, orderId: string) {
	const [order] = await tx
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, orderId), eq(diningOrders.hotelId, hotelId)))
		.for('update');
	if (!order) throw new OrderError('That order could not be found.');
	return order;
}

/** Moves an order along the kitchen flow (not to "cancelled", which needs a reason). */
export async function setDiningOrderStatus(args: {
	hotelId: string;
	orderId: string;
	to: Exclude<DiningOrderStatus, 'cancelled' | 'pending_payment' | 'pending_acceptance'>;
	actor?: Actor;
}): Promise<DiningOrder> {
	const updated = await db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (!canMoveOrder(order.status, args.to)) {
			throw new OrderError(`A ${order.status} order can't be marked ${args.to}.`);
		}
		const now = new Date();
		// Keep the per-station timestamps in step when the whole ticket is moved at once.
		if (args.to === 'preparing') {
			await tx
				.update(diningOrderItems)
				.set({ startedAt: now })
				.where(and(eq(diningOrderItems.orderId, order.id), isNull(diningOrderItems.startedAt)));
		} else if (args.to === 'ready') {
			await tx
				.update(diningOrderItems)
				.set({ readyAt: now, startedAt: sql`coalesce(${diningOrderItems.startedAt}, ${now.toISOString()}::timestamptz)` })
				.where(and(eq(diningOrderItems.orderId, order.id), isNull(diningOrderItems.readyAt)));
		}
		const [updated] = await tx
			.update(diningOrders)
			.set({
				status: args.to,
				acceptedAt: args.to === 'accepted' || args.to === 'preparing' ? (order.acceptedAt ?? now) : order.acceptedAt,
				readyAt: args.to === 'ready' ? now : order.readyAt,
				servedAt: args.to === 'served' ? now : order.servedAt,
				updatedAt: now
			})
			.where(eq(diningOrders.id, order.id))
			.returning();
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.status',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { status: order.status },
			after: { status: args.to, orderId: order.id }
		});
		return updated!;
	});
	// An online guest hears when their order is ready (best-effort, after the move is saved).
	if (args.to === 'ready' && updated.source === 'online') void sendDiningOrderEmail(updated.id, 'ready');
	return updated;
}

/**
 * One station starts or finishes its part of an order. `station` is a station name, `null` for
 * dishes with no station, or `undefined` for every station at once. The order as a whole becomes
 * `preparing` as soon as any station starts and `ready` only when every station is done; that is
 * also the moment an online guest is emailed.
 */
export async function setStationStatus(args: {
	hotelId: string;
	orderId: string;
	station?: string | null;
	to: 'preparing' | 'ready';
	actor?: Actor;
}): Promise<DiningOrder> {
	const { updated, becameReady } = await db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (order.status !== 'new' && order.status !== 'accepted' && order.status !== 'preparing') {
			throw new OrderError(`A ${order.status} order can't be ${args.to === 'ready' ? 'marked ready' : 'started'}.`);
		}
		const lines = await tx.select().from(diningOrderItems).where(eq(diningOrderItems.orderId, order.id));
		const mine = lines.filter((i) =>
			args.station === undefined ? true : args.station === null ? !i.stationName : i.stationName === args.station
		);
		if (mine.length === 0) throw new OrderError('There is nothing for that station on this order.');
		// Ready follows start; a ticket moved as a whole before per-station times existed counts as started.
		if (args.to === 'ready' && order.status !== 'preparing' && mine.some((i) => !i.readyAt && !i.startedAt)) {
			throw new OrderError(`A ${order.status} order can't be marked ready. Start it first.`);
		}

		const now = new Date();
		const ids = mine.map((i) => i.id);
		const cookId = args.actor?.id ?? null;
		if (args.to === 'preparing') {
			await tx
				.update(diningOrderItems)
				.set({ startedAt: now, startedByUserId: cookId })
				.where(and(inArray(diningOrderItems.id, ids), isNull(diningOrderItems.startedAt)));
		} else {
			await tx
				.update(diningOrderItems)
				.set({
					readyAt: now,
					readyByUserId: cookId,
					startedAt: sql`coalesce(${diningOrderItems.startedAt}, ${now.toISOString()}::timestamptz)`,
					// A line finished without a Start press credits the same cook for both.
					startedByUserId: sql`case when ${diningOrderItems.startedAt} is null then ${cookId} else ${diningOrderItems.startedByUserId} end`
				})
				.where(and(inArray(diningOrderItems.id, ids), isNull(diningOrderItems.readyAt)));
		}

		const after = await tx.select().from(diningOrderItems).where(eq(diningOrderItems.orderId, order.id));
		const next = orderStateFromStations(groupByStation(after));
		const becameReady = next === 'ready';
		const status = next === 'new' ? order.status : next;
		const [updated] = await tx
			.update(diningOrders)
			.set({
				status,
				acceptedAt: order.acceptedAt ?? now,
				readyAt: next === 'ready' ? (order.readyAt ?? now) : order.readyAt,
				updatedAt: now
			})
			.where(eq(diningOrders.id, order.id))
			.returning();
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.station',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { status: order.status },
			after: {
				orderId: order.id,
				status,
				station: args.station === undefined ? 'all' : (args.station ?? 'unassigned'),
				to: args.to
			}
		});
		return { updated: updated!, becameReady };
	});
	if (becameReady && updated.source === 'online') void sendDiningOrderEmail(updated.id, 'ready');
	return updated;
}

/**
 * Staff send a ready delivery order out with a rider. Nothing else about the order changes: it stays
 * `ready` (so the kitchen and the money are untouched) until staff mark it delivered, which is the
 * ordinary `served` move. Sending it out again only changes the rider.
 */
export async function dispatchDeliveryOrder(args: {
	hotelId: string;
	orderId: string;
	riderName: string;
	riderPhone?: string | null;
	actor?: Actor;
}): Promise<void> {
	const riderName = args.riderName.trim().slice(0, 80);
	if (!riderName) throw new OrderError('Enter the rider\'s name.');
	const riderPhone = args.riderPhone?.trim().slice(0, 40) || null;
	await db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (order.fulfilment !== 'delivery') throw new OrderError('This order is not a delivery.');
		if (order.status !== 'ready') throw new OrderError('Send it out once the kitchen has it ready.');
		const now = new Date();
		await tx
			.update(diningOrders)
			.set({ riderName, riderPhone, outForDeliveryAt: order.outForDeliveryAt ?? now, updatedAt: now })
			.where(eq(diningOrders.id, order.id));
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.dispatch',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { riderName: order.riderName },
			after: { orderId: order.id, riderName, riderPhone }
		});
	});
}

/** Cancels an order that has not been paid (a paid order must have its payment voided first). */
export async function cancelDiningOrder(args: {
	hotelId: string;
	orderId: string;
	reason: string;
	actor?: Actor;
}): Promise<void> {
	const reason = args.reason.trim();
	if (!reason) throw new OrderError('Give a reason for cancelling the order.');
	await db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (order.paymentStatus === 'room_charged') {
			throw new OrderError('This order is charged to a room. Take it off the room bill first, then cancel it.');
		}
		if (order.paymentStatus !== 'unpaid') {
			throw new OrderError('This order has been paid. Void its payment first, then cancel it.');
		}
		if (!canMoveOrder(order.status, 'cancelled')) {
			throw new OrderError(`A ${order.status} order can't be cancelled.`);
		}
		await tx
			.update(diningOrders)
			.set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: reason, updatedAt: new Date() })
			.where(eq(diningOrders.id, order.id));
		await syncDiningOrderStock(tx, args.hotelId, order.id, args.actor?.id ?? null);
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.cancel',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { status: order.status },
			after: { orderId: order.id, status: 'cancelled', reason }
		});
	});
}

/**
 * Voids an order from the kitchen board (admin / manager only; the caller checks the role).
 * - unpaid: cancelled
 * - paid at the register: the payment is voided (receipt cancelled), then the order cancelled
 * - paid online: cancelled but left `paid`, so it shows under Refunds due (like `declineOrder`)
 * - charged to a room: refused; take it off the room bill first
 */
export async function voidDiningOrder(args: { hotelId: string; orderId: string; reason: string; actor?: Actor }): Promise<void> {
	const reason = args.reason.trim();
	if (!reason) throw new OrderError('Give a reason for voiding the order.');
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
		.limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (!canMoveOrder(order.status, 'cancelled')) throw new OrderError(`A ${order.status} order can't be voided.`);

	if (order.paymentStatus === 'paid' && order.paymentMethod === 'paymongo') {
		await db.transaction(async (tx) => {
			const locked = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
			if (!canMoveOrder(locked.status, 'cancelled')) throw new OrderError(`A ${locked.status} order can't be voided.`);
			await tx
				.update(diningOrders)
				.set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: reason, updatedAt: new Date() })
				.where(eq(diningOrders.id, locked.id));
			await syncDiningOrderStock(tx, args.hotelId, locked.id, args.actor?.id ?? null);
			await writeAudit({
				tx,
				hotelId: args.hotelId,
				actor: args.actor ?? null,
				action: 'dining_order.void',
				entityType: 'dining_order',
				entityId: locked.id,
				refCode: locked.code,
				before: { status: locked.status, paymentStatus: locked.paymentStatus },
				after: { orderId: locked.id, status: 'cancelled', reason, refundDue: true }
			});
		});
		return;
	}
	// Paid at the register: reverse the money first, so nothing is cancelled with cash still booked against it.
	if (order.paymentStatus === 'paid') await voidDiningOrderPayment({ hotelId: args.hotelId, orderId: order.id, reason, actor: args.actor ?? null });
	await cancelDiningOrder({ hotelId: args.hotelId, orderId: order.id, reason, actor: args.actor ?? null });
}

/**
 * Staff accept an order that is waiting for them: it becomes a normal new ticket for the kitchen.
 * A table-QR order also joins the table's check (opening it, which is what makes the table
 * "occupied"); an online takeaway/delivery order has no table, so it just goes to the kitchen.
 * Declining is `declineOrder`.
 */
export async function acceptOrder(args: { hotelId: string; orderId: string; actor?: Actor }): Promise<DiningOrder> {
	return db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (order.status !== 'pending_acceptance') throw new OrderError('This order is not waiting to be accepted.');
		if (order.source === 'qr' && !order.tableId) throw new OrderError('This order has no table.');
		const checkId = order.tableId
			? await ensureOpenCheck(tx, { hotelId: args.hotelId, venueId: order.diningItemId, tableId: order.tableId })
			: null;
		const [updated] = await tx
			.update(diningOrders)
			.set({ status: 'new', checkId, updatedAt: new Date() })
			.where(eq(diningOrders.id, order.id))
			.returning();
		await syncDiningOrderStock(tx, args.hotelId, order.id, args.actor?.id ?? null);
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.accept',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { status: 'pending_acceptance' },
			after: { orderId: order.id, status: 'new', checkId }
		});
		return updated!;
	});
}

/** Kept under its old name for the table-QR callers. */
export const acceptQrOrder = acceptOrder;

/**
 * Staff decline an order that is waiting for them, with a reason the guest sees. Unlike
 * `cancelDiningOrder` this may be a PAID online order: it stays `paid`, so it shows up under Refunds due
 * and the guest's page says the restaurant will send the refund.
 */
export async function declineOrder(args: { hotelId: string; orderId: string; reason: string; actor?: Actor }): Promise<void> {
	const reason = args.reason.trim();
	if (!reason) throw new OrderError('Give a reason for declining the order.');
	await db.transaction(async (tx) => {
		const order = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (order.status !== 'pending_acceptance') throw new OrderError('This order is not waiting to be accepted.');
		await tx
			.update(diningOrders)
			.set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: reason, updatedAt: new Date() })
			.where(eq(diningOrders.id, order.id));
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.decline',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { status: 'pending_acceptance', paymentStatus: order.paymentStatus },
			after: { orderId: order.id, status: 'cancelled', reason }
		});
	});
}

/** Table-QR orders waiting for a waiter to accept them. */
export async function countAwaitingAcceptance(hotelId: string, venueId?: string | null): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)` })
		.from(diningOrders)
		.where(
			and(
				eq(diningOrders.hotelId, hotelId),
				eq(diningOrders.status, 'pending_acceptance'),
				venueId ? eq(diningOrders.diningItemId, venueId) : undefined
			)
		);
	return Number(row?.n ?? 0);
}

/**
 * Takes payment for an order at the cashier. Posts straight to the cash ledger as
 * `dining_revenue` through `recordCashMovement` (the single cash choke point), into the open
 * drawer shift for cash or the bank/e-wallet account otherwise, in the same transaction that
 * marks the order paid. Same accountability as Quick Sale: no open shift, no cash payment.
 */
/**
 * A discount the cashier gives at settle. `claimants` and `diners` are for `sc_pwd` only. `kind:
 * 'promo'` is a promo alone; `promoCode` with `sc_pwd` / `staff` stacks a promo on top of it.
 */
export interface DiningDiscountChoice {
	kind: DiningDiscountKind;
	claimants?: DiningClaimant[];
	diners?: number;
	/** The promo code picked (alone, or on top of Senior / PWD or staff). */
	promoCode?: string;
	/** This order's share of a fixed promo when several orders are settled together (`priceDiningOrders`). */
	promoCentavos?: number;
}

/** The Senior / PWD or staff part of a choice, checked against the hotel's rates; null for a promo alone. */
export function resolveKindChoice(hotelConfig: unknown, d: DiningDiscountChoice | null | undefined): KindChoice | null {
	if (!d || d.kind === 'promo') return null;
	return { kind: d.kind, ...resolveDiningDiscount(hotelConfig, d) };
}

/** The promo code in a choice, if any. */
export const promoCodeOf = (d: DiningDiscountChoice | null | undefined) => (d && (d.kind === 'promo' || d.promoCode) ? d.promoCode?.trim() || null : null);

/** Checks a discount choice against the hotel's rates and returns the % to use. Throws on a bad choice. */
export function resolveDiningDiscount(hotelConfig: unknown, d: DiningDiscountChoice): { bps: number; claimants: DiningClaimant[]; diners: number } {
	const rates = diningDiscountRates(hotelConfig);
	if (d.kind === 'promo') return { bps: 0, claimants: [], diners: 1 }; // promo terms come from the code, see `resolveDiningPromo`
	const bps = d.kind === 'staff' ? rates.staffBps : rates.scPwdBps;
	if (bps <= 0) throw new OrderError('That discount is turned off in Dining settings.');
	if (d.kind === 'staff') return { bps, claimants: [], diners: 1 };
	const claimants = (d.claimants ?? []).map((c) => ({ type: c.type, name: c.name.trim(), idNumber: c.idNumber.trim() }));
	if (claimants.length === 0 || claimants.some((c) => !c.name || !c.idNumber || !c.type)) {
		throw new OrderError('Enter the name and OSCA / PWD ID of each senior or PWD guest.');
	}
	const diners = d.diners ?? claimants.length;
	if (!Number.isInteger(diners) || diners < claimants.length) {
		throw new OrderError('Diners at the table must be at least the number of senior / PWD guests.');
	}
	return { bps, claimants, diners };
}

export async function payDiningOrder(args: {
	hotelId: string;
	orderId: string;
	method: PaymentMethod;
	discount?: DiningDiscountChoice | null;
	tenderedCentavos?: number | null;
	/** Card approval no. / GCash or Maya reference no. Required for those methods. */
	referenceNo?: string | null;
	/**
	 * What to issue with the payment. Omitted (`default`) follows the hotel's auto-receipt setting;
	 * `or` issues the Official Receipt, `invoice` the Invoice instead, `none` nothing.
	 */
	documents?: PayDocuments;
	billTo?: BillTo;
	actor?: Actor;
}): Promise<{
	totalCentavos: number;
	changeCentavos: number;
	receiptId: string | null;
	documents: IssuedDocument[];
	/** Why a document the cashier asked for could not be issued; the payment itself stands. */
	documentError: string | null;
}> {
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
		.limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (order.status === 'cancelled') throw new OrderError('A cancelled order cannot be paid.');
	if (order.paymentStatus === 'room_charged') throw new OrderError('This order is charged to a room bill. Take it off the bill first to pay it another way.');
	if (order.paymentStatus !== 'unpaid') throw new OrderError('This order is already paid.');
	const promoCode = promoCodeOf(args.discount);
	if (args.discount?.kind === 'promo' && !promoCode) throw new OrderError('Choose a promo code.');
	// One promo per order: an online order placed with a promo already carries it.
	if (promoCode && order.discountPromoCode) throw new OrderError(`This order already has promo ${order.discountPromoCode}. One promo per order.`);

	const [hotel] = await db.select({ timezone: hotels.timezone, config: hotels.config }).from(hotels).where(eq(hotels.id, args.hotelId)).limit(1);
	if (!hotel) throw new OrderError('Hotel not found.');
	const businessDate = businessDateFor(hotel.timezone);

	const promo = promoCode ? await resolveDiningPromo(args.hotelId, promoCode, (m) => new OrderError(m)) : null;
	const kind = resolveKindChoice(hotel.config, args.discount);
	// Settled with the rest of a table, a fixed promo's share for this order comes worked out.
	const promoTerms: DiningPromoTerms | null = promo
		? args.discount?.promoCentavos != null
			? { discountType: 'fixed_amount', discountBps: null, discountAmountCentavos: args.discount.promoCentavos }
			: promo
		: null;
	// Re-priced from the full price: Senior / PWD or staff first, then the promo (new, or the one it holds).
	const price = (o: typeof order) =>
		kind || promo ? priceDiningOrders([{ ...fullPrice(o), held: heldPromoOf(o) }], kindTerms(kind), promoTerms)[0]! : null;
	const due = price(order)?.netCentavos ?? order.totalCentavos;
	if (due <= 0) throw new OrderError('That promo would cover the whole bill. Use a smaller promo, or none.');

	let tendered: number | null = null;
	let change = 0;
	if (args.method === 'cash') {
		if (!Number.isInteger(args.tenderedCentavos) || (args.tenderedCentavos ?? 0) < due) {
			throw new FinanceError('Cash tendered must cover the total.');
		}
		tendered = args.tenderedCentavos!;
		change = changeFor(tendered, due);
	}
	// Card and e-wallet payments carry the slip's approval no. / the wallet's reference no., like room payments.
	const needsRef = args.method === 'card' || args.method === 'gcash' || args.method === 'maya';
	const referenceNo = needsRef ? (args.referenceNo?.trim().slice(0, 80) ?? '') : '';
	if (needsRef && !referenceNo) {
		throw new FinanceError(args.method === 'card' ? 'Enter the approval no. from the card slip.' : 'Enter the reference no. of the payment.');
	}

	const { cashAccountId, shiftId } = await resolvePaymentAccount(
		args.hotelId,
		args.method,
		await diningDrawerId(args.hotelId),
		'dining'
	);

	await db.transaction(async (tx) => {
		const locked = await loadOrderForUpdate(tx, args.hotelId, args.orderId);
		if (locked.paymentStatus !== 'unpaid') throw new OrderError('This order is already paid.');
		if (locked.status === 'cancelled') throw new OrderError('A cancelled order cannot be paid.');
		// An unpaid order is always at full price; a discount still on it means a path forgot to restore it.
		// (An online order placed with a promo is the exception: the promo is part of its price.)
		if (locked.discountKind || (locked.discountPromoCode && !locked.promoPlaced)) throw new OrderError('This order still carries an earlier discount. Void its payment properly first.');
		if (promo && locked.discountPromoCode) throw new OrderError(`This order already has promo ${locked.discountPromoCode}. One promo per order.`);
		const d = price(locked);
		const amountCentavos = d?.netCentavos ?? locked.totalCentavos;
		if (tendered != null && tendered < amountCentavos) throw new FinanceError('Cash tendered must cover the total.');
		if (promo && d) await redeemDiningPromo(tx, args.hotelId, promo, locked, d.promoCentavos, (m) => new OrderError(m));

		const movementId = await recordCashMovement(
			{
				hotelId: args.hotelId,
				businessDate,
				direction: 'in',
				category: 'dining_revenue',
				cashAccountId,
				amountCentavos,
				counterpartyType: locked.guestName ? 'guest' : null,
				counterpartyName: locked.guestName,
				sourceType: 'dining_order',
				sourceId: locked.id,
				shiftId,
				memo: `Dining ${locked.code}${locked.tableLabel ? ` table ${locked.tableLabel}` : ''}${referenceNo ? ` · ref ${referenceNo}` : ''}`,
				actor: args.actor ?? null
			},
			tx
		);

		await tx
			.update(diningOrders)
			.set({
				paymentStatus: 'paid',
				businessDate,
				paymentMethod: args.method,
				paymentReferenceNo: referenceNo || null,
				tenderedCentavos: tendered,
				changeCentavos: change,
				cashAccountId,
				shiftId,
				cashMovementId: movementId,
				paidAt: new Date(),
				paidByUserId: args.actor?.id ?? null,
				updatedAt: new Date(),
				...(d ? pricedFields(locked, d, kind, promo) : {})
			})
			.where(eq(diningOrders.id, locked.id));

		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor ?? null,
			action: 'dining_order.paid',
			entityType: 'dining_order',
			entityId: locked.id,
			refCode: locked.code,
			after: {
				code: locked.code,
				orderId: locked.id,
				totalCentavos: amountCentavos,
				...(d
					? {
							grossCentavos: fullPrice(locked).totalCentavos,
							discountKind: kind?.kind ?? null,
							discountBps: kind?.bps ?? null,
							discountCentavos: d.kind?.discountCentavos ?? 0,
							discountVatRemovedCentavos: d.kind?.vatRemovedCentavos ?? 0,
							discountClaimants: kind?.claimants ?? null,
							discountDiners: kind?.diners ?? null,
							promoCode: promo?.code ?? locked.discountPromoCode ?? null,
							promoDiscountCentavos: d.promoCentavos
						}
					: {}),
				method: args.method,
				referenceNo: referenceNo || null,
				tenderedCentavos: tendered,
				changeCentavos: change,
				shiftId,
				cashAccountId,
				cashMovementId: movementId
			}
		});
	});

	// The payment stands even if a document can't be issued (no active series, say): the cashier is
	// told why, and can issue it later from the order once the series is fixed.
	const choice = args.documents ?? 'default';
	let want: 'official_receipt' | 'invoice' | null = null;
	if (choice === 'or') want = 'official_receipt';
	else if (choice === 'invoice') want = 'invoice';
	else if (choice === 'default') {
		const bir = await getBirSettings(args.hotelId).catch(() => null);
		if (bir?.autoIssueReceiptOnPayment) want = 'official_receipt';
	}

	const documents: IssuedDocument[] = [];
	let documentError: string | null = null;
	if (want) {
		try {
			const doc = await issueDiningDocument(args.hotelId, args.orderId, want, args.actor ?? null, args.billTo ? { billTo: args.billTo } : {});
			documents.push({ id: doc.id, type: want, formattedNo: doc.formattedNo, orderCode: order.code });
		} catch (e) {
			console.warn('payDiningOrder: could not issue', want, args.orderId, e);
			documentError = e instanceof Error ? e.message : 'The document could not be issued.';
		}
	}

	return {
		totalCentavos: due,
		changeCentavos: change,
		receiptId: documents.find((d) => d.type === 'official_receipt')?.id ?? null,
		documents,
		documentError
	};
}

/** Voids a paid order's payment (a manager action): reverses the ledger entry and puts the
 *  order back to unpaid so it can be re-paid or cancelled. */
export async function voidDiningOrderPayment(args: {
	hotelId: string;
	orderId: string;
	reason: string;
	actor?: Actor;
}): Promise<void> {
	const reason = args.reason.trim();
	if (!reason) throw new OrderError('Give a reason for voiding the payment.');
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
		.limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (order.paymentStatus !== 'paid' || !order.cashMovementId) throw new OrderError('This order has no payment to void.');
	// Its Senior / PWD difference was already handed back: voiding the payment would reverse that money twice.
	if (order.discountBusinessDate) {
		throw new OrderError('This order had a Senior / PWD discount refunded after payment. Correct it with a refund instead of voiding the payment.');
	}

	// If a previous attempt voided the movement but failed to update the order, don't void twice.
	const [movement] = await db
		.select({ voidedAt: cashMovements.voidedAt })
		.from(cashMovements)
		.where(and(eq(cashMovements.id, order.cashMovementId), eq(cashMovements.hotelId, args.hotelId)))
		.limit(1);
	// What is being reversed, captured before it is cleared, for the audit entry below.
	const cancelledReceipts = (await listDiningOrderDocuments(args.hotelId, order.id).catch(() => [])).map(
		(d) => d.formattedNo
	);
	if (!movement?.voidedAt) {
		await voidCashMovement(args.hotelId, order.cashMovementId, `Dining ${order.code}: ${reason}`, args.actor ?? null);
	}

	// No receipt may stay in force for money that was reversed (the serial is kept, per BIR).
	await cancelDiningReceipt(args.hotelId, order.id, `Payment voided: ${reason}`, args.actor ?? null).catch((e) => {
		console.warn('voidDiningOrderPayment: could not cancel receipt', order.id, e);
	});

	await db
		.update(diningOrders)
		.set({
			paymentStatus: 'unpaid',
			paymentMethod: null,
			tenderedCentavos: null,
			changeCentavos: 0,
			cashAccountId: null,
			shiftId: null,
			cashMovementId: null,
			paidAt: null,
			paidByUserId: null,
			businessDate: null,
			// A discount given with the payment goes with it: back to the full price. A promo the guest
			// placed the online order with is part of its price, so it stays.
			...undoTillDiscountFields(order),
			updatedAt: new Date()
		})
		.where(eq(diningOrders.id, order.id));
	// A promo use goes back with it, so the code's limit counts it again.
	if (!order.promoPlaced) await voidDiningPromoUse(db, order.id, args.actor?.id ?? null, `Payment voided: ${reason}`);
	await writeAudit({
		hotelId: args.hotelId,
		actor: args.actor ?? null,
		action: 'dining_order.void_payment',
		entityType: 'dining_order',
		entityId: order.id,
		refCode: order.code,
		before: { receipts: cancelledReceipts },
		after: {
			code: order.code,
			orderId: order.id,
			reason,
			amountCentavos: order.totalCentavos,
			method: order.paymentMethod,
			cashMovementId: order.cashMovementId
		}
	});
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface OrderView {
	id: string;
	code: string;
	status: DiningOrderStatus;
	paymentStatus: DiningOrder['paymentStatus'];
	orderType: DiningOrderType;
	venueId: string;
	venueTitle: string;
	tableId: string | null;
	checkId: string | null;
	tableLabel: string | null;
	guestName: string | null;
	guestPhone: string | null;
	bookingCode: string | null;
	remarks: string | null;
	source: string;
	totalCentavos: number;
	vatCentavos: number;
	/** A discount already on the order ('sc_pwd' or 'staff'; a promo is `discountPromoCode`); null when none. */
	discountKind: string | null;
	/** A promo on the order (an online order placed with one), and what it took off (already out of `totalCentavos`). */
	discountPromoCode: string | null;
	promoDiscountCentavos: number;
	promoBps: number | null;
	/** The order before any discount, for Take payment's preview (it re-prices from the full price). */
	fullTotalCentavos: number;
	fullVatCentavos: number;
	paymentMethod: string | null;
	/** Room number when the order is charged to an in-house guest's room bill. */
	roomLabel: string | null;
	/** Takeaway collection time (or delivery time), or a pre-order's table time. */
	pickupAt: Date | null;
	/** A pre-order for a table that is not due yet: kept off the kitchen board until it is released. */
	held: boolean;
	/** The table reservation a pre-order belongs to. */
	reservationId: string | null;
	/** An online takeaway order that is sent out rather than collected; the fee is inside the total. */
	fulfilment: 'pickup' | 'delivery';
	deliveryAddress: string | null;
	deliveryFeeCentavos: number;
	/** Set when staff sent a delivery out; null before that. */
	riderName: string | null;
	riderPhone: string | null;
	outForDeliveryAt: Date | null;
	payMode: string | null;
	cancelRequestedAt: Date | null;
	cancelRequestNote: string | null;
	/** Guest messages staff have not opened yet. */
	unreadMessages: number;
	/** Money already returned to the guest. */
	refundedCentavos: number;
	createdAt: Date;
	acceptedAt: Date | null;
	readyAt: Date | null;
	servedAt: Date | null;
	items: {
		id: string;
		name: string;
		quantity: number;
		remarks: string | null;
		stationName: string | null;
		startedAt: Date | null;
		readyAt: Date | null;
		lineTotalCentavos: number;
		addons: string[];
	}[];
}

async function hydrate(rows: { o: DiningOrder; venueTitle: string; bookingOrderId: string | null }[]): Promise<OrderView[]> {
	if (rows.length === 0) return [];
	const orderIds = rows.map((r) => r.o.id);
	const items = await db
		.select()
		.from(diningOrderItems)
		.where(inArray(diningOrderItems.orderId, orderIds))
		.orderBy(asc(diningOrderItems.sortOrder));
	const addons = items.length
		? await db
				.select()
				.from(diningOrderItemAddons)
				.where(inArray(diningOrderItemAddons.orderItemId, items.map((i) => i.id)))
		: [];
	const unread = await db
		.select({ orderId: diningOrderMessages.orderId, n: sql<number>`count(*)` })
		.from(diningOrderMessages)
		.where(and(inArray(diningOrderMessages.orderId, orderIds), eq(diningOrderMessages.direction, 'guest'), isNull(diningOrderMessages.readAt)))
		.groupBy(diningOrderMessages.orderId);
	const refunds = await db
		.select({ orderId: diningPayments.orderId, sum: sql<number>`coalesce(sum(${diningPayments.amountCentavos}), 0)` })
		.from(diningPayments)
		.where(and(inArray(diningPayments.orderId, orderIds), eq(diningPayments.kind, 'refund'), eq(diningPayments.status, 'paid')))
		.groupBy(diningPayments.orderId);
	const heldRows = await db
		.select({ id: diningOrders.id })
		.from(diningOrders)
		.where(and(inArray(diningOrders.id, orderIds), heldForReservation));
	const heldSet = new Set(heldRows.map((h) => h.id));
	const unreadBy = new Map(unread.map((u) => [u.orderId, Number(u.n)]));
	const refundedBy = new Map(refunds.map((r) => [r.orderId, Number(r.sum)]));
	return rows.map(({ o, venueTitle, bookingOrderId }) => ({
		id: o.id,
		code: o.code,
		status: o.status,
		paymentStatus: o.paymentStatus,
		orderType: o.orderType,
		venueId: o.diningItemId,
		venueTitle,
		tableId: o.tableId,
		checkId: o.checkId,
		tableLabel: o.tableLabel,
		guestName: o.guestName,
		guestPhone: o.guestPhone,
		bookingCode: bookingOrderId ? bookingOrderId.slice(0, 8).toUpperCase() : null,
		remarks: o.remarks,
		source: o.source,
		totalCentavos: o.totalCentavos,
		vatCentavos: o.vatCentavos,
		discountKind: o.discountKind,
		discountPromoCode: o.discountPromoCode,
		promoDiscountCentavos: o.promoDiscountCentavos,
		promoBps: o.promoBps,
		fullTotalCentavos: fullPrice(o).totalCentavos,
		fullVatCentavos: fullPrice(o).vatCentavos,
		paymentMethod: o.paymentMethod,
		roomLabel: o.roomLabel,
		pickupAt: o.pickupAt,
		held: heldSet.has(o.id),
		reservationId: o.reservationId,
		fulfilment: o.fulfilment === 'delivery' ? 'delivery' : 'pickup',
		deliveryAddress: o.deliveryAddress,
		deliveryFeeCentavos: o.deliveryFeeCentavos,
		riderName: o.riderName,
		riderPhone: o.riderPhone,
		outForDeliveryAt: o.outForDeliveryAt,
		payMode: o.payMode,
		cancelRequestedAt: o.cancelRequestedAt,
		cancelRequestNote: o.cancelRequestNote,
		unreadMessages: unreadBy.get(o.id) ?? 0,
		refundedCentavos: refundedBy.get(o.id) ?? 0,
		createdAt: o.createdAt,
		acceptedAt: o.acceptedAt,
		readyAt: o.readyAt,
		servedAt: o.servedAt,
		items: items
			.filter((i) => i.orderId === o.id)
			.map((i) => ({
				id: i.id,
				name: i.name,
				quantity: i.quantity,
				remarks: i.remarks,
				stationName: i.stationName,
				startedAt: i.startedAt,
				readyAt: i.readyAt,
				lineTotalCentavos: i.lineTotalCentavos,
				addons: addons.filter((a) => a.orderItemId === i.id).map((a) => a.name)
			}))
	}));
}

const orderSelect = () =>
	db
		.select({ o: diningOrders, venueTitle: diningItems.title, bookingOrderId: sql<string | null>`(select order_id from bookings where bookings.id = ${diningOrders.bookingId})` })
		.from(diningOrders)
		.innerJoin(diningItems, eq(diningItems.id, diningOrders.diningItemId));

/** The live board: everything still moving through the kitchen, plus orders served since
 *  `servedSince` (so a served-but-unpaid table is still visible at the cashier). */
export async function listBoardOrders(
	hotelId: string,
	opts: {
		venueId?: string | null;
		servedSince: Date;
		/** The Orders board also lists table-QR orders awaiting staff; the kitchen must not. */
		includeAwaitingAcceptance?: boolean;
		/** The kitchen's own board: leave out a pre-order whose reservation is not due yet (see `dining-hold`). */
		releasedOnly?: boolean;
	}
): Promise<OrderView[]> {
	const rows = await orderSelect()
		.where(
			and(
				eq(diningOrders.hotelId, hotelId),
				opts.venueId ? eq(diningOrders.diningItemId, opts.venueId) : undefined,
				opts.releasedOnly ? releasedToKitchen : undefined,
				or(
					inArray(
						diningOrders.status,
						opts.includeAwaitingAcceptance
							? ['pending_acceptance', 'new', 'accepted', 'preparing', 'ready']
							: ['new', 'accepted', 'preparing', 'ready']
					),
					and(eq(diningOrders.status, 'served'), gte(diningOrders.servedAt, opts.servedSince))
				)
			)
		)
		.orderBy(asc(diningOrders.createdAt));
	return hydrate(rows);
}

/** Orders that are cancelled but were paid and not yet fully refunded: money the restaurant still owes back. */
export async function listRefundDueOrders(hotelId: string, venueId?: string | null): Promise<OrderView[]> {
	const rows = await orderSelect()
		.where(
			and(
				eq(diningOrders.hotelId, hotelId),
				eq(diningOrders.status, 'cancelled'),
				eq(diningOrders.paymentStatus, 'paid'),
				venueId ? eq(diningOrders.diningItemId, venueId) : undefined
			)
		)
		.orderBy(desc(diningOrders.updatedAt))
		.limit(50);
	return hydrate(rows);
}

/** Online orders still waiting for PayMongo, which the kitchen must not act on yet. */
export async function countAwaitingPayment(hotelId: string, venueId?: string | null): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(*)` })
		.from(diningOrders)
		.where(and(eq(diningOrders.hotelId, hotelId), eq(diningOrders.status, 'pending_payment'), venueId ? eq(diningOrders.diningItemId, venueId) : undefined));
	return Number(row?.n ?? 0);
}

export async function getDiningOrder(hotelId: string, orderId: string): Promise<OrderView | null> {
	const rows = await orderSelect().where(and(eq(diningOrders.hotelId, hotelId), eq(diningOrders.id, orderId))).limit(1);
	return (await hydrate(rows))[0] ?? null;
}

export async function listRecentOrders(hotelId: string, opts: { venueId?: string | null; limit?: number }): Promise<OrderView[]> {
	const rows = await orderSelect()
		.where(and(eq(diningOrders.hotelId, hotelId), opts.venueId ? eq(diningOrders.diningItemId, opts.venueId) : undefined))
		.orderBy(desc(diningOrders.createdAt))
		.limit(opts.limit ?? 50);
	return hydrate(rows);
}

// ---------------------------------------------------------------------------
// Sales report
// ---------------------------------------------------------------------------

export interface DiningSalesReport {
	from: string;
	to: string;
	orders: number;
	grossCentavos: number;
	vatCentavos: number;
	byDay: { date: string; orders: number; grossCentavos: number }[];
	byVenue: { venueId: string; venue: string; orders: number; grossCentavos: number }[];
	byStation: { station: string; quantity: number; grossCentavos: number }[];
	byItem: { name: string; quantity: number; grossCentavos: number }[];
	byMethod: { method: string; orders: number; grossCentavos: number }[];
}

/** Paid dining sales between two business dates (inclusive), by day, venue, station, dish and
 *  payment method. Counts only `paid` orders, so a voided payment drops out of the totals. */
export async function diningSalesReport(
	hotelId: string,
	from: string,
	to: string,
	venueId?: string | null
): Promise<DiningSalesReport> {
	// An order counts as a sale once it is paid or posted to a guest's room bill (by the day it was charged).
	const where = and(
		eq(diningOrders.hotelId, hotelId),
		inArray(diningOrders.paymentStatus, ['paid', 'room_charged']),
		ne(diningOrders.status, 'cancelled'),
		gte(diningOrders.businessDate, from),
		lte(diningOrders.businessDate, to),
		venueId ? eq(diningOrders.diningItemId, venueId) : undefined
	);
	const n = (v: unknown) => Number(v ?? 0);

	const [totals] = await db
		.select({
			orders: sql<number>`count(*)`,
			gross: sql<number>`coalesce(sum(${diningOrders.totalCentavos}), 0)`,
			vat: sql<number>`coalesce(sum(${diningOrders.vatCentavos}), 0)`
		})
		.from(diningOrders)
		.where(where);

	const byDay = await db
		.select({
			date: diningOrders.businessDate,
			orders: sql<number>`count(*)`,
			gross: sql<number>`coalesce(sum(${diningOrders.totalCentavos}), 0)`
		})
		.from(diningOrders)
		.where(where)
		.groupBy(diningOrders.businessDate)
		.orderBy(asc(diningOrders.businessDate));

	const byVenue = await db
		.select({
			venueId: diningOrders.diningItemId,
			venue: diningItems.title,
			orders: sql<number>`count(*)`,
			gross: sql<number>`coalesce(sum(${diningOrders.totalCentavos}), 0)`
		})
		.from(diningOrders)
		.innerJoin(diningItems, eq(diningItems.id, diningOrders.diningItemId))
		.where(where)
		.groupBy(diningOrders.diningItemId, diningItems.title)
		.orderBy(desc(sql`sum(${diningOrders.totalCentavos})`));

	const methodExpr = sql<string>`coalesce(${diningOrders.paymentMethod}::text, case when ${diningOrders.paymentStatus} = 'room_charged' then 'room_charge' else 'unknown' end)`;
	const byMethod = await db
		.select({
			method: methodExpr,
			orders: sql<number>`count(*)`,
			gross: sql<number>`coalesce(sum(${diningOrders.totalCentavos}), 0)`
		})
		.from(diningOrders)
		.where(where)
		.groupBy(methodExpr)
		.orderBy(desc(sql`sum(${diningOrders.totalCentavos})`));

	const itemRows = await db
		.select({
			name: diningOrderItems.name,
			station: diningOrderItems.stationName,
			quantity: sql<number>`coalesce(sum(${diningOrderItems.quantity}), 0)`,
			gross: sql<number>`coalesce(sum(${diningOrderItems.lineTotalCentavos}), 0)`
		})
		.from(diningOrderItems)
		.innerJoin(diningOrders, eq(diningOrders.id, diningOrderItems.orderId))
		.where(where)
		.groupBy(diningOrderItems.name, diningOrderItems.stationName);

	const byItem = new Map<string, { quantity: number; grossCentavos: number }>();
	const byStation = new Map<string, { quantity: number; grossCentavos: number }>();

	// Delivery fees are part of an order's total but not of any dish: they get their own line in the
	// station and dish breakdowns so those still add up to the day's sales.
	const [fees] = await db
		.select({
			orders: sql<number>`count(*) filter (where ${diningOrders.deliveryFeeCentavos} > 0)`,
			gross: sql<number>`coalesce(sum(${diningOrders.deliveryFeeCentavos}), 0)`
		})
		.from(diningOrders)
		.where(where);
	if (n(fees?.gross) > 0) {
		byItem.set('Delivery fee', { quantity: n(fees?.orders), grossCentavos: n(fees?.gross) });
		byStation.set('Delivery fee', { quantity: n(fees?.orders), grossCentavos: n(fees?.gross) });
	}
	// Dishes are at full price, so discounts given at settle get their own (negative) station line, so
	// By station still adds up to the day's sales. Not in Top dishes: that list is cut at 25.
	const discounts = await db
		.select({
			kind: diningOrders.discountKind,
			orders: sql<number>`count(*)`,
			less: sql<number>`coalesce(sum(${diningOrders.discountCentavos} + ${diningOrders.discountVatRemovedCentavos}), 0)`
		})
		.from(diningOrders)
		.where(and(where, sql`${diningOrders.discountKind} is not null`))
		.groupBy(diningOrders.discountKind);
	for (const d of discounts) {
		const label = d.kind === 'staff' ? 'Less: Staff discount' : 'Less: Senior / PWD discount and VAT';
		byStation.set(label, { quantity: n(d.orders), grossCentavos: -n(d.less) });
	}
	const [promos] = await db
		.select({ orders: sql<number>`count(*)`, less: sql<number>`coalesce(sum(${diningOrders.promoDiscountCentavos}), 0)` })
		.from(diningOrders)
		.where(and(where, sql`${diningOrders.promoDiscountCentavos} > 0`));
	if (n(promos?.less) > 0) byStation.set('Less: Promo codes', { quantity: n(promos?.orders), grossCentavos: -n(promos?.less) });
	for (const r of itemRows) {
		const i = byItem.get(r.name) ?? { quantity: 0, grossCentavos: 0 };
		i.quantity += n(r.quantity);
		i.grossCentavos += n(r.gross);
		byItem.set(r.name, i);
		const key = r.station ?? 'No station';
		const s = byStation.get(key) ?? { quantity: 0, grossCentavos: 0 };
		s.quantity += n(r.quantity);
		s.grossCentavos += n(r.gross);
		byStation.set(key, s);
	}

	return {
		from,
		to,
		orders: n(totals?.orders),
		grossCentavos: n(totals?.gross),
		vatCentavos: n(totals?.vat),
		byDay: byDay.map((d) => ({ date: d.date ?? '', orders: n(d.orders), grossCentavos: n(d.gross) })),
		byVenue: byVenue.map((v) => ({ venueId: v.venueId, venue: v.venue, orders: n(v.orders), grossCentavos: n(v.gross) })),
		byStation: [...byStation.entries()]
			.map(([station, v]) => ({ station, ...v }))
			.sort((a, b) => b.grossCentavos - a.grossCentavos),
		byItem: [...byItem.entries()]
			.map(([name, v]) => ({ name, ...v }))
			.sort((a, b) => b.grossCentavos - a.grossCentavos)
			.slice(0, 25),
		byMethod: byMethod.map((m) => ({ method: m.method ?? 'unknown', orders: n(m.orders), grossCentavos: n(m.gross) }))
	};
}

/** Documents currently in force for an order (receipt / invoice numbers for the card). */
export const getOrderDocuments = listDiningOrderDocuments;

/** What the floor has to act on right now, across every venue: dishes the kitchen finished
 *  (to carry to the table) and orders waiting for staff to accept them: table-QR orders and online
 *  takeaway/delivery orders (`qrWaiting` keeps its name; `source` says which). Cheap enough to poll. */
export interface ServiceAlertOrder {
	id: string;
	code: string;
	tableLabel: string | null;
	orderType: string;
	source: string;
	fulfilment: string | null;
	pickupAt: Date | null;
	createdAt: Date;
}
export async function listServiceAlerts(hotelId: string): Promise<{
	ready: ServiceAlertOrder[];
	qrWaiting: ServiceAlertOrder[];
}> {
	const rows = await db
		.select({
			id: diningOrders.id,
			code: diningOrders.code,
			tableLabel: diningOrders.tableLabel,
			orderType: diningOrders.orderType,
			source: diningOrders.source,
			fulfilment: diningOrders.fulfilment,
			pickupAt: diningOrders.pickupAt,
			createdAt: diningOrders.createdAt,
			status: diningOrders.status
		})
		.from(diningOrders)
		.where(and(eq(diningOrders.hotelId, hotelId), inArray(diningOrders.status, ['ready', 'pending_acceptance'])))
		.orderBy(asc(diningOrders.createdAt));
	const pick = ({ status: _s, ...o }: (typeof rows)[number]) => o;
	return {
		ready: rows.filter((r) => r.status === 'ready').map(pick),
		qrWaiting: rows.filter((r) => r.status === 'pending_acceptance').map(pick)
	};
}
