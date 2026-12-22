import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import {
	employees,
	organizations,
	payrollBatches,
	payrollRunLines,
	payrollRuns,
	payrollSavingsDeductions,
	savingsEntries,
	savingsMembers,
	separations,
	users,
	type SavingsMember
} from '$lib/server/db/schema/index';
import { monthsAfter } from '$lib/savings-core';
import { businessDateFor } from '$lib/server/time';
import { isSecondHalf, scheduledShare } from './loans';

export class SavingsError extends Error {}

const centavos = (p: number) => Math.round(p * 100);
const peso = (c: number) => new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' }).format(c / 100);
/** A number field whose "not a number" error reads like the others. */
const num = (error: string) => z.coerce.number({ error });

// ---------------------------------------------------------------------------
// Fund rules — Main HR's, under Settings → Savings fund
// ---------------------------------------------------------------------------

const settingsSchema = z.object({
	/** Payroll stops saving for a member once their savings reach this. */
	targetCentavos: z.number().int().positive().default(5_000_000),
	/** Interest on fund loans per month, in hundredths of a percent. Copied onto a loan when it is released. */
	interestBps: z.number().int().min(0).max(1_000).default(100),
	maxLoanCentavos: z.number().int().positive().default(5_000_000),
	/** A member can borrow up to this many times their own savings. */
	loanMultiple: z.number().positive().max(100).default(3),
	maxTermMonths: z.number().int().min(1).max(120).default(24),
	/** The fund (its loan, then savings) never takes a payslip below this. */
	minTakeHomeCentavos: z.number().int().min(0).default(100_000)
});
export type SavingsSettings = z.infer<typeof settingsSchema>;

export const savingsSettingsForm = z.object({
	target: num('Enter the target per member.').min(1, 'Enter a target of at least ₱1.').max(100_000_000),
	interest: num('Enter the loan interest.').min(0, 'Interest cannot be negative.').max(10, 'Interest is at most 10% a month.'),
	maxLoan: num('Enter the largest loan.').min(1, 'Enter a largest loan of at least ₱1.').max(100_000_000),
	multiple: num('Enter how many times their savings a member can borrow.').min(0.1, 'Enter how many times their savings a member can borrow.').max(100),
	maxTerm: num('Enter the longest term in months.').int('The longest term is in whole months.').min(1, 'The longest term is at least 1 month.').max(120, 'The longest term is at most 120 months.'),
	minTakeHome: num('Enter the lowest take-home pay.').min(0, 'The lowest take-home pay cannot be negative.').max(1_000_000)
});

async function orgConfig(organizationId: string) {
	const org = await db
		.select({ config: organizations.config })
		.from(organizations)
		.where(eq(organizations.id, organizationId))
		.then((r) => r.at(0));
	if (!org) throw new SavingsError('Organization not found.');
	return org.config as Record<string, unknown>;
}

export async function getSavingsSettings(organizationId: string): Promise<SavingsSettings> {
	return settingsSchema.parse((await orgConfig(organizationId)).savings ?? {});
}

export async function saveSavingsSettings(organizationId: string, input: z.infer<typeof savingsSettingsForm>) {
	const config = await orgConfig(organizationId);
	const savings = settingsSchema.parse({
		targetCentavos: centavos(input.target),
		interestBps: Math.round(input.interest * 100),
		maxLoanCentavos: centavos(input.maxLoan),
		loanMultiple: input.multiple,
		maxTermMonths: input.maxTerm,
		minTakeHomeCentavos: centavos(input.minTakeHome)
	});
	await db
		.update(organizations)
		.set({ config: { ...config, savings }, updatedAt: new Date() })
		.where(eq(organizations.id, organizationId));
	return savings;
}

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

/** This cutoff's saving, trimmed so the balance lands exactly on the target. */
export const savingDue = (i: { scheduled: number; balance: number; target: number }) =>
	Math.max(0, Math.min(i.scheduled, i.target - i.balance));

/** The month the target is reached if the monthly amount keeps being saved; null once it is reached. */
export function reachMonth(i: { balance: number; target: number; monthly: number; from: string }): string | null {
	if (i.balance >= i.target || i.monthly <= 0) return null;
	return monthsAfter(i.from, Math.ceil((i.target - i.balance) / i.monthly) - 1);
}

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

const monthly = num('Enter the monthly amount.').min(1, 'Enter a monthly amount of at least ₱1.').max(1_000_000);
const opening = num('Enter what they saved before this system.').min(0, 'Savings before this system cannot be negative.').max(100_000_000).optional();
const startPeriod = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Pick the first month it is deducted.');
const consentOn = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter the date they signed the deduction consent.')
	.refine((d) => d <= businessDateFor('Asia/Manila'), 'The consent date cannot be in the future.');

