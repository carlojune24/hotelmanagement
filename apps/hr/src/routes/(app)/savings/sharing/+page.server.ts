import { fail, type RequestEvent } from '@sveltejs/kit';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { businessDateFor } from '$lib/server/time';
import { SavingsError } from '$lib/server/hr/savings';
import {
	addExpense,
	draftPayrolls,
	expenseSchema,
	getFund,
	getSharedYear,
	listExpenses,
	listYears,
	shareStamp,
	shareYear,
	shareYearSchema,
	voidExpense,
	voidSchema,
	voidYear,
	yearToShare
} from '$lib/server/hr/savings-fund';
import type { z } from 'zod';
import type { Actions, PageServerLoad } from './$types';

const TZ = 'Asia/Manila';

export const load: PageServerLoad = async ({ locals, url }) => {
	requireCap(locals.user, locals.access, 'payroll:*');
	const org = await getOrganization();
	const today = businessDateFor(TZ);
	const [fund, history, allExpenses] = await Promise.all([getFund(org.id), listYears(org.id), listExpenses(org.id)]);
	const next = yearToShare(fund);
	const sharedYears = history.filter((y) => !y.voidedAt);
	const years = [...fund.openYears.map((y) => y.year), ...sharedYears.map((y) => y.year)].sort((a, b) => b - a);
	const asked = Number(url.searchParams.get('year'));
	const year = years.includes(asked) ? asked : (next?.year ?? years[0]!);

	const sharedRow = sharedYears.find((y) => y.year === year);
	const openYear = fund.openYears.find((y) => y.year === year);
	const shared = sharedRow ? await getSharedYear(org.id, sharedRow.id) : null;
	const rows = shared
		? shared.shares.map((s) => ({ id: s.memberId, name: s.employeeName, no: s.employeeNo, basis: s.basisCentavos, share: s.amountCentavos }))
		: fund.members
				.map((m, i) => ({ id: m.id, name: m.employeeName, no: m.employeeNo, basis: openYear!.basis[i]!, share: openYear!.shares[i]! }))
				.filter((r) => r.basis > 0);

	return {
		year,
		years,
		today,
		cash: fund.cash,
		figures: shared
			? {
					interest: shared.year.interestCentavos,
					expenses: shared.year.expensesCentavos,
					carried: shared.year.carriedCentavos,
					pool: shared.year.sharedCentavos
				}
			: { interest: openYear!.interest, expenses: openYear!.expenses, carried: openYear!.carried, pool: openYear!.pool },
		shared: sharedRow ? { id: sharedRow.id, paidOn: sharedRow.paidOn, latest: sharedRow.id === sharedYears[0]!.id } : null,
		ended: openYear?.ended ?? true,
		/** An earlier year that has to be shared before this one. */
		firstShare: next && next.year < year ? next.year : null,
		stamp: openYear ? shareStamp(openYear) : '',
		drafts: shared ? 0 : await draftPayrolls(org.id, year),
		rows,
		undone: history
			.filter((y) => y.voidedAt && y.year === year)
			.map((y) => ({ id: y.id, amount: y.sharedCentavos, paidOn: y.paidOn, reason: y.voidReason })),
		expenses: allExpenses.filter((x) => x.spentOn.startsWith(`${year}-`))
	};
};

/** Every action here checks the same permission, reads the same form shape and reports the same errors. */
async function act<S extends z.ZodType>(
	{ request, locals }: RequestEvent,
	schema: S,
	run: (orgId: string, input: z.output<S>, userId: string) => Promise<{ ok: string; action: string; type: string; id: string; after: Record<string, unknown> }>
) {
	requireCap(locals.user, locals.access, 'payroll:*');
	const parsed = schema.safeParse(Object.fromEntries(await request.formData()));
	if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the details.' });
	try {
		const org = await getOrganization();
		const done = await run(org.id, parsed.data, locals.user!.id);
		await writeAudit({ actor: locals.user, action: done.action, entityType: done.type, entityId: done.id, after: done.after });
		return { ok: done.ok };
	} catch (e) {
		if (e instanceof SavingsError) return fail(400, { error: e.message });
		throw e;
	}
}

export const actions: Actions = {
	share: (event) =>
		act(event, shareYearSchema, async (org, input, userId) => {
			const y = await shareYear(org, input, userId);
			return {
				ok: `${y.year} is shared. Print the register for signing.`,
				action: 'savings.year_share',
				type: 'savings_year',
				id: y.id,
				after: { year: y.year, sharedCentavos: y.sharedCentavos, paidOn: y.paidOn }
			};
		}),

	undo: (event) =>
		act(event, voidSchema, async (org, input, userId) => {
			const y = await voidYear(org, input, userId);
			return {
				ok: `Undone. ${y.year} can be shared again.`,
				action: 'savings.year_undo',
				type: 'savings_year',
				id: y.id,
				after: { year: y.year, sharedCentavos: y.sharedCentavos, reason: input.reason }
			};
		}),

	addExpense: (event) =>
		act(event, expenseSchema, async (org, input, userId) => {
			const x = await addExpense(org, input, userId);
			return {
				ok: 'Expense added.',
				action: 'savings.expense_add',
				type: 'savings_expense',
				id: x.id,
				after: { spentOn: x.spentOn, amountCentavos: x.amountCentavos, note: x.note }
			};
		}),

	voidExpense: (event) =>
		act(event, voidSchema, async (org, input, userId) => {
			const x = await voidExpense(org, input, userId);
			return {
				ok: 'Expense voided. The money is back in the fund.',
				action: 'savings.expense_void',
				type: 'savings_expense',
				id: x.id,
				after: { amountCentavos: x.amountCentavos, reason: input.reason }
			};
		})
};
