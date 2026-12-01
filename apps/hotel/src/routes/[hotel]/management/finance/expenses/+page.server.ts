import { fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireAnyCap, requireCap } from '$lib/server/auth/rbac';
import { businessDateFor, FinanceError } from '$lib/server/finance/shared';
import {
	approveExpense,
	createExpense,
	listExpenses,
	parseExpenseFilter,
	markExpensePaid,
	voidExpense
} from '$lib/server/finance/expenses';
import { listCashAccounts, listExpenseCategories, listVendors } from '$lib/server/finance/accounts';
import { deleteUploadIfOwned, saveUpload, UploadValidationError } from '$lib/server/uploads';
import type { Actions, PageServerLoad } from './$types';

const MAX_PHOTOS = 10;
const PAY_METHODS = ['cash', 'card', 'gcash', 'maya', 'bank_transfer', 'cheque'] as const;

import { purchaseSummary } from '$lib/server/purchase-orders';

export const load: PageServerLoad = async ({ locals, url }) => {
	requireAnyCap(locals.user, locals.role, ['finance:read', 'expense:read']);
	const hotel = locals.hotel!;
	const today = businessDateFor(hotel.timezone);
	const f = parseExpenseFilter(url);

	const [rows, categories, vendors, accounts, purchases] = await Promise.all([
		listExpenses(hotel.id, { ...f, limit: 400 }),
		listExpenseCategories(hotel.id),
		listVendors(hotel.id),
		listCashAccounts(hotel.id),
		purchaseSummary(hotel.id)
	]);

	return {
		today,
		rows,
		categories,
		vendors,
		accounts,
		// Cash out with buyers on purchase orders: spent money that isn't an expense yet.
		advancesOut: { count: purchases.out, centavos: purchases.outCentavos },
		payMethods: PAY_METHODS,
		filters: { status: f.status ?? '', source: f.source ?? '', from: f.from ?? '', to: f.to ?? '' },
		totals: {
			gross: rows.reduce((s, r) => s + r.grossCentavos, 0),
			vat: rows.reduce((s, r) => s + r.inputVatCentavos, 0)
		}
	};
};

export const actions: Actions = {
	create: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'expense:create');
		const hotel = event.locals.hotel!;
		const fd = await event.request.formData();
		const parsed = z
			.object({
				expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
				categoryId: z.string().uuid(),
				vendor: z.string().max(200).optional(),
				description: z.string().min(1).max(300),
				source: z.enum(['hotel', 'dining']),
				vendorInvoiceNo: z.string().max(120).optional(),
				gross: z.coerce.number().positive(),
				notes: z.string().max(1000).optional()
			})
			.safeParse(Object.fromEntries(fd));
		if (!parsed.success) {
			return fail(400, { error: parsed.error.issues.some((i) => i.path[0] === 'source') ? 'Choose whether this expense is for the hotel or dining.' : 'Check the expense details.' });
		}

		const files = fd.getAll('attachment').filter((f): f is File => f instanceof File && f.size > 0);
		if (files.length > MAX_PHOTOS) return fail(400, { error: `Attach up to ${MAX_PHOTOS} photos.` });
		const attachmentUrls: string[] = [];
		try {
			for (const f of files) attachmentUrls.push(await saveUpload(hotel.id, f, 'image'));
		} catch (e) {
			await Promise.all(attachmentUrls.map(deleteUploadIfOwned)); // don't leave the earlier photos orphaned
			if (e instanceof UploadValidationError) return fail(400, { error: e.message });
			throw e;
		}

		// A typed name that matches a saved vendor links to it; anything else is a one-off name.
		const vendorText = parsed.data.vendor?.trim() ?? '';
		const saved = vendorText
			? (await listVendors(hotel.id)).find((v) => v.name.toLowerCase() === vendorText.toLowerCase())
			: undefined;

		try {
			await createExpense({
				hotelId: hotel.id,
				expenseDate: parsed.data.expenseDate,
				categoryId: parsed.data.categoryId,
				vendorId: saved?.id ?? null,
				vendorName: saved ? null : vendorText || null,
				description: parsed.data.description,
				source: parsed.data.source,
				vendorInvoiceNo: parsed.data.vendorInvoiceNo || null,
				grossCentavos: Math.round(parsed.data.gross * 100),
				isVatable: false,
				notes: parsed.data.notes || null,
				attachmentUrls,
				actor: event.locals.user
			});
			return { ok: 'Expense recorded.' };
		} catch (e) {
			await Promise.all(attachmentUrls.map(deleteUploadIfOwned));
			if (e instanceof FinanceError) return fail(400, { error: e.message });
			throw e;
		}
	},

	approve: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'expense:approve');
		const hotel = event.locals.hotel!;
		const id = (await event.request.formData()).get('id');
		if (typeof id !== 'string') return fail(400, { error: 'Missing expense.' });
		try {
			await approveExpense(hotel.id, id, event.locals.user);
			return { ok: 'Expense approved.' };
		} catch (e) {
			if (e instanceof FinanceError) return fail(400, { error: e.message });
			throw e;
		}
	},

	pay: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'expense:pay');
		const hotel = event.locals.hotel!;
		const parsed = z
			.object({
				id: z.string().uuid(),
				paidFromAccountId: z.string().uuid(),
				paymentMethod: z.enum(PAY_METHODS),
				paymentReferenceNo: z.string().max(120).optional(),
				paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
			})
			.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { error: 'Pick an account and method.' });
		try {
			await markExpensePaid({
				hotelId: hotel.id,
				expenseId: parsed.data.id,
				paidFromAccountId: parsed.data.paidFromAccountId,
				paymentMethod: parsed.data.paymentMethod,
				paymentReferenceNo: parsed.data.paymentReferenceNo || null,
				paidOn: parsed.data.paidOn || null,
				actor: event.locals.user
			});
			return { ok: 'Expense marked paid.' };
		} catch (e) {
			if (e instanceof FinanceError) return fail(400, { error: e.message });
			throw e;
		}
	},

	void: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'expense:void');
		const hotel = event.locals.hotel!;
		const parsed = z
			.object({ id: z.string().uuid(), reason: z.string().min(1).max(300) })
			.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { error: 'A void needs a reason.' });
		try {
			await voidExpense(hotel.id, parsed.data.id, parsed.data.reason, event.locals.user);
			return { ok: 'Expense voided.' };
		} catch (e) {
			if (e instanceof FinanceError) return fail(400, { error: e.message });
			throw e;
		}
	}
};
