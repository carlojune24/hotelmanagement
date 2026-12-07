import type { PricedOrderInput } from './discount-fields.svelte';

/** An order as the discount picker prices it: at its full price, with the promo it already holds.
 *  The full-price fields are optional so a caller without them falls back to the stored totals. */
export function pricedInput(o: {
	totalCentavos: number;
	vatCentavos: number;
	discountPromoCode?: string | null;
	promoBps?: number | null;
	promoDiscountCentavos?: number;
	discountVatBeforeCentavos?: number | null;
	fullTotalCentavos?: number;
	fullVatCentavos?: number;
}): PricedOrderInput {
	const promo = o.promoDiscountCentavos ?? 0;
	return {
		totalCentavos: o.fullTotalCentavos ?? o.totalCentavos + (o.discountPromoCode ? promo : 0),
		vatCentavos: o.fullVatCentavos ?? (o.discountPromoCode ? (o.discountVatBeforeCentavos ?? o.vatCentavos) : o.vatCentavos),
		held: o.discountPromoCode ? { code: o.discountPromoCode, bps: o.promoBps ?? null, centavos: promo } : null
	};
}
