import { requireCap, requireUser } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { MEMBER_FILTERS, filterMembers, getSavingsSettings, listMembers, memberState } from '$lib/server/hr/savings';
import type { PageServerLoad } from './$types';

const TITLE = {
	all: 'Savings fund members',
	saving: 'Savings fund: still saving',
	complete: 'Savings fund: target reached',
	stopped: 'Savings fund: stopped'
} as const;

/** Every member the Savings page's filters match (`?state=&q=`), not one page. Main HR only; audited. */
export const load: PageServerLoad = async ({ locals, url }) => {
	requireUser(locals.user, url.pathname + url.search);
	requireCap(locals.user, locals.access, 'payroll:*');
	const org = await getOrganization();
	const state = MEMBER_FILTERS.find((k) => k === url.searchParams.get('state')) ?? 'all';
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 60);
	const { targetCentavos: target } = await getSavingsSettings(org.id);
	const rows = filterMembers(await listMembers(org.id), { state, q, target });
	await writeAudit({ actor: locals.user, action: 'savings.list_print', entityType: 'savings_member', entityId: null });
	return {
		company: org.name,
		title: TITLE[state],
		query: q,
		target,
		rows: rows.map((m) => ({
			id: m.id,
			employeeName: m.employeeName,
			employeeNo: m.employeeNo,
			startPeriod: m.startPeriod,
			monthly: m.monthlyCentavos,
			opening: m.openingCentavos,
			saved: m.savedCentavos,
			balance: m.balanceCentavos,
			state: memberState(m, target)
		})),
		opening: rows.reduce((t, m) => t + m.openingCentavos, 0),
		saved: rows.reduce((t, m) => t + m.savedCentavos, 0),
		balance: rows.reduce((t, m) => t + m.balanceCentavos, 0)
	};
};
