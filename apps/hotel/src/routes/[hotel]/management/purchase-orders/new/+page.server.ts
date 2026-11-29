import { fail, redirect } from '@sveltejs/kit';
import { requireCap } from '$lib/server/auth/rbac';
import { FinanceError } from '$lib/server/finance/shared';
import { createDraft, PurchaseError, submitPo } from '$lib/server/purchase-orders';
import { COUNT_UNIT } from '$lib/stock-units';
import { draftFormData, parseDraftForm } from '../draft-form.server';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	requireCap(locals.user, locals.role, 'inventory:write');
	const { suggested, ...form } = await draftFormData(locals.hotel!);
	// `?item=` (repeatable) pre-fills lines — from a Shopping list supplier group or a Stock row — at the suggested quantity.
	const wanted = new Set(url.searchParams.getAll('item'));
	const rows = form.items
		.filter((i) => wanted.has(i.id))
		.map((i) => {
			const unit = COUNT_UNIT[i.unit];
			const s = suggested.get(i.id);
			return { itemId: i.id, unit: unit.key, qty: s ? String(Math.round((s / unit.milli) * 1000) / 1000) : '' };
		});
	return { ...form, rows, vendor: url.searchParams.get('vendor') ?? '' };
};

export const actions: Actions = {
	default: async ({ locals, request, params }) => {
		requireCap(locals.user, locals.role, 'inventory:write');
		let id: string;
		try {
			const { input, submit } = await parseDraftForm(await request.formData(), locals.hotel!.id, locals.user);
			id = await createDraft(input);
			if (submit) await submitPo(locals.hotel!.id, id, locals.user);
		} catch (e) {
			if (e instanceof PurchaseError || e instanceof FinanceError) return fail(400, { error: e.message });
			throw e;
		}
		redirect(303, `/${params.hotel}/management/purchase-orders/${id}`);
	}
};
