import { and, eq, isNull } from 'drizzle-orm';
import type { db } from './db/index';
import { promoRedemptions, type DiningOrder, type PromoCode } from './db/schema/index';
import { PromoLimitError, assertDiningPromoWithinLimits, findRedeemablePromoCode } from './promo-codes';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Promo codes on a dining check (Promos page, "Applies to" Dining or Both). The discount itself is
 * worked out like the staff discount (`lib/dining-discount.ts`); this module is the promo-only
 * part: checking the code, recording the use, and taking it back when the payment or room charge
 * is voided. Errors are thrown as `make(message)` so each caller keeps its own error type.
 */

/** The code, if it is active, in its dates and set to Dining or Both; otherwise throws. */
export async function resolveDiningPromo(
	hotelId: string,
	rawCode: string | null | undefined,
	make: (msg: string) => Error
): Promise<PromoCode> {
	const promo = rawCode ? await findRedeemablePromoCode(hotelId, rawCode, new Date(), 'dining') : null;
	if (!promo) throw make("That promo code isn't valid for dining. Check it's active and set to Dining or Both.");
	return promo;
}

/** Inside the payment / room-charge transaction: checks the code's limit, then records the use. */
export async function redeemDiningPromo(
	tx: Tx,
	hotelId: string,
	promo: PromoCode,
	order: Pick<DiningOrder, 'id' | 'checkId' | 'guestEmail'>,
	discountCentavos: number,
	make: (msg: string) => Error
): Promise<void> {
	try {
		await assertDiningPromoWithinLimits(tx, promo.id, order.checkId ?? order.id, order.guestEmail);
	} catch (e) {
		if (e instanceof PromoLimitError) throw make(e.message);
		throw e;
	}
	await tx.insert(promoRedemptions).values({
		hotelId,
		promoCodeId: promo.id,
		diningOrderId: order.id,
		code: promo.code,
		discountCentavos,
		folioChargeId: null
	});
}

/**
 * A promo the guest typed when placing an online order: it is part of the order's price from the
 * start (PayMongo charges the reduced total), not something given at the till. Voiding a later
 * payment or room charge keeps it, unlike a discount given at settle.
 */
export const isPlacementPromo = (o: Pick<DiningOrder, 'source' | 'discountKind'>) =>
	o.source === 'online' && o.discountKind === 'promo';

/** The columns that put a discounted order back to its full price (and no discount). */
export function fullPriceFields(o: Pick<DiningOrder, 'totalCentavos' | 'vatCentavos' | 'discountCentavos' | 'discountVatRemovedCentavos' | 'discountVatBeforeCentavos'>) {
	return {
		totalCentavos: o.totalCentavos + o.discountCentavos + o.discountVatRemovedCentavos,
		vatCentavos: o.discountVatBeforeCentavos ?? o.vatCentavos,
		discountVatBeforeCentavos: null,
		discountKind: null,
		discountPromoCode: null,
		discountBps: null,
		discountCentavos: 0,
		discountVatRemovedCentavos: 0,
		discountClaimants: null,
		discountDiners: null
	};
}

/** Gives a promo use back when the order's payment or room charge is voided. */
export async function voidDiningPromoUse(
	tx: Tx | typeof db,
	orderId: string,
	actorId: string | null,
	reason: string
): Promise<void> {
	await tx
		.update(promoRedemptions)
		.set({ voidedAt: new Date(), voidedByUserId: actorId, voidReason: reason })
		.where(and(eq(promoRedemptions.diningOrderId, orderId), isNull(promoRedemptions.voidedAt)));
}
