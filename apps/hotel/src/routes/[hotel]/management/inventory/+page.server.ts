import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCap } from '$lib/server/auth/rbac';
import { correctCount, listStock, removeStock, returnStock, StockError, withdrawStock } from '$lib/server/stock';
import { toMilli } from '$lib/stock-units';
import { businessDateFor } from '$lib/server/finance/shared';
import { stockForecast } from '$lib/server/stock-insights';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	const hotel = locals.hotel!;
	const [stock, forecast] = await Promise.all([listStock(hotel.id), stockForecast(hotel.id, hotel.timezone, businessDateFor(hotel.timezone))]);
	// Only what the rows show: days left and whether it is on the shopping list.
	const ahead = Object.fromEntries(forecast.map((f) => [f.id, { daysLeft: f.daysLeft, needsOrder: f.needsOrder }]));
	return { stock, ahead };
};

const num = z.coerce.number().finite();

/** The item the form names, so a quantity is converted with that item's own base unit. */
async function itemFor(hotelId: string, itemId: unknown) {
	const id = z.string().uuid().safeParse(itemId);
	if (!id.success) return null;
	return (await listStock(hotelId)).find((r) => r.id === id.data) ?? null;
}

async function run(fn: () => Promise<unknown>, ok: string) {
	try {
		await fn();
		return { ok };
	} catch (e) {
		if (e instanceof StockError) return fail(400, { error: e.message });
		throw e;
	}
}

export const actions: Actions = {
	remove: async ({ locals, request }) => {
		requireCap(locals.user, locals.role, 'inventory:write');
		const hotelId = locals.hotel!.id;
		const f = Object.fromEntries(await request.formData());
		const item = await itemFor(hotelId, f.itemId);
		if (!item) return fail(404, { error: 'That item could not be found.' });
		const p = z.object({ qty: num, unit: z.string(), note: z.string().max(300).optional() }).safeParse(f);
		const qtyMilli = p.success ? toMilli(p.data.qty, p.data.unit, item.unit) : null;
		if (!p.success || !qtyMilli || qtyMilli <= 0) return fail(400, { error: 'Enter a quantity above zero.' });
		return run(
			() => removeStock({ hotelId, itemId: item.id, qtyMilli, type: 'waste', note: p.data.note ?? null, actor: locals.user }),
			`Waste recorded for ${item.name}.`
		);
	},

	withdraw: async ({ locals, request }) => {
		requireCap(locals.user, locals.role, 'inventory:withdraw');
		const hotelId = locals.hotel!.id;
		const f = Object.fromEntries(await request.formData());
		const item = await itemFor(hotelId, f.itemId);
		if (!item) return fail(404, { error: 'That item could not be found.' });
		const p = z.object({ qty: num, unit: z.string(), takenBy: z.string().max(120).optional(), note: z.string().max(300).optional() }).safeParse(f);
		const qtyMilli = p.success ? toMilli(p.data.qty, p.data.unit, item.unit) : null;
		if (!p.success || !qtyMilli || qtyMilli <= 0) return fail(400, { error: 'Enter a quantity above zero.' });
		return run(
			() => withdrawStock({ hotelId, itemId: item.id, qtyMilli, takenBy: p.data.takenBy ?? null, note: p.data.note ?? null, actor: locals.user }),
			`Withdrawal recorded for ${item.name}.`
		);
	},

	return: async ({ locals, request }) => {
		requireCap(locals.user, locals.role, 'inventory:withdraw');
		const hotelId = locals.hotel!.id;
		const f = Object.fromEntries(await request.formData());
		const item = await itemFor(hotelId, f.itemId);
		if (!item) return fail(404, { error: 'That item could not be found.' });
		const p = z.object({ qty: num, unit: z.string(), takenBy: z.string().max(120).optional(), note: z.string().max(300).optional() }).safeParse(f);
		const qtyMilli = p.success ? toMilli(p.data.qty, p.data.unit, item.unit) : null;
		if (!p.success || !qtyMilli || qtyMilli <= 0) return fail(400, { error: 'Enter a quantity above zero.' });
		return run(
			() => returnStock({ hotelId, itemId: item.id, qtyMilli, returnedBy: p.data.takenBy ?? null, note: p.data.note ?? null, actor: locals.user }),
			`${item.name} returned to stock.`
		);
	},

	count: async ({ locals, request }) => {
		requireCap(locals.user, locals.role, 'inventory:write');
		const hotelId = locals.hotel!.id;
		const f = Object.fromEntries(await request.formData());
		const item = await itemFor(hotelId, f.itemId);
		if (!item) return fail(404, { error: 'That item could not be found.' });
		const p = z.object({ qty: num, unit: z.string(), note: z.string().max(300).optional() }).safeParse(f);
		const counted = p.success ? toMilli(p.data.qty, p.data.unit, item.unit) : null;
		if (!p.success || counted == null || counted < 0) return fail(400, { error: 'Enter what you counted (zero or more).' });
		return run(
			() => correctCount({ hotelId, itemId: item.id, countedMilli: counted, note: p.data.note ?? null, actor: locals.user }),
			`${item.name} count corrected.`
		);
	}
};
