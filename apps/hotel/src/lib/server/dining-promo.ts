import { and, eq, isNull } from 'drizzle-orm';
import type { db } from './db/index';
import { promoRedemptions, type DiningOrder, type PromoCode } from './db/schema/index';
import { priceDiningOrders, type DiningClaimant, type DiningKindTerms, type HeldPromo, type PricedDiningOrder } from '$lib/dining-discount';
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

/** What the order costs with no discount at all (its totals are stored net of them). */
export const fullPrice = (o: Pick<DiningOrder, 'totalCentavos' | 'vatCentavos' | 'discountCentavos' | 'discountVatRemovedCentavos' | 'promoDiscountCentavos' | 'discountVatBeforeCentavos'>) => ({
	totalCentavos: o.totalCentavos + o.discountCentavos + o.discountVatRemovedCentavos + o.promoDiscountCentavos,
	vatCentavos: o.discountVatBeforeCentavos ?? o.vatCentavos
});

/** The promo already on an order, to be taken again when it is re-priced; null when none. */
export const heldPromoOf = (o: Pick<DiningOrder, 'discountPromoCode' | 'promoBps' | 'promoDiscountCentavos'>): HeldPromo | null =>
	o.discountPromoCode ? { bps: o.promoBps, centavos: o.promoDiscountCentavos } : null;

/** Senior / PWD or staff chosen at the till, with the claimants' names (for the order's snapshot). */
export type KindChoice = { kind: 'sc_pwd' | 'staff'; bps: number; claimants: DiningClaimant[]; diners: number };
export const kindTerms = (k: KindChoice | null): DiningKindTerms | null =>
	k ? { kind: k.kind, bps: k.bps, claimants: k.claimants.length, diners: k.diners } : null;

/**
 * The order's columns for a price from `priceDiningOrders`. `promo` is a promo given now; without it
 * the order keeps the promo it held (if any).
 */
export function pricedFields(
	o: DiningOrder,
	r: PricedDiningOrder,
	kind: KindChoice | null,
	promo: Pick<PromoCode, 'code' | 'discountType' | 'discountBps'> | null
) {
	const any = r.kind != null || r.promoCentavos > 0;
	const promoCode = promo?.code ?? (r.promoCentavos > 0 ? o.discountPromoCode : null);
	return {
		totalCentavos: r.netCentavos,
		vatCentavos: r.netVatCentavos,
		discountVatBeforeCentavos: any ? fullPrice(o).vatCentavos : null,
		discountKind: kind?.kind ?? null,
		discountBps: kind?.bps ?? null,
		discountCentavos: r.kind?.discountCentavos ?? 0,
		discountVatRemovedCentavos: r.kind?.vatRemovedCentavos ?? 0,
		discountClaimants: kind?.kind === 'sc_pwd' ? kind.claimants : null,
		discountDiners: kind?.kind === 'sc_pwd' ? kind.diners : null,
		discountPromoCode: promoCode,
		promoDiscountCentavos: promoCode ? r.promoCentavos : 0,
		promoBps: promo ? (promo.discountType === 'percentage' ? promo.discountBps : null) : promoCode ? o.promoBps : null,
		promoPlaced: promo ? false : promoCode ? o.promoPlaced : false
	};
}

/**
 * When a payment or room charge is voided, the discounts given with it go: back to the full price.
 * A promo the online order was placed with is part of its price, so it is taken again on the full price.
 */
export function undoTillDiscountFields(o: DiningOrder) {
	const keep = o.promoPlaced ? heldPromoOf(o) : null;
	const [r] = priceDiningOrders([{ ...fullPrice(o), held: keep }], null, null);
	return pricedFields(keep ? o : { ...o, discountPromoCode: null }, r!, null, null);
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
