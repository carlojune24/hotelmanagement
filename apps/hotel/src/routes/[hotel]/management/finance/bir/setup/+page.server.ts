import { fail } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import { hotels } from '$lib/server/db/schema/index';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { DocumentError, birConfigured, getBirSettings, upsertBirSettings } from '$lib/server/finance/documents';
import { formatTin } from '$lib/tin';
import type { Actions, PageServerLoad } from './$types';

const nullableStr = (max: number) =>
	z
		.string()
		.max(max)
		.trim()
		.optional()
		.transform((v) => (v && v.length ? v : null));

const tinStr = (branchRequired: boolean) =>
	nullableStr(40).refine((v) => v === null || formatTin(v, { branchRequired }) !== null).transform((v) => v && formatTin(v, { branchRequired }));

const dateStr = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.or(z.literal(''))
	.optional()
	.transform((v) => v || null);

export const load: PageServerLoad = async ({ locals }) => {
	requireCap(locals.user, locals.role, 'finance:read');
	const hotelId = locals.hotel!.id;
	const [settings, identity] = await Promise.all([
		getBirSettings(hotelId),
		db
			.select({ legalName: hotels.legalName, addressLine: hotels.addressLine, city: hotels.city })
			.from(hotels)
			.where(eq(hotels.id, hotelId))
			.then((r) => r[0]!)
	]);
	return { settings, configured: birConfigured(settings), identity };
};

export const actions: Actions = {
	saveIdentity: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'hotel:admin');
		const hotelId = event.locals.hotel!.id;
		const parsed = z
			.object({
				legalName: nullableStr(200),
				addressLine: nullableStr(240),
				city: nullableStr(120)
			})
			.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) return fail(400, { error: 'Check the legal identity fields.' });

		await db.update(hotels).set({ ...parsed.data, updatedAt: new Date() }).where(eq(hotels.id, hotelId));
		await writeAudit({
			hotelId,
			actor: event.locals.user,
			action: 'hotel.update_identity',
			entityType: 'hotel',
			entityId: hotelId,
			after: parsed.data
		});
		return { ok: 'Legal identity saved.' };
	},

	save: async (event) => {
		requireCap(event.locals.user, event.locals.role, 'hotel:admin');
		const parsed = z
			.object({
				tin: tinStr(true),
				isVatRegistered: z
					.union([z.literal('on'), z.literal('true'), z.literal('false')])
					.optional()
					.transform((v) => v === 'on' || v === 'true'),
				registeredAddress: nullableStr(300),
				birPermitNo: nullableStr(80),
				permitDateIssued: dateStr,
				accreditedPrinterName: nullableStr(200),
				accreditedPrinterTin: tinStr(false),
				accreditedPrinterAccreditationNo: nullableStr(80),
				printerAccreditationDate: dateStr,
				invoicePrefix: z.string().trim().max(12).default('INV'),
				orPrefix: z.string().trim().max(12).default('OR'),
				serialPadWidth: z.coerce.number().int().min(1).max(12).default(6),
				autoIssueInvoiceOnCheckout: z
					.literal('on')
					.optional()
					.transform((v) => v === 'on'),
				autoIssueReceiptOnPayment: z
					.literal('on')
					.optional()
					.transform((v) => v === 'on'),
				footerNote: nullableStr(400),
				thermalPaperWidthMm: z.coerce.number().int().refine((v) => v === 58 || v === 80).default(80)
			})
			.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success) {
			const bad = parsed.error.issues.find((i) => i.path[0] === 'tin' || i.path[0] === 'accreditedPrinterTin');
			return fail(400, {
				error: !bad
					? 'Check the BIR setup fields.'
					: bad.path[0] === 'tin'
						? 'The hotel TIN needs its branch code: 000-000-000-00000 (or 000-000-000-000).'
						: 'The printer TIN must be 9 digits, optionally with its branch code.'
			});
		}

		try {
			await upsertBirSettings(event.locals.hotel!.id, parsed.data, event.locals.user ?? null);
			return { ok: 'BIR setup saved.' };
		} catch (e) {
			if (e instanceof DocumentError) return fail(400, { error: e.message });
			throw e;
		}
	}
};
