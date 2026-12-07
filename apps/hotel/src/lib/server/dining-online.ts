import { and, asc, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db } from './db/index';
import {
	diningItems,
	diningOrderItemAddons,
	diningOrderItems,
	diningOrderMessages,
	diningOrders,
	diningPayments,
	diningReservations,
	documents,
	financeSettings,
	hotels
} from './db/schema/index';
import { writeAudit } from './audit';
import { syncDiningOrderStock } from './stock';
import type { SessionUser } from './auth/session';
import { FinanceError, businessDateFor } from './finance/shared';
import { recordCashMovement } from './finance/cash';
import { diningDrawerId, resolvePaymentAccount } from './finance/payments';
import { cancelDocument, getBirSettings, issueDiningDocument, listDiningOrderDocuments } from './finance/documents';
import { computeDiningDiscount, promoShares, type DiningClaimant } from '../dining-discount';
import { splitProportional } from '../room-split';
import { redeemDiningPromo, resolveDiningPromo } from './dining-promo';
import { PromoLimitError, assertDiningPromoWithinLimits } from './promo-codes';
import { getPaymongoClient, isOnlinePaymentEnabled } from './paymongo/client';
import { createDiningOrder, OrderError, resolveDiningDiscount, type OrderLineInput } from './dining-orders';
import { heldForReservation } from './dining-hold';
import { attachPreOrdersToCheck } from './dining-reservations';
import { sendDiningOrderEmail } from './email/send-dining-order';
import { sendDiningReservationConfirmation } from './email/send-dining-reservation';
import { listSlots, localParts } from '../dining-slots';

type Actor = SessionUser | null;

/** Unpaid online orders are released after this long, like unpaid room holds. */
export const PENDING_PAYMENT_MINUTES = 30;

const METHOD_LABEL: Record<string, string> = {
	cash: 'cash',
	gcash: 'GCash',
	maya: 'Maya',
	card: 'card',
	bank_transfer: 'bank transfer',
	paymongo_dashboard: 'the PayMongo dashboard',
	other: 'another method'
};
export const REFUND_METHODS = ['cash', 'gcash', 'maya', 'card', 'bank_transfer', 'paymongo_dashboard', 'other'] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

