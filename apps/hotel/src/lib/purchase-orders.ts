/** Client-safe purchase-order labels and the advance ageing rule (shared by the pages and the server badge). */

export type PoStatus = 'draft' | 'submitted' | 'approved' | 'cash_out' | 'closed' | 'cancelled';

export const PO_STATUS_LABEL: Record<PoStatus, string> = {
	draft: 'Draft',
	submitted: 'Waiting for approval',
	approved: 'Approved',
	cash_out: 'Cash out',
	closed: 'Closed',
	cancelled: 'Cancelled'
};

/** The status rail, in order. Cancelled sits off it. */
export const PO_STEPS: PoStatus[] = ['draft', 'submitted', 'approved', 'cash_out', 'closed'];

/** Days an advance may stay out before it shows amber, then red. */
export const ADVANCE_AMBER_DAYS = 2;
export const ADVANCE_RED_DAYS = 4;

/** Whole days since the cash went out. */
export function daysOut(releasedAt: Date | string | null, now = new Date()): number {
	if (!releasedAt) return 0;
	return Math.floor((now.getTime() - new Date(releasedAt).getTime()) / 86_400_000);
}

export function advanceTone(days: number): 'ok' | 'amber' | 'red' {
	return days >= ADVANCE_RED_DAYS ? 'red' : days >= ADVANCE_AMBER_DAYS ? 'amber' : 'ok';
}

export const peso = (c: number) => `₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "₱1,234.50" / "1234.5" typed in a peso field → centavos, or null. */
export function toCentavos(v: string | number | null | undefined): number | null {
	if (v === null || v === undefined || v === '') return null;
	const n = typeof v === 'number' ? v : Number(String(v).replace(/[₱,\s]/g, ''));
	return Number.isFinite(n) ? Math.round(n * 100) : null;
}
