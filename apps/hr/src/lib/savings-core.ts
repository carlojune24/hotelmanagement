/** Pure money rules of the savings fund. No database here, so the server, the live preview and the tests share them. */

/** `YYYY-MM` plus `n` months (n may be negative). */
export function monthsAfter(ym: string, n: number): string {
	const [y, m] = ym.split('-').map(Number);
	const i = y! * 12 + (m! - 1) + n;
	return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
}

/** The loan type of a loan from the savings fund. Created only from the Savings page, where the limits are checked. */
export const FUND_KIND = 'savings_fund';

export interface ScheduleRow {
	payment: number;
	interest: number;
	/** Principal still owed after this payment. */
	balance: number;
}

/** Month by month, interest on what is still owed first. Null when the payment never clears the loan. */
export function repaymentSchedule(amount: number, rateBps: number, payment: number): ScheduleRow[] | null {
	const rows: ScheduleRow[] = [];
	let balance = amount;
	while (balance > 0) {
		const interest = Math.round((balance * rateBps) / 10_000);
		if (payment <= interest) return null;
		const paid = Math.min(payment, balance + interest);
		balance -= paid - interest;
		rows.push({ payment: paid, interest, balance });
	}
	return rows;
}

const sumOf = (rows: ScheduleRow[], k: 'payment' | 'interest') => rows.reduce((t, r) => t + r[k], 0);

export interface LoanTerms {
	payment: number;
	months: number;
	interest: number;
	/** Amount received plus interest. */
	total: number;
	rows: ScheduleRow[];
}

/** The monthly payment is the member's contribution, or whatever higher amount finishes the loan within the longest term. */
export function loanTerms(i: { amount: number; rateBps: number; contribution: number; maxTermMonths: number }): LoanTerms {
	const r = i.rateBps / 10_000;
	const level = r === 0 ? i.amount / i.maxTermMonths : (i.amount * r) / (1 - (1 + r) ** -i.maxTermMonths);
	let payment = Math.max(i.contribution, Math.ceil(level));
	let rows = repaymentSchedule(i.amount, i.rateBps, payment);
	// Rounding interest to the centavo each month can leave a few centavos for one more month.
	while (!rows || rows.length > i.maxTermMonths) rows = repaymentSchedule(i.amount, i.rateBps, ++payment);
	const total = sumOf(rows, 'payment');
	return { payment: Math.min(payment, total), months: rows.length, interest: sumOf(rows, 'interest'), total, rows };
}

/** The stored figures of a fund loan. `principalCentavos` is the total to pay back, as on every other loan. */
export interface FundLoanFigures {
	principalCentavos: number;
	interestCentavos: number;
	interestRateBps: number | null;
	amortizationCentavos: number;
}

/** What the member received. Never changes, even when an early payoff lowers the interest. */
export const amountLent = (l: FundLoanFigures) => l.principalCentavos - l.interestCentavos;

export const fundSchedule = (l: FundLoanFigures) =>
	repaymentSchedule(amountLent(l), l.interestRateBps ?? 0, l.amortizationCentavos) ?? [];

export interface FundPayment {
	amount: number;
	/**
	 * 'payroll' follows the schedule. 'direct' finishes the current month's payment and the rest comes off the loan, so
	 * it carries one month's interest at most. 'final' (a payoff, or settling a leaver) stops interest from then on.
	 */
	kind: 'payroll' | 'direct' | 'final';
}

export interface FundLoanState {
	/** Interest received so far. */
	earned: number;
	/** Principal still out: what clears the loan today. */
	owed: number;
	/** Everything the borrower pays if the rest is paid on schedule. */
	total: number;
}

/** Replays a loan's payments in order. */
export function replayLoan(l: FundLoanFigures, payments: FundPayment[]): FundLoanState {
	const lent = amountLent(l);
	const monthly = (balance: number) => Math.round((balance * (l.interestRateBps ?? 0)) / 10_000);
	let owed = lent;
	let paid = 0;
	/** What is left of the current month's payment, and of the interest inside it. */
	let due = l.amortizationCentavos;
	let interest = monthly(owed);
	const take = (amount: number, kind: FundPayment['kind']) => {
		paid += amount;
		if (kind === 'final') interest = due = 0;
		let left = amount;
		while (left > 0 && owed > 0) {
			const stopped = due === 0;
			const now = Math.min(left, owed + interest, stopped ? Infinity : due);
			const toInterest = Math.min(now, interest);
			interest -= toInterest;
			owed -= now - toInterest;
			left -= now;
			if (stopped) continue;
			due -= now;
			if (due > 0) continue;
			if (kind === 'direct') {
				const extra = Math.min(left, owed);
				owed -= extra;
				left -= extra;
			}
			due = l.amortizationCentavos;
			interest = monthly(owed);
		}
	};
	for (const p of payments) take(p.amount, p.kind);
	// Whatever did not come off the principal was interest.
	const earned = paid - (lent - owed);
	const state = { earned, owed };
	while (owed > 0) take(owed + interest, 'payroll');
	return { ...state, total: Math.max(paid, lent) };
}

export interface BorrowLimit {
	limit: number;
	/** Which rule set the limit. */
	by: 'savings' | 'max' | 'cash';
}

export function borrowLimit(i: { savings: number; multiple: number; maxLoan: number; cash: number }): BorrowLimit {
	const options: BorrowLimit[] = [
		{ limit: Math.floor(i.savings * i.multiple), by: 'savings' },
		{ limit: i.maxLoan, by: 'max' },
		{ limit: Math.max(0, i.cash), by: 'cash' }
	];
	return options.reduce((low, o) => (o.limit < low.limit ? o : low));
}

/** Splits `pool` by weight; leftover centavos go to the largest remainders, so the shares always add up to the pool. */
export function sharePool(pool: number, weights: number[]): number[] {
	const total = weights.reduce((a, b) => a + BigInt(b), 0n);
	if (total === 0n || pool <= 0) return weights.map(() => 0);
	// BigInt: centavos times centavo-months passes what a number holds exactly.
	const exact = weights.map((w, i) => ({ i, share: (BigInt(pool) * BigInt(w)) / total, rest: (BigInt(pool) * BigInt(w)) % total }));
	const shares = exact.map((e) => Number(e.share));
	let left = pool - shares.reduce((a, b) => a + b, 0);
	for (const e of [...exact].sort((a, b) => (a.rest === b.rest ? a.i - b.i : a.rest > b.rest ? -1 : 1))) {
		if (left-- <= 0) break;
		shares[e.i]! += 1;
	}
	return shares;
}
