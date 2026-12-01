import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCap } from '$lib/server/auth/rbac';
import { roleCan } from '$lib/authz';
import { FinanceError } from '$lib/server/finance/shared';
import { listCashAccounts } from '$lib/server/finance/accounts';
import {
	approvePo,
	cancelPo,
	getPurchaseOrder,
	liquidatePo,
	listBuyerNames,
	purchaseTrail,
	PurchaseError,
	rejectPo,
	releaseCash,
	submitPo,
	updateDraft
} from '$lib/server/purchase-orders';
import { saveUpload, UploadValidationError } from '$lib/server/uploads';
import { listStock, StockError } from '$lib/server/stock';
import { COUNT_UNIT, toMilli } from '$lib/stock-units';
import { toCentavos } from '$lib/purchase-orders';
import { draftFormData, parseDraftForm } from '../draft-form.server';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

export const load: PageServerLoad = async ({ locals, params, parent }) => {
	const hotel = locals.hotel!;
	const found = await getPurchaseOrder(hotel.id, params.id);
	if (!found) error(404, 'Purchase order not found');
	const { poCaps } = await parent();
	const status = found.po.status;
	const editing = status === 'draft' && poCaps.canDraft;
	const needsCash = poCaps.canPay && (status === 'approved' || status === 'cash_out');
	const [form, accounts, buyers, trail] = await Promise.all([
		editing || status === 'cash_out' ? draftFormData(hotel) : null,
		needsCash ? listCashAccounts(hotel.id) : [],
		needsCash && status === 'approved' ? listBuyerNames(hotel.id) : [],
		purchaseTrail(hotel.id, found.po.id)
	]);
	return {
		...found,
		form: form && { items: form.items, vendors: form.vendors, shoppingIds: form.shoppingIds },
		draftRows: found.lines
			.filter((l) => l.plannedQtyMilli != null)
			.map((l) => ({ itemId: l.itemId, unit: COUNT_UNIT[l.unit].key, qty: String(Math.round((l.plannedQtyMilli! / COUNT_UNIT[l.unit].milli) * 1000) / 1000) })),
		accounts: accounts.filter((a) => a.isActive).map((a) => ({ id: a.id, name: a.name, balance: a.currentBalanceCentavos })),
		buyers,
		steps: trail.steps,
		activity: trail.activity,
		timezone: hotel.timezone,
		canSeeExpenses: !!locals.user?.isPlatformAdmin || (!!locals.role && (roleCan(locals.role.capabilities, 'finance:read') || roleCan(locals.role.capabilities, 'expense:read')))
	};
};

type Ev = RequestEvent;
const can = (e: Ev, cap: string) => !!e.locals.user?.isPlatformAdmin || (!!e.locals.role && roleCan(e.locals.role.capabilities, cap));

async function run(fn: () => Promise<unknown>, ok: string) {
	try {
		await fn();
	} catch (e) {
		if (e instanceof PurchaseError || e instanceof FinanceError || e instanceof StockError || e instanceof UploadValidationError) return fail(400, { error: e.message });
		throw e;
	}
	return { ok };
}

const str = (fd: FormData, k: string) => String(fd.get(k) ?? '');

