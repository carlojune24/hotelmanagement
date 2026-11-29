import { z } from 'zod';
import { listVendors } from '$lib/server/finance/accounts';
import { businessDateFor } from '$lib/server/finance/shared';
import { listStock } from '$lib/server/stock';
import { stockForecast } from '$lib/server/stock-insights';
import { PurchaseError, type DraftInput } from '$lib/server/purchase-orders';
import { toMilli } from '$lib/stock-units';
import type { SessionUser } from '$lib/server/auth/session';

/** What the draft form needs: active items, saved vendors, today's shopping list (with suggested quantities). */
export async function draftFormData(hotel: { id: string; timezone: string }) {
	const [stock, vendors, forecast] = await Promise.all([
		listStock(hotel.id),
		listVendors(hotel.id),
		stockForecast(hotel.id, hotel.timezone, businessDateFor(hotel.timezone))
	]);
	const toOrder = forecast.filter((r) => r.needsOrder);
	return {
		items: stock.filter((i) => i.isActive).map((i) => ({ id: i.id, name: i.name, unit: i.unit, department: i.department })),
		vendors: vendors.map((v) => ({ id: v.id, name: v.name })),
		shoppingIds: toOrder.map((r) => r.id),
		suggested: new Map(toOrder.map((r) => [r.id, r.suggestedMilli ?? null]))
	};
}

const lineSchema = z.object({ itemId: z.string().uuid(), qty: z.number().positive().finite(), unit: z.string() });

/** Parses the posted draft form into `createDraft` / `updateDraft` input, or throws a PurchaseError to show. */
export async function parseDraftForm(fd: FormData, hotelId: string, actor: SessionUser | null): Promise<{ input: DraftInput; submit: boolean }> {
	const p = z
		.object({
			vendor: z.string().max(200).optional(),
			estimate: z.coerce.number().positive().finite(),
			note: z.string().max(500).optional(),
			lines: z.string(),
			intent: z.enum(['save', 'submit']).optional()
		})
		.safeParse(Object.fromEntries(fd));
	if (!p.success) throw new PurchaseError(p.error.issues[0]?.path[0] === 'estimate' ? 'Enter the estimated total.' : 'Check the purchase order.');
	let lines: z.infer<typeof lineSchema>[];
	try {
		lines = z.array(lineSchema).parse(JSON.parse(p.data.lines));
	} catch {
		throw new PurchaseError('Check the item quantities.');
	}
	const units = new Map((await listStock(hotelId)).map((i) => [i.id, i.unit]));
	const converted = lines.map((l) => ({ itemId: l.itemId, qtyMilli: units.has(l.itemId) ? toMilli(l.qty, l.unit, units.get(l.itemId)!) : null }));
	if (converted.some((l) => !l.qtyMilli || l.qtyMilli <= 0)) throw new PurchaseError('Check the item quantities and units.');
	return {
		submit: p.data.intent === 'submit',
		input: {
			hotelId,
			vendorName: p.data.vendor ?? '',
			estimateCentavos: Math.round(p.data.estimate * 100),
			note: p.data.note ?? null,
			lines: converted.map((l) => ({ itemId: l.itemId, qtyMilli: l.qtyMilli! })),
			actor
		}
	};
}
