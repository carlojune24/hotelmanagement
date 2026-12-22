import { requireCap, requireUser } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { MEMBER_FILTERS, filterMembers, memberState } from '$lib/server/hr/savings';
import { getFund } from '$lib/server/hr/savings-fund';
import type { PageServerLoad } from './$types';

const TITLE = {
	all: 'Savings fund members',
	loan: 'Savings fund: members with a loan',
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
	const fund = await getFund(org.id);
	const target = fund.settings.targetCentavos;
	const rows = filterMembers(fund.members, { state, q, target });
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
			balance: m.balanceCentavos,
			estimated: m.estimatedCentavos,
			owned: m.ownedCentavos,
			owes: m.owesCentavos,
			state: memberState(m, target)
		})),
		balance: rows.reduce((t, m) => t + m.balanceCentavos, 0),
		estimated: rows.reduce((t, m) => t + m.estimatedCentavos, 0),
		owned: rows.reduce((t, m) => t + m.ownedCentavos, 0),
		owes: rows.reduce((t, m) => t + m.owesCentavos, 0)
	};
};
