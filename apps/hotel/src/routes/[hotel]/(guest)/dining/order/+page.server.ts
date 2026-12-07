import { error, fail, redirect } from '@sveltejs/kit';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import { diningItems } from '$lib/server/db/schema/index';
import { loadVenueMenu } from '$lib/server/dining-menu';
import { OrderError } from '$lib/server/dining-orders';
import { loadOnlineOrderingConfig, placeOnlineOrder, startDiningCheckout } from '$lib/server/dining-online';
import { getReservationForGuest } from '$lib/server/dining-reservations';
import { FinanceError } from '$lib/server/finance/shared';
import { findRedeemablePromoCode } from '$lib/server/promo-codes';
import { promoGuessByIp, tooManyMessage } from '$lib/server/auth/rate-limit';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	const hotelId = locals.hotel!.id;
	const timezone = locals.hotel!.timezone;

	const candidates = await db
		.select({ id: diningItems.id, title: diningItems.title })
		.from(diningItems)
		.where(and(eq(diningItems.hotelId, hotelId), eq(diningItems.isActive, true), eq(diningItems.onlineOrdersEnabled, true)))
		.orderBy(asc(diningItems.sortOrder), asc(diningItems.title));

	// Only venues that are really open for ordering (hours set, a way to pay).
	const venues: { id: string; title: string }[] = [];
	for (const v of candidates) if ((await loadOnlineOrderingConfig(hotelId, v.id))?.enabled) venues.push(v);

	// A pre-order arrives from the guest's own reservation ticket and is tied to that venue. It only
	// needs online payment, so it works even where takeaway ordering is switched off.
	const resCode = url.searchParams.get('reservation');
	const resToken = url.searchParams.get('t');
	let reservation: {
		code: string;
		token: string;
		venueTitle: string;
		local: { date: string; time: string };
		startsAt: string;
		guestName: string;
		guestPhone: string | null;
		guestEmail: string | null;
	} | null = null;
	let venue: { id: string; title: string } | undefined = venues.find((v) => v.id === url.searchParams.get('venue')) ?? venues[0];
	if (resCode && resToken) {
		const r = await getReservationForGuest(hotelId, timezone, resCode, resToken);
		if (r && (r.status === 'confirmed' || r.status === 'pending')) {
			const resCfg = await loadOnlineOrderingConfig(hotelId, r.venueId);
			if (resCfg?.preOrderEnabled) {
				venue = { id: r.venueId, title: resCfg.title };
				reservation = {
					code: r.code,
					token: resToken,
					venueTitle: r.venueTitle,
					local: r.local,
					startsAt: r.startsAt.toISOString(),
					// Proven by the ticket token; the guest typed these themselves when booking.
					guestName: r.guestName,
					guestPhone: r.guestPhone,
					guestEmail: r.guestEmail
				};
			}
		}
	}
	if (!venue) error(404, 'Online ordering is not available.');

	const cfg = (await loadOnlineOrderingConfig(hotelId, venue.id))!;
	const menu = await loadVenueMenu(hotelId, venue.id);

	return {
		venues,
		venue,
		reservation,
		cfg: {
			// Null when only table pre-orders are on; the page uses these for takeaway pickup only.
			orderOpen: cfg.orderOpen ?? '',
			orderClose: cfg.orderClose ?? '',
			prepMinutes: cfg.prepMinutes,
			orderAheadDays: cfg.orderAheadDays,
			pickupNote: cfg.pickupNote,
			canPayOnline: cfg.canPayOnline,
			canPayAtVenue: cfg.canPayAtVenue,
			// What the guest is shown; the server re-reads both when the order is placed.
			deliveryEnabled: cfg.deliveryEnabled,
			deliveryFeeCentavos: cfg.deliveryFeeCentavos
		},
		timezone,
		nowIso: new Date().toISOString(),
		menu: {
			categories: menu.categories.map((c) => ({ id: c.id, name: c.name })),
			items: menu.items
				.filter((i) => i.isActive)
				.map((i) => ({
					id: i.id,
					name: i.name,
					description: i.description,
					imageUrl: i.imageUrl,
					priceCentavos: i.priceCentavos,
					isAvailable: i.isAvailable,
					categoryId: i.categoryId,
					addonGroupIds: i.addonGroupIds
				})),
			groups: menu.groups.map((g) => ({
				id: g.id,
				name: g.name,
				minChoices: g.minChoices,
				maxChoices: g.maxChoices,
				setsPrice: g.setsPrice,
				addons: g.addons.map((a) => ({ id: a.id, name: a.name, priceCentavos: a.priceCentavos, isAvailable: a.isAvailable }))
			}))
		}
	};
};

const lineSchema = z.object({
	menuItemId: z.string().uuid(),
	quantity: z.number().int().min(1).max(50),
	remarks: z.string().max(300).optional(),
	addonIds: z.array(z.string().uuid()).max(30).optional()
});

