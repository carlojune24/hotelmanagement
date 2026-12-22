import { fail } from '@sveltejs/kit';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { businessDateFor } from '$lib/server/time';
import {
	MEMBER_FILTERS,
	SavingsError,
	addMember,
	editMember,
	eligibleEmployees,
	filterMembers,
	listEntries,
	memberEditSchema,
	memberFormSchema,
	memberState,
	memberStatusSchema,
	reachMonth,
	savedInYear,
	savingsHistory,
	setMemberStatus,
	shortSavings
} from '$lib/server/hr/savings';
import { fundLoanSchema, getFund, lendFromFund, payOffFundLoan, payoffSchema, sharesOf } from '$lib/server/hr/savings-fund';
import { LoanError, setLoanStatus } from '$lib/server/hr/loans';
import { monthsAfter } from '$lib/savings-core';
import { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';

const TZ = 'Asia/Manila';
const PAGE_SIZES = [10, 25, 50, 100];

export const load: PageServerLoad = async ({ locals, url }) => {
	requireCap(locals.user, locals.access, 'payroll:*');
	const org = await getOrganization();
	const today = businessDateFor(TZ);
	const thisMonth = today.slice(0, 7);
	const sp = url.searchParams;
	const state = MEMBER_FILTERS.find((k) => k === sp.get('state')) ?? 'all';
	const q = (sp.get('q') ?? '').trim().slice(0, 60);
	const size = Number(sp.get('size'));
	const pageSize = PAGE_SIZES.includes(size) ? size : 10;

	const [fund, people, savedThisYear] = await Promise.all([
		getFund(org.id),
		eligibleEmployees(org.id),
		savedInYear(org.id, today.slice(0, 4))
	]);
	const { members, settings } = fund;
	const target = settings.targetCentavos;
	const matches = filterMembers(members, { state, q, target });
	const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
	const page = Math.min(Math.max(1, Math.trunc(Number(sp.get('page'))) || 1), pageCount);
	const pageRows = matches.slice((page - 1) * pageSize, page * pageSize);
	const openMember = members.find((m) => m.id === sp.get('member')) ?? null;
	const [short, history, entries, shares] = await Promise.all([
		shortSavings(pageRows.map((m) => m.id)),
		openMember ? savingsHistory(openMember.id) : Promise.resolve([]),
		openMember ? listEntries(openMember.id) : Promise.resolve([]),
		openMember ? sharesOf(openMember.id) : Promise.resolve([])
	]);

	const toRow = (m: (typeof members)[number]) => {
		const s = memberState(m, target);
		return {
			id: m.id,
			employeeName: m.employeeName,
			employeeNo: m.employeeNo,
			separated: m.employeeStatus === 'separated',
			separationId: m.separationId,
			monthly: m.monthlyCentavos,
			startPeriod: m.startPeriod,
			consentOn: m.consentOn,
			status: m.status as 'active' | 'stopped',
			statusNote: m.statusNote,
			state: s,
			opening: m.openingCentavos,
			saved: m.savedCentavos,
			withdrawn: m.withdrawnCentavos,
			balance: m.balanceCentavos,
			estimated: m.estimatedCentavos,
			owned: m.ownedCentavos,
			owes: m.owesCentavos,
			/** What the fund would lose if they left today and paid nothing more. */
			uncovered: Math.max(0, m.owesCentavos - m.balanceCentavos),
			canBorrow: m.canBorrow,
			loan: m.loan
				? {
						id: m.loan.id,
						paused: m.loan.status === 'paused',
						received: m.loan.principalCentavos - m.loan.interestCentavos,
						rateBps: m.loan.interestRateBps ?? 0,
						payment: m.loan.amortizationCentavos,
						total: m.loan.principalCentavos,
						paid: m.loan.deductedCentavos + m.loan.paidOutsideCentavos,
						interestToCome: m.loan.balanceCentavos - m.loan.payoffCentavos,
						startPeriod: m.loan.startPeriod,
						releasedOn: m.loan.releasedOn,
						behind: m.loan.behindCentavos,
						expectedEnd: m.loan.expectedEnd
					}
				: null,
			reaches:
				s === 'saving'
					? reachMonth({
							balance: m.balanceCentavos,
							target,
							monthly: m.monthlyCentavos,
							from: m.startPeriod > thisMonth ? m.startPeriod : thisMonth
						})
					: null,
			short: short.get(m.id) ?? null
		};
	};
	const states = members.map((m) => memberState(m, target));
	return {
		members: pageRows.map(toRow),
		openMember: openMember ? toRow(openMember) : null,
		history,
		entries,
		shares,
		people,
		target,
		rules: {
			interestBps: settings.interestBps,
			maxTermMonths: settings.maxTermMonths,
			loanMultiple: settings.loanMultiple
		},
		nextMonth: monthsAfter(thisMonth, 1),
		summary: {
			fund: fund.savings + fund.unshared,
			savings: fund.savings,
			unshared: fund.unshared,
			cash: fund.cash,
			lent: fund.lent,
			borrowers: members.filter((m) => m.loan).length,
			savedThisYear,
			members: members.length,
			complete: states.filter((s) => s === 'complete').length,
			leftCount: members.filter((m) => m.employeeStatus === 'separated' && m.balanceCentavos > 0).length,
			leftAmount: members.filter((m) => m.employeeStatus === 'separated').reduce((t, m) => t + m.balanceCentavos, 0)
		},
		params: { q, state },
		page,
		pageCount,
		pageSize,
		pageSizes: PAGE_SIZES,
		total: matches.length,
		thisMonth,
		today
	};
};

const fd = async (request: Request) => Object.fromEntries(await request.formData());

export const actions: Actions = {
	add: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberFormSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the member details.' });
		try {
			const org = await getOrganization();
			const { member, openingCentavos } = await addMember(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.member_add',
				entityType: 'savings_member',
				entityId: member.id,
				after: {
					employeeId: member.employeeId,
					monthlyCentavos: member.monthlyCentavos,
					openingCentavos,
					startPeriod: member.startPeriod,
					consentOn: member.consentOn
				}
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Member added. Savings start with the next payroll you generate.' };
	},

	edit: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberEditSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the amounts.' });
		try {
			const org = await getOrganization();
			const { before, after, openingBefore, openingAfter } = await editMember(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.member_edit',
				entityType: 'savings_member',
				entityId: after.id,
				before: {
					monthlyCentavos: before.monthlyCentavos,
					openingCentavos: openingBefore,
					startPeriod: before.startPeriod,
					consentOn: before.consentOn
				},
				after: {
					monthlyCentavos: after.monthlyCentavos,
					openingCentavos: openingAfter,
					startPeriod: after.startPeriod,
					consentOn: after.consentOn
				}
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Saved. Regenerate any draft payroll to pick up the change.' };
	},

	status: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberStatusSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the reason.' });
		try {
			const org = await getOrganization();
			const member = await setMemberStatus(org.id, parsed.data);
			await writeAudit({
				actor: locals.user,
				action: `savings.member_${member.status}`,
				entityType: 'savings_member',
				entityId: member.id,
				after: { status: member.status, note: member.statusNote }
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return {
			ok:
				parsed.data.to === 'stopped'
					? 'Saving stopped. Regenerate any draft payroll to apply it.'
					: 'Saving resumed. Regenerate any draft payroll to apply it.'
		};
	},

	lend: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = fundLoanSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the loan details.' });
		try {
			const org = await getOrganization();
			const { loan, amount } = await lendFromFund(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.loan_release',
				entityType: 'employee_loan',
				entityId: loan.id,
				after: {
					employeeId: loan.employeeId,
					amountCentavos: amount,
					interestCentavos: loan.interestCentavos,
					interestRateBps: loan.interestRateBps,
					amortizationCentavos: loan.amortizationCentavos,
					startPeriod: loan.startPeriod
				}
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Loan recorded. Print the agreement for signing, and regenerate any draft payroll it should be deducted from.' };
	},

	payoff: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = payoffSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the payment.' });
		try {
			const org = await getOrganization();
			const { loan, payment } = await payOffFundLoan(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.loan_payoff',
				entityType: 'employee_loan',
				entityId: loan.id,
				after: { paidOn: payment.paidOn, amountCentavos: payment.amountCentavos }
			});
		} catch (e) {
			if (e instanceof SavingsError || e instanceof LoanError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Loan paid off. Regenerate any draft payroll so it is not deducted again.' };
	},

	cancelLoan: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = z
			.object({ loanId: z.string().uuid(), note: z.string().trim().min(3, 'Say why it is cancelled.').max(500) })
			.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Say why it is cancelled.' });
		try {
			const org = await getOrganization();
			const loan = await setLoanStatus(org.id, { ...parsed.data, to: 'cancelled' });
			await writeAudit({
				actor: locals.user,
				action: 'loan.cancelled',
				entityType: 'employee_loan',
				entityId: loan.id,
				after: { status: loan.status, note: parsed.data.note }
			});
		} catch (e) {
			if (e instanceof LoanError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Loan cancelled. The money is back in the fund.' };
	}
};
