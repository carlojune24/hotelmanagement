import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import { businessDateFor } from '$lib/server/time';
import {
	employeeLoanPayments,
	employeeLoans,
	employees,
	loanTypes,
	organizations,
	payrollBatches,
	payrollLoanDeductions,
	payrollRunLines,
	payrollRuns,
	payrollSavingsDeductions,
	savingsEntries,
	savingsExpenses,
	savingsMembers,
	savingsShares,
	savingsYears,
	users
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
import { addPayment, listLoanTypes, listLoans, scheduleStatus, skipMonthsByLoan, voidPayment, type LoanRow } from './loans';
import { SavingsError, WITHDRAWAL_KINDS, getSavingsSettings, listMembers, type MemberRow, type SavingsSettings } from './savings';

/**
 * The fund as a whole: members' savings, loans out of it, and the interest they earned.
 * Always true, because each side is derived from the same payslips and payments:
 *   savings + earnings not yet shared = cash + principal still lent out
 *   earnings not yet shared = interest earned − expenses − shares paid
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

async function withdrawnByMonth(memberIds: string[]): Promise<ByMonth> {
	if (memberIds.length === 0) return new Map();
	const month = sql<string>`to_char(${savingsEntries.paidOn}, 'YYYY-MM')`;
	return group(
		await db
			.select({ id: savingsEntries.memberId, month, total: sql<number>`sum(${savingsEntries.amountCentavos})::bigint` })
			.from(savingsEntries)
			.where(and(inArray(savingsEntries.memberId, memberIds), inArray(savingsEntries.kind, WITHDRAWAL_KINDS), isNull(savingsEntries.voidedAt)))
			.groupBy(savingsEntries.memberId, month)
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
	/** Their part of the earnings not yet shared out. An estimate until that year is shared. */
	estimatedCentavos: number;
	ownedCentavos: number;
	/** What clears their open fund loan today; 0 without one. */
	owesCentavos: number;
	loan: (LoanRow & { behindCentavos: number; expectedEnd: string | null }) | null;
	/** How much they could borrow now; zero while a loan is open. */
	canBorrow: BorrowLimit;
}

/** A year not shared out yet, as it stands now. */
export interface OpenYear {
	year: number;
	/** Over, so it can be shared. */
	ended: boolean;
	interest: number;
	expenses: number;
	carried: number;
	/** What there is to share; zero or less moves into the next year. */
	pool: number;
	/** Per member, in the order of `Fund.members`. */
	basis: number[];
	shares: number[];
}

