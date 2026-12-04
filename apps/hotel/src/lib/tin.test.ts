import { describe, expect, it } from 'vitest';
import { formatTin } from './tin';
import { checkBillTo } from './server/finance/documents';

describe('checkBillTo', () => {
	it('asks for name and address only when a TIN is given, and formats the TIN', () => {
		expect(checkBillTo({ name: 'Walk-in' })).toEqual({ name: 'Walk-in' });
		expect(() => checkBillTo({ name: 'Acme', tin: '123456789' })).toThrow(/name and address/);
		expect(() => checkBillTo({ name: 'Acme', address: 'Cebu', tin: '12345' })).toThrow(/TIN/);
		expect(checkBillTo({ name: 'Acme', address: 'Cebu', tin: '123456789000' })?.tin).toBe('123-456-789-000');
	});
});

describe('formatTin', () => {
	it('formats 9, 12 and 14 digits, with or without dashes', () => {
		expect(formatTin('123456789')).toBe('123-456-789');
		expect(formatTin('123-456-789-000')).toBe('123-456-789-000');
		expect(formatTin(' 123 456 789 00000 ')).toBe('123-456-789-00000');
	});
	it('rejects wrong lengths and letters', () => {
		expect(formatTin('12345678')).toBeNull();
		expect(formatTin('1234567890')).toBeNull();
		expect(formatTin('123-456-78A')).toBeNull();
		expect(formatTin('')).toBeNull();
	});
	it('requires the branch code when asked', () => {
		expect(formatTin('123456789', { branchRequired: true })).toBeNull();
		expect(formatTin('12345678900000', { branchRequired: true })).toBe('123-456-789-00000');
	});
});