export const actions: Actions = {
	save: async (e) => {
		requireCap(e.locals.user, e.locals.role, 'inventory:write');
		const fd = await e.request.formData();
		return run(async () => {
			const { input, submit } = await parseDraftForm(fd, e.locals.hotel!.id, e.locals.user);
			await updateDraft(e.params.id, input);
			if (submit) await submitPo(e.locals.hotel!.id, e.params.id, e.locals.user);
		}, 'Saved.');
	},

	approve: async (e) => {
		requireCap(e.locals.user, e.locals.role, 'expense:approve');
		return run(() => approvePo(e.locals.hotel!.id, e.params.id, e.locals.user), 'Approved. Finance can now hand out the cash.');
	},

	reject: async (e) => {
		requireCap(e.locals.user, e.locals.role, 'expense:approve');
		const fd = await e.request.formData();
		return run(() => rejectPo(e.locals.hotel!.id, e.params.id, str(fd, 'reason'), e.locals.user), 'Rejected. It is back with Inventory as a draft.');
	},

	release: async (e) => {
		requireCap(e.locals.user, e.locals.role, 'expense:pay');
		const fd = await e.request.formData();
		const amount = toCentavos(str(fd, 'amount'));
		if (!amount || amount <= 0) return fail(400, { error: 'Enter the amount handed over.' });
		return run(
			() => releaseCash({ hotelId: e.locals.hotel!.id, id: e.params.id, buyerName: str(fd, 'buyer'), amountCentavos: amount, accountId: str(fd, 'accountId'), actor: e.locals.user }),
			'Cash handed out. Liquidate when the buyer is back.'
		);
	},

	liquidate: async (e) => {
		requireCap(e.locals.user, e.locals.role, 'expense:pay');
		const hotel = e.locals.hotel!;
		const fd = await e.request.formData();
		// Peso fields arrive as numbers from a bound number input, as text when typed elsewhere, or null when left empty.
		const money = z.union([z.string().max(30), z.number(), z.null()]).optional();
		const receiptSchema = z.object({ vendor: z.string().max(200), receiptNo: z.string().max(120), date: z.string(), total: money, hotel: money, dining: money });
		const lineSchema = z.object({ itemId: z.string().uuid(), qty: z.number().min(0).finite(), unit: z.string(), expiresOn: z.string(), receipt: z.number().int().min(0) });
		let receipts: z.infer<typeof receiptSchema>[];
		let lines: z.infer<typeof lineSchema>[];
		try {
			receipts = z.array(receiptSchema).min(1).max(20).parse(JSON.parse(str(fd, 'receipts')));
			lines = z.array(lineSchema).min(1).parse(JSON.parse(str(fd, 'lines')));
		} catch {
			return fail(400, { error: 'Check the receipts and items.' });
		}
		const found = await getPurchaseOrder(hotel.id, e.params.id);
		if (!found) error(404, 'Purchase order not found');
		const units = new Map((await listStock(hotel.id)).map((i) => [i.id, i.unit]));
		const converted = lines.map((l) => ({ ...l, milli: l.qty === 0 ? 0 : units.has(l.itemId) ? toMilli(l.qty, l.unit, units.get(l.itemId)!) : null }));
		if (converted.some((l) => l.milli === null || l.milli < 0)) return fail(400, { error: 'Check the item quantities and units.' });

		return run(async () => {
			// Photos go to disk only once the numbers are in; a refused close leaves at most orphan files, never half a liquidation.
			const photos: string[][] = [];
			for (let i = 0; i < receipts.length; i++) {
				const urls: string[] = [];
				for (const f of fd.getAll(`photos_${i}`)) if (f instanceof File && f.size > 0) urls.push(await saveUpload(hotel.id, f, 'image'));
				photos.push(urls);
			}
			await liquidatePo({
				hotelId: hotel.id,
				id: e.params.id,
				receipts: receipts.map((r, i) => ({
					vendorName: r.vendor,
					receiptNo: r.receiptNo || null,
					receiptDate: r.date,
					totalCentavos: toCentavos(r.total) ?? 0,
					hotelCentavos: toCentavos(r.hotel),
					diningCentavos: toCentavos(r.dining),
					photoUrls: photos[i]!
				})),
				lines: converted.map((l) => ({ itemId: l.itemId, boughtQtyMilli: l.milli!, expiresOn: /^\d{4}-\d{2}-\d{2}$/.test(l.expiresOn) ? l.expiresOn : null, receipt: l.receipt })),
				changeCountedCentavos: toCentavos(str(fd, 'changeCounted')),
				settleAccountId: str(fd, 'settleAccountId') || null,
				actor: e.locals.user
			});
		}, 'Liquidated. The items are in stock and the receipts are in Finance.');
	},

	cancel: async (e) => {
		const fd = await e.request.formData();
		const found = await getPurchaseOrder(e.locals.hotel!.id, e.params.id);
		if (!found) error(404, 'Purchase order not found');
		const s = found.po.status;
		const allowed =
			s === 'cash_out' ? can(e, 'expense:pay') : s === 'approved' ? can(e, 'expense:approve') || can(e, 'expense:pay') : can(e, 'inventory:write') || can(e, 'expense:approve');
		if (!allowed) error(403, 'You cannot cancel this purchase order');
		return run(
			() => cancelPo({ hotelId: e.locals.hotel!.id, id: e.params.id, reason: str(fd, 'reason'), returnAccountId: str(fd, 'returnAccountId') || null, actor: e.locals.user }),
			s === 'cash_out' ? 'Cancelled. The advance is back in the account.' : 'Cancelled.'
		);
	}
};
