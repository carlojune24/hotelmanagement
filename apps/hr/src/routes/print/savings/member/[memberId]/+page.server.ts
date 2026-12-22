import { error } from '@sveltejs/kit';
import { requireCap, requireUser } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { businessDateFor } from '$lib/server/time';
import { listEntries, savingsHistory } from '$lib/server/hr/savings';
import { getFund, sharesOf } from '$lib/server/hr/savings-fund';
import type { PageServerLoad } from './$types';

/** One member's savings with a running balance, the shares paid to them, and what they owe. Main HR only; audited. */
export const load: PageServerLoad = async ({ locals, params, url }) => {
	requireUser(locals.user, url.pathname);
	requireCap(locals.user, locals.access, 'payroll:*');
	const org = await getOrganization();
	const member = (await getFund(org.id)).members.find((m) => m.id === params.memberId);
	if (!member) error(404, 'Not found');
	const [history, shares, entries] = await Promise.all([savingsHistory(member.id), sharesOf(member.id), listEntries(member.id)]);

	let balance = member.openingCentavos;
	const rows = [
		...history
			.filter((h) => h.status !== 'draft' && h.deductedCentavos > 0)
			.map((h) => ({ from: h.cutoffStart as string | null, on: h.cutoffEnd, label: null as string | null, amount: h.deductedCentavos })),
		...entries
			.filter((x) => x.kind !== 'opening' && !x.voidedAt)
			.map((x) => ({ from: null, on: x.paidOn!, label: x.kind === 'offset' ? 'Used for their loan' : 'Refunded', amount: -x.amountCentavos }))
	]
		.sort((a, b) => a.on.localeCompare(b.on) || b.amount - a.amount)
		.map((r) => ({ ...r, balance: (balance += r.amount) }));

	await writeAudit({ actor: locals.user, action: 'savings.statement_print', entityType: 'savings_member', entityId: member.id });
	const l = member.loan;
	return {
		company: org.name,
		asOf: businessDateFor('Asia/Manila'),
		employee: { name: member.employeeName, no: member.employeeNo },
		opening: member.openingCentavos,
		balance: member.balanceCentavos,
		estimated: member.estimatedCentavos,
		rows,
		shares,
		loan: l
			? {
					received: l.principalCentavos - l.interestCentavos,
					paid: l.deductedCentavos + l.paidOutsideCentavos,
					payment: l.amortizationCentavos,
					owes: member.owesCentavos
				}
			: null
	};
};