const peso = (c: number) => `₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ---------------------------------------------------------------------------
// Settings and pickup times
// ---------------------------------------------------------------------------

export interface OnlineOrderingConfig {
	venueId: string;
	title: string;
	/** Guests can order from this venue right now (switched on, hours set, a way to pay). */
	enabled: boolean;
	/** Guests can pre-order for their own table reservation: needs only an active venue and online
	 *  payment (a pre-order is always paid in full online), not takeaway being switched on. */
	preOrderEnabled: boolean;
	orderOpen: string | null;
	orderClose: string | null;
	prepMinutes: number;
	/** 0 = today only; the order page offers today plus this many days. */
	orderAheadDays: number;
	pickupNote: string | null;
	canPayOnline: boolean;
	canPayAtVenue: boolean;
	/** The venue delivers online orders, for `deliveryFeeCentavos` on top. */
	deliveryEnabled: boolean;
	deliveryFeeCentavos: number;
}

export async function loadOnlineOrderingConfig(hotelId: string, venueId: string): Promise<OnlineOrderingConfig | null> {
	const [v] = await db
		.select()
		.from(diningItems)
		.where(and(eq(diningItems.id, venueId), eq(diningItems.hotelId, hotelId)))
		.limit(1);
	if (!v) return null;
	const canPayOnline = await isOnlinePaymentEnabled(hotelId);
	const canPayAtVenue = v.onlinePayment === 'online_or_venue';
	return {
		venueId: v.id,
		title: v.title,
		enabled: v.onlineOrdersEnabled && v.isActive && !!v.orderOpen && !!v.orderClose && (canPayOnline || canPayAtVenue),
		preOrderEnabled: v.isActive && canPayOnline,
		orderOpen: v.orderOpen,
		orderClose: v.orderClose,
		prepMinutes: v.prepMinutes,
		orderAheadDays: v.orderAheadDays,
		pickupNote: v.pickupNote,
		canPayOnline,
		canPayAtVenue,
		deliveryEnabled: v.deliveryEnabled,
		deliveryFeeCentavos: v.deliveryFeeCentavos
	};
}

/** Pickup times a guest can choose on `date`: every 15 minutes inside the ordering hours, at least
 *  the prep time from now, within the next week. */
export function pickupSlots(
	cfg: Pick<OnlineOrderingConfig, 'orderOpen' | 'orderClose' | 'prepMinutes'> & { orderAheadDays?: number },
	date: string,
	tz: string,
	now: Date
) {
	if (!cfg.orderOpen || !cfg.orderClose) return [];
	// Calendar days, in the hotel's own timezone: 0 means today only, whatever the time is now.
	const ahead = Math.max(0, Math.min(6, cfg.orderAheadDays ?? 6));
	const lastDay = new Date(`${localParts(now, tz).date}T00:00:00Z`);
	lastDay.setUTCDate(lastDay.getUTCDate() + ahead);
	if (date > lastDay.toISOString().slice(0, 10)) return [];
	return listSlots(
		{ seatingOpen: cfg.orderOpen, lastSeating: cfg.orderClose, slotMinutes: 15, turnMinutes: 15, minNoticeMinutes: cfg.prepMinutes, advanceDays: 7, maxPartySize: 1 },
		date,
		tz,
		now
	);
}

// ---------------------------------------------------------------------------
// Placing an online order
// ---------------------------------------------------------------------------

export interface PlaceOnlineOrderInput {
	hotelId: string;
	venueId: string;
	timezone: string;
	orderType: 'takeaway' | 'pre_order';
	/** Takeaway: the pickup date (`YYYY-MM-DD`) and time (`HH:MM`) in the hotel's timezone. */
	date?: string;
	time?: string;
	/** Pre-order: the guest's own table reservation (code + the token from their ticket). */
	reservation?: { code: string; token: string };
	guestName: string;
	guestPhone: string;
	guestEmail?: string | null;
	remarks?: string | null;
	payMode: 'online' | 'venue';
	/** Takeaway only: collect it (default) or have it delivered. The fee is the venue's own setting. */
	fulfilment?: 'pickup' | 'delivery';
	deliveryAddress?: string | null;
	lines: OrderLineInput[];
	/** A promo code the guest typed (Promos page, set to Dining or Both); taken off before payment. */
	promoCode?: string | null;
	now?: Date;
}

/**
 * Places a guest's online order. Takeaway needs a valid pickup time; a pre-order attaches to the
 * guest's own reservation (proved by its ticket token) and is served at their table time. Paying
 * online starts the order as `pending_payment`, invisible to the kitchen until PayMongo confirms;
 * paying at the restaurant is only allowed where the venue permits it. Either way a takeaway or delivery
 * order then waits as `pending_acceptance` until Dining accepts it (see `acceptOrder`) and only then
 * reaches the kitchen. A pre-order for a table reservation skips that step: the reservation is what staff
 * already confirm, and it is held until its prep time.
 */
export async function placeOnlineOrder(
	input: PlaceOnlineOrderInput
): Promise<{
	id: string;
	code: string;
	accessToken: string;
	status: 'pending_payment' | 'pending_acceptance' | 'new';
	totalCentavos: number;
}> {
	const cfg = await loadOnlineOrderingConfig(input.hotelId, input.venueId);
	if (!cfg || !(input.orderType === 'pre_order' ? cfg.preOrderEnabled : cfg.enabled)) throw new OrderError('Online ordering is not available for this venue right now.');
	if (input.payMode === 'online' && !cfg.canPayOnline) throw new OrderError('Online payment is not available. Please choose to pay at the restaurant.');
	// A table pre-order is paid in full online first: that payment is what confirms the reservation.
	if (input.orderType === 'pre_order' && input.payMode !== 'online') throw new OrderError('A pre-order for your table is paid in full online.');
	if (input.payMode === 'venue' && !cfg.canPayAtVenue) throw new OrderError('This venue takes online orders with online payment only.');

	// Delivery is only for a takeaway order, only where the venue offers it, and needs an address.
	// A guest never names the fee: it is read from the venue here.
	const delivering = input.orderType === 'takeaway' && input.fulfilment === 'delivery';
	const deliveryAddress = input.deliveryAddress?.trim() ?? '';
	if (delivering) {
		if (!cfg.deliveryEnabled) throw new OrderError('This venue does not deliver. Please choose pickup.');
		if (deliveryAddress.length < 8) throw new OrderError('Please enter the full address to deliver to.');
		if (deliveryAddress.length > 300) throw new OrderError('That address is too long.');
	}

	const name = input.guestName.trim();
	const phone = input.guestPhone.trim();
	if (!name) throw new OrderError('Please enter your name.');
	if (phone.length < 5) throw new OrderError('Please enter a mobile number we can reach.');
	const now = input.now ?? new Date();

	let pickupAt: Date;
	let reservationId: string | null = null;
	if (input.orderType === 'takeaway') {
		if (!input.date || !input.time) throw new OrderError('Choose a pickup time.');
		const slot = pickupSlots(cfg, input.date, input.timezone, now).find((s) => s.time === input.time);
		if (!slot) throw new OrderError('That pickup time is no longer available. Please choose another.');
		pickupAt = slot.startsAt;
	} else {
		if (!input.reservation) throw new OrderError('Open your reservation ticket to pre-order for your table.');
		const [r] = await db
			.select()
			.from(diningReservations)
			.where(
				and(
					eq(diningReservations.hotelId, input.hotelId),
					eq(diningReservations.code, input.reservation.code.toUpperCase()),
					eq(diningReservations.accessToken, /^[0-9a-f-]{36}$/i.test(input.reservation.token) ? input.reservation.token : '00000000-0000-0000-0000-000000000000')
				)
			)
			.limit(1);
		if (!r || r.diningItemId !== input.venueId) throw new OrderError('We could not find that reservation.');
		if (r.status !== 'pending' && r.status !== 'confirmed') throw new OrderError('This reservation is no longer active.');
		if (r.startsAt.getTime() <= now.getTime() + cfg.prepMinutes * 60_000) {
			throw new OrderError(`Pre-orders need at least ${cfg.prepMinutes} minutes before your table time.`);
		}
		pickupAt = r.startsAt;
		reservationId = r.id;
	}

	// A light brake on someone filling the kitchen with unpaid orders from one phone number.
	const [{ n } = { n: 0 }] = await db
		.select({ n: sql<number>`count(*)` })
		.from(diningOrders)
		.where(
			and(
				eq(diningOrders.hotelId, input.hotelId),
				eq(diningOrders.source, 'online'),
				eq(diningOrders.guestPhone, phone),
				eq(diningOrders.paymentStatus, 'unpaid'),
				inArray(diningOrders.status, ['pending_payment', 'pending_acceptance', 'new', 'accepted', 'preparing'])
			)
		);
	if (Number(n) >= 3) throw new OrderError('You already have several open orders. Please wait for them to be ready or contact us.');

	// A promo is checked before anything is created, so a bad or used-up code never leaves an order behind.
	const guestEmail = input.guestEmail?.trim() || null;
	const promo = input.promoCode?.trim()
		? await resolveDiningPromo(input.hotelId, input.promoCode, () => new OrderError("That promo code isn't valid for this order."))
		: null;
	if (promo) {
		if (promo.maxPerEmail != null && !guestEmail) throw new OrderError('Enter your email to use this promo code.');
		await db.transaction(async (tx) => {
			try {
				await assertDiningPromoWithinLimits(tx, promo.id, '00000000-0000-0000-0000-000000000000', guestEmail);
			} catch (e) {
				if (e instanceof PromoLimitError) throw new OrderError("That promo code isn't valid for this order.");
				throw e;
			}
		});
	}

	// Dining accepts a takeaway/delivery order before the kitchen sees it; a reservation pre-order is automatic.
	const afterPayment = input.orderType === 'pre_order' ? 'new' : 'pending_acceptance';
	const status = input.payMode === 'online' ? 'pending_payment' : afterPayment;
	const created = await createDiningOrder({
		hotelId: input.hotelId,
		venueId: input.venueId,
		orderType: input.orderType,
		lines: input.lines,
		reservationId,
		guestName: name,
		guestPhone: phone,
		guestEmail: input.guestEmail?.trim() || null,
		remarks: input.remarks?.trim() || null,
		source: 'online',
		pickupAt,
		payMode: input.payMode,
		fulfilment: delivering ? 'delivery' : 'pickup',
		deliveryAddress: delivering ? deliveryAddress : null,
		deliveryFeeCentavos: delivering ? cfg.deliveryFeeCentavos : 0,
		initialStatus: status
	});

	// The promo is taken off the whole order (delivery fee included), like a discount at the till,
	// before any payment: PayMongo charges the reduced total. The limit is checked again under lock.
	if (promo) {
		try {
			await db.transaction(async (tx) => {
				const [o] = await tx.select().from(diningOrders).where(eq(diningOrders.id, created.id)).for('update');
				const d = computeDiningDiscount(o!, 'promo', 0, 1, 1, promoShares(promo, [o!.totalCentavos])[0]!);
				if (d.netCentavos <= 0) throw new OrderError("That promo code can't be used on this order.");
				await redeemDiningPromo(tx, input.hotelId, promo, o!, d.discountCentavos, (m) => new OrderError(m));
				await tx
					.update(diningOrders)
					.set({
						totalCentavos: d.netCentavos,
						vatCentavos: d.netVatCentavos,
						discountVatBeforeCentavos: o!.vatCentavos,
						discountKind: 'promo',
						discountPromoCode: promo.code,
						discountBps: promo.discountBps,
						discountCentavos: d.discountCentavos,
						updatedAt: new Date()
					})
					.where(eq(diningOrders.id, o!.id));
				created.totalCentavos = d.netCentavos;
			});
		} catch (e) {
			// Lost the race for the last use (or the code would cover everything): the order never goes ahead.
			await db
				.update(diningOrders)
				.set({ status: 'cancelled', cancelReason: 'Promo code could not be applied.', updatedAt: new Date() })
				.where(eq(diningOrders.id, created.id));
			throw e;
		}
	}

	// Paying at the restaurant: the order is placed, so confirm we have it now.
	if (status !== 'pending_payment' && input.guestEmail) void sendDiningOrderEmail(created.id, 'confirmation');
	return { ...created, status };
}

// ---------------------------------------------------------------------------
// PayMongo checkout and payment confirmation
// ---------------------------------------------------------------------------

/**
 * Starts (or restarts) the hosted PayMongo checkout for an order awaiting online payment. The
 * session's lines are the order's own snapshotted dishes, so the guest is charged exactly the
 * total they saw (VAT is already inside the prices). Any earlier unpaid session is expired first.
 */
export async function startDiningCheckout(args: {
	hotelId: string;
	orderId: string;
	hotelName: string;
	successUrl: string;
	cancelUrl: string;
}): Promise<{ checkoutUrl: string }> {
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId)))
		.limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (order.status !== 'pending_payment' || order.payMode !== 'online') throw new OrderError('This order is not waiting for online payment.');

	const items = await db.select().from(diningOrderItems).where(eq(diningOrderItems.orderId, order.id)).orderBy(asc(diningOrderItems.sortOrder));
	const addons = items.length
		? await db.select().from(diningOrderItemAddons).where(inArray(diningOrderItemAddons.orderItemId, items.map((i) => i.id)))
		: [];

	const client = await getPaymongoClient(args.hotelId);

	// A payment may already have landed (the webhook could not reach us): the guest goes straight to their paid order.
	const { verifyOrderNow } = await import('./paymongo/verify');
	const already = await verifyOrderNow({ diningOrderId: order.id }, 0).catch(() => null);
	if (already?.paid) return { checkoutUrl: args.successUrl };

	// Expire any earlier unpaid session so only the newest link can be paid.
	const pending = await db
		.select()
		.from(diningPayments)
		.where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.kind, 'payment'), eq(diningPayments.status, 'pending')));
	for (const p of pending) {
		if (p.paymongoCheckoutSessionId) await client.expireCheckoutSession(p.paymongoCheckoutSessionId).catch(() => {});
		await db.update(diningPayments).set({ status: 'expired' }).where(eq(diningPayments.id, p.id));
		await writeAudit({
			hotelId: args.hotelId,
			actor: null,
			action: 'dining_order.checkout_expired',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: { orderId: order.id, paymentId: p.id, sessionId: p.paymongoCheckoutSessionId, reason: 'superseded by a new checkout link' }
		});
	}

	const lineItems = items.map((i) => {
		const extras = addons.filter((a) => a.orderItemId === i.id).map((a) => a.name);
		return {
			currency: 'PHP',
			amount: i.lineTotalCentavos,
			name: `${i.quantity}× ${i.name}`.slice(0, 100),
			description: (extras.length ? extras.join(', ') : 'VAT included').slice(0, 200),
			quantity: 1
		};
	});
	if (order.deliveryFeeCentavos > 0) {
		lineItems.push({
			currency: 'PHP',
			amount: order.deliveryFeeCentavos,
			name: 'Delivery fee',
			description: 'VAT included',
			quantity: 1
		});
	}
	// A promo the order was placed with: each line carries its share of it, so the session still adds
	// up to the reduced total (PayMongo has no negative line).
	if (order.discountKind === 'promo' && order.discountCentavos > 0) {
		const reduced = splitProportional(order.totalCentavos, lineItems.map((l) => l.amount));
		lineItems.forEach((l, i) => {
			l.amount = reduced[i]!;
			l.description = `Promo ${order.discountPromoCode ?? ''} applied`.slice(0, 200);
		});
	}
	const sum = lineItems.reduce((s, l) => s + l.amount, 0);
	if (sum !== order.totalCentavos) throw new OrderError('This order could not be priced for payment. Please contact the restaurant.');

	let session: Awaited<ReturnType<typeof client.createCheckoutSession>>;
	try {
		session = await client.createCheckoutSession({
			billing: { name: order.guestName ?? 'Guest', email: order.guestEmail ?? undefined, phone: order.guestPhone ?? undefined },
			send_email_receipt: false,
			show_description: true,
			show_line_items: true,
			line_items: lineItems,
			payment_method_types: ['gcash', 'card', 'paymaya', 'qrph'],
			description: `Dining · ${args.hotelName}: order ${order.code}`,
			reference_number: order.code,
			success_url: args.successUrl,
			cancel_url: args.cancelUrl,
			metadata: { kind: 'dining', diningOrderId: order.id }
		});
	} catch (e) {
		await writeAudit({
			hotelId: args.hotelId,
			actor: null,
			action: 'dining_order.checkout_failed',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: { orderId: order.id, amountCentavos: order.totalCentavos, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }
		}).catch(() => {});
		throw e;
	}

	const [paymentRow] = await db
		.insert(diningPayments)
		.values({
			hotelId: args.hotelId,
			orderId: order.id,
			kind: 'payment',
			status: 'pending',
			provider: 'paymongo',
			amountCentavos: order.totalCentavos,
			paymongoCheckoutSessionId: session.id
		})
		.returning({ id: diningPayments.id });
	// Keep the session: the worker checks it with PayMongo until it is paid or can no longer be, and the guest
	// gets a link they can always come back to.
	const { recordAttempt, supersedeOpenAttempts } = await import('./paymongo/attempts');
	await supersedeOpenAttempts(args.hotelId, { diningOrderId: order.id }, session.id).catch(() => undefined);
	const attemptId = await recordAttempt({
		hotelId: args.hotelId,
		scope: 'dining',
		diningOrderId: order.id,
		sessionId: session.id,
		amountCentavos: order.totalCentavos
	});
	void import('./email/send-payment-status').then((m) => m.sendPaymentStatusEmail(attemptId, 'tracking'));
	await writeAudit({
		hotelId: args.hotelId,
		actor: null,
		action: 'dining_order.checkout_started',
		entityType: 'dining_order',
		entityId: order.id,
		refCode: order.code,
		after: { orderId: order.id, paymentId: paymentRow?.id ?? null, sessionId: session.id, amountCentavos: order.totalCentavos }
	});
	return { checkoutUrl: session.attributes.checkout_url };
}

/** The hotel a dining checkout event belongs to (for the webhook's per-hotel scoping), or null. */
export async function diningEventHotelId(diningOrderId: string): Promise<string | null> {
	const [o] = await db.select({ hotelId: diningOrders.hotelId }).from(diningOrders).where(eq(diningOrders.id, diningOrderId)).limit(1);
	return o?.hotelId ?? null;
}

/**
 * Records a confirmed PayMongo payment for a dining order (called by the webhook). Idempotent per
 * event. A payment on an order still awaiting payment releases it to the kitchen and is posted to
 * the cash ledger as `dining_revenue`. A payment that lands on an order that was already cancelled
 * or already paid is still recorded (money is never dropped) and flagged for a refund.
 */
export async function confirmDiningPayment(args: {
	eventId: string;
	orderId: string;
	sessionId: string | null;
	paymentId: string | null;
	amountCentavos: number;
	payload: unknown;
}): Promise<{ handled: boolean; confirmed: boolean; needsRefund: boolean; hotelId: string | null; paymentRowId?: string | null }> {
	let reservationConfirmedId: string | null = null;
	const result = await db.transaction(async (tx) => {
		// Idempotent per event, and per PayMongo payment: the same `pay_` ID arriving by the webhook and by the verifier
		// is recorded once.
		const [dup] = await tx
			.select({ id: diningPayments.id })
			.from(diningPayments)
			.where(
				or(
					eq(diningPayments.paymongoEventId, args.eventId),
					args.paymentId ? and(eq(diningPayments.paymongoPaymentId, args.paymentId), eq(diningPayments.status, 'paid')) : undefined
				)
			)
			.limit(1);
		if (dup) return { handled: false, confirmed: false, needsRefund: false, hotelId: null as string | null, paymentRowId: null as string | null, code: null as string | null };

		const [order] = await tx.select().from(diningOrders).where(eq(diningOrders.id, args.orderId)).for('update');
		if (!order) {
			console.error('paymongo webhook: dining order not found', args.orderId);
			return { handled: false, confirmed: false, needsRefund: false, hotelId: null, paymentRowId: null, code: null };
		}

		// Reuse this checkout's pending row, or add one (e.g. a payment on a session we expired).
		const [pending] = args.sessionId
			? await tx.select().from(diningPayments).where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.paymongoCheckoutSessionId, args.sessionId))).limit(1)
			: [];
		const values = {
			status: 'paid',
			paymongoPaymentId: args.paymentId,
			paymongoEventId: args.eventId,
			amountCentavos: args.amountCentavos,
			rawPayload: args.payload as object,
			paidAt: new Date()
		};
		let paymentRowId: string;
		if (pending && pending.status !== 'paid') {
			await tx.update(diningPayments).set(values).where(eq(diningPayments.id, pending.id));
			paymentRowId = pending.id;
		} else {
			const [row] = await tx
				.insert(diningPayments)
				.values({ hotelId: order.hotelId, orderId: order.id, kind: 'payment', provider: 'paymongo', paymongoCheckoutSessionId: args.sessionId, ...values })
				.returning({ id: diningPayments.id });
			paymentRowId = row!.id;
		}

		const [hotel] = await tx.select({ timezone: hotels.timezone }).from(hotels).where(eq(hotels.id, order.hotelId)).limit(1);
		const businessDate = businessDateFor(hotel?.timezone ?? 'Asia/Manila');

		// Post to Finance's Undeposited Funds, as room payments do; a later payout is a transfer to the bank.
		const [settings] = await tx
			.select({ autoPost: financeSettings.autoPostOnlinePayments, undeposited: financeSettings.undepositedAccountId })
			.from(financeSettings)
			.where(eq(financeSettings.hotelId, order.hotelId))
			.limit(1);
		let movementId: string | null = null;
		if (settings?.autoPost && settings.undeposited) {
			try {
				movementId = await recordCashMovement(
					{
						hotelId: order.hotelId,
						businessDate,
						direction: 'in',
						category: 'dining_revenue',
						cashAccountId: settings.undeposited,
						amountCentavos: args.amountCentavos,
						counterpartyType: 'guest',
						counterpartyName: order.guestName,
						sourceType: 'dining_payment',
						sourceId: paymentRowId,
						memo: `Dining ${order.code}: online payment (PayMongo)`
					},
					tx
				);
				await tx.update(diningPayments).set({ cashMovementId: movementId }).where(eq(diningPayments.id, paymentRowId));
			} catch (e) {
				// Never fail a real payment over a bookkeeping post (a closed day, say): log it to reconcile.
				console.error('paymongo webhook: could not post dining cash movement', order.id, e);
			}
		}

		if (order.status !== 'pending_payment') {
			// Cancelled/expired before the payment landed, or paid twice: keep the money, flag a refund.
			const alreadyPaid = order.paymentStatus === 'paid';
			if (!alreadyPaid) {
				await tx
					.update(diningOrders)
					.set({ paymentStatus: 'paid', paymentMethod: 'paymongo', businessDate, cashMovementId: movementId, paidAt: new Date(), updatedAt: new Date() })
					.where(eq(diningOrders.id, order.id));
			}
			console.error('paymongo webhook: dining payment needs a refund', order.id, paymentRowId, order.status);
			return { handled: true, confirmed: false, needsRefund: true, hotelId: order.hotelId, paymentRowId, code: order.code };
		}

		if (args.amountCentavos !== order.totalCentavos) {
			console.warn(`paymongo webhook: dining order ${order.id} paid ${args.amountCentavos}, expected ${order.totalCentavos}`);
		}
		await tx
			.update(diningOrders)
			.set({
				// Takeaway/delivery waits for Dining to accept; a reservation pre-order goes on as before.
				status: order.orderType === 'pre_order' ? 'new' : 'pending_acceptance',
				paymentStatus: 'paid',
				paymentMethod: 'paymongo',
				businessDate,
				cashAccountId: settings?.undeposited ?? null,
				cashMovementId: movementId,
				paidAt: new Date(),
				updatedAt: new Date()
			})
			.where(eq(diningOrders.id, order.id));
		await syncDiningOrderStock(tx, order.hotelId, order.id);

		// A pre-order paid after its party was already seated joins that table's bill now; otherwise it
		// would sit with no table. If the table carries someone else's bill it is left for staff to place.
		if (order.orderType === 'pre_order' && order.reservationId) {
			const [res] = await tx
				.select({ id: diningReservations.id, diningItemId: diningReservations.diningItemId, status: diningReservations.status })
				.from(diningReservations)
				.where(eq(diningReservations.id, order.reservationId))
				.limit(1);
			if (res?.status === 'seated') await attachPreOrdersToCheck(tx, order.hotelId, res, { onOccupied: 'skip' });
			// An online reservation waits as `pending` until its pre-order is paid: this payment confirms it.
			if (res?.status === 'pending') {
				await tx
					.update(diningReservations)
					.set({ status: 'confirmed', updatedAt: new Date() })
					.where(and(eq(diningReservations.id, res.id), eq(diningReservations.status, 'pending')));
				reservationConfirmedId = res.id;
			}
		}
		return { handled: true, confirmed: true, needsRefund: false, hotelId: order.hotelId, paymentRowId, code: order.code };
	});

	if (!result.handled || !result.hotelId) return { handled: result.handled, confirmed: false, needsRefund: false, hotelId: result.hotelId };

	await writeAudit({
		hotelId: result.hotelId,
		actor: null,
		actorKind: 'system',
		action: 'dining_order.paymongo_paid',
		entityType: 'dining_order',
		entityId: args.orderId,
		refCode: result.code,
		after: { orderId: args.orderId, paymentId: result.paymentRowId, amountCentavos: args.amountCentavos, eventId: args.eventId, confirmed: result.confirmed, needsRefund: result.needsRefund }
	});

	if (result.confirmed) {
		const bir = await getBirSettings(result.hotelId).catch(() => null);
		if (bir?.autoIssueReceiptOnPayment) {
			try {
				await issueDiningDocument(result.hotelId, args.orderId, 'official_receipt', null);
			} catch (e) {
				console.warn('paymongo webhook: could not issue dining official receipt', args.orderId, e);
			}
		}
		await sendDiningOrderEmail(args.orderId, 'confirmation').catch((e) => console.error('dining confirmation email failed', args.orderId, e));
		const confirmedId = reservationConfirmedId;
		if (confirmedId) {
			await sendDiningReservationConfirmation(confirmedId).catch((e) => console.error('dining reservation email failed', confirmedId, e));
		}
	}
	return { handled: true, confirmed: result.confirmed, needsRefund: result.needsRefund, hotelId: result.hotelId, paymentRowId: result.paymentRowId };
}

/** Records a declined attempt for staff visibility. It does not touch the order: the guest may retry. */
export async function recordDiningPaymentFailure(args: { eventId: string; orderId: string; sessionId: string | null; paymentId: string | null; amountCentavos: number; payload: unknown }) {
	const [dup] = await db.select({ id: diningPayments.id }).from(diningPayments).where(eq(diningPayments.paymongoEventId, args.eventId)).limit(1);
	if (dup) return;
	const [order] = await db.select({ hotelId: diningOrders.hotelId, code: diningOrders.code }).from(diningOrders).where(eq(diningOrders.id, args.orderId)).limit(1);
	if (!order) return;
	const [row] = await db
		.insert(diningPayments)
		.values({
			hotelId: order.hotelId,
			orderId: args.orderId,
			kind: 'payment',
			status: 'failed',
			provider: 'paymongo',
			amountCentavos: args.amountCentavos,
			paymongoCheckoutSessionId: args.sessionId,
			paymongoPaymentId: args.paymentId,
			paymongoEventId: args.eventId,
			rawPayload: args.payload as object
		})
		.returning({ id: diningPayments.id });
	await writeAudit({
		hotelId: order.hotelId,
		actor: null,
		actorKind: 'system',
		action: 'dining_order.payment_failed',
		entityType: 'dining_order',
		entityId: args.orderId,
		refCode: order.code,
		after: { orderId: args.orderId, paymentId: row?.id ?? null, amountCentavos: args.amountCentavos, eventId: args.eventId }
	});
}

/** Releases online orders whose payment never arrived. Cheap enough to call opportunistically. */
export async function expirePendingDiningOrders(opts: { hotelId?: string; olderThanMinutes?: number; now?: Date } = {}): Promise<number> {
	const cutoff = new Date((opts.now ?? new Date()).getTime() - (opts.olderThanMinutes ?? PENDING_PAYMENT_MINUTES) * 60_000);
	const stale = await db
		.select({ id: diningOrders.id, hotelId: diningOrders.hotelId, createdAt: diningOrders.createdAt })
		.from(diningOrders)
		.where(and(eq(diningOrders.status, 'pending_payment'), lt(diningOrders.createdAt, cutoff), opts.hotelId ? eq(diningOrders.hotelId, opts.hotelId) : undefined));

	let released = 0;
	for (const o of stale) {
		// Ask PayMongo before releasing: the guest may have paid while our webhook was unreachable.
		const { verifyOrderNow } = await import('./paymongo/verify');
		const verified = await verifyOrderNow({ diningOrderId: o.id }, 0, 'hold_sweep').catch(() => null);
		if (verified?.paid) continue;
		if (verified?.unknown && (opts.now ?? new Date()).getTime() - o.createdAt.getTime() < 24 * 60 * 60_000) continue;

		const sessions = await db.transaction(async (tx) => {
			const [locked] = await tx.select().from(diningOrders).where(eq(diningOrders.id, o.id)).for('update');
			if (!locked || locked.status !== 'pending_payment') return null; // paid or cancelled meanwhile
			await tx
				.update(diningOrders)
				.set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: 'Online payment was not completed in time.', updatedAt: new Date() })
				.where(eq(diningOrders.id, o.id));
			const pending = await tx
				.select({ id: diningPayments.id, session: diningPayments.paymongoCheckoutSessionId })
				.from(diningPayments)
				.where(and(eq(diningPayments.orderId, o.id), eq(diningPayments.kind, 'payment'), eq(diningPayments.status, 'pending')));
			if (pending.length) await tx.update(diningPayments).set({ status: 'expired' }).where(inArray(diningPayments.id, pending.map((p) => p.id)));
			await writeAudit({
				tx,
				hotelId: o.hotelId,
				actor: null,
				actorKind: 'system',
				action: 'dining_order.expired',
				entityType: 'dining_order',
				entityId: o.id,
				refCode: locked.code,
				before: { status: 'pending_payment' },
				after: { orderId: o.id, status: 'cancelled', reason: 'Online payment was not completed in time.', expiredPaymentIds: pending.map((p) => p.id) }
			});
			return pending.map((p) => p.session).filter((x): x is string => !!x);
		});
		if (sessions === null) continue;
		released++;
		if (sessions.length) {
			const client = await getPaymongoClient(o.hotelId).catch(() => null);
			for (const s of sessions) await client?.expireCheckoutSession(s).catch(() => {});
		}
	}

	// An online reservation is held `pending` only while its pre-order can still be paid. Past the same
	// window, with no paid order and none still at checkout, the table is freed.
	const freed = await db
		.update(diningReservations)
		.set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
		.where(
			and(
				eq(diningReservations.status, 'pending'),
				eq(diningReservations.source, 'online'),
				lt(diningReservations.createdAt, cutoff),
				opts.hotelId ? eq(diningReservations.hotelId, opts.hotelId) : undefined,
				sql`not exists (select 1 from ${diningOrders} where ${diningOrders.reservationId} = ${diningReservations.id}
					and (${diningOrders.status} = 'pending_payment' or ${diningOrders.paymentStatus} = 'paid'))`
			)
		)
		.returning({ id: diningReservations.id, hotelId: diningReservations.hotelId, code: diningReservations.code });
	for (const r of freed) {
		await writeAudit({
			hotelId: r.hotelId,
			actor: null,
			actorKind: 'system',
			action: 'dining_reservation.expired',
			entityType: 'dining_reservation',
			entityId: r.id,
			refCode: r.code,
			before: { status: 'pending' },
			after: { reservationId: r.id, status: 'cancelled', reason: 'The pre-order was not paid in time.' }
		});
	}
	return released + freed.length;
}

// ---------------------------------------------------------------------------
// The guest's own order: view, cancel, ask to cancel, message
// ---------------------------------------------------------------------------

async function loadGuestOrder(hotelId: string, code: string, token: string) {
	if (!/^[0-9a-f-]{36}$/i.test(token)) return null;
	const [order] = await db
		.select()
		.from(diningOrders)
		.where(and(eq(diningOrders.hotelId, hotelId), eq(diningOrders.code, code.toUpperCase()), eq(diningOrders.accessToken, token)))
		.limit(1);
	return order ?? null;
}

export interface GuestOrderView {
	id: string;
	code: string;
	status: string;
	paymentStatus: string;
	orderType: string;
	payMode: string | null;
	venueTitle: string;
	guestName: string | null;
	remarks: string | null;
	totalCentavos: number;
	vatCentavos: number;
	/** 'delivery' when it is being brought to `deliveryAddress`; the fee is already in `totalCentavos`. */
	fulfilment: 'pickup' | 'delivery';
	deliveryFeeCentavos: number;
	/** A promo taken off the order (already out of `totalCentavos`); null when none. */
	promo: { code: string; discountCentavos: number } | null;
	deliveryAddress: string | null;
	/** Set once staff have sent the delivery out with a rider. */
	riderName: string | null;
	riderPhone: string | null;
	outForDeliveryAt: string | null;
	pickupAt: string | null;
	pickupLocal: { date: string; time: string } | null;
	createdAt: string;
	readyAt: string | null;
	servedAt: string | null;
	cancelRequested: boolean;
	canCancel: boolean;
	canRequestCancel: boolean;
	needsPayment: boolean;
	pickupNote: string | null;
	/** A pre-order not yet released to the kitchen: it is paid/placed but will be started later. */
	held: boolean;
	/** When it will be started (hotel-local), unless the party is seated sooner. Null when not held. */
	releaseLocal: { date: string; time: string } | null;
	items: { id: string; name: string; quantity: number; remarks: string | null; addons: string[]; lineTotalCentavos: number }[];
	messages: { id: string; direction: string; body: string; createdAt: string }[];
	refund: { amountCentavos: number; method: string | null; referenceNo: string | null; at: string } | null;
	receipt: { id: string; formattedNo: string } | null;
}

/** The guest's order by code + access token (never by code alone). */
export async function getOrderForGuest(hotelId: string, timezone: string, code: string, token: string): Promise<GuestOrderView | null> {
	const order = await loadGuestOrder(hotelId, code, token);
	if (!order) return null;
	const [venue] = await db.select({ title: diningItems.title, pickupNote: diningItems.pickupNote, prepMinutes: diningItems.prepMinutes }).from(diningItems).where(eq(diningItems.id, order.diningItemId)).limit(1);
	const [heldRow] = await db.select({ id: diningOrders.id }).from(diningOrders).where(and(eq(diningOrders.id, order.id), heldForReservation)).limit(1);
	let releaseLocal: { date: string; time: string } | null = null;
	if (heldRow && order.reservationId) {
		const [r] = await db.select({ startsAt: diningReservations.startsAt }).from(diningReservations).where(eq(diningReservations.id, order.reservationId)).limit(1);
		if (r) releaseLocal = localParts(new Date(r.startsAt.getTime() - (venue?.prepMinutes ?? 20) * 60_000), timezone);
	}
	const items = await db.select().from(diningOrderItems).where(eq(diningOrderItems.orderId, order.id)).orderBy(asc(diningOrderItems.sortOrder));
	const addons = items.length ? await db.select().from(diningOrderItemAddons).where(inArray(diningOrderItemAddons.orderItemId, items.map((i) => i.id))) : [];
	const messages = await db.select().from(diningOrderMessages).where(eq(diningOrderMessages.orderId, order.id)).orderBy(asc(diningOrderMessages.createdAt));
	const [refund] = await db
		.select()
		.from(diningPayments)
		.where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.kind, 'refund'), eq(diningPayments.status, 'paid')))
		.orderBy(desc(diningPayments.createdAt))
		.limit(1);
	const [receipt] = await db
		.select({ id: documents.id, formattedNo: documents.formattedNo })
		.from(documents)
		.where(and(eq(documents.hotelId, hotelId), eq(documents.diningOrderId, order.id), eq(documents.type, 'official_receipt'), eq(documents.status, 'issued')))
		.limit(1);

	const paid = order.paymentStatus === 'paid';
	const early = order.status === 'pending_payment' || order.status === 'pending_acceptance' || order.status === 'new';
	return {
		id: order.id,
		code: order.code,
		status: order.status,
		paymentStatus: order.paymentStatus,
		orderType: order.orderType,
		payMode: order.payMode,
		venueTitle: venue?.title ?? '',
		guestName: order.guestName,
		remarks: order.remarks,
		totalCentavos: order.totalCentavos,
		vatCentavos: order.vatCentavos,
		fulfilment: order.fulfilment === 'delivery' ? 'delivery' : 'pickup',
		deliveryFeeCentavos: order.deliveryFeeCentavos,
		promo: order.discountKind === 'promo' ? { code: order.discountPromoCode ?? '', discountCentavos: order.discountCentavos } : null,
		deliveryAddress: order.deliveryAddress,
		riderName: order.riderName,
		riderPhone: order.riderPhone,
		outForDeliveryAt: order.outForDeliveryAt?.toISOString() ?? null,
		pickupAt: order.pickupAt?.toISOString() ?? null,
		pickupLocal: order.pickupAt ? localParts(order.pickupAt, timezone) : null,
		createdAt: order.createdAt.toISOString(),
		readyAt: order.readyAt?.toISOString() ?? null,
		servedAt: order.servedAt?.toISOString() ?? null,
		cancelRequested: !!order.cancelRequestedAt,
		// Unpaid and not started: the guest may cancel it themselves.
		canCancel: !paid && early,
		// Paid: ask the restaurant, until the food is ready.
		canRequestCancel: paid && ['pending_acceptance', 'new', 'accepted', 'preparing'].includes(order.status) && !order.cancelRequestedAt,
		needsPayment: order.status === 'pending_payment' && order.payMode === 'online',
		pickupNote: venue?.pickupNote ?? null,
		held: !!heldRow,
		releaseLocal,
		items: items.map((i) => ({
			id: i.id,
			name: i.name,
			quantity: i.quantity,
			remarks: i.remarks,
			addons: addons.filter((a) => a.orderItemId === i.id).map((a) => a.name),
			lineTotalCentavos: i.lineTotalCentavos
		})),
		messages: messages.map((m) => ({ id: m.id, direction: m.direction, body: m.body, createdAt: m.createdAt.toISOString() })),
		refund: refund ? { amountCentavos: refund.amountCentavos, method: refund.method, referenceNo: refund.referenceNo, at: (refund.paidAt ?? refund.createdAt).toISOString() } : null,
		receipt: receipt ?? null
	};
}

/** A guest cancels an order they have not paid for and the kitchen has not started. */
export async function cancelDiningOrderAsGuest(hotelId: string, code: string, token: string): Promise<void> {
	const found = await loadGuestOrder(hotelId, code, token);
	if (!found) throw new OrderError('We could not find that order.');
	const sessions = await db.transaction(async (tx) => {
		const [order] = await tx.select().from(diningOrders).where(eq(diningOrders.id, found.id)).for('update');
		if (!order) throw new OrderError('We could not find that order.');
		if (order.paymentStatus !== 'unpaid') throw new OrderError('This order is paid. Please send a cancellation request instead.');
		if (order.status !== 'pending_payment' && order.status !== 'pending_acceptance' && order.status !== 'new') throw new OrderError('The kitchen has already started this order. Please contact the restaurant.');
		await tx.update(diningOrders).set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: 'Cancelled by the guest.', updatedAt: new Date() }).where(eq(diningOrders.id, order.id));
		await syncDiningOrderStock(tx, hotelId, order.id);
		const pending = await tx
			.select({ id: diningPayments.id, session: diningPayments.paymongoCheckoutSessionId })
			.from(diningPayments)
			.where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.kind, 'payment'), eq(diningPayments.status, 'pending')));
		if (pending.length) await tx.update(diningPayments).set({ status: 'expired' }).where(inArray(diningPayments.id, pending.map((p) => p.id)));
		await writeAudit({
			tx,
			hotelId,
			actor: null,
			actorKind: 'guest',
			action: 'dining_order.guest_cancel',
			entityType: 'dining_order',
			entityId: found.id,
			refCode: order.code,
			before: { status: order.status },
			after: { orderId: found.id, status: 'cancelled', reason: 'Cancelled by the guest.', expiredPaymentIds: pending.map((p) => p.id) }
		});
		return pending.map((p) => p.session).filter((x): x is string => !!x);
	});
	if (sessions.length) {
		const client = await getPaymongoClient(hotelId).catch(() => null);
		for (const s of sessions) await client?.expireCheckoutSession(s).catch(() => {});
	}
}

/** A guest asks the restaurant to cancel an order they already paid for. Staff answer it. */
export async function requestDiningCancellation(hotelId: string, code: string, token: string, note: string): Promise<void> {
	const found = await loadGuestOrder(hotelId, code, token);
	if (!found) throw new OrderError('We could not find that order.');
	if (found.paymentStatus !== 'paid') throw new OrderError('This order has not been paid, so you can cancel it directly.');
	if (!['pending_acceptance', 'new', 'accepted', 'preparing'].includes(found.status)) throw new OrderError('This order is already ready or finished. Please contact the restaurant.');
	if (found.cancelRequestedAt) throw new OrderError('You have already asked to cancel this order. The restaurant will reply here.');
	const text = note.trim().slice(0, 500);
	await db.transaction(async (tx) => {
		await tx.update(diningOrders).set({ cancelRequestedAt: new Date(), cancelRequestNote: text || null, updatedAt: new Date() }).where(eq(diningOrders.id, found.id));
		await tx.insert(diningOrderMessages).values({ hotelId, orderId: found.id, direction: 'guest', body: `Cancellation requested${text ? `: ${text}` : '.'}` });
		await writeAudit({
			tx,
			hotelId,
			actor: null,
			actorKind: 'guest',
			action: 'dining_order.cancel_requested',
			entityType: 'dining_order',
			entityId: found.id,
			refCode: found.code,
			after: { orderId: found.id, note: text, reason: text || null }
		});
	});
}

/** Staff answer a cancellation request: decline it, or approve it (the order is cancelled and a refund is then due). */
export async function respondToDiningCancellation(args: { hotelId: string; orderId: string; approve: boolean; message?: string; actor: Actor }): Promise<void> {
	await db.transaction(async (tx) => {
		const [order] = await tx.select().from(diningOrders).where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId))).for('update');
		if (!order) throw new OrderError('That order could not be found.');
		if (!order.cancelRequestedAt) throw new OrderError('There is no cancellation request on this order.');
		const note = args.message?.trim().slice(0, 500);
		if (args.approve) {
			if (!['pending_acceptance', 'new', 'accepted', 'preparing'].includes(order.status)) throw new OrderError(`A ${order.status} order can't be cancelled.`);
			await tx
				.update(diningOrders)
				.set({ status: 'cancelled', cancelledAt: new Date(), cancelReason: 'Cancelled at the guest\'s request.', cancelRequestedAt: null, updatedAt: new Date() })
				.where(eq(diningOrders.id, order.id));
			await syncDiningOrderStock(tx, args.hotelId, order.id, args.actor?.id ?? null);
		} else {
			await tx.update(diningOrders).set({ cancelRequestedAt: null, updatedAt: new Date() }).where(eq(diningOrders.id, order.id));
		}
		await tx.insert(diningOrderMessages).values({
			hotelId: args.hotelId,
			orderId: order.id,
			direction: 'staff',
			authorUserId: args.actor?.id ?? null,
			body: note || (args.approve ? 'Your order has been cancelled. We will arrange your refund.' : 'We are unable to cancel this order as it is already being prepared.')
		});
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor,
			action: args.approve ? 'dining_order.cancel_approved' : 'dining_order.cancel_declined',
			entityType: 'dining_order',
			entityId: args.orderId,
			refCode: order.code,
			after: { orderId: order.id, message: note || null }
		});
	});
}

