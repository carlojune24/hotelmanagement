/**
 * A BIR TIN: 9 digits, plus a 3- or 5-digit branch code. Accepts it with or without dashes/spaces and
 * returns it as `000-000-000` / `000-000-000-000` / `000-000-000-00000`, or null if it isn't one.
 * `branchRequired` for the seller's own TIN, which must carry its branch code.
 */
export function formatTin(raw: string, opts: { branchRequired?: boolean } = {}): string | null {
	const d = raw.replace(/[\s-]/g, '');
	if (!/^\d+$/.test(d)) return null;
	const lengths = opts.branchRequired ? [12, 14] : [9, 12, 14];
	if (!lengths.includes(d.length)) return null;
	return [d.slice(0, 3), d.slice(3, 6), d.slice(6, 9), d.slice(9)].filter(Boolean).join('-');
}
