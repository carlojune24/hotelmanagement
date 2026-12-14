import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanupTestEstablishments, createTestStaff, testOrgId } from './test-helpers';

/**
 * Live-DB tests for the IPCR flow: start, targets, copy from last month, submit, return, approve, and a
 * manager's own IPCR going to Main HR. Throwaway establishment and login, removed afterwards.
 */
const hasDb = Boolean(process.env.DATABASE_URL) || (await hasEnvFile());

async function hasEnvFile(): Promise<boolean> {
	try {
		const { env } = await import('$env/dynamic/private');
		return Boolean(env.DATABASE_URL);
	} catch {
		return false;
	}
}

describe.skipIf(!hasDb)('IPCR (live DB)', async () => {
	const { eq } = await import('drizzle-orm');
	const { db } = await import('$lib/server/db/index');
	const { establishments, establishmentMemberships, users } = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const ipcr = await import('./ipcr');
	const { listPendingApprovals } = await import('./approvals');

	const tag = `ipcrtest-${Math.random().toString(36).slice(2, 10)}`;
	const hr = { id: '', name: 'Main HR Test' };
	let est = '';
	let ana = '';
	let boss = '';
	let bossUser = '';
	const item = (indicator: string, q: number | null = null) => ({
		indicator,
		target: `${indicator} target`,
		actual: q ? 'done' : '',
		quality: q,
		efficiency: q,
		timeliness: null,
		remarks: ''
	});

	beforeAll(async () => {
		const [e] = await db
			.insert(establishments)
			.values({
				organizationId: await testOrgId(),
				kind: 'business',
				slug: tag,
				name: 'IPCR test',
				orgRef: mintRef('org'),
				timezone: 'Asia/Manila'
			})
			.returning({ id: establishments.id });
		est = e!.id;
		ana = await createTestStaff(est, { employeeNo: 'IP1', firstName: 'Ana', position: 'Housekeeper' });
		boss = await createTestStaff(est, { employeeNo: 'IP2', firstName: 'Boss', position: 'Manager' });
		const [u] = await db
			.insert(users)
			.values({ email: `${tag}@example.test`, name: 'Boss Test', employeeId: boss })
			.returning({ id: users.id });
		bossUser = u!.id;
		hr.id = bossUser; // any real user id works for the decided-by column
		await db.insert(establishmentMemberships).values({ userId: bossUser, establishmentId: est, role: 'business_manager' });
	});
	afterAll(async () => {
		if (bossUser) await db.delete(users).where(eq(users.id, bossUser));
		await cleanupTestEstablishments([est]);
	});

	it('lists everyone assigned that month, with nothing started', async () => {
		const rows = await ipcr.listMonth(est, '2026-11');
		expect(rows.map((r) => r.name).sort()).toEqual(['Test, Ana', 'Test, Boss']);
		expect(rows.every((r) => r.ipcrId == null && r.targets === 0)).toBe(true);
		expect(rows.find((r) => r.employeeId === boss)?.mainHrRates).toBe(true);
		expect(rows.find((r) => r.employeeId === ana)?.mainHrRates).toBe(false);
	});

	it('a manager sets targets, scores, submits; Main HR returns then approves', async () => {
		const id = await ipcr.startIpcr(est, ana, '2026-11');
		expect(await ipcr.startIpcr(est, ana, '2026-11')).toBe(id); // idempotent
		await ipcr.saveItems(id, [item('Rooms'), item('Linen')], { id: bossUser, name: 'Boss Test' });
		await expect(ipcr.submitIpcr(id)).rejects.toThrow(/Score every/);

		await ipcr.saveItems(id, [item('Rooms', 5), item('Linen', 4)], { id: bossUser, name: 'Boss Test' });
		await ipcr.submitIpcr(id);
		await expect(ipcr.saveItems(id, [], { id: bossUser, name: 'x' })).rejects.toThrow(/no longer open/);
		expect((await listPendingApprovals()).ipcr.some((p) => p.id === id)).toBe(true);

		await expect(ipcr.decideIpcr(id, 'returned', ' ', hr)).rejects.toThrow(/needs fixing/);
		await ipcr.decideIpcr(id, 'returned', 'Add the actual counts', hr);
		const back = await ipcr.getIpcr(est, id);
		expect(back?.status).toBe('returned');
		expect(back?.returnNote).toBe('Add the actual counts');

		await ipcr.submitIpcr(id);
		await ipcr.decideIpcr(id, 'approved', '', hr);
		const done = await ipcr.getIpcr(est, id);
		expect(done?.status).toBe('approved');
		expect(done?.items.map((i) => i.indicator)).toEqual(['Rooms', 'Linen']);
		const row = (await ipcr.listMonth(est, '2026-11')).find((r) => r.employeeId === ana);
		expect(row?.rating).toBe(4.5);

		await expect(ipcr.reopenIpcr(id, ' ', hr)).rejects.toThrow(/why/);
		await ipcr.reopenIpcr(id, 'Wrong month on Linen', hr);
		const reopened = await ipcr.getIpcr(est, id);
		expect(reopened?.status).toBe('returned');
		expect(reopened?.returnNote).toBe('Wrong month on Linen');
		await expect(ipcr.reopenIpcr(id, 'again', hr)).rejects.toThrow(/Only an approved/);
	});

	it('copies last month’s targets (not results or scores) to people without any', async () => {
		const n = await ipcr.copyLastMonthToAll(est, '2026-12', bossUser);
		expect(n).toBe(1); // Ana only: Boss is Main HR's and had nothing last month
		const row = (await ipcr.listMonth(est, '2026-12')).find((r) => r.employeeId === ana)!;
		const dec = await ipcr.getIpcr(est, row.ipcrId!);
		expect(dec?.items.map((i) => [i.indicator, i.target, i.actual, i.quality])).toEqual([
			['Rooms', 'Rooms target', '', null],
			['Linen', 'Linen target', '', null]
		]);
		await expect(ipcr.copyLastMonth(row.ipcrId!)).rejects.toThrow(/already has targets/);
	});

	it("Main HR finalizes a manager's own IPCR in one step", async () => {
		const id = await ipcr.startIpcr(est, boss, '2026-11');
		await ipcr.saveItems(id, [item('Occupancy', 4)], hr);
		await ipcr.finalizeIpcr(id, hr);
		expect((await ipcr.getIpcr(est, id))?.status).toBe('approved');
	});

	it('refuses someone not assigned that month', async () => {
		await expect(ipcr.startIpcr(est, ana, '2023-01')).rejects.toThrow(/not assigned/);
	});
});
