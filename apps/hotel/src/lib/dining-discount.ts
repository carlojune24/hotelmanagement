import { computeScPwdDiscount } from './sc-pwd-discount';
import { splitProportional } from './room-split';

/**
 * Dining discounts taken at settle. Shared by the server (which applies them) and the Settle dialog
 * (which previews them), so both get the same centavos. Always worked out per order, then summed.
 *
 * - `sc_pwd`: Senior Citizen / PWD (RA 9994 / RA 10754). Only the qualifying diners' share of the
 *   order (`claimants` of `diners`) gets it: that share's VAT is removed (it becomes VAT-exempt) and
 *   the % is taken off the share's VAT-exclusive amount. See `lib/sc-pwd-discount.ts`.
 * - `staff`: a plain % off the whole order; the VAT inside it shrinks with it.
 * - `promo`: a promo code (Promos page) — a % or a fixed amount off, taken like `staff`. Its
 *   centavos per order come from `promoShares` and are passed in as `amountCentavos`.
 * A promo stacks with Senior / PWD or staff: that one first, on the full price, then the promo off
 * what is left (`priceDiningOrders`).
 */
export type DiningDiscountKind = 'sc_pwd' | 'staff' | 'promo';

/** A promo code's terms, as the Settle / Pay picker and the server both read them. */
export interface DiningPromoTerms {
	discountType: 'percentage' | 'fixed_amount';
	discountBps: number | null;
	discountAmountCentavos: number | null;
}

/** Each order's share of a promo, in centavos: a % is taken per order; a fixed amount is one
 *  amount for everything settled together, split by order total. Never more than an order's total. */
export function promoShares(promo: DiningPromoTerms, totals: number[]): number[] {
	if (promo.discountType === 'percentage') {
		return totals.map((t) => Math.min(t, Math.round((t * (promo.discountBps ?? 0)) / 10000)));
	}
	const sum = totals.reduce((a, b) => a + b, 0);
	const amount = Math.max(0, Math.min(sum, promo.discountAmountCentavos ?? 0));
	return sum > 0 ? splitProportional(amount, totals) : totals.map(() => 0);
}

export interface DiningClaimant {
	/** Same values as the hotel's `sc_pwd_claimant_type`. Older rows have none (reported as "Senior / PWD"). */
	type?: 'senior_citizen' | 'pwd';
	name: string;
	/** OSCA ID (senior) or PWD ID number. */
	idNumber: string;
}

export interface DiningDiscountResult {
	discountCentavos: number;
	vatRemovedCentavos: number;
	/** What the guest pays for the order now, VAT included. */
	netCentavos: number;
	/** The VAT still inside `netCentavos`. */
	netVatCentavos: number;
	/** SC/PWD only: the qualifying share's VAT-exclusive amount after the discount, a VAT-exempt sale. */
	vatExemptCentavos: number;
	/** SC/PWD only: the qualifying guests' share of the order before the discount, VAT included
	 *  (total × guests ÷ diners). Only this part is discounted. */
	shareCentavos: number;
}

export function computeDiningDiscount(
	order: { totalCentavos: number; vatCentavos: number },
	kind: DiningDiscountKind,
	bps: number,
	claimants = 1,
	diners = 1,
	/** `promo` only: this order's share, from `promoShares`. */
	amountCentavos = 0
): DiningDiscountResult {
	const total = order.totalCentavos;
	const vat = order.vatCentavos;
	if (kind === 'staff' || kind === 'promo') {
		const discountCentavos =
			kind === 'promo' ? Math.max(0, Math.min(total, amountCentavos)) : Math.round((total * bps) / 10000);
		const netCentavos = total - discountCentavos;
		const netVatCentavos = total > 0 ? Math.round((vat * netCentavos) / total) : 0;
		return { discountCentavos, vatRemovedCentavos: 0, netCentavos, netVatCentavos, vatExemptCentavos: 0, shareCentavos: 0 };
	}
	const n = Math.min(Math.max(claimants, 0), diners);
	const shareGross = Math.round((total * n) / diners);
	const shareVat = Math.round((vat * n) / diners);
	const r = computeScPwdDiscount({ subtotalCentavos: shareGross - shareVat, feesCentavos: 0, vatCentavos: shareVat, discountBps: bps });
	return {
		discountCentavos: r.discountCentavos,
		vatRemovedCentavos: r.vatRemovedCentavos,
		netCentavos: total - r.totalReductionCentavos,
		netVatCentavos: vat - shareVat,
		vatExemptCentavos: r.baseAmountCentavos - r.discountCentavos,
		shareCentavos: shareGross
	};
}

/** Senior / PWD or staff, as checked against the hotel's rates (`claimants` is a count here). */
export interface DiningKindTerms {
	kind: 'sc_pwd' | 'staff';
	bps: number;
	claimants: number;
	diners: number;
}

/** A promo already on an order (an online order placed with one): its % (null for a fixed amount),
 *  and what it took off. */
export interface HeldPromo {
	bps: number | null;
	centavos: number;
}

export interface PricedDiningOrder {
	/** The Senior / PWD or staff part, worked out on the full price; null when none. */
	kind: DiningDiscountResult | null;
	/** What the promo took off what was left. */
	promoCentavos: number;
	netCentavos: number;
	netVatCentavos: number;
}

/** A held promo taken again on a new amount: its % of it, or the same fixed share (never more than it). */
export const heldPromoOn = (p: HeldPromo, amount: number) =>
	Math.max(0, Math.min(amount, p.bps != null ? Math.round((amount * p.bps) / 10000) : p.centavos));

/**
 * Prices orders settled together, each from its full price: Senior / PWD or staff first (on the
 * full price), then the promo off what is left. An order's own `held` promo is taken again on its new
 * amount; the others share `promo` (a % per order, a fixed amount split by what is left).
 */
export function priceDiningOrders(
	orders: { totalCentavos: number; vatCentavos: number; held?: HeldPromo | null }[],
	kind: DiningKindTerms | null,
	promo: DiningPromoTerms | null
): PricedDiningOrder[] {
	const first = orders.map((o) => (kind ? computeDiningDiscount(o, kind.kind, kind.bps, kind.claimants, kind.diners) : null));
	const mid = orders.map((o, i) => {
		const f = first[i];
		return f ? { totalCentavos: f.netCentavos, vatCentavos: f.netVatCentavos } : { totalCentavos: o.totalCentavos, vatCentavos: o.vatCentavos };
	});
	const open = orders.map((o, i) => (o.held ? 0 : mid[i]!.totalCentavos));
	const shares = promo ? promoShares(promo, open) : open.map(() => 0);
	return orders.map((o, i) => {
		const m = mid[i]!;
		const p = computeDiningDiscount(m, 'promo', 0, 1, 1, o.held ? heldPromoOn(o.held, m.totalCentavos) : shares[i]!);
		return { kind: first[i] ?? null, promoCentavos: p.discountCentavos, netCentavos: p.netCentavos, netVatCentavos: p.netVatCentavos };
	});
}
