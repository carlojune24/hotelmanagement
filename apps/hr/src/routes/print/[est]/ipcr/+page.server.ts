import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { requireCap } from '$lib/server/auth/rbac';
import { db } from '$lib/server/db/index';
import { ipcrs } from '$lib/server/db/schema/index';
import { ipcrRights } from '$lib/ipcr';
import { getIpcr, ipcrActor, monthRe } from '$lib/server/hr/ipcr';
import type { PageServerLoad } from './$types';

/** Approved IPCRs only, one per page: `?id=` for one, `?month=YYYY-MM` for the establishment's whole month. */
export const load: PageServerLoad = async ({ locals, url }) => {
	const est = locals.establishment!;
	requireCap(locals.user, locals.access, 'ipcr:read', est.id);
	const id = url.searchParams.get('id');
	const month = url.searchParams.get('month');
	if (!id && !(month && monthRe.test(month))) error(400, 'Pick an IPCR or a month.');

	const ids = id
		? [id]
		: (
				await db
					.select({ id: ipcrs.id })
					.from(ipcrs)
					.where(and(eq(ipcrs.establishmentId, est.id), eq(ipcrs.month, `${month}-01`), eq(ipcrs.status, 'approved')))
			).map((r) => r.id);

	const actor = await ipcrActor(locals.user!, locals.access!, est.id);
	const sheets = (await Promise.all(ids.map((i) => getIpcr(est.id, i))))
		.filter((s) => s != null && s.status === 'approved' && ipcrRights(actor, s).view)
		.map((s) => s!)
		.sort((a, b) => a.employeeName.localeCompare(b.employeeName));
	if (id && sheets.length === 0) error(404, 'No approved IPCR to print.');
	return { sheets, month: month ?? sheets[0]?.month ?? '' };
};
