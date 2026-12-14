import { fail, redirect } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { businessDateFor } from '$lib/server/time';
import { ipcrRights } from '$lib/ipcr';
import { IpcrError, copyLastMonthToAll, ipcrActor, listMonth, monthRe, startIpcr } from '$lib/server/hr/ipcr';
import type { Actions, PageServerLoad } from './$types';

const pickMonth = (v: unknown, tz: string) =>
	typeof v === 'string' && monthRe.test(v) ? v : businessDateFor(tz).slice(0, 7);

export const load: PageServerLoad = async ({ locals, url }) => {
	const est = locals.establishment!;
	requireCap(locals.user, locals.access, 'ipcr:read', est.id);
	const month = pickMonth(url.searchParams.get('month'), est.timezone);
	const [rows, actor] = await Promise.all([listMonth(est.id, month), ipcrActor(locals.user!, locals.access!, est.id)]);
	return {
		month,
		canRate: actor.isManagerHere,
		isMainHr: actor.isMainHr,
		rows: rows.map((r) => {
			const rights = ipcrRights(actor, { employeeId: r.employeeId, status: r.status ?? 'draft', mainHrRates: r.mainHrRates });
			return { ...r, canOpen: rights.view, canStart: rights.edit };
		})
	};
};

export const actions: Actions = {
	/** Open an employee's IPCR for the month, creating it on first visit. */
	start: async ({ locals, request }) => {
		const est = locals.establishment!;
		requireCap(locals.user, locals.access, 'ipcr:read', est.id);
		const fd = await request.formData();
		const employeeId = z.string().uuid().safeParse(fd.get('employeeId'));
		const month = String(fd.get('month') ?? '');
		if (!employeeId.success || !monthRe.test(month)) return fail(400, { message: 'Pick a person and a month.' });
		const row = (await listMonth(est.id, month)).find((r) => r.employeeId === employeeId.data);
		if (!row) return fail(400, { message: 'That person was not assigned here that month.' });
		const actor = await ipcrActor(locals.user!, locals.access!, est.id);
		if (!row.ipcrId && !ipcrRights(actor, { employeeId: row.employeeId, status: 'draft', mainHrRates: row.mainHrRates }).edit) {
			return fail(403, { message: 'Only whoever rates this person can start their IPCR.' });
		}
		let id: string;
		try {
			id = await startIpcr(est.id, employeeId.data, month);
		} catch (e) {
			if (e instanceof IpcrError) return fail(400, { message: e.message });
			throw e;
		}
		redirect(303, `/${est.slug}/ipcr/${id}`);
	},

	copyAll: async ({ locals, request }) => {
		const est = locals.establishment!;
		requireCap(locals.user, locals.access, 'ipcr:write', est.id);
		const actor = await ipcrActor(locals.user!, locals.access!, est.id);
		if (!actor.isManagerHere) return fail(403, { message: 'Only the establishment’s manager rates its staff.' });
		const month = String((await request.formData()).get('month') ?? '');
		if (!monthRe.test(month)) return fail(400, { message: 'Pick a month.' });
		const n = await copyLastMonthToAll(est.id, month, actor.selfEmployeeId);
		if (n > 0) {
			await writeAudit({ establishmentId: est.id, actor: locals.user, action: 'ipcr.copy_all', entityType: 'ipcr', entityId: month, after: { people: n } });
		}
		return { ok: n ? `Copied last month’s targets for ${n} ${n === 1 ? 'person' : 'people'}.` : 'Nobody without targets had any last month.' };
	}
};