export const memberFormSchema = z.object({
	employeeId: z.string().uuid('Pick the employee.'),
	monthly,
	opening,
	startPeriod,
	consentOn
});

export const memberEditSchema = z.object({
	memberId: z.string().uuid(),
	monthly,
	opening,
	/** Only sent while no locked payslip has saved for them; absent = unchanged. */
	startPeriod: startPeriod.optional(),
	consentOn
});

export const memberStatusSchema = z.object({
	memberId: z.string().uuid(),
	to: z.enum(['active', 'stopped']),
	note: z.string().trim().max(300).optional()
});

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Savings that count: on a locked or released batch. */
const finalOnly = inArray(payrollBatches.status, ['locked', 'released']);

async function savedByMember(memberIds: string[], exceptRunId?: string): Promise<Map<string, number>> {
	if (memberIds.length === 0) return new Map();
	const rows = await db
		.select({
			memberId: payrollSavingsDeductions.memberId,
			total: sql<number>`coalesce(sum(${payrollSavingsDeductions.deductedCentavos}), 0)::bigint`
		})
		.from(payrollSavingsDeductions)
		.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
		.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
		.where(
			and(
				inArray(payrollSavingsDeductions.memberId, memberIds),
				finalOnly,
				exceptRunId ? ne(payrollRunLines.runId, exceptRunId) : undefined
			)
		)
		.groupBy(payrollSavingsDeductions.memberId);
	return new Map(rows.map((r) => [r.memberId, Number(r.total)]));
}

/** What was taken out of savings when someone left. */
export const WITHDRAWAL_KINDS = ['offset', 'refund'];

const openingByMember = (memberIds: string[]) => entriesByMember(memberIds, ['opening']);
const withdrawnByMember = (memberIds: string[]) => entriesByMember(memberIds, WITHDRAWAL_KINDS);

async function entriesByMember(memberIds: string[], kinds: string[]): Promise<Map<string, number>> {
	if (memberIds.length === 0) return new Map();
	const rows = await db
		.select({ memberId: savingsEntries.memberId, total: sql<number>`coalesce(sum(${savingsEntries.amountCentavos}), 0)::bigint` })
		.from(savingsEntries)
		.where(and(inArray(savingsEntries.memberId, memberIds), inArray(savingsEntries.kind, kinds), isNull(savingsEntries.voidedAt)))
		.groupBy(savingsEntries.memberId);
	return new Map(rows.map((r) => [r.memberId, Number(r.total)]));
}

export interface MemberRow extends SavingsMember {
	employeeName: string;
	employeeNo: string;
	employeeStatus: string;
	separationId: string | null;
	openingCentavos: number;
	/** Taken by locked or released payslips. */
	savedCentavos: number;
	/** Used for their loan or paid to them when they left. */
	withdrawnCentavos: number;
	balanceCentavos: number;
}

/**
 * Every member with a derived balance, by name.
 * shortcut: loads the whole membership and filters in memory, move filters to SQL past a few thousand members.
 */
export async function listMembers(organizationId: string): Promise<MemberRow[]> {
	const rows = await db
		.select({
			member: savingsMembers,
			last: employees.lastName,
			first: employees.firstName,
			no: employees.employeeNo,
			status: employees.status,
			separationId: separations.id
		})
		.from(savingsMembers)
		.innerJoin(employees, eq(employees.id, savingsMembers.employeeId))
		.leftJoin(separations, eq(separations.employeeId, employees.id))
		.where(eq(savingsMembers.organizationId, organizationId))
		.orderBy(asc(employees.lastName), asc(employees.firstName), asc(savingsMembers.id));
	const ids = rows.map((r) => r.member.id);
	const [saved, openings, withdrawn] = await Promise.all([savedByMember(ids), openingByMember(ids), withdrawnByMember(ids)]);
	return rows.map((r) => {
		const s = saved.get(r.member.id) ?? 0;
		const o = openings.get(r.member.id) ?? 0;
		const w = withdrawn.get(r.member.id) ?? 0;
		return {
			...r.member,
			employeeName: `${r.last}, ${r.first}`,
			employeeNo: r.no,
			employeeStatus: r.status,
			separationId: r.separationId,
			openingCentavos: o,
			savedCentavos: s,
			withdrawnCentavos: w,
			balanceCentavos: o + s - w
		};
	});
}