export async function postGuestMessage(hotelId: string, code: string, token: string, body: string): Promise<void> {
	const order = await loadGuestOrder(hotelId, code, token);
	if (!order) throw new OrderError('We could not find that order.');
	const text = body.trim();
	if (!text) throw new OrderError('Type a message first.');
	if (text.length > 1000) throw new OrderError('Please keep messages under 1,000 characters.');
	const [{ n } = { n: 0 }] = await db
		.select({ n: sql<number>`count(*)` })
		.from(diningOrderMessages)
		.where(and(eq(diningOrderMessages.orderId, order.id), eq(diningOrderMessages.direction, 'guest'), sql`${diningOrderMessages.createdAt} > now() - interval '1 hour'`));
	if (Number(n) >= 10) throw new OrderError('That is a lot of messages in a short time. Please wait a little.');
	await db.transaction(async (tx) => {
		await tx.insert(diningOrderMessages).values({ hotelId, orderId: order.id, direction: 'guest', body: text });
		await writeAudit({
			tx,
			hotelId,
			actor: null,
			actorKind: 'guest',
			action: 'dining_order.message',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: { orderId: order.id, direction: 'guest', preview: text.slice(0, 200) }
		});
	});
}

export async function postStaffMessage(args: { hotelId: string; orderId: string; body: string; actor: Actor }): Promise<void> {
	const text = args.body.trim();
	if (!text) throw new OrderError('Type a message first.');
	if (text.length > 1000) throw new OrderError('Please keep messages under 1,000 characters.');
	const [order] = await db.select({ id: diningOrders.id, code: diningOrders.code }).from(diningOrders).where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId))).limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	await db.transaction(async (tx) => {
		await tx.insert(diningOrderMessages).values({ hotelId: args.hotelId, orderId: order.id, direction: 'staff', body: text, authorUserId: args.actor?.id ?? null });
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor,
			action: 'dining_order.message',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: { orderId: order.id, direction: 'staff', preview: text.slice(0, 200) }
		});
	});
}

