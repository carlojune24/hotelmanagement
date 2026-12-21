import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import { businessDateFor } from '$lib/server/time';
import {
	employeeLoanPayments,
	employeeLoans,
	loanTypes,
	organizations,
	payrollBatches,
	payrollLoanDeductions,
	payrollRunLines,
	payrollRuns,
	payrollSavingsDeductions
} from '$lib/server/db/schema/index';
import {
	FUND_KIND,
	amountLent,
	borrowLimit,
	interestEarned,
	loanTerms,
	monthsAfter,
	sharePool,
	type BorrowLimit
} from '$lib/savings-core';
import { addPayment, listLoanTypes, listLoans, scheduleStatus, skipMonthsByLoan, type LoanRow } from './loans';
import { SavingsError, getSavingsSettings, listMembers, type MemberRow, type SavingsSettings } from './savings';

/**
 * The fund as a whole: members' savings, loans out of it, and the interest they earned.
 * Always true, because each side is derived from the same payslips and payments:
 *   savings + interest earned = cash + principal still lent out
 */

const TZ = 'Asia/Manila';
const manilaMonth = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(d).slice(0, 7);
const finalOnly = inArray(payrollBatches.status, ['locked', 'released']);
const payMonth = sql<string>`to_char(${payrollRuns.payDate}, 'YYYY-MM')`;
type ByMonth = Map<string, Map<string, number>>;

function group(rows: Array<{ id: string; month: string; total: number | string }>, into: ByMonth = new Map()): ByMonth {
	for (const r of rows) {
		const months = into.get(r.id) ?? new Map<string, number>();
		months.set(r.month, (months.get(r.month) ?? 0) + Number(r.total));
		into.set(r.id, months);
	}
	return into;
}

const upTo = (months: Map<string, number> | undefined, last: string) =>
	[...(months ?? [])].reduce((t, [m, v]) => (m <= last ? t + v : t), 0);

async function savedByMonth(memberIds: string[]): Promise<ByMonth> {
	if (memberIds.length === 0) return new Map();
	return group(
		await db
			.select({
				id: payrollSavingsDeductions.memberId,
				month: payMonth,
				total: sql<number>`sum(${payrollSavingsDeductions.deductedCentavos})::bigint`
			})
			.from(payrollSavingsDeductions)
			.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
			.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
			.innerJoin(payrollRuns, eq(payrollRuns.id, payrollRunLines.runId))
			.where(and(inArray(payrollSavingsDeductions.memberId, memberIds), finalOnly))
			.groupBy(payrollSavingsDeductions.memberId, payMonth)
	);
}

/** Loan money received, by month: payroll deductions by pay date, direct payments by the day they were paid. */
async function repaidByMonth(loanIds: string[]): Promise<ByMonth> {
	if (loanIds.length === 0) return new Map();
	const paidMonth = sql<string>`to_char(${employeeLoanPayments.paidOn}, 'YYYY-MM')`;
	const [payroll, direct] = await Promise.all([
		db
			.select({
				id: payrollLoanDeductions.loanId,
				month: payMonth,
				total: sql<number>`sum(${payrollLoanDeductions.deductedCentavos})::bigint`
			})
			.from(payrollLoanDeductions)
			.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollLoanDeductions.lineId))
			.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
			.innerJoin(payrollRuns, eq(payrollRuns.id, payrollRunLines.runId))
			.where(and(inArray(payrollLoanDeductions.loanId, loanIds), finalOnly))
			.groupBy(payrollLoanDeductions.loanId, payMonth),
		db
			.select({
				id: employeeLoanPayments.loanId,
				month: paidMonth,
				total: sql<number>`sum(${employeeLoanPayments.amountCentavos})::bigint`
			})
			.from(employeeLoanPayments)
			.where(and(inArray(employeeLoanPayments.loanId, loanIds), isNull(employeeLoanPayments.voidedAt)))
			.groupBy(employeeLoanPayments.loanId, paidMonth)
	]);
	return group(direct, group(payroll));
}

