/** One step of where an expense's or a purchase order's money went, for `money-trail.svelte`. */
export interface MoneyStep {
	/** ISO timestamp. */
	at: string;
	label: string;
	detail: string;
	/** What the hotel's cash account did: + in, − out, null when no cash moved (paid from an advance). */
	cashCentavos: number | null;
	/** Purchase orders only: what the buyer still holds after this step. */
	heldCentavos?: number;
	voided: boolean;
	/** Expenses this step created (a PO receipt), linked from the row. */
	expenses?: { id: string; label: string }[];
}

/** A cash movement as a trail step. `first` = the advance itself, so a later out is a top-up to the buyer. */
export function movementStep(
	m: {
		occurredAt: Date | string;
		direction: 'in' | 'out';
		category: string;
		amountCentavos: number;
		accountName: string;
		counterpartyName: string | null;
		recordedBy: string | null;
		voidedAt: Date | string | null;
		voidReason: string | null;
	},
	first = false
): MoneyStep {
	const who = m.counterpartyName ?? 'the buyer';
	const label =
		m.category === 'cash_advance'
			? first
				? `Cash advance handed to ${who}`
				: `Paid back to ${who} (spent own money)`
			: m.category === 'cash_advance_return'
				? `Cash returned by ${who}`
				: m.direction === 'out'
					? `Paid${m.counterpartyName ? ` to ${m.counterpartyName}` : ''}`
					: 'Money in';
	const bits = [`${m.direction === 'in' ? 'into' : 'out of'} ${m.accountName}`];
	if (m.recordedBy) bits.push(`by ${m.recordedBy}`);
	if (m.voidedAt) bits.push(`voided${m.voidReason ? `: ${m.voidReason}` : ''}`);
	return {
		at: new Date(m.occurredAt).toISOString(),
		label,
		detail: bits.join(' · '),
		cashCentavos: m.direction === 'in' ? m.amountCentavos : -m.amountCentavos,
		voided: !!m.voidedAt
	};
}