export async function listOrderMessages(hotelId: string, orderId: string) {
	return db.select().from(diningOrderMessages).where(and(eq(diningOrderMessages.hotelId, hotelId), eq(diningOrderMessages.orderId, orderId))).orderBy(asc(diningOrderMessages.createdAt));
}

/** Staff opened the thread: mark the guest's messages as read. */
export async function markGuestMessagesRead(hotelId: string, orderId: string): Promise<void> {
	await db
		.update(diningOrderMessages)
		.set({ readAt: new Date() })
		.where(and(eq(diningOrderMessages.hotelId, hotelId), eq(diningOrderMessages.orderId, orderId), eq(diningOrderMessages.direction, 'guest'), sql`${diningOrderMessages.readAt} is null`));
}

// ---------------------------------------------------------------------------
// Manual refund
// ---------------------------------------------------------------------------

/**
 * Records a refund the restaurant has already sent back to the guest (outside the app: PayMongo's
 * dashboard, GCash, a bank transfer or cash) with its reference and an optional photo of the receipt.
 * Posts a cash-out to the ledger (category `refund`) and tells the guest on their tracking page. No
 * money moves automatically. The refund can't exceed what was paid.
 */
export async function recordDiningRefund(args: {
	hotelId: string;
	orderId: string;
	amountCentavos: number;
	method: RefundMethod;
	referenceNo?: string | null;
	note?: string | null;
	proofUrl?: string | null;
	actor: Actor;
}): Promise<{ refundedCentavos: number; fullyRefunded: boolean }> {
	if (!(REFUND_METHODS as readonly string[]).includes(args.method)) throw new OrderError('Choose how the refund was sent.');
	if (!Number.isInteger(args.amountCentavos) || args.amountCentavos <= 0) throw new OrderError('Enter the refund amount.');

	const [order] = await db.select().from(diningOrders).where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId))).limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	if (order.paymentStatus !== 'paid') throw new OrderError('Only a paid order can be refunded.');

	const prior = await db
		.select({ amount: diningPayments.amountCentavos })
		.from(diningPayments)
		.where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.kind, 'refund'), eq(diningPayments.status, 'paid')));
	const alreadyRefunded = prior.reduce((s, r) => s + r.amount, 0);
	const refundable = order.totalCentavos - alreadyRefunded;
	if (args.amountCentavos > refundable) throw new OrderError(`At most ${peso(refundable)} can still be refunded on this order.`);

	const [hotel] = await db.select({ timezone: hotels.timezone }).from(hotels).where(eq(hotels.id, args.hotelId)).limit(1);
	const businessDate = businessDateFor(hotel?.timezone ?? 'Asia/Manila');
	const { cashAccountId, shiftId } = await refundAccountFor(args.hotelId, order, args.method);

	const result = await db.transaction(async (tx) => {
		const [locked] = await tx.select().from(diningOrders).where(eq(diningOrders.id, order.id)).for('update');
		if (!locked || locked.paymentStatus !== 'paid') throw new OrderError('Only a paid order can be refunded.');

		const [row] = await tx
			.insert(diningPayments)
			.values({
				hotelId: args.hotelId,
				orderId: order.id,
				kind: 'refund',
				status: 'paid',
				provider: 'manual',
				method: args.method,
				amountCentavos: args.amountCentavos,
				referenceNo: args.referenceNo?.trim() || null,
				proofUrl: args.proofUrl ?? null,
				note: args.note?.trim() || null,
				createdByUserId: args.actor?.id ?? null,
				paidAt: new Date()
			})
			.returning({ id: diningPayments.id });

		const movementId = await recordCashMovement(
			{
				hotelId: args.hotelId,
				businessDate,
				direction: 'out',
				category: 'refund',
				cashAccountId,
				amountCentavos: args.amountCentavos,
				counterpartyType: 'guest',
				counterpartyName: order.guestName,
				sourceType: 'dining_refund',
				sourceId: row!.id,
				shiftId,
				memo: `Dining ${order.code}: refund via ${METHOD_LABEL[args.method]}${args.referenceNo ? ` (ref ${args.referenceNo.trim()})` : ''}`,
				actor: args.actor
			},
			tx
		);
		await tx.update(diningPayments).set({ cashMovementId: movementId }).where(eq(diningPayments.id, row!.id));

		const full = alreadyRefunded + args.amountCentavos >= order.totalCentavos;
		await tx
			.update(diningOrders)
			.set({ paymentStatus: full ? 'refunded' : 'paid', cancelRequestedAt: null, updatedAt: new Date() })
			.where(eq(diningOrders.id, order.id));
		await tx.insert(diningOrderMessages).values({
			hotelId: args.hotelId,
			orderId: order.id,
			direction: 'staff',
			authorUserId: args.actor?.id ?? null,
			body: `We have sent your refund of ${peso(args.amountCentavos)} via ${METHOD_LABEL[args.method]}${args.referenceNo?.trim() ? ` (reference ${args.referenceNo.trim()})` : ''}.`
		});
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor,
			action: 'dining_order.refund',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			after: {
				orderId: order.id,
				refundId: row!.id,
				cashMovementId: movementId,
				amountCentavos: args.amountCentavos,
				method: args.method,
				referenceNo: args.referenceNo ?? null,
				fullyRefunded: full
			}
		});
		return { full, refundId: row!.id };
	});
	return { refundedCentavos: alreadyRefunded + args.amountCentavos, fullyRefunded: result.full };
}