export interface FundMember extends MemberRow {
	/** Their part of all interest earned so far. An estimate: nothing is final until a year is shared out. */
	estimatedCentavos: number;
	ownedCentavos: number;
	/** What clears their open fund loan today; 0 without one. */
	owesCentavos: number;
	loan: (LoanRow & { behindCentavos: number; expectedEnd: string | null }) | null;
	/** How much they could borrow now; zero while a loan is open. */
	canBorrow: BorrowLimit;
}

export interface Fund {
	settings: SavingsSettings;
	members: FundMember[];
	savings: number;
	earned: number;
	/** Principal out with members, without interest still to come. */
	lent: number;
	cash: number;
}

export async function getFund(organizationId: string): Promise<Fund> {
	const [members, settings, allLoans] = await Promise.all([
		listMembers(organizationId),
		getSavingsSettings(organizationId),
		listLoans(organizationId, { kind: FUND_KIND })
	]);
	// A cancelled loan was never released, so no money moved.
	const loans = allLoans.filter((l) => l.status !== 'cancelled');
	const loanIds = loans.map((l) => l.id);
	const [saved, repaid, skips] = await Promise.all([
		savedByMonth(members.map((m) => m.id)),
		repaidByMonth(loanIds),
		skipMonthsByLoan(loanIds)
	]);
	const thisMonth = businessDateFor(TZ).slice(0, 7);

	const savings = members.reduce((t, m) => t + m.balanceCentavos, 0);
	let earned = 0;
	let lent = 0;
	for (const l of loans) {
		const paid = l.deductedCentavos + l.paidOutsideCentavos;
		const interest = interestEarned(l, paid);
		earned += interest;
		lent += amountLent(l) - (paid - interest);
	}
	const cash = savings + earned - lent;

	// Each year's interest is shared by month-end savings of that year, so saving more or earlier earns more.
	const estimates = members.map(() => 0);
	const months = [...repaid.values()].flatMap((m) => [...m.keys()]).sort();
	const horizon = [thisMonth, months.at(-1) ?? thisMonth].sort().at(-1)!;
	for (let year = Number((months[0] ?? horizon).slice(0, 4)); months.length > 0 && year <= Number(horizon.slice(0, 4)); year++) {
		const pool = loans.reduce(
			(t, l) =>
				t + interestEarned(l, upTo(repaid.get(l.id), `${year}-12`)) - interestEarned(l, upTo(repaid.get(l.id), `${year - 1}-12`)),
			0
		);
		if (pool <= 0) continue;
		const weights = members.map((m) => {
			// Savings from before this system count from the month they became a member here.
			const joined = [m.startPeriod, manilaMonth(m.createdAt)].sort()[0]!;
			let weight = 0;
			for (let month = `${year}-01`; month <= `${year}-12` && month <= horizon; month = monthsAfter(month, 1)) {
				weight += (joined <= month ? m.openingCentavos : 0) + upTo(saved.get(m.id), month);
			}
			return weight;
		});
		// Interest dated before anyone's savings here still belongs to the members: share it by what they hold now.
		const shares = weights.some((w) => w > 0) ? weights : members.map((m) => m.balanceCentavos);
		sharePool(pool, shares).forEach((share, i) => (estimates[i]! += share));
	}

	const openLoan = new Map(loans.filter((l) => l.status === 'active' || l.status === 'paused').map((l) => [l.employeeId, l]));
	return {
		settings,
		savings,
		earned,
		lent,
		cash,
		members: members.map((m, i) => {
			const l = openLoan.get(m.employeeId) ?? null;
			const schedule =
				l?.status === 'active'
					? scheduleStatus({
							principal: l.principalCentavos,
							alreadyPaid: 0,
							amortization: l.amortizationCentavos,
							startPeriod: l.startPeriod,
							thisMonth,
							skips: skips.get(l.id) ?? new Set(),
							paidSince: l.deductedCentavos + l.paidOutsideCentavos
						})
					: null;
			return {
				...m,
				estimatedCentavos: estimates[i]!,
				ownedCentavos: m.balanceCentavos + estimates[i]!,
				owesCentavos: l?.payoffCentavos ?? 0,
				loan: l ? { ...l, behindCentavos: schedule?.behind ?? 0, expectedEnd: schedule?.expectedEnd ?? null } : null,
				canBorrow: l
					? { limit: 0, by: 'max' as const }
					: borrowLimit({
							savings: m.balanceCentavos,
							multiple: settings.loanMultiple,
							maxLoan: settings.maxLoanCentavos,
							cash
						})
			};
		})
	};
}

