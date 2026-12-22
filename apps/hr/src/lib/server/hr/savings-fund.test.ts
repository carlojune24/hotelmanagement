import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	FUND_KIND,
	borrowLimit,
	loanTerms,
	repaymentSchedule,
	replayLoan,
	sharePool,
	type FundLoanFigures,
	type FundPayment
} from '$lib/savings-core';
import { cleanupTestEstablishments, cleanupTestOrg, createTestOrg, createTestStaff } from './test-helpers';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('fund loan maths', () => {
	it('charges interest on what is still owed', () => {
		const rows = repaymentSchedule(5_000_000, 100, 250_000)!;
		expect(rows).toHaveLength(23);
		expect(sum(rows.map((r) => r.interest))).toBe(606_740);
		expect(rows.at(-1)!.balance).toBe(0);
		expect(sum(rows.map((r) => r.payment))).toBe(5_606_740);
	});

	it('knows a payment that only covers the interest never ends', () => {
		expect(repaymentSchedule(5_000_000, 200, 100_000)).toBeNull();
	});

	it('pays at least the contribution, and enough to finish within the longest term', () => {
		const raised = loanTerms({ amount: 5_000_000, rateBps: 100, contribution: 100_000, maxTermMonths: 24 });
		expect(raised.payment).toBeGreaterThan(100_000);
		expect(raised.months).toBe(24);
		const matched = loanTerms({ amount: 1_000_000, rateBps: 100, contribution: 100_000, maxTermMonths: 24 });
		expect(matched).toMatchObject({ payment: 100_000, months: 11 });
		const small = loanTerms({ amount: 50_000, rateBps: 100, contribution: 100_000, maxTermMonths: 24 });
		expect(small).toMatchObject({ payment: 50_500, months: 1, interest: 500, total: 50_500 });
		expect(loanTerms({ amount: 100_000, rateBps: 0, contribution: 1, maxTermMonths: 3 })).toMatchObject({ months: 3, interest: 0, total: 100_000 });
	});

	it('always finishes within the term, and the parts always add up', () => {
		for (const amount of [100, 12_345, 777_777, 5_000_000])
			for (const rateBps of [0, 1, 50, 100, 333, 1_000])
				for (const maxTermMonths of [1, 7, 24, 120]) {
					const t = loanTerms({ amount, rateBps, contribution: 1, maxTermMonths });
					expect(t.months).toBeLessThanOrEqual(maxTermMonths);
					expect(t.total).toBe(amount + t.interest);
				}
	});

	describe('replaying payments', () => {
		const t = loanTerms({ amount: 1_000_000, rateBps: 100, contribution: 100_000, maxTermMonths: 24 });
		const loan: FundLoanFigures = { principalCentavos: t.total, interestCentavos: t.interest, interestRateBps: 100, amortizationCentavos: t.payment };
		const play = (...p: Array<[FundPayment['kind'], number]>) => replayLoan(loan, p.map(([kind, amount]) => ({ kind, amount })));

		it('follows the schedule through payroll, interest first', () => {
			expect(play()).toEqual({ earned: 0, owed: 1_000_000, total: t.total });
			expect(play(['payroll', 50_000])).toEqual({ earned: 10_000, owed: 960_000, total: t.total });
			expect(play(['payroll', 50_000], ['payroll', 50_000])).toEqual({ earned: 10_000, owed: 910_000, total: t.total });
			expect(play(['payroll', t.total])).toEqual({ earned: t.interest, owed: 0, total: t.total });
		});

		it('charges an extra payment one month of interest and takes the rest off the loan', () => {
			const s = play(['direct', 500_000]);
			expect(s).toMatchObject({ earned: 10_000, owed: 510_000 });
			expect(s.total).toBeLessThan(t.total);
			// A direct payment no bigger than the month's payment is the same as paying it through payroll.
			expect(play(['direct', 100_000])).toEqual(play(['payroll', 100_000]));
			// Half the month is already paid: only the part past it is extra.
			expect(play(['payroll', 50_000], ['direct', 150_000])).toMatchObject({ earned: 10_000, owed: 810_000 });
		});

		it('stops interest at a payoff or when a leaver is settled', () => {
			expect(play(['payroll', 100_000], ['final', 910_000])).toEqual({ earned: 10_000, owed: 0, total: 1_010_000 });
			expect(play(['final', 400_000])).toEqual({ earned: 0, owed: 600_000, total: 1_000_000 });
			expect(play(['final', 400_000], ['payroll', 100_000])).toEqual({ earned: 0, owed: 500_000, total: 1_000_000 });
		});

		it('never loses a centavo, whatever the mix', () => {
			for (const a of [1, 9_999, 10_000, 99_999, 100_001, 333_333])
				for (const b of [1, 50_000, 100_000, 250_007])
					for (const kind of ['direct', 'final'] as const) {
						const s = play(['payroll', b], [kind, a], ['payroll', b]);
						expect(s.earned + 1_000_000 - s.owed).toBe(a + b + b);
						expect(s.total).toBeLessThanOrEqual(t.total);
						expect(play(['payroll', b], [kind, a], ['payroll', b], ['payroll', s.total - a - b - b]).owed).toBe(0);
					}
		});

		it('matches the example: ₱25,000 back on a ₱50,000 loan leaves ₱25,500', () => {
			const big = loanTerms({ amount: 5_000_000, rateBps: 100, contribution: 250_000, maxTermMonths: 24 });
			const l = { principalCentavos: big.total, interestCentavos: big.interest, interestRateBps: 100, amortizationCentavos: big.payment };
			expect(replayLoan(l, [{ kind: 'direct', amount: 2_500_000 }]).owed).toBe(2_550_000);
		});
	});

	it('names the rule that limits a loan', () => {
		const base = { savings: 500_000, multiple: 3, maxLoan: 5_000_000, cash: 9_000_000 };
		expect(borrowLimit(base)).toEqual({ limit: 1_500_000, by: 'savings' });
		expect(borrowLimit({ ...base, savings: 5_000_000 })).toEqual({ limit: 5_000_000, by: 'max' });
		expect(borrowLimit({ ...base, cash: -5 })).toEqual({ limit: 0, by: 'cash' });
	});

	it('shares by savings and time, to the centavo', () => {
		expect(sharePool(1_000_000, [60_000_000, 30_000_000, 7_800_000])).toEqual([613_497, 306_748, 79_755]);
		expect(sharePool(100, [1, 1, 1])).toEqual([34, 33, 33]);
		expect(sharePool(100, [0, 0])).toEqual([0, 0]);
		expect(sum(sharePool(99_999_999, [59_999_999_999, 12_345_678_901, 7]))).toBe(99_999_999);
	});
});