/** Where refunded money leaves from: the drawer for cash (needs an open shift), otherwise the account it came into. */
async function refundAccountFor(
	hotelId: string,
	order: { paymentMethod: string | null; cashAccountId: string | null },
	method: RefundMethod
): Promise<{ cashAccountId: string; shiftId: string | null }> {
	if (method === 'cash') {
		// Out of the till that took the money, not whichever drawer dining points at today —
		// otherwise an order paid before the dining drawer existed refunds from a till that
		// never held its cash. Dining's drawer only stands in when the order carries none.
		const paidInto = order.paymentMethod === 'cash' ? order.cashAccountId : null;
		const acct = await resolvePaymentAccount(hotelId, 'cash', paidInto ?? (await diningDrawerId(hotelId)));
		return { cashAccountId: acct.cashAccountId, shiftId: acct.shiftId };
	}
	if (order.cashAccountId && order.paymentMethod !== 'cash') return { cashAccountId: order.cashAccountId, shiftId: null };
	return { cashAccountId: (await resolvePaymentAccount(hotelId, 'card', null, 'dining')).cashAccountId, shiftId: null };
}

/**
 * A Senior Citizen / PWD discount on an order that was already paid in full (a table pre-order paid
 * ahead, online or at the desk; or any paid order whose guest shows their ID late). The order is
 * re-priced exactly as at the till (`computeDiningDiscount`), the difference goes back to the guest as
 * a refund (cash movement out, category `refund`, from where the money came in), and the issued
 * receipt / invoice is cancelled and issued again at the discounted price. Managers only (the action
 * checks). The discount is dated today (`discount_business_date`), the day of its refund.
 */
