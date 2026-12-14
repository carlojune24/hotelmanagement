/** IPCR scoring and who-may-do-what. Pure — shared by the server and the editor's live average. */

export type IpcrStatus = 'draft' | 'submitted' | 'returned' | 'approved';

export const IPCR_STATUS_LABEL: Record<IpcrStatus, string> = {
	draft: 'Draft',
	submitted: 'Waiting for Main HR',
	returned: 'Returned',
	approved: 'Approved'
};

type Scores = { quality: number | null; efficiency: number | null; timeliness: number | null };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Average of the Q/E/T scores given (blanks ignored), to 2 decimals; null when none is given. */
export function itemAverage(s: Scores): number | null {
	const given = [s.quality, s.efficiency, s.timeliness].filter((n): n is number => n != null);
	return given.length ? round2(given.reduce((a, b) => a + b, 0) / given.length) : null;
}

/** Average of the scored items' averages, to 2 decimals; null when nothing is scored yet. */
export function finalRating(items: Scores[]): number | null {
	const avgs = items.map(itemAverage).filter((n): n is number => n != null);
	return avgs.length ? round2(avgs.reduce((a, b) => a + b, 0) / avgs.length) : null;
}

// shortcut: CSC SPMS bands, judged on the 2-decimal figure shown so the number and the word agree.
// Swap for the client's own bands once their IPCR form is in.
export function adjective(rating: number | null): string {
	if (rating == null) return '';
	if (rating >= 4.5) return 'Outstanding';
	if (rating >= 3.5) return 'Very Satisfactory';
	if (rating >= 2.5) return 'Satisfactory';
	if (rating >= 1.5) return 'Unsatisfactory';
	return 'Poor';
}

/** Why it can't be submitted yet, or null when it can. */
export function submitBlocker(items: Scores[]): string | null {
	if (items.length === 0) return 'Add at least one target first.';
	if (items.some((i) => itemAverage(i) == null)) return 'Score every target before submitting.';
	return null;
}

export interface IpcrActor {
	/** Main HR (decides approvals company-wide) or the system admin. */
	isMainHr: boolean;
	/** Holds `ipcr:write` at this establishment as a manager (not org-wide). */
	isManagerHere: boolean;
	/** The employee record linked to this login, if any. */
	selfEmployeeId: string | null;
}

export interface IpcrRights {
	view: boolean;
	edit: boolean;
	submit: boolean;
	/** Main HR finalizes a manager's IPCR in one step. */
	finalize: boolean;
	decide: boolean;
	/** Main HR sends an approved IPCR back to be fixed. */
	reopen: boolean;
}

/**
 * `mainHrRates`: the employee is a manager at this establishment, so Main HR writes and rates their
 * IPCR. Otherwise the manager does and Main HR only approves or returns — never edits.
 */
export function ipcrRights(
	actor: IpcrActor,
	ipcr: { employeeId: string; status: IpcrStatus; mainHrRates: boolean }
): IpcrRights {
	const own = actor.selfEmployeeId === ipcr.employeeId;
	const open = ipcr.status === 'draft' || ipcr.status === 'returned';
	const view = actor.isMainHr || !own;
	const rater = ipcr.mainHrRates ? actor.isMainHr : actor.isManagerHere && !actor.isMainHr && !own;
	return {
		view,
		edit: view && rater && open,
		submit: view && rater && open && !ipcr.mainHrRates,
		finalize: view && rater && open && ipcr.mainHrRates,
		decide: actor.isMainHr && ipcr.status === 'submitted' && !ipcr.mainHrRates,
		reopen: actor.isMainHr && ipcr.status === 'approved'
	};
}

/** `YYYY-MM` one month before. */
export function prevMonth(month: string): string {
	const [y = 0, m = 1] = month.split('-').map(Number);
	return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
}

export function monthLabel(month: string): string {
	return new Date(`${month.slice(0, 7)}-01T00:00:00Z`).toLocaleDateString('en-US', {
		month: 'long',
		year: 'numeric',
		timeZone: 'UTC'
	});
}
