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

/** Interest inside the first `paid` centavos of the schedule. Interest of later months is not earned yet. */
export function interestEarned(l: FundLoanFigures, paid: number): number {
	let left = paid;
	let earned = 0;
	for (const row of fundSchedule(l)) {
		if (left <= 0) break;
		earned += Math.min(left, row.interest);
		left -= row.payment;
	}
	return Math.min(earned, l.interestCentavos);
}

/** What clears the loan today: principal still out, without interest that has not been earned. */
export const payoffAmount = (l: FundLoanFigures, paid: number) => Math.max(0, amountLent(l) - (paid - interestEarned(l, paid)));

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