export async function applyDiscountAfterPayment(args: {
	hotelId: string;
	orderId: string;
	claimants: DiningClaimant[];
	diners: number;
	method: RefundMethod;
	referenceNo?: string | null;
	actor: Actor;
}): Promise<{ refundCentavos: number; netCentavos: number; documents: string[]; documentError: string | null }> {
	if (!(REFUND_METHODS as readonly string[]).includes(args.method)) throw new OrderError('Choose how the difference goes back.');
	const [hotel] = await db.select({ timezone: hotels.timezone, config: hotels.config }).from(hotels).where(eq(hotels.id, args.hotelId)).limit(1);
	if (!hotel) throw new OrderError('Hotel not found.');
	const rule = resolveDiningDiscount(hotel.config, { kind: 'sc_pwd', claimants: args.claimants, diners: args.diners });

	const [order] = await db.select().from(diningOrders).where(and(eq(diningOrders.id, args.orderId), eq(diningOrders.hotelId, args.hotelId))).limit(1);
	if (!order) throw new OrderError('That order could not be found.');
	const check = (o: typeof order) => {
		if (o.status === 'cancelled') throw new OrderError('A cancelled order cannot be discounted.');
		if (o.paymentStatus !== 'paid') throw new OrderError('Only a paid order can be discounted this way. Give the discount when taking payment.');
		if (o.discountKind) throw new OrderError('This order already has a discount.');
	};
	check(order);
	const [refunded] = await db.select({ id: diningPayments.id }).from(diningPayments).where(and(eq(diningPayments.orderId, order.id), eq(diningPayments.kind, 'refund'))).limit(1);
	if (refunded) throw new OrderError('This order already had a refund, so it can\'t be re-priced. Record any further correction as a refund.');

	const businessDate = businessDateFor(hotel.timezone);
	const { cashAccountId, shiftId } = await refundAccountFor(args.hotelId, order, args.method);
	const referenceNo = args.referenceNo?.trim() || null;

	const done = await db.transaction(async (tx) => {
		const [locked] = await tx.select().from(diningOrders).where(eq(diningOrders.id, order.id)).for('update');
		check(locked!);
		const d = computeDiningDiscount(locked!, 'sc_pwd', rule.bps, rule.claimants.length, rule.diners);
		const refundCentavos = locked!.totalCentavos - d.netCentavos;
		if (refundCentavos <= 0) throw new OrderError('There is nothing to take off this order.');

		await tx
			.update(diningOrders)
			.set({
				totalCentavos: d.netCentavos,
				vatCentavos: d.netVatCentavos,
				discountKind: 'sc_pwd',
				discountBps: rule.bps,
				discountCentavos: d.discountCentavos,
				discountVatRemovedCentavos: d.vatRemovedCentavos,
				discountVatBeforeCentavos: locked!.vatCentavos,
				discountClaimants: rule.claimants,
				discountDiners: rule.diners,
				discountBusinessDate: businessDate,
				updatedAt: new Date()
			})
			.where(eq(diningOrders.id, order.id));

		const [row] = await tx
			.insert(diningPayments)
			.values({
				hotelId: args.hotelId,
				orderId: order.id,
				// Its own kind: the order total is already net of it, so the usual refund limits
				// ("at most the total minus what was refunded") must not count it a second time.
				kind: 'discount_refund',
				status: 'paid',
				provider: 'manual',
				method: args.method,
				amountCentavos: refundCentavos,
				referenceNo,
				note: 'Senior / PWD discount after payment',
				createdByUserId: args.actor?.id ?? null,
				paidAt: new Date()
			})
			.returning({ id: diningPayments.id });
		const movementId = await recordCashMovement(
			{
				hotelId: args.hotelId,
				businessDate,
				direction: 'out',
				category: 'refund',
				cashAccountId,
				amountCentavos: refundCentavos,
				counterpartyType: 'guest',
				counterpartyName: order.guestName,
				sourceType: 'dining_refund',
				sourceId: row!.id,
				shiftId,
				memo: `Dining ${order.code}: SC/PWD discount after payment, refund via ${METHOD_LABEL[args.method]}${referenceNo ? ` (ref ${referenceNo})` : ''}`,
				actor: args.actor
			},
			tx
		);
		await tx.update(diningPayments).set({ cashMovementId: movementId }).where(eq(diningPayments.id, row!.id));
		await tx.insert(diningOrderMessages).values({
			hotelId: args.hotelId,
			orderId: order.id,
			direction: 'staff',
			authorUserId: args.actor?.id ?? null,
			body: `Your Senior / PWD discount is applied. We have sent back ${peso(refundCentavos)} via ${METHOD_LABEL[args.method]}${referenceNo ? ` (reference ${referenceNo})` : ''}.`
		});
		await writeAudit({
			tx,
			hotelId: args.hotelId,
			actor: args.actor,
			action: 'dining_order.discount_after_payment',
			entityType: 'dining_order',
			entityId: order.id,
			refCode: order.code,
			before: { totalCentavos: locked!.totalCentavos, vatCentavos: locked!.vatCentavos },
			after: {
				orderId: order.id,
				totalCentavos: d.netCentavos,
				discountKind: 'sc_pwd',
				discountBps: rule.bps,
				discountCentavos: d.discountCentavos,
				discountVatRemovedCentavos: d.vatRemovedCentavos,
				discountClaimants: rule.claimants,
				discountDiners: rule.diners,
				refundId: row!.id,
				cashMovementId: movementId,
				amountCentavos: refundCentavos,
				method: args.method,
				referenceNo
			}
		});
		return { refundCentavos, netCentavos: d.netCentavos };
	});

	// The receipt in force said the full price: cancel it (serial kept, BIR) and issue it again at the
	// discounted price, which prints the "Less: Senior / PWD" lines. The refund stands either way.
	const issued = await listDiningOrderDocuments(args.hotelId, order.id).catch(() => []);
	const reissued: string[] = [];
	let documentError: string | null = null;
	for (const type of ['invoice', 'official_receipt'] as const) {
		const old = issued.find((x) => x.type === type);
		if (!old) continue;
		try {
			await cancelDocument(args.hotelId, old.id, 'Re-issued: Senior / PWD discount given after payment', args.actor);
			reissued.push((await issueDiningDocument(args.hotelId, order.id, type, args.actor)).formattedNo);
		} catch (e) {
			console.warn('applyDiscountAfterPayment: could not re-issue', type, order.id, e);
			documentError = e instanceof Error ? e.message : 'The receipt could not be issued again.';
		}
	}
	return { ...done, documents: reissued, documentError };
}

// Re-exported so the webhook and pages share one place for the finance error type.
export { FinanceError };