export interface Fund {
	settings: SavingsSettings;
	members: FundMember[];
	savings: number;
	/** All interest received since the fund began. */
	earned: number;
	/** Interest less expenses and less what was already shared out. */
	unshared: number;
	openYears: OpenYear[];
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
	const [saved, withdrawn, repaid, skips, spent, shared] = await Promise.all([
		savedByMonth(members.map((m) => m.id)),
		withdrawnByMonth(members.map((m) => m.id)),
		repaidByMonth(loanIds),
		skipMonthsByLoan(loanIds),
		db
			.select({ on: savingsExpenses.spentOn, amount: savingsExpenses.amountCentavos })
			.from(savingsExpenses)
			.where(and(eq(savingsExpenses.organizationId, organizationId), isNull(savingsExpenses.voidedAt))),
		db
			.select({ year: savingsYears.year, amount: savingsYears.sharedCentavos })
			.from(savingsYears)
			.where(and(eq(savingsYears.organizationId, organizationId), isNull(savingsYears.voidedAt)))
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
	const spentTo = (last: string) => spent.reduce((t, x) => (x.on.slice(0, 7) <= last ? t + x.amount : t), 0);
	const sharedTotal = shared.reduce((t, y) => t + y.amount, 0);
	const unshared = earned - spentTo('9999-12') - sharedTotal;
	const cash = savings + unshared - lent;

	// Each year's earnings are shared by month-end savings of that year, so saving more or earlier earns more.
	const estimates = members.map(() => 0);
	const openYears: OpenYear[] = [];
	const interestTo = (last: string) => loans.reduce((t, l) => t + interestEarned(l, upTo(repaid.get(l.id), last)), 0);
	const months = [...[...repaid.values()].flatMap((m) => [...m.keys()]), ...spent.map((x) => x.on.slice(0, 7))].sort();
	const horizon = [thisMonth, months.at(-1) ?? thisMonth].sort().at(-1)!;
	const firstOpen = shared.length > 0 ? Math.max(...shared.map((y) => y.year)) + 1 : Number((months[0] ?? horizon).slice(0, 4));
	let given = sharedTotal;
	for (let year = firstOpen; year <= Number(horizon.slice(0, 4)); year++) {
		const [end, before] = [`${year}-12`, `${year - 1}-12`];
		const interest = interestTo(end) - interestTo(before);
		const expenses = spentTo(end) - spentTo(before);
		// Counted from the start of the fund, so a late payment or correction in a shared year lands in the next one.
		const pool = interestTo(end) - spentTo(end) - given;
		const weights = members.map((m) => {
			// Savings from before this system count from the month they became a member here.
			const joined = [m.startPeriod, manilaMonth(m.createdAt)].sort()[0]!;
			let weight = 0;
			for (let month = `${year}-01`; month <= `${year}-12` && month <= horizon; month = monthsAfter(month, 1)) {
				const held = (joined <= month ? m.openingCentavos : 0) + upTo(saved.get(m.id), month) - upTo(withdrawn.get(m.id), month);
				weight += Math.max(0, held);
			}
			return weight;
		});
		// Interest dated before anyone's savings here still belongs to the members: share it by what they hold now.
		const basis = weights.some((w) => w > 0) ? weights : members.map((m) => m.balanceCentavos);
		const shares = sharePool(pool, basis);
		shares.forEach((share, i) => (estimates[i]! += share));
		given += Math.max(0, pool);
		openYears.push({
			year,
			ended: `${year}-12` < thisMonth,
			interest,
			expenses,
			carried: pool - interest + expenses,
			pool,
			basis,
			shares
		});
	}

	const openLoan = new Map(loans.filter((l) => l.status === 'active' || l.status === 'paused').map((l) => [l.employeeId, l]));
	return {
		settings,
		savings,
		earned,
		unshared,
		openYears,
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
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Money leaves the fund one step at a time per company: the next one waits here, then sees the cash this one took. */
const lockFund = (tx: Tx, organizationId: string) =>
	tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, organizationId)).for('update');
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
		await lockFund(tx, organizationId);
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

// ---------------------------------------------------------------------------
// Expenses and yearly sharing
// ---------------------------------------------------------------------------

export const expenseSchema = z.object({
	spentOn: z.string().regex(DAY, 'Pick the date it was paid.'),
	amount: z.coerce.number().min(0.01, 'Enter the amount.').max(100_000_000),
	note: z.string().trim().min(3, 'Say what it was for.').max(300)
});

export const voidSchema = z.object({ id: z.string().uuid(), reason: z.string().trim().min(3, 'Say why.').max(300) });

export async function addExpense(organizationId: string, input: z.infer<typeof expenseSchema>, userId: string | null) {
	if (input.spentOn > businessDateFor(TZ)) throw new SavingsError('The date cannot be in the future.');
	const amountCentavos = Math.round(input.amount * 100);
	return db.transaction(async (tx) => {
		await lockFund(tx, organizationId);
		const { cash } = await getFund(organizationId);
		if (amountCentavos > cash) throw new SavingsError(`The fund only has ${peso(Math.max(0, cash))} in cash.`);
		const [row] = await tx
			.insert(savingsExpenses)
			.values({ organizationId, spentOn: input.spentOn, amountCentavos, note: input.note, createdByUserId: userId })
			.returning();
		return row!;
	});
}

export async function voidExpense(organizationId: string, input: z.infer<typeof voidSchema>, userId: string | null) {
	const [row] = await db
		.update(savingsExpenses)
		.set({ voidedAt: new Date(), voidedByUserId: userId, voidReason: input.reason })
		.where(and(eq(savingsExpenses.id, input.id), eq(savingsExpenses.organizationId, organizationId), isNull(savingsExpenses.voidedAt)))
		.returning();
	if (!row) throw new SavingsError('That expense does not exist or is already voided.');
	return row;
}

/** Newest first, voided ones included. */
export const listExpenses = (organizationId: string) =>
	db
		.select({
			id: savingsExpenses.id,
			spentOn: savingsExpenses.spentOn,
			amountCentavos: savingsExpenses.amountCentavos,
			note: savingsExpenses.note,
			voidedAt: savingsExpenses.voidedAt,
			voidReason: savingsExpenses.voidReason,
			by: users.name
		})
		.from(savingsExpenses)
		.leftJoin(users, eq(users.id, savingsExpenses.createdByUserId))
		.where(eq(savingsExpenses.organizationId, organizationId))
		.orderBy(desc(savingsExpenses.spentOn), desc(savingsExpenses.createdAt));

/** Payrolls of a year with members on them that are still drafts, so nothing in them counts yet. */
export async function draftPayrolls(organizationId: string, year: number): Promise<number> {
	const [row] = await db
		.select({ n: sql<number>`count(distinct ${payrollBatches.id})::int` })
		.from(payrollBatches)
		.innerJoin(payrollRuns, eq(payrollRuns.id, payrollBatches.runId))
		.innerJoin(payrollRunLines, eq(payrollRunLines.batchId, payrollBatches.id))
		.innerJoin(savingsMembers, eq(savingsMembers.employeeId, payrollRunLines.employeeId))
		.where(
			and(
				eq(savingsMembers.organizationId, organizationId),
				notInArray(payrollBatches.status, ['locked', 'released']),
				sql`to_char(${payrollRuns.payDate}, 'YYYY') = ${String(year)}`
			)
		);
	return row?.n ?? 0;
}

/** The first finished year with something to share. Years are shared in order. */
export const yearToShare = (fund: Fund) => fund.openYears.find((y) => y.ended && y.pool > 0) ?? null;

/** Changes whenever the money or anyone's part of it does. */
export const shareStamp = (y: OpenYear) => `${y.pool}:${y.basis.join(',')}`;

export const shareYearSchema = z.object({
	year: z.coerce.number().int(),
	paidOn: z.string().regex(DAY, 'Pick the date the shares are paid.'),
	/** The `shareStamp` of the preview the person saw. */
	expected: z.string()
});

/** Freezes a year's shares and takes them out of the fund's cash. */
export async function shareYear(organizationId: string, input: z.infer<typeof shareYearSchema>, userId: string | null) {
	if (input.paidOn > businessDateFor(TZ)) throw new SavingsError('The payment date cannot be in the future.');
	if (input.paidOn <= `${input.year}-12-31`) throw new SavingsError(`The shares of ${input.year} are paid after the year ends.`);
	return db.transaction(async (tx) => {
		await lockFund(tx, organizationId);
		const fund = await getFund(organizationId);
		const y = yearToShare(fund);
		if (!y || y.year !== input.year) {
			throw new SavingsError(y ? `Share ${y.year} first.` : `There is nothing to share for ${input.year}.`);
		}
		if (shareStamp(y) !== input.expected) throw new SavingsError('The figures changed while this was open. Check the new shares and try again.');
		if (y.pool > fund.cash) {
			throw new SavingsError(`The shares need ${peso(y.pool)}, but the fund has ${peso(Math.max(0, fund.cash))} in cash. Wait for loan payments to come in.`);
		}
		const [row] = await tx
			.insert(savingsYears)
			.values({
				organizationId,
				year: y.year,
				interestCentavos: y.interest,
				expensesCentavos: y.expenses,
				carriedCentavos: y.carried,
				sharedCentavos: y.pool,
				paidOn: input.paidOn,
				createdByUserId: userId
			})
			.returning();
		const rows = fund.members
			.map((m, i) => ({ yearId: row!.id, memberId: m.id, basisCentavos: y.basis[i]!, amountCentavos: y.shares[i]! }))
			.filter((r) => r.amountCentavos > 0);
		await tx.insert(savingsShares).values(rows);
		return row!;
	});
}

/** Takes back a shared year so it can be corrected and shared again. Only the latest, because later years build on it. */
export async function voidYear(organizationId: string, input: z.infer<typeof voidSchema>, userId: string | null) {
	return db.transaction(async (tx) => {
		await lockFund(tx, organizationId);
		const [latest] = await tx
			.select({ id: savingsYears.id })
			.from(savingsYears)
			.where(and(eq(savingsYears.organizationId, organizationId), isNull(savingsYears.voidedAt)))
			.orderBy(desc(savingsYears.year))
			.limit(1);
		if (latest?.id !== input.id) throw new SavingsError('Only the latest shared year can be undone.');
		const [row] = await tx
			.update(savingsYears)
			.set({ voidedAt: new Date(), voidedByUserId: userId, voidReason: input.reason })
			.where(eq(savingsYears.id, input.id))
			.returning();
		return row!;
	});
}

/** Shared years, newest first, undone ones included. */
export const listYears = (organizationId: string) =>
	db
		.select()
		.from(savingsYears)
		.where(eq(savingsYears.organizationId, organizationId))
		.orderBy(desc(savingsYears.year), desc(savingsYears.createdAt));

/** A shared year with everyone's frozen share, by name; null when it is not this company's. */
export async function getSharedYear(organizationId: string, yearId: string) {
	const year = await db
		.select()
		.from(savingsYears)
		.where(and(eq(savingsYears.id, yearId), eq(savingsYears.organizationId, organizationId)))
		.then((r) => r.at(0));
	if (!year) return null;
	const shares = await db
		.select({
			memberId: savingsShares.memberId,
			last: employees.lastName,
			first: employees.firstName,
			employeeNo: employees.employeeNo,
			basisCentavos: savingsShares.basisCentavos,
			amountCentavos: savingsShares.amountCentavos
		})
		.from(savingsShares)
		.innerJoin(savingsMembers, eq(savingsMembers.id, savingsShares.memberId))
		.innerJoin(employees, eq(employees.id, savingsMembers.employeeId))
		.where(eq(savingsShares.yearId, yearId))
		.orderBy(asc(employees.lastName), asc(employees.firstName), asc(savingsShares.memberId));
	return { year, shares: shares.map(({ last, first, ...s }) => ({ ...s, employeeName: `${last}, ${first}` })) };
}

/** Shares a member was paid, newest first. */
export const sharesOf = (memberId: string) =>
	db
		.select({ year: savingsYears.year, paidOn: savingsYears.paidOn, amountCentavos: savingsShares.amountCentavos })
		.from(savingsShares)
		.innerJoin(savingsYears, eq(savingsYears.id, savingsShares.yearId))
		.where(and(eq(savingsShares.memberId, memberId), isNull(savingsYears.voidedAt)))
		.orderBy(desc(savingsYears.year));

// ---------------------------------------------------------------------------
// Settling someone who leaves
// ---------------------------------------------------------------------------

export interface LeaverSavings {
	memberId: string;
	savings: number;
	/** What clears their fund loan today. */
	owes: number;
	/** Savings used for that loan. */
	offset: number;
	/** Savings paid to them. */
	refund: number;
	estimated: number;
	cash: number;
	/** Draft payslips that still save or take a fund loan payment for them. */
	drafts: number;
	entries: Array<{ id: string; kind: 'offset' | 'refund'; amountCentavos: number; paidOn: string; voidedAt: Date | null; voidReason: string | null }>;
}

/** A leaver's place in the fund: their savings pay their fund loan first and the rest goes to them. Null when never a member. */
export async function leaverSavings(organizationId: string, employeeId: string): Promise<LeaverSavings | null> {
	const fund = await getFund(organizationId);
	const m = fund.members.find((x) => x.employeeId === employeeId);
	if (!m) return null;
	const draftLines = and(eq(payrollRunLines.employeeId, employeeId), notInArray(payrollBatches.status, ['locked', 'released']));
	const [saving, paying, entries] = await Promise.all([
		db
			.select({ id: payrollRunLines.id })
			.from(payrollSavingsDeductions)
			.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
			.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
			.where(and(draftLines, sql`${payrollSavingsDeductions.deductedCentavos} > 0`)),
		db
			.select({ id: payrollRunLines.id })
			.from(payrollLoanDeductions)
			.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollLoanDeductions.lineId))
			.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
			.where(and(draftLines, eq(payrollLoanDeductions.kind, FUND_KIND), sql`${payrollLoanDeductions.deductedCentavos} > 0`)),
		db
			.select()
			.from(savingsEntries)
			.where(and(eq(savingsEntries.memberId, m.id), inArray(savingsEntries.kind, WITHDRAWAL_KINDS)))
			.orderBy(asc(savingsEntries.createdAt), asc(savingsEntries.kind))
	]);
	const savings = Math.max(0, m.balanceCentavos);
	const offset = Math.min(savings, m.owesCentavos);
	return {
		memberId: m.id,
		savings,
		owes: m.owesCentavos,
		offset,
		refund: savings - offset,
		estimated: m.estimatedCentavos,
		cash: fund.cash,
		drafts: new Set([...saving, ...paying].map((r) => r.id)).size,
		entries: entries.map((x) => ({
			id: x.id,
			kind: x.kind as 'offset' | 'refund',
			amountCentavos: x.amountCentavos,
			paidOn: x.paidOn!,
			voidedAt: x.voidedAt,
			voidReason: x.voidReason
		}))
	};
}