const hasDb = Boolean(process.env.DATABASE_URL) || (await hasEnvFile());
async function hasEnvFile(): Promise<boolean> {
	try {
		const { env } = await import('$env/dynamic/private');
		return Boolean(env.DATABASE_URL);
	} catch {
		return false;
	}
}

describe.skipIf(!hasDb)('loans from the fund (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const { eq, inArray } = await import('drizzle-orm');
	const { businessDateFor } = await import('$lib/server/time');
	const P = await import('./payroll');
	const L = await import('./loans');
	const S = await import('./savings');
	const F = await import('./savings-fund');

	const today = businessDateFor('Asia/Manila');
	const april = { releasedOn: '2026-04-01', startPeriod: '2026-04' };
	let org = '';
	let est = '';
	let ana = '';
	let ben = '';
	let anaMember = '';
	let benMember = '';
	let loanId = '';
	let batch = '';
	const runIds: string[] = [];

	/** The rule that must hold after every step: what the fund is made of equals where it is. */
	const fund = async () => {
		const f = await F.getFund(org);
		expect(f.savings + f.unshared).toBe(f.cash + f.lent);
		expect(sum(f.members.map((m) => m.estimatedCentavos))).toBe(f.unshared);
		expect(sum(f.members.map((m) => m.ownedCentavos))).toBe(f.savings + f.unshared);
		return f;
	};
	const member = async (id: string) => (await fund()).members.find((m) => m.id === id)!;
	const total = (amount: number, contribution: number) =>
		loanTerms({ amount: amount * 100, rateBps: 100, contribution: contribution * 100, maxTermMonths: 24 }).total;
	const lend = (memberId: string, amount: number, contribution: number) =>
		F.lendFromFund(org, { memberId, amount, ...april, expectedTotal: total(amount, contribution) }, null);
	const dtr = async (employeeId: string, date: string) => {
		const [row] = await db
			.insert(s.schedules)
			.values({ establishmentId: est, employeeId, date, isRestDay: false, startTime: '08:00', endTime: '17:00', breakMinutes: 60 })
			.returning({ id: s.schedules.id });
		await db.insert(s.dtrEntries).values({
			establishmentId: est,
			employeeId,
			scheduleId: row!.id,
			date,
			timeIn: new Date(`${date}T00:00:00Z`),
			timeOut: new Date(`${date}T08:00:00Z`),
			workedMinutes: 480,
			source: 'manual'
		});
	};
	const anaLine = async () => (await P.listBatchLines(batch)).find((l) => l.employeeId === ana)!;

	beforeAll(async () => {
		org = await createTestOrg();
		await P.saveDayFactor(org, 313);
		await L.listLoanTypes(org);
		const [e] = await db
			.insert(s.establishments)
			.values({ organizationId: org, kind: 'business', slug: `fundtest-${Math.random().toString(36).slice(2, 10)}`, name: 'Fund test', orgRef: mintRef('org') })
			.returning({ id: s.establishments.id });
		est = e!.id;
		ana = await createTestStaff(est, { employeeNo: 'FD1', firstName: 'Ana' });
		ben = await createTestStaff(est, { employeeNo: 'FD2', firstName: 'Ben' });
		await dtr(ana, '2026-04-02');
		await db.insert(s.dtrSubmissions).values({ establishmentId: est, cutoffStart: '2026-04-01', cutoffEnd: '2026-04-30', status: 'received' });
		const base = { startPeriod: '2026-04', consentOn: '2026-03-15' };
		anaMember = (await S.addMember(org, { ...base, employeeId: ana, monthly: 100, opening: 1_000 }, null)).member.id;
		benMember = (await S.addMember(org, { ...base, employeeId: ben, monthly: 200, opening: 3_000 }, null)).member.id;
	});
	afterAll(async () => {
		for (const id of runIds) await db.delete(s.payrollRuns).where(eq(s.payrollRuns.id, id));
		await db.delete(s.savingsEntries).where(inArray(s.savingsEntries.memberId, [anaMember, benMember]));
		const loans = await db.select({ id: s.employeeLoans.id }).from(s.employeeLoans).where(inArray(s.employeeLoans.employeeId, [ana, ben]));
		if (loans.length) await db.delete(s.employeeLoanPayments).where(inArray(s.employeeLoanPayments.loanId, loans.map((l) => l.id)));
		await db.delete(s.employeeLoans).where(inArray(s.employeeLoans.employeeId, [ana, ben]));
		await db.delete(s.savingsYears).where(eq(s.savingsYears.organizationId, org));
		await db.delete(s.savingsExpenses).where(eq(s.savingsExpenses.organizationId, org));
		const seps = await db.select({ id: s.separations.id }).from(s.separations).where(eq(s.separations.organizationId, org));
		if (seps.length) {
			const ids = seps.map((x) => x.id);
			await db.delete(s.separationItems).where(inArray(s.separationItems.separationId, ids));
			await db.delete(s.separationClearance).where(inArray(s.separationClearance.separationId, ids));
			await db.delete(s.separations).where(inArray(s.separations.id, ids));
		}
		await db.delete(s.savingsMembers).where(eq(s.savingsMembers.organizationId, org));
		await cleanupTestEstablishments([est]);
		await cleanupTestOrg(org);
	});

	it('refuses a loan over the limit, with changed terms, or with impossible dates', async () => {
		await expect(lend(anaMember, 3_000.01, 100)).rejects.toThrow(/₱3,000.00, which is 3 times their savings/);
		await expect(F.lendFromFund(org, { memberId: anaMember, amount: 500, ...april, expectedTotal: 1 }, null)).rejects.toThrow(/changed/);
		const input = { memberId: anaMember, amount: 500, expectedTotal: total(500, 100) };
		await expect(F.lendFromFund(org, { ...input, releasedOn: '2026-04-01', startPeriod: '2026-03' }, null)).rejects.toThrow(/before the money/);
		await expect(F.lendFromFund(org, { ...input, releasedOn: '2999-01-01', startPeriod: '2999-01' }, null)).rejects.toThrow(/future/);
		await expect(F.lendFromFund('00000000-0000-4000-8000-000000000001', { ...input, ...april }, null)).rejects.toThrow();
	});

	it('lends to only one of two people asking for the same cash at once', async () => {
		// ₱4,000 of cash: ₱2,500 for each is within their own limits but not both.
		const results = await Promise.allSettled([lend(anaMember, 2_500, 100), lend(benMember, 2_500, 200)]);
		expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
		expect(String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason)).toMatch(/cash the fund has/);
		expect(await fund()).toMatchObject({ savings: 400_000, earned: 0, lent: 250_000, cash: 150_000 });
		const won = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof lend>>>).value.loan;
		await L.setLoanStatus(org, { loanId: won.id, to: 'cancelled', note: 'Never released' });
		expect(await fund()).toMatchObject({ lent: 0, cash: 400_000 });
	});

	it('records the loan with its interest and keeps one open loan per member', async () => {
		const { loan } = await lend(anaMember, 1_000, 100);
		loanId = loan.id;
		expect(loan).toMatchObject({ kind: FUND_KIND, interestRateBps: 100, amortizationCentavos: 10_000 });
		expect(loan.principalCentavos - loan.interestCentavos).toBe(100_000);
		await expect(lend(anaMember, 100, 100)).rejects.toThrow(/open loan/);
		const m = await member(anaMember);
		expect(m).toMatchObject({ owesCentavos: 100_000, canBorrow: { limit: 0 } });
	});

	it('keeps its terms fixed and out of the ordinary loan forms', async () => {
		await expect(
			L.createLoan(org, { employeeId: ben, kind: FUND_KIND, principal: 100, amortization: 10, startPeriod: '2026-04' }, null)
		).rejects.toThrow(/Savings page/);
		await expect(L.editLoan(org, { loanId, amortization: 1 })).rejects.toThrow(/fixed/);
		await expect(L.setLoanStatus(org, { loanId, to: 'paid_off', note: 'x' })).rejects.toThrow(/money received/);
		const type = (await L.listLoanTypes(org)).find((t) => t.key === FUND_KIND)!;
		await expect(L.updateLoanType(org, type.id, { name: type.name, remitTo: 'sss', active: true })).rejects.toThrow(/Only its name/);
		// A new rate is for new loans.
		await S.saveSavingsSettings(org, { target: 50_000, interest: 2, maxLoan: 50_000, multiple: 3, maxTerm: 24, minTakeHome: 0 });
		expect((await L.listLoans(org, { id: loanId }))[0]!.interestRateBps).toBe(100);
		await S.saveSavingsSettings(org, { target: 50_000, interest: 1, maxLoan: 50_000, multiple: 3, maxTerm: 24, minTakeHome: 0 });
	});

	it('is deducted after a company loan and before savings, and earns only once locked', async () => {
		const company = await L.createLoan(org, { employeeId: ana, kind: 'company', principal: 1_000, amortization: 20, startPeriod: '2026-04' }, null);
		const run = await P.createRun(org, { cutoffStart: '2026-04-01', cutoffEnd: '2026-04-15', payDate: '2026-04-20', frequency: 'semi_monthly' }, null);
		runIds.push(run.id);
		await P.acknowledgeRates(run.id, null);
		batch = (await P.getRun(run.id)).batches.find((b) => b.establishmentId === est)!.id;
		await P.generateBatch(batch);
		const detail = (await anaLine()).detail as { loans: Array<{ kind: string; deducted: number }>; savings: { deducted: number } };
		expect(detail.loans.map((l) => [l.kind, l.deducted])).toEqual([
			['company', 1_000],
			[FUND_KIND, 5_000]
		]);
		expect(detail.savings.deducted).toBe(5_000);
		expect((await fund()).earned).toBe(0);
		await P.lockBatch(batch, null);
		// First month's interest is ₱10; half a payment covers it.
		expect(await fund()).toMatchObject({ savings: 405_000, earned: 1_000, lent: 96_000, cash: 310_000 });
		await L.setLoanStatus(org, { loanId: company.id, to: 'cancelled', note: 'Test over' });
	});

	it('shares the interest by savings and time', async () => {
		const f = await fund();
		const [a, b] = [anaMember, benMember].map((id) => f.members.find((m) => m.id === id)!);
		// ₱1,050 against ₱3,000 for the same months.
		expect(a!.estimatedCentavos).toBe(259);
		expect(b!.estimatedCentavos).toBe(741);
	});

	it('refuses to lock a draft that would take more than is owed after a payoff', async () => {
		await P.unlockBatch(batch);
		expect((await member(anaMember)).owesCentavos).toBe(100_000);
		await F.payOffFundLoan(org, { loanId, paidOn: today, expected: 100_000 }, null);
		await expect(P.lockBatch(batch, null)).rejects.toThrow(/more than the savings fund loan/);
		const loan = (await L.listLoans(org, { id: loanId }))[0]!;
		expect(loan).toMatchObject({ status: 'paid_off', principalCentavos: 100_000, interestCentavos: 0, balanceCentavos: 0 });
		expect(await fund()).toMatchObject({ earned: 0, lent: 0, cash: 400_000 });
	});

	it('brings the full schedule back when the payoff is voided', async () => {
		const [payment] = await L.listPayments(loanId);
		await L.voidPayment(org, { paymentId: payment!.id, reason: 'Cheque bounced' }, null);
		const loan = (await L.listLoans(org, { id: loanId }))[0]!;
		expect(loan).toMatchObject({ status: 'active', principalCentavos: total(1_000, 100), payoffCentavos: 100_000 });
		await P.generateBatch(batch);
		await P.lockBatch(batch, null);
		expect(await fund()).toMatchObject({ earned: 1_000, lent: 96_000 });
	});

	it('takes a part payment, never more than the payoff, and refuses a stale payoff', async () => {
		await expect(L.addPayment(org, { loanId, paidOn: today, amount: 960.01 }, null)).rejects.toThrow(/₱960.00 pays off/);
		await L.addPayment(org, { loanId, paidOn: today, amount: 50 }, null); // the rest of month one
		await expect(F.payOffFundLoan(org, { loanId, paidOn: today, expected: 96_000 }, null)).rejects.toThrow(/balance changed/);
		expect((await member(anaMember)).owesCentavos).toBe(91_000);
		await expect(L.setLoanStatus(org, { loanId, to: 'cancelled', note: 'no' })).rejects.toThrow(/already paid/);
		await F.payOffFundLoan(org, { loanId, paidOn: today, expected: 91_000 }, null);
		expect(await fund()).toMatchObject({ earned: 1_000, lent: 0, cash: 406_000 });
		// They can borrow again.
		expect((await member(anaMember)).canBorrow.limit).toBe(315_000);
	});

	it('keeps the books straight when an old payslip is unlocked after the payoff', async () => {
		await P.unlockBatch(batch);
		expect((await L.listLoans(org, { id: loanId }))[0]).toMatchObject({ status: 'active', balanceCentavos: 5_000, payoffCentavos: 5_000 });
		await fund();
		await P.generateBatch(batch);
		await P.lockBatch(batch, null);
		expect((await L.listLoans(org, { id: loanId }))[0]).toMatchObject({ status: 'paid_off', balanceCentavos: 0 });
		expect(await fund()).toMatchObject({ earned: 1_000, lent: 0 });
	});

	it('shares each year on its own, including a payment dated before anyone saved', async () => {
		const { loan } = await lend(benMember, 1_000, 200);
		await L.addPayment(org, { loanId: loan.id, paidOn: '2025-12-31', amount: 200 }, null); // ₱10 interest
		await L.addPayment(org, { loanId: loan.id, paidOn: '2026-05-10', amount: 200 }, null); // ₱8.10 interest
		expect((await fund()).earned).toBe(1_000 + 1_000 + 810);
	});

	it('takes an extra payment off the loan, and puts the interest back when it is voided', async () => {
		const before = await member(benMember);
		const { payment } = await L.addPayment(org, { loanId: before.loan!.id, paidOn: today, amount: 400 }, null);
		const after = await member(benMember);
		// ₱618.10 owed: one month's interest is ₱6.18, the other ₱393.82 comes off the loan.
		expect(before.owesCentavos).toBe(61_810);
		expect(after.owesCentavos).toBe(61_810 - 40_000 + 618);
		expect(after.loan!.principalCentavos).toBeLessThan(before.loan!.principalCentavos);
		await L.voidPayment(org, { paymentId: payment.id, reason: 'Entered twice' }, null);
		expect(await member(benMember)).toMatchObject({ owesCentavos: 61_810, loan: { principalCentavos: before.loan!.principalCentavos } });
	});

	const stamp = async (year: number) => F.shareStamp((await fund()).openYears.find((y) => y.year === year)!);
	let yearId = '';

	it('takes expenses out of cash and out of what is shared', async () => {
		const before = await fund();
		await expect(F.addExpense(org, { spentOn: '2999-01-01', amount: 1, note: 'Bank charge' }, null)).rejects.toThrow(/future/);
		await expect(F.addExpense(org, { spentOn: today, amount: 1_000_000, note: 'Too much' }, null)).rejects.toThrow(/only has/);
		const wrong = await F.addExpense(org, { spentOn: '2025-12-31', amount: 5, note: 'Typed wrong' }, null);
		await expect(F.voidExpense('00000000-0000-4000-8000-000000000001', { id: wrong.id, reason: 'Not theirs' }, null)).rejects.toThrow(/exist/);
		await F.voidExpense(org, { id: wrong.id, reason: 'Typed wrong' }, null);
		await expect(F.voidExpense(org, { id: wrong.id, reason: 'Again' }, null)).rejects.toThrow(/already voided/);
		await F.addExpense(org, { spentOn: '2025-12-31', amount: 4, note: 'Bank charge' }, null);
		const f = await fund();
		expect(f.cash).toBe(before.cash - 400);
		expect(f.openYears[0]).toMatchObject({ year: 2025, ended: true, interest: 1_000, expenses: 400, carried: 0, pool: 600 });
	});

	it('shares only a finished year, on the figures that were shown', async () => {
		const expected = await stamp(2025);
		await expect(F.shareYear(org, { year: 2025, paidOn: '2025-12-31', expected }, null)).rejects.toThrow(/after the year ends/);
		await expect(F.shareYear(org, { year: 2025, paidOn: '2999-01-01', expected }, null)).rejects.toThrow(/future/);
		await expect(F.shareYear(org, { year: 2025, paidOn: today, expected: 'old' }, null)).rejects.toThrow(/changed/);
		await expect(F.shareYear(org, { year: 2024, paidOn: today, expected }, null)).rejects.toThrow(/2025 first/);
	});

	it('waits for every payroll of the year to be locked', async () => {
		const [b] = await db.select().from(s.payrollBatches).where(eq(s.payrollBatches.id, batch));
		const [r] = await db.select().from(s.payrollRuns).where(eq(s.payrollRuns.id, b!.runId));
		await db.update(s.payrollBatches).set({ status: 'draft' }).where(eq(s.payrollBatches.id, batch));
		await db.update(s.payrollRuns).set({ payDate: '2025-12-31' }).where(eq(s.payrollRuns.id, r!.id));
		await expect(F.shareYear(org, { year: 2025, paidOn: today, expected: await stamp(2025) }, null)).rejects.toThrow(/still a draft/);
		await db.update(s.payrollBatches).set({ status: b!.status }).where(eq(s.payrollBatches.id, batch));
		await db.update(s.payrollRuns).set({ payDate: r!.payDate }).where(eq(s.payrollRuns.id, r!.id));
	});

	it('freezes the shares, pays them from cash, and cannot pay a year twice', async () => {
		const before = await fund();
		const input = { year: 2025, paidOn: today, expected: await stamp(2025) };
		const results = await Promise.allSettled([F.shareYear(org, input, null), F.shareYear(org, input, null)]);
		expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
		yearId = (await F.listYears(org))[0]!.id;
		const shared = (await F.getSharedYear(org, yearId))!;
		expect(shared.year).toMatchObject({ sharedCentavos: 600, interestCentavos: 1_000, expensesCentavos: 400 });
		expect(sum(shared.shares.map((x) => x.amountCentavos))).toBe(600);
		expect(await F.getSharedYear('00000000-0000-4000-8000-000000000001', yearId)).toBeNull();
		const after = await fund();
		expect(after).toMatchObject({ cash: before.cash - 600, unshared: before.unshared - 600, savings: before.savings });
		expect(after.openYears.map((y) => y.year)).not.toContain(2025);
		expect((await F.sharesOf(anaMember))[0]!.year).toBe(2025);
	});

	it('moves a late correction of a shared year into the next one', async () => {
		await F.addExpense(org, { spentOn: '2025-11-30', amount: 1, note: 'Late receipt' }, null);
		const f = await fund();
		expect((await F.getSharedYear(org, yearId))!.year.sharedCentavos).toBe(600);
		expect(f.openYears[0]).toMatchObject({ year: 2026, carried: -100, interest: 1_810, pool: 1_710 });
	});

	it('undoes only the latest year, and it can then be shared again', async () => {
		const before = await fund();
		await expect(F.voidYear('00000000-0000-4000-8000-000000000001', { id: yearId, reason: 'Not theirs' }, null)).rejects.toThrow(/latest/);
		await F.voidYear(org, { id: yearId, reason: 'Wrong expense' }, null);
		expect((await fund()).cash).toBe(before.cash + 600);
		expect(await F.sharesOf(anaMember)).toEqual([]);
		await F.shareYear(org, { year: 2025, paidOn: today, expected: await stamp(2025) }, null);
		expect((await F.listYears(org)).map((y) => [y.sharedCentavos, !!y.voidedAt]).sort()).toEqual([[500, false], [600, true]]);
	});

	describe('when a member leaves', async () => {
		const X = await import('./separations');
		let anaSep = '';
		let benSep = '';
		const settle = (id: string, offset: number, refund: number) => X.settleLeaverSavings(org, id, { paidOn: today, offset, refund }, null);

		it('uses their savings for the loan before final pay, and blocks clearing until then', async () => {
			// Ana has saved ₱1,050 and owes ₱2,000.
			await F.lendFromFund(org, { memberId: anaMember, amount: 2_000, ...april, expectedTotal: total(2_000, 100) }, null);
			anaSep = (await X.startSeparation(org, { employeeId: ana, kind: 'resigned', lastDay: '2026-05-31' }, null)).id;
			const view = await X.getSeparation(org, anaSep);
			expect(view.savings).toMatchObject({ savings: 105_000, owes: 200_000, offset: 105_000, refund: 0, drafts: 0 });
			expect(view.steps.savings).toBe(false);
			await X.addItem(org, { separationId: anaSep, kind: 'credit', label: 'Unused leave', amount: 950 });
			const loan = view.loans[0]!;
			await expect(X.applyToLoan(org, { separationId: anaSep, loanId: loan.id, amount: 950 }, null)).rejects.toThrow(/savings first/);
			await expect(X.clearSeparation(org, anaSep, null)).rejects.toThrow(/settle their savings/);
			await expect(settle(anaSep, 1, 1)).rejects.toThrow(/changed/);
		});

		it('will not settle while a draft payroll still saves for them', async () => {
			await P.unlockBatch(batch);
			expect((await X.getSeparation(org, anaSep)).savings!.drafts).toBe(1);
			await expect(settle(anaSep, 100_000, 0)).rejects.toThrow(/draft payroll/);
			await P.lockBatch(batch, null);
		});

		it('settles once, and nothing can take those savings back behind it', async () => {
			const before = await fund();
			const results = await Promise.allSettled([settle(anaSep, 105_000, 0), settle(anaSep, 105_000, 0)]);
			expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
			// Savings became loan money already lent out, so the cash does not move.
			expect(await fund()).toMatchObject({ cash: before.cash, savings: before.savings - 105_000 });
			expect(await member(anaMember)).toMatchObject({ balanceCentavos: 0, status: 'stopped' });
			await expect(P.unlockBatch(batch)).rejects.toThrow(/already settled/);
			const entry = (await X.getSeparation(org, anaSep)).savings!.entries[0]!;
			const paid = (await db.select().from(s.savingsEntries).where(eq(s.savingsEntries.id, entry.id)))[0]!.loanPaymentId!;
			await expect(L.voidPayment(org, { paymentId: paid, reason: 'From Loans' }, null)).rejects.toThrow(/separation page/);
			await expect(
				S.editMember(org, { memberId: anaMember, monthly: 100, opening: 5, consentOn: '2026-03-15' }, null)
			).rejects.toThrow(/already settled/);
		});

		it('undoes the loan payment and the savings together, then settles again', async () => {
			const entry = (await X.getSeparation(org, anaSep)).savings!.entries[0]!;
			await X.undoLeaverSavings(org, anaSep, { id: entry.id, reason: 'Wrong date' }, null);
			await expect(X.undoLeaverSavings(org, anaSep, { id: entry.id, reason: 'Again' }, null)).rejects.toThrow(/already undone/);
			expect(await member(anaMember)).toMatchObject({ balanceCentavos: 105_000, owesCentavos: 200_000 });
			await settle(anaSep, 105_000, 0);
			// Exactly what the page promised: ₱2,000 less ₱1,050, with no interest for months that never came.
			expect((await member(anaMember)).owesCentavos).toBe(95_000);
		});

		it('refuses a refund the fund has no cash for, then pays it once final pay settles the other loan', async () => {
			benSep = (await X.startSeparation(org, { employeeId: ben, kind: 'retired', lastDay: '2026-05-31' }, null)).id;
			const owes = (await member(benMember)).owesCentavos;
			const refund = 300_000 - owes;
			await expect(settle(benSep, owes, refund)).rejects.toThrow(/in cash/);
			expect((await member(benMember)).balanceCentavos).toBe(300_000);

			const loan = (await X.getSeparation(org, anaSep)).loans[0]!;
			await X.applyToLoan(org, { separationId: anaSep, loanId: loan.id, amount: 500 }, null);
			expect((await member(anaMember)).owesCentavos).toBe(45_000);
			const part = (await X.getSeparation(org, anaSep)).applied[0]!;
			await L.voidPayment(org, { paymentId: part.id, reason: 'Take it all at once' }, null);
			expect((await member(anaMember)).owesCentavos).toBe(95_000);
			await X.applyToLoan(org, { separationId: anaSep, loanId: loan.id, amount: 950 }, null);
			await settle(benSep, owes, refund);
			const f = await fund();
			// Only interest is left, waiting for the year to be shared with both of them.
			expect(f).toMatchObject({ savings: 0, lent: 0, cash: f.unshared });
			expect(f.unshared).toBeGreaterThan(0);
			expect((await member(benMember)).estimatedCentavos).toBeGreaterThan(0);
		});

		it('clears once savings and everything else are settled, and then stays closed', async () => {
			for (const c of (await X.getSeparation(org, benSep)).clearance) await X.toggleClearance(org, c.id, true, null);
			expect((await X.getSeparation(org, benSep)).canClear).toBe(true);
			await X.clearSeparation(org, benSep, null);
			expect((await X.listSeparations(org)).find((x) => x.id === benSep)).toMatchObject({ stepsDone: 4, stepsTotal: 4 });
			const entry = (await X.getSeparation(org, benSep)).savings!.entries[0]!;
			await expect(X.undoLeaverSavings(org, benSep, { id: entry.id, reason: 'Too late' }, null)).rejects.toThrow(/already cleared/);
		});
	});
});