export const MEMBER_FILTERS = ['all', 'loan', 'saving', 'complete', 'stopped'] as const;
export type MemberFilter = (typeof MEMBER_FILTERS)[number];

/** One state per member. Reaching the target wins, so a stopped member who finished still reads as complete. */
export const memberState = (m: { balanceCentavos: number; status: string }, target: number): Exclude<MemberFilter, 'all' | 'loan'> =>
	m.balanceCentavos >= target ? 'complete' : m.status === 'stopped' ? 'stopped' : 'saving';

/** Shared by the page and its print, so both always list the same people. Borrowers come largest debt first. */
export function filterMembers<T extends MemberRow & { owesCentavos: number; loan: unknown }>(
	rows: T[],
	o: { state: MemberFilter; q: string; target: number }
): T[] {
	const q = o.q.toLowerCase();
	const found = rows.filter(
		(m) =>
			(o.state === 'all' || (o.state === 'loan' ? !!m.loan : memberState(m, o.target) === o.state)) &&
			(!q || m.employeeName.toLowerCase().includes(q) || m.employeeNo.toLowerCase().includes(q))
	);
	return o.state === 'loan' ? found.sort((a, b) => b.owesCentavos - a.owesCentavos) : found;
}

/** What locked or released payslips saved in a pay year, for the whole fund. */
export async function savedInYear(organizationId: string, year: string): Promise<number> {
	const [row] = await db
		.select({ total: sql<number>`coalesce(sum(${payrollSavingsDeductions.deductedCentavos}), 0)::bigint` })
		.from(payrollSavingsDeductions)
		.innerJoin(savingsMembers, eq(savingsMembers.id, payrollSavingsDeductions.memberId))
		.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
		.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
		.innerJoin(payrollRuns, eq(payrollRuns.id, payrollRunLines.runId))
		.where(and(eq(savingsMembers.organizationId, organizationId), finalOnly, sql`to_char(${payrollRuns.payDate}, 'YYYY') = ${year}`));
	return Number(row?.total ?? 0);
}

/** Every payslip that touched a member's savings, newest first. */
export async function savingsHistory(memberId: string) {
	return db
		.select({
			cutoffStart: payrollRuns.cutoffStart,
			cutoffEnd: payrollRuns.cutoffEnd,
			status: payrollBatches.status,
			dueCentavos: payrollSavingsDeductions.dueCentavos,
			deductedCentavos: payrollSavingsDeductions.deductedCentavos
		})
		.from(payrollSavingsDeductions)
		.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
		.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
		.innerJoin(payrollRuns, eq(payrollRuns.id, payrollRunLines.runId))
		.where(eq(payrollSavingsDeductions.memberId, memberId))
		.orderBy(desc(payrollRuns.cutoffStart));
}

/** Members whose latest final payslip saved less than it should have. */
export async function shortSavings(memberIds: string[]): Promise<Map<string, { due: number; deducted: number }>> {
	if (memberIds.length === 0) return new Map();
	const rows = await db
		.selectDistinctOn([payrollSavingsDeductions.memberId], {
			memberId: payrollSavingsDeductions.memberId,
			due: payrollSavingsDeductions.dueCentavos,
			deducted: payrollSavingsDeductions.deductedCentavos
		})
		.from(payrollSavingsDeductions)
		.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
		.innerJoin(payrollBatches, eq(payrollBatches.id, payrollRunLines.batchId))
		.innerJoin(payrollRuns, eq(payrollRuns.id, payrollRunLines.runId))
		.where(and(inArray(payrollSavingsDeductions.memberId, memberIds), finalOnly))
		.orderBy(payrollSavingsDeductions.memberId, desc(payrollRuns.cutoffStart));
	return new Map(rows.filter((r) => r.deducted < r.due).map((r) => [r.memberId, { due: r.due, deducted: r.deducted }]));
}

/** Savings recorded by hand, voided ones included, newest first. */
export async function listEntries(memberId: string) {
	return db
		.select({
			id: savingsEntries.id,
			kind: savingsEntries.kind,
			amountCentavos: savingsEntries.amountCentavos,
			paidOn: savingsEntries.paidOn,
			createdAt: savingsEntries.createdAt,
			voidedAt: savingsEntries.voidedAt,
			voidReason: savingsEntries.voidReason,
			by: users.name
		})
		.from(savingsEntries)
		.leftJoin(users, eq(users.id, savingsEntries.createdByUserId))
		.where(eq(savingsEntries.memberId, memberId))
		.orderBy(desc(savingsEntries.createdAt));
}