const placeSchema = z.object({
	venueId: z.string().uuid(),
	orderType: z.enum(['takeaway', 'pre_order']),
	date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
	time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
	reservation: z.object({ code: z.string().min(3).max(20), token: z.string().min(10).max(60) }).optional(),
	guestName: z.string().trim().min(1, 'Please enter your name.').max(120),
	guestPhone: z.string().trim().min(5, 'Please enter a mobile number we can reach.').max(40),
	guestEmail: z.union([z.literal(''), z.string().trim().email('That email address looks off.')]).optional(),
	remarks: z.string().trim().max(500).optional(),
	payMode: z.enum(['online', 'venue']),
	fulfilment: z.enum(['pickup', 'delivery']).optional(),
	deliveryAddress: z.string().trim().max(300).optional(),
	lines: z.array(lineSchema).min(1, 'Add at least one item to your order.').max(40),
	promoCode: z.string().trim().max(40).optional(),
	website: z.string().max(200).optional()
});

/** One bucket per hotel + visitor, shared with room checkout's guessing brake (only failed tries count). */
function promoKey(event: Parameters<Actions['place']>[0]): string {
	try {
		return `${event.locals.hotel!.id}|${event.getClientAddress()}`;
	} catch {
		return `${event.locals.hotel!.id}|unknown`; // no client address (some adapters/tests)
	}
}

export const actions: Actions = {
	/** "Apply" on the promo field: the code's terms, so the page can show the new total. The order
	 *  itself re-checks the code (and its limits) when it is placed. */
	promo: async (event) => {
		const key = promoKey(event);
		const wait = promoGuessByIp.retryAfter(key);
		if (wait > 0) return fail(429, { promoError: tooManyMessage(wait) });
		const code = String((await event.request.formData()).get('code') ?? '').slice(0, 40);
		const p = code.trim() ? await findRedeemablePromoCode(event.locals.hotel!.id, code, new Date(), 'dining') : null;
		if (!p) {
			if (code.trim()) promoGuessByIp.recordFailure(key);
			return fail(400, { promoError: "That promo code isn't valid for dining orders." });
		}
		return {
			promo: {
				code: p.code,
				discountType: p.discountType,
				discountBps: p.discountBps,
				discountAmountCentavos: p.discountAmountCentavos,
				needsEmail: p.maxPerEmail != null
			}
		};
	},

	place: async (event) => {
		const { locals, request, params, url } = event;
		const hotel = locals.hotel!;
		const raw = String((await request.formData()).get('payload') ?? '');
		let json: unknown;
		try {
			json = JSON.parse(raw);
		} catch {
			return fail(400, { error: 'Your order could not be read. Please try again.' });
		}
		const parsed = placeSchema.safeParse(json);
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Please check your order and try again.' });
		const d = parsed.data;
		// Honeypot: a real visitor never fills this field.
		if (d.website) return fail(400, { error: 'Something went wrong. Please try again.' });
		if (d.promoCode) {
			const wait = promoGuessByIp.retryAfter(promoKey(event));
			if (wait > 0) return fail(429, { error: tooManyMessage(wait) });
		}

		let placed;
		try {
			placed = await placeOnlineOrder({
				hotelId: hotel.id,
				venueId: d.venueId,
				timezone: hotel.timezone,
				orderType: d.orderType,
				date: d.date,
				time: d.time,
				reservation: d.reservation,
				guestName: d.guestName,
				guestPhone: d.guestPhone,
				guestEmail: d.guestEmail || null,
				remarks: d.remarks || null,
				payMode: d.payMode,
				fulfilment: d.fulfilment,
				deliveryAddress: d.deliveryAddress || null,
				lines: d.lines,
				promoCode: d.promoCode || null
			});
		} catch (e) {
			if (e instanceof OrderError || e instanceof FinanceError) return fail(409, { error: e.message });
			throw e;
		}

		const track = `/${params.hotel}/dining/order/${placed.code}?t=${placed.accessToken}`;
		// Paying at the restaurant: nothing to pay now. The order waits for Dining to accept it (or, for a
		// reservation pre-order, is already placed), and the order page shows where it stands.
		if (placed.status !== 'pending_payment') redirect(303, track);

		try {
			const { checkoutUrl } = await startDiningCheckout({
				hotelId: hotel.id,
				orderId: placed.id,
				hotelName: hotel.name,
				successUrl: `${url.origin}${track}&paid=1`,
				cancelUrl: `${url.origin}${track}&cancelled=1`
			});
			redirect(303, checkoutUrl);
		} catch (e) {
			if (e && typeof e === 'object' && 'status' in e && 'location' in e) throw e; // the redirect above
			console.error('dining checkout could not be started', placed.code, e);
			// The order exists and is waiting for payment: the order page offers "Pay now" to try again.
			redirect(303, `${track}&payerror=1`);
		}
	}
};
