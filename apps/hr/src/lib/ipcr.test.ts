import { describe, expect, it } from 'vitest';
import { adjective, finalRating, ipcrRights, itemAverage, prevMonth, submitBlocker } from './ipcr';

const s = (quality: number | null, efficiency: number | null, timeliness: number | null) => ({
	quality,
	efficiency,
	timeliness
});

describe('IPCR scoring', () => {
	it('averages the scores given and ignores blanks', () => {
		expect(itemAverage(s(5, 4, 3))).toBe(4);
		expect(itemAverage(s(5, null, 4))).toBe(4.5);
		expect(itemAverage(s(null, null, null))).toBeNull();
		expect(itemAverage(s(5, 4, 4))).toBe(4.33);
	});

	it('final rating averages scored items only', () => {
		expect(finalRating([s(5, 5, 5), s(4, 4, 4), s(null, null, null)])).toBe(4.5);
		expect(finalRating([])).toBeNull();
	});

	it('maps ratings to CSC adjectives on the shown figure', () => {
		expect(adjective(5)).toBe('Outstanding');
		expect(adjective(4.5)).toBe('Outstanding');
		expect(adjective(4.49)).toBe('Very Satisfactory');
		expect(adjective(3.5)).toBe('Very Satisfactory');
		expect(adjective(2.5)).toBe('Satisfactory');
		expect(adjective(1.5)).toBe('Unsatisfactory');
		expect(adjective(1.49)).toBe('Poor');
		expect(adjective(null)).toBe('');
	});

	it('blocks submit until every target is scored', () => {
		expect(submitBlocker([])).toMatch(/at least one/);
		expect(submitBlocker([s(5, null, null), s(null, null, null)])).toMatch(/Score every/);
		expect(submitBlocker([s(5, null, null)])).toBeNull();
	});

	it('steps back a month across the year', () => {
		expect(prevMonth('2027-01')).toBe('2026-12');
		expect(prevMonth('2026-12')).toBe('2026-11');
	});
});

describe('IPCR rights', () => {
	const manager = { isMainHr: false, isManagerHere: true, selfEmployeeId: 'mgr' };
	const hr = { isMainHr: true, isManagerHere: false, selfEmployeeId: null };
	const clerk = { isMainHr: false, isManagerHere: false, selfEmployeeId: null };
	const staff = (status: 'draft' | 'submitted' | 'returned' | 'approved') => ({
		employeeId: 'emp',
		status,
		mainHrRates: false
	});

	it('manager rates staff; Main HR only decides', () => {
		expect(ipcrRights(manager, staff('draft'))).toMatchObject({ edit: true, submit: true, finalize: false });
		expect(ipcrRights(hr, staff('draft'))).toMatchObject({ view: true, edit: false, decide: false });
		expect(ipcrRights(hr, staff('submitted'))).toMatchObject({ edit: false, decide: true });
		expect(ipcrRights(manager, staff('submitted')).edit).toBe(false);
		expect(ipcrRights(manager, staff('returned')).edit).toBe(true);
		expect(ipcrRights(manager, staff('approved')).edit).toBe(false);
		expect(ipcrRights(manager, staff('approved')).reopen).toBe(false);
		expect(ipcrRights(hr, staff('approved')).reopen).toBe(true);
		expect(ipcrRights(hr, staff('submitted')).reopen).toBe(false);
	});

	it('clerk only views', () => {
		expect(ipcrRights(clerk, staff('draft'))).toMatchObject({ view: true, edit: false, submit: false });
	});

	it("a manager's own IPCR is Main HR's and hidden from them", () => {
		const own = { employeeId: 'mgr', status: 'draft' as const, mainHrRates: true };
		expect(ipcrRights(manager, own)).toMatchObject({ view: false, edit: false });
		expect(ipcrRights(hr, own)).toMatchObject({ edit: true, finalize: true, submit: false, decide: false });
	});

	it('another manager cannot rate a fellow manager', () => {
		const peer = { employeeId: 'mgr2', status: 'draft' as const, mainHrRates: true };
		expect(ipcrRights(manager, peer)).toMatchObject({ view: true, edit: false });
	});
});