// ---------------------------------------------------------------------------
// Lending and paying off
// ---------------------------------------------------------------------------

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const peso = (c: number) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(c / 100);

export const fundLoanSchema = z.object({
	memberId: z.string().uuid('Pick the member.'),
	amount: z.coerce.number().min(1, 'Enter the amount to lend.').max(100_000_000),
	releasedOn: z.string().regex(DAY, 'Pick the date the money is released.'),
	startPeriod: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Pick the first month it is deducted.'),
	/** The total the person was shown, so changed rules can never slip a different loan past them. */
	expectedTotal: z.coerce.number().int()
});

export async function lendFromFund(organizationId: string, input: z.infer<typeof fundLoanSchema>, userId: string | null) {
	const today = businessDateFor(TZ);
	if (input.releasedOn > today) throw new SavingsError('The release date cannot be in the future.');
	if (input.startPeriod < input.releasedOn.slice(0, 7)) throw new SavingsError('The first deduction cannot be before the money is released.');
	const amount = Math.round(input.amount * 100);
	// The default types are only added to an empty list, so they must exist before this one joins it.
	await listLoanTypes(organizationId);
	return db.transaction(async (tx) => {
		// One loan at a time per company: the next one waits here, then sees the cash this one took.
		await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for('update');
		const fund = await getFund(organizationId);
		const member = fund.members.find((m) => m.id === input.memberId);
		if (!member) throw new SavingsError('That member does not exist.');
		if (member.employeeStatus === 'separated' || member.separationId) throw new SavingsError('That member is leaving, so the fund cannot lend to them.');
		if (member.loan) throw new SavingsError('That member still has an open loan from the fund.');
		const { limit, by } = member.canBorrow;
		if (amount > limit) {
			const why = {
				savings: `${fund.settings.loanMultiple} times their savings`,
				max: 'the most the fund lends to one member',
				cash: 'all the cash the fund has'
			}[by];
			throw new SavingsError(`The most they can borrow now is ${peso(limit)}, which is ${why}.`);
		}
		const terms = loanTerms({
			amount,
			rateBps: fund.settings.interestBps,
			contribution: member.monthlyCentavos,
			maxTermMonths: fund.settings.maxTermMonths
		});
		if (terms.total !== input.expectedTotal) {
			throw new SavingsError('The fund rules or their contribution changed while this was open. Check the new figures and try again.');
		}
		await tx
			.insert(loanTypes)
			.values({ organizationId, key: FUND_KIND, name: 'Savings fund loan', remitTo: 'none' })
			.onConflictDoNothing();
		const [loan] = await tx
			.insert(employeeLoans)
			.values({
				organizationId,
				employeeId: member.employeeId,
				kind: FUND_KIND,
				principalCentavos: terms.total,
				interestCentavos: terms.interest,
				interestRateBps: fund.settings.interestBps,
				amortizationCentavos: terms.payment,
				termMonths: terms.months,
				startPeriod: input.startPeriod,
				releasedOn: input.releasedOn,
				createdByUserId: userId
			})
			.returning();
		return { loan: loan!, amount };
	});
}

export const payoffSchema = z.object({
	loanId: z.string().uuid(),
	paidOn: z.string().regex(DAY, 'Pick the date it was paid.'),
	/** The payoff the person was shown. */
	expected: z.coerce.number().int()
});

/** Records one payment that clears the loan and drops the interest not yet earned. */
export async function payOffFundLoan(organizationId: string, input: z.infer<typeof payoffSchema>, userId: string | null) {
	const loan = (await listLoans(organizationId, { id: input.loanId, kind: FUND_KIND }))[0];
	if (!loan) throw new SavingsError('That loan does not exist.');
	if (loan.payoffCentavos !== input.expected) throw new SavingsError('The balance changed while this was open. Check the new amount and try again.');
	return addPayment(
		organizationId,
		{ loanId: loan.id, paidOn: input.paidOn, amount: loan.payoffCentavos / 100, note: 'Paid off early' },
		userId
	);
}
