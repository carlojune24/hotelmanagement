/**
 * Pure maths for the printed guest bill: a plain, non-fiscal statement of what a table ordered.
 * No DB here — `server/dining-bill.ts` loads the rows and hands them to these functions.
 */

export interface BillOrderInput {
	id: string;
	code: string;
	status: string;
	paymentStatus: string;
	totalCentavos: number;
	vatCentavos: number;
	/** A delivery fee inside `totalCentavos`; shown as its own line so the bill adds up. */
	deliveryFeeCentavos?: number;
	/** A discount given at settle; `totalCentavos` is already net of it, so it prints as "Less:" lines. */
	discountKind?: string | null;
	/** A promo, taken after the discount above (they stack): its code, % (null: fixed) and amount. */
	discountPromoCode?: string | null;
	promoBps?: number | null;
	promoDiscountCentavos?: number;
	discountBps?: number | null;
	discountCentavos?: number;
	discountVatRemovedCentavos?: number;
	/** Senior / PWD: how many qualifying guests of how many diners, for the "1 of 2" on the VAT line. */
	discountGuests?: number | null;
	discountDiners?: number | null;
	items: {
		name: string;
		quantity: number;
		/** Per unit, add-ons not included. */
		unitPriceCentavos: number;
		/** Per unit. */
		addonsCentavos: number;
		lineTotalCentavos: number;
		addons: string[];
	}[];
}

export interface BillLine {
	orderCode: string;
	description: string;
	quantity: number;
	/** Per unit, add-ons included. */
	unitPriceCentavos: number;
	lineTotalCentavos: number;
}

export interface BillTotals {
	lines: BillLine[];
	/** How many orders contributed lines (the print groups by order only when this is above 1). */
	orderCount: number;
	totalCentavos: number;
	/** VAT already inside the total (menu prices are VAT-inclusive). */
	vatCentavos: number;
	paidCentavos: number;
	dueCentavos: number;
}

/** Orders that belong on a bill: same rule as the Floor's check total (`summarizeCheck`). */
export const isBillable = (o: { status: string }) =>
	o.status !== 'cancelled' && o.status !== 'pending_acceptance' && o.status !== 'pending_payment';

/** A paid or room-charged order no longer counts towards what is still due. */
export const isSettled = (o: { paymentStatus: string }) => o.paymentStatus === 'paid' || o.paymentStatus === 'room_charged';

/** `Pad Thai (extra egg, no peanuts)` */
export const describeItem = (name: string, addons: string[]) => (addons.length > 0 ? `${name} (${addons.join(', ')})` : name);

function discountLines(o: BillOrderInput): BillLine[] {
	const less = (description: string, c: number): BillLine => ({ orderCode: o.code, description, quantity: 1, unitPriceCentavos: -c, lineTotalCentavos: -c });
	const p = `${(o.discountBps ?? 0) / 100}%`;
	const share = o.discountGuests && o.discountDiners ? `, ${o.discountGuests} of ${o.discountDiners}` : '';
	const kind =
		o.discountKind === 'staff'
			? [less(`Less: Staff discount ${p}`, o.discountCentavos ?? 0)]
			: o.discountKind === 'sc_pwd'
				? [less(`Less: VAT exempt (senior / PWD share${share})`, o.discountVatRemovedCentavos ?? 0), less(`Less: Senior / PWD discount ${p}`, o.discountCentavos ?? 0)]
				: [];
	const promo = (o.promoDiscountCentavos ?? 0) > 0 ? [less(promoLessLabel(o.discountPromoCode, o.promoBps), o.promoDiscountCentavos!)] : [];
	return [...kind, ...promo];
}

/** "Less: Promo ANNIV10 10%" (a fixed amount shows no %). Shared by the bill and the receipt. */
export const promoLessLabel = (code: string | null | undefined, bps: number | null | undefined) =>
	`Less: Promo ${code ?? ''}${bps ? ` ${bps / 100}%` : ''}`;

export function buildBill(orders: BillOrderInput[]): BillTotals {
	const live = orders.filter(isBillable);
	const lines: BillLine[] = live.flatMap((o) => [
		...o.items.map((i) => ({
			orderCode: o.code,
			description: describeItem(i.name, i.addons),
			quantity: i.quantity,
			unitPriceCentavos: i.unitPriceCentavos + i.addonsCentavos,
			lineTotalCentavos: i.lineTotalCentavos
		})),
		...((o.deliveryFeeCentavos ?? 0) > 0
			? [
					{
						orderCode: o.code,
						description: 'Delivery fee',
						quantity: 1,
						unitPriceCentavos: o.deliveryFeeCentavos!,
						lineTotalCentavos: o.deliveryFeeCentavos!
					}
				]
			: []),
		...discountLines(o)
	]);
	const total = live.reduce((s, o) => s + o.totalCentavos, 0);
	const paid = live.filter(isSettled).reduce((s, o) => s + o.totalCentavos, 0);
	return {
		lines,
		orderCount: live.filter((o) => o.items.length > 0).length,
		totalCentavos: total,
		vatCentavos: live.reduce((s, o) => s + o.vatCentavos, 0),
		paidCentavos: paid,
		dueCentavos: Math.max(0, total - paid)
	};
}
