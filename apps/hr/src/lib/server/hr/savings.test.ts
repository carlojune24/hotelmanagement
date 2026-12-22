import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestEstablishments, cleanupTestOrg, createTestOrg, createTestStaff } from './test-helpers';
import { FUND_KIND } from '$lib/savings-core';
import { takeFromPay } from './payroll';
import { filterMembers, memberState, reachMonth, savingDue, type MemberRow } from './savings';

describe('savings rules', () => {
	it('trims the last saving to land exactly on the target, then stops', () => {
		expect(savingDue({ scheduled: 50_000, balance: 4_900_000, target: 5_000_000 })).toBe(50_000);
		expect(savingDue({ scheduled: 50_000, balance: 4_970_000, target: 5_000_000 })).toBe(30_000);
		expect(savingDue({ scheduled: 50_000, balance: 5_000_000, target: 5_000_000 })).toBe(0);
		expect(savingDue({ scheduled: 50_000, balance: 6_000_000, target: 5_000_000 })).toBe(0); // target was lowered
	});

	it('cuts savings first, then the fund loan, and never holds back other loans', () => {
		const loans = [{ kind: 'company', due: 300 }, { kind: FUND_KIND, due: 200 }];
		expect(takeFromPay(loans, 100, 1_000, 100)).toEqual({ taken: [300, 200], saved: 100 });
		expect(takeFromPay(loans, 100, 1_000, 450)).toEqual({ taken: [300, 200], saved: 50 });
		expect(takeFromPay(loans, 100, 1_000, 600)).toEqual({ taken: [300, 100], saved: 0 });
		expect(takeFromPay(loans, 100, 350, 600)).toEqual({ taken: [300, 0], saved: 0 });
		expect(takeFromPay([], 0, 350, 600)).toEqual({ taken: [], saved: 0 });
	});

	it('works out the month the target is reached', () => {
		expect(reachMonth({ balance: 0, target: 5_000_000, monthly: 100_000, from: '2026-01' })).toBe('2030-02'); // 50 months
		expect(reachMonth({ balance: 4_950_000, target: 5_000_000, monthly: 100_000, from: '2026-01' })).toBe('2026-01');
		expect(reachMonth({ balance: 5_000_000, target: 5_000_000, monthly: 100_000, from: '2026-01' })).toBeNull();
	});

	it('gives each member one state and filters by it', () => {
		const m = (employeeName: string, balanceCentavos: number, status: string, owesCentavos = 0) =>
			({
				...({ employeeName, employeeNo: `no-${employeeName}`, balanceCentavos, status } as MemberRow),
				owesCentavos,
				loan: owesCentavos ? {} : null
			});
		const rows = [m('Ana', 100, 'active', 5), m('Ben', 500, 'stopped'), m('Cruz', 100, 'stopped', 90)];
		expect(filterMembers(rows, { state: 'loan', q: '', target: 500 }).map((r) => r.employeeName)).toEqual(['Cruz', 'Ana']);
		expect(rows.map((r) => memberState(r, 500))).toEqual(['saving', 'complete', 'stopped']);
		expect(filterMembers(rows, { state: 'stopped', q: '', target: 500 }).map((r) => r.employeeName)).toEqual(['Cruz']);
		expect(filterMembers(rows, { state: 'all', q: 'NO-B', target: 500 }).map((r) => r.employeeName)).toEqual(['Ben']);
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

describe.skipIf(!hasDb)('savings through payroll (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const { dtrEntries, dtrSubmissions, employeeLoans, establishments, payrollRuns, savingsEntries, savingsMembers, schedules } =
		await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const { eq } = await import('drizzle-orm');
	const P = await import('./payroll');
	const L = await import('./loans');
	const S = await import('./savings');

	let org = '';
	let est = '';
	let ana = '';
	let memberId = '';
	let loanId = '';
	let batch1 = '';
	let batch2 = '';
	const runIds: string[] = [];
	const rules = { target: 50_000, interest: 1, maxLoan: 50_000, multiple: 3, maxTerm: 24, minTakeHome: 0 };

	const dtr = async (date: string) => {
		const [s] = await db
			.insert(schedules)
			.values({ establishmentId: est, employeeId: ana, date, isRestDay: false, startTime: '08:00', endTime: '17:00', breakMinutes: 60 })
			.returning({ id: schedules.id });
		await db.insert(dtrEntries).values({
			establishmentId: est,
			employeeId: ana,
			scheduleId: s!.id,
			date,
			timeIn: new Date(`${date}T00:00:00Z`),
			timeOut: new Date(`${date}T08:00:00Z`),
			workedMinutes: 480,
			source: 'manual'
		});
	};
	const newBatch = async (cutoffStart: string, cutoffEnd: string, payDate: string) => {
		const run = await P.createRun(org, { cutoffStart, cutoffEnd, payDate, frequency: 'semi_monthly' }, null);
		runIds.push(run.id);
		await P.acknowledgeRates(run.id, null);
		const batch = (await P.getRun(run.id)).batches.find((b) => b.establishmentId === est)!.id;
		await P.generateBatch(batch);
		return batch;
	};
	const line = async (batchId: string) => {
		const l = (await P.listBatchLines(batchId))[0]!;
		const d = l.deductions as Record<string, number>;
		// Whatever else happens, the stored figures must add up.
		expect(l.netPayCentavos).toBe(l.grossCentavos - Object.values(d).reduce((a, b) => a + b, 0));
		expect(l.netPayCentavos).toBeGreaterThanOrEqual(0);
		return { l, d, saving: (l.detail as { savings?: { due: number; deducted: number } }).savings };
	};
	const balance = async () => (await S.listMembers(org)).find((m) => m.id === memberId)!.balanceCentavos;

	beforeAll(async () => {
		org = await createTestOrg();
		await P.saveDayFactor(org, 313);
		await S.saveSavingsSettings(org, rules);
		await L.listLoanTypes(org);
		const [e] = await db
			.insert(establishments)
			.values({
				organizationId: org,
				kind: 'business',
				slug: `savetest-${Math.random().toString(36).slice(2, 10)}`,
				name: 'Savings test',
				orgRef: mintRef('org')
			})
			.returning({ id: establishments.id });
		est = e!.id;
		ana = await createTestStaff(est, { employeeNo: 'SV1', firstName: 'Ana' });
		await dtr('2026-04-02');
		await dtr('2026-04-17');
		await db.insert(dtrSubmissions).values({ establishmentId: est, cutoffStart: '2026-04-01', cutoffEnd: '2026-04-30', status: 'received' });
	});
	afterAll(async () => {
		for (const id of runIds) await db.delete(payrollRuns).where(eq(payrollRuns.id, id));
		if (memberId) {
			await db.delete(savingsEntries).where(eq(savingsEntries.memberId, memberId));
			await db.delete(savingsMembers).where(eq(savingsMembers.id, memberId));
		}
		if (ana) await db.delete(employeeLoans).where(eq(employeeLoans.employeeId, ana));
		await cleanupTestEstablishments([est]);
		await cleanupTestOrg(org);
	});

	it('adds a member once, with what they saved before, and only in their own company', async () => {
		const input = { employeeId: ana, monthly: 100, opening: 49_880, startPeriod: '2026-04', consentOn: '2026-03-15' };
		await expect(S.addMember('00000000-0000-4000-8000-000000000001', input, null)).rejects.toThrow(/does not exist/);
		await expect(S.addMember(org, { ...input, opening: 50_000.01 }, null)).rejects.toThrow(/at most the ₱50,000.00 target/);
		expect(S.memberFormSchema.safeParse({ ...input, consentOn: '2999-01-01' }).error?.issues[0]?.message).toMatch(/cannot be in the future/);
		expect(S.memberFormSchema.safeParse({ ...input, monthly: 'abc' }).error?.issues[0]?.message).toBe('Enter the monthly amount.');
		expect(S.savingsSettingsForm.safeParse({ target: 50_000, interest: 1, maxLoan: 50_000, multiple: 'abc', maxTerm: 24, minTakeHome: 1_000 }).error?.issues[0]?.message).toBe(
			'Enter how many times their savings a member can borrow.'
		);
		memberId = (await S.addMember(org, input, null)).member.id;
		await expect(S.addMember(org, input, null)).rejects.toThrow(/already a member/);
		expect(await balance()).toBe(4_988_000);
		expect((await S.eligibleEmployees(org)).map((p) => p.id)).not.toContain(ana);
	});

	it('saves half the monthly amount, and counts it only once the batch is locked', async () => {
		batch1 = await newBatch('2026-04-01', '2026-04-15', '2026-04-20');
		const { d, saving } = await line(batch1);
		expect(saving).toEqual({ due: 5_000, deducted: 5_000 });
		expect(d.savings).toBe(5_000);
		expect(await balance()).toBe(4_988_000);
		await P.generateBatch(batch1);
		expect((await line(batch1)).d.savings).toBe(5_000); // regenerating does not stack
	});

	it('takes loans before savings and saves only what pay is left', async () => {
		const free = (await line(batch1)).l.netPayCentavos + 5_000;
		loanId = (
			await L.createLoan(
				org,
				{ employeeId: ana, kind: 'company', principal: 1_000_000, amortization: ((free - 2_000) * 2) / 100, startPeriod: '2026-04' },
				null
			)
		).id;
		await P.generateBatch(batch1);
		const short = await line(batch1);
		expect(short.d.loans).toBe(free - 2_000);
		expect(short.saving).toEqual({ due: 5_000, deducted: 2_000 });
		expect(short.l.netPayCentavos).toBe(0);
	});

	it('re-fills savings when a payslip is adjusted, both ways', async () => {
		const adjust = async (cashAdvance: number) =>
			P.adjustLine({
				lineId: (await line(batch1)).l.id,
				allowances: 0,
				otherEarnings: 0,
				cashAdvance,
				otherDeductions: 0,
				withholdingOverride: null
			});
		await adjust(50);
		expect((await line(batch1)).d.savings).toBe(0);
		await adjust(0);
		expect((await line(batch1)).saving).toEqual({ due: 5_000, deducted: 2_000 });
	});

	it('leaves the lowest take-home pay, on generate and on adjust', async () => {
		await L.setLoanStatus(org, { loanId, to: 'paused' });
		await P.generateBatch(batch1);
		const free = (await line(batch1)).l.netPayCentavos + 5_000;
		await S.saveSavingsSettings(org, { ...rules, minTakeHome: (free - 3_000) / 100 });
		await P.generateBatch(batch1);
		const kept = await line(batch1);
		expect(kept.saving).toEqual({ due: 5_000, deducted: 3_000 });
		expect(kept.l.netPayCentavos).toBe(free - 3_000);
		await P.adjustLine({ lineId: kept.l.id, cashAdvance: 10, withholdingOverride: null });
		expect((await line(batch1)).saving).toEqual({ due: 5_000, deducted: 2_000 });
		expect((await line(batch1)).l.netPayCentavos).toBe(free - 3_000);
		// Put things back for the tests below.
		await S.saveSavingsSettings(org, rules);
		await L.setLoanStatus(org, { loanId, to: 'active' });
		await P.adjustLine({ lineId: (await line(batch1)).l.id, cashAdvance: 0, withholdingOverride: null });
		await P.generateBatch(batch1);
	});

	it('does not carry a shortfall, and locks and unlocks with the batch', async () => {
		await P.lockBatch(batch1, null);
		expect(await balance()).toBe(4_990_000);
		expect((await S.shortSavings([memberId])).get(memberId)).toEqual({ due: 5_000, deducted: 2_000 });
		expect(await S.savedInYear(org, '2026')).toBe(2_000);
		expect(await S.savedInYear(org, '2025')).toBe(0);
		await P.unlockBatch(batch1);
		expect(await balance()).toBe(4_988_000);
		await P.lockBatch(batch1, null);

		await L.setLoanStatus(org, { loanId, to: 'paused' });
		batch2 = await newBatch('2026-04-16', '2026-04-30', '2026-04-30');
		expect((await line(batch2)).saving).toEqual({ due: 5_000, deducted: 5_000 }); // not 8,000
	});

	it('refuses to lock a draft that would pass the target, and a regenerate lands exactly on it', async () => {
		// The opening figure is corrected while batch 2 is still a draft: only ₱30 is left to save.
		await S.editMember(org, { memberId, monthly: 100, opening: 49_950, consentOn: '2026-03-15' }, null);
		expect((await S.listEntries(memberId)).filter((e) => e.voidedAt)).toHaveLength(1);
		await expect(P.lockBatch(batch2, null)).rejects.toThrow(/past the savings target/);
		await P.generateBatch(batch2);
		expect((await line(batch2)).saving).toEqual({ due: 3_000, deducted: 3_000 });
		await P.lockBatch(batch2, null);
		expect(await balance()).toBe(5_000_000);
		// ₱50 came from payroll, so the opening figure can be corrected up to ₱49,950 only.
		await expect(S.editMember(org, { memberId, monthly: 100, opening: 49_960, consentOn: '2026-03-15' }, null)).rejects.toThrow(
			/at most ₱49,950.00/
		);
	});

	it('takes nothing once complete, resumes if the target is raised, and stops on request', async () => {
		const may = { id: '00000000-0000-4000-8000-000000000001', organizationId: org, cutoffEnd: '2026-05-15', payDate: '2026-05-20', frequency: 'semi_monthly' };
		const due = async (run = may) => (await S.savingsDueFor(run, [ana])).get(ana)?.due ?? 0;
		expect(await due()).toBe(0);
		await S.saveSavingsSettings(org, { ...rules, target: 60_000 });
		expect(await due()).toBe(5_000);
		expect(await due({ ...may, payDate: '2026-03-20' })).toBe(0); // before their first month
		expect(await P.getDayFactor(org)).toBe(313); // the other company settings survive

		await expect(S.setMemberStatus(org, { memberId, to: 'stopped' })).rejects.toThrow(/why/);
		await S.setMemberStatus(org, { memberId, to: 'stopped', note: 'Asked to pause' });
		expect(await due()).toBe(0);
		await S.setMemberStatus(org, { memberId, to: 'active' });
		expect(await due()).toBe(5_000);
	});

	it('fixes the first month once a locked payslip has saved', async () => {
		await expect(
			S.editMember(org, { memberId, monthly: 100, startPeriod: '2026-05', consentOn: '2026-03-15' }, null)
		).rejects.toThrow(/first month cannot change/);
	});
});