export const settleSchema = z.object({
	paidOn: z.string().regex(DAY, 'Pick the date.'),
	/** The amounts the person was shown. */
	offset: z.coerce.number().int(),
	refund: z.coerce.number().int()
});

/** Uses a leaver's savings for their fund loan, refunds the rest, and stops their payroll savings, all or nothing. */
export async function settleSavings(
	organizationId: string,
	who: { separationId: string; employeeId: string },
	input: z.infer<typeof settleSchema>,
	userId: string | null
) {
	if (input.paidOn > businessDateFor(TZ)) throw new SavingsError('The date cannot be in the future.');
	return db.transaction(async (lock) => {
		await lockFund(lock, organizationId);
		const s = await leaverSavings(organizationId, who.employeeId);
		if (!s || s.savings === 0) throw new SavingsError('They have no savings left in the fund.');
		if (s.drafts > 0) throw new SavingsError('A draft payroll still has their savings or loan payment on it. Lock it or regenerate it without them first.');
		if (s.offset !== input.offset || s.refund !== input.refund) {
			throw new SavingsError('The amounts changed while this was open. Check them and try again.');
		}
		if (s.refund > s.cash) {
			throw new SavingsError(`The refund needs ${peso(s.refund)}, but the fund has ${peso(Math.max(0, s.cash))} in cash. Wait for loan payments to come in.`);
		}
		const write = async (tx: Tx, loanPaymentId: string | null) => {
			const entry = { memberId: s.memberId, paidOn: input.paidOn, separationId: who.separationId, createdByUserId: userId };
			if (s.offset > 0) await tx.insert(savingsEntries).values({ ...entry, kind: 'offset', amountCentavos: s.offset, loanPaymentId });
			if (s.refund > 0) await tx.insert(savingsEntries).values({ ...entry, kind: 'refund', amountCentavos: s.refund });
			await tx
				.update(savingsMembers)
				.set({ status: 'stopped', statusNote: 'Savings settled when they left.', updatedAt: new Date() })
				.where(and(eq(savingsMembers.id, s.memberId), eq(savingsMembers.status, 'active')));
		};
		if (s.offset === 0) await write(lock, null);
		else {
			const [loan] = (await listLoans(organizationId, { kind: FUND_KIND, statuses: ['active', 'paused'] })).filter(
				(l) => l.employeeId === who.employeeId
			);
			await addPayment(
				organizationId,
				{ loanId: loan!.id, paidOn: input.paidOn, amount: s.offset / 100, note: 'Paid from their savings when they left' },
				userId,
				{ within: write }
			);
		}
		return { offset: s.offset, refund: s.refund };
	});
}

/** Takes back one offset or refund. An offset also takes back the loan payment it made. */
export async function undoWithdrawal(organizationId: string, separationId: string, input: z.infer<typeof voidSchema>, userId: string | null) {
	return db.transaction(async (lock) => {
		await lockFund(lock, organizationId);
		const [entry] = await db
			.select({ entry: savingsEntries })
			.from(savingsEntries)
			.innerJoin(savingsMembers, eq(savingsMembers.id, savingsEntries.memberId))
			.where(
				and(
					eq(savingsEntries.id, input.id),
					eq(savingsEntries.separationId, separationId),
					eq(savingsMembers.organizationId, organizationId),
					isNull(savingsEntries.voidedAt)
				)
			);
		if (!entry) throw new SavingsError('That does not exist or is already undone.');
		const undo = async (tx: Tx) => {
			await tx
				.update(savingsEntries)
				.set({ voidedAt: new Date(), voidedByUserId: userId, voidReason: input.reason })
				.where(eq(savingsEntries.id, input.id));
		};
		const { loanPaymentId } = entry.entry;
		if (loanPaymentId) await voidPayment(organizationId, { paymentId: loanPaymentId, reason: input.reason }, userId, { within: undo });
		else await undo(lock);
		return entry.entry;
	});
}