/** Current employees who are not members yet. */
export async function eligibleEmployees(organizationId: string) {
	const rows = await db
		.select({ id: employees.id, last: employees.lastName, first: employees.firstName, no: employees.employeeNo })
		.from(employees)
		.leftJoin(savingsMembers, eq(savingsMembers.employeeId, employees.id))
		.where(
			and(
				eq(employees.organizationId, organizationId),
				isNull(employees.deletedAt),
				ne(employees.status, 'separated'),
				isNull(savingsMembers.id)
			)
		)
		.orderBy(asc(employees.lastName), asc(employees.firstName));
	return rows.map((r) => ({ id: r.id, name: `${r.last}, ${r.first}`, employeeNo: r.no }));
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

async function getMember(organizationId: string, memberId: string) {
	const row = await db
		.select()
		.from(savingsMembers)
		.where(and(eq(savingsMembers.id, memberId), eq(savingsMembers.organizationId, organizationId)))
		.then((r) => r.at(0));
	if (!row) throw new SavingsError('That member does not exist.');
	return row;
}

/** Savings from before this system, plus what payroll already saved, can't pass the target. */
async function checkOpening(organizationId: string, openingCentavos: number, payrollSaved: number) {
	const { targetCentavos } = await getSavingsSettings(organizationId);
	if (openingCentavos + payrollSaved <= targetCentavos) return;
	throw new SavingsError(
		payrollSaved > 0
			? `Savings before this system can be at most ${peso(Math.max(0, targetCentavos - payrollSaved))}: the ${peso(targetCentavos)} target less the ${peso(payrollSaved)} payroll already saved.`
			: `Savings before this system can be at most the ${peso(targetCentavos)} target.`
	);
}

export async function addMember(organizationId: string, input: z.infer<typeof memberFormSchema>, userId: string | null) {
	const person = await db
		.select({ status: employees.status })
		.from(employees)
		.where(and(eq(employees.id, input.employeeId), eq(employees.organizationId, organizationId), isNull(employees.deletedAt)))
		.then((r) => r.at(0));
	if (!person) throw new SavingsError('That employee does not exist.');
	if (person.status === 'separated') throw new SavingsError('That employee has already left.');
	const openingCentavos = centavos(input.opening ?? 0);
	await checkOpening(organizationId, openingCentavos, 0);
	return db.transaction(async (tx) => {
		const [member] = await tx
			.insert(savingsMembers)
			.values({
				organizationId,
				employeeId: input.employeeId,
				monthlyCentavos: centavos(input.monthly),
				startPeriod: input.startPeriod,
				consentOn: input.consentOn,
				createdByUserId: userId
			})
			.onConflictDoNothing()
			.returning();
		if (!member) throw new SavingsError('That employee is already a member.');
		if (openingCentavos > 0) {
			await tx
				.insert(savingsEntries)
				.values({ memberId: member.id, kind: 'opening', amountCentavos: openingCentavos, createdByUserId: userId });
		}
		return { member, openingCentavos };
	});
}

export async function editMember(organizationId: string, input: z.infer<typeof memberEditSchema>, userId: string | null) {
	const before = await getMember(organizationId, input.memberId);
	const start = input.startPeriod ?? before.startPeriod;
	if (start !== before.startPeriod && (await savedByMember([before.id])).has(before.id)) {
		throw new SavingsError('A locked payslip already saved for this member, so the first month cannot change.');
	}
	const openingBefore = (await openingByMember([before.id])).get(before.id) ?? 0;
	const openingAfter = input.opening === undefined ? openingBefore : centavos(input.opening);
	if (openingAfter !== openingBefore && (await withdrawnByMember([before.id])).has(before.id)) {
		throw new SavingsError('Their savings were already settled. Undo that on their separation before correcting the amount.');
	}
	if (openingAfter !== openingBefore) await checkOpening(organizationId, openingAfter, (await savedByMember([before.id])).get(before.id) ?? 0);
	const after = await db.transaction(async (tx) => {
		const [row] = await tx
			.update(savingsMembers)
			.set({ monthlyCentavos: centavos(input.monthly), startPeriod: start, consentOn: input.consentOn, updatedAt: new Date() })
			.where(eq(savingsMembers.id, before.id))
			.returning();
		if (openingAfter !== openingBefore) {
			// Corrected by voiding and re-entering, so the earlier figure stays on record.
			await tx
				.update(savingsEntries)
				.set({ voidedAt: new Date(), voidedByUserId: userId })
				.where(and(eq(savingsEntries.memberId, before.id), eq(savingsEntries.kind, 'opening'), isNull(savingsEntries.voidedAt)));
			if (openingAfter > 0) {
				await tx
					.insert(savingsEntries)
					.values({ memberId: before.id, kind: 'opening', amountCentavos: openingAfter, createdByUserId: userId });
			}
		}
		return row!;
	});
	return { before, after, openingBefore, openingAfter };
}

export async function setMemberStatus(organizationId: string, input: z.infer<typeof memberStatusSchema>) {
	const member = await getMember(organizationId, input.memberId);
	if (input.to === 'stopped' && !input.note) throw new SavingsError('Say why saving stops. The reason is kept with the member.');
	const [row] = await db
		.update(savingsMembers)
		.set({ status: input.to, statusNote: input.to === 'stopped' ? input.note : null, updatedAt: new Date() })
		.where(eq(savingsMembers.id, member.id))
		.returning();
	return row!;
}

// ---------------------------------------------------------------------------
// Payroll hook
// ---------------------------------------------------------------------------

export interface SavingDue {
	memberId: string;
	due: number;
}

/** What each member saves in a run. The balance ignores this run, so regenerating never counts its own earlier attempt. */
export async function savingsDueFor(
	run: { id: string; organizationId: string; cutoffEnd: string; payDate: string; frequency: string },
	employeeIds: string[]
): Promise<Map<string, SavingDue>> {
	const out = new Map<string, SavingDue>();
	if (employeeIds.length === 0) return out;
	const members = await db
		.select()
		.from(savingsMembers)
		.where(
			and(
				inArray(savingsMembers.employeeId, employeeIds),
				eq(savingsMembers.organizationId, run.organizationId),
				eq(savingsMembers.status, 'active'),
				sql`${savingsMembers.startPeriod} <= ${run.payDate.slice(0, 7)}`
			)
		);
	if (members.length === 0) return out;
	const ids = members.map((m) => m.id);
	const [saved, openings, withdrawn, settings] = await Promise.all([
		savedByMember(ids, run.id),
		openingByMember(ids),
		withdrawnByMember(ids),
		getSavingsSettings(run.organizationId)
	]);
	const frequency = run.frequency === 'monthly' ? 'monthly' : 'semi_monthly';
	for (const m of members) {
		const due = savingDue({
			scheduled: scheduledShare(m.monthlyCentavos, frequency, isSecondHalf(run.cutoffEnd)),
			balance: (saved.get(m.id) ?? 0) + (openings.get(m.id) ?? 0) - (withdrawn.get(m.id) ?? 0),
			target: settings.targetCentavos
		});
		if (due > 0) out.set(m.employeeId, { memberId: m.id, due });
	}
	return out;
}

/**
 * People a draft batch would push past the target. Two cutoffs drafted side by side can each claim the last
 * pesos, because a draft counts nowhere, so locking checks again.
 */
export async function overTarget(batchId: string, organizationId: string): Promise<string[]> {
	const [rows, settings] = await Promise.all([savedInBatch(batchId), getSavingsSettings(organizationId)]);
	return rows.filter((r) => r.balance + r.deducted > settings.targetCentavos).map((r) => r.name);
}

/** People whose savings from this locked batch were already used or refunded, so taking it back would leave them below zero. */
export async function alreadyWithdrawn(batchId: string): Promise<string[]> {
	return (await savedInBatch(batchId)).filter((r) => r.balance - r.deducted < 0).map((r) => r.name);
}

/** Everyone a batch saves for, with their current balance. */
async function savedInBatch(batchId: string) {
	const rows = await db
		.select({
			memberId: payrollSavingsDeductions.memberId,
			name: payrollRunLines.employeeName,
			deducted: payrollSavingsDeductions.deductedCentavos
		})
		.from(payrollSavingsDeductions)
		.innerJoin(payrollRunLines, eq(payrollRunLines.id, payrollSavingsDeductions.lineId))
		.where(and(eq(payrollRunLines.batchId, batchId), sql`${payrollSavingsDeductions.deductedCentavos} > 0`));
	const ids = rows.map((r) => r.memberId);
	const [saved, openings, withdrawn] = await Promise.all([savedByMember(ids), openingByMember(ids), withdrawnByMember(ids)]);
	return rows.map((r) => ({
		...r,
		balance: (saved.get(r.memberId) ?? 0) + (openings.get(r.memberId) ?? 0) - (withdrawn.get(r.memberId) ?? 0)
	}));
}
