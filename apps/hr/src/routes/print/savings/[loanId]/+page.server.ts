import { error } from '@sveltejs/kit';
import { requireCap, requireUser } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { listLoans } from '$lib/server/hr/loans';
import { FUND_KIND, amountLent, fundSchedule, monthsAfter } from '$lib/savings-core';
import type { PageServerLoad } from './$types';

/** The agreement for a savings-fund loan, with the schedule it was released on. Main HR only; audited. */
export const load: PageServerLoad = async ({ locals, params, url }) => {
	requireUser(locals.user, url.pathname);
	requireCap(locals.user, locals.access, 'payroll:*');
	// A malformed id would be a Postgres uuid error, not a 404.
	if (!/^[0-9a-f-]{36}$/i.test(params.loanId)) error(404, 'Not found');
	const org = await getOrganization();
	const loan = (await listLoans(org.id, { id: params.loanId, kind: FUND_KIND }))[0];
	if (!loan || loan.status === 'cancelled') error(404, 'Not found');
	const schedule = fundSchedule(loan);
	await writeAudit({ actor: locals.user, action: 'savings.agreement_print', entityType: 'employee_loan', entityId: loan.id });
	return {
		company: org.name,
		employee: { name: loan.employeeName, no: loan.employeeNo },
		received: amountLent(loan),
		ratePercent: (loan.interestRateBps ?? 0) / 100,
		payment: loan.amortizationCentavos,
		releasedOn: loan.releasedOn,
		interest: schedule.reduce((t, r) => t + r.interest, 0),
		total: schedule.reduce((t, r) => t + r.payment, 0),
		rows: schedule.map((r, i) => ({ month: monthsAfter(loan.startPeriod, i), ...r }))
	};
};
