import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';

// Receipt photos written by the action tests go to a throwaway folder, never the real uploads directory.
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmhotel-po-qa-uploads-'));
process.env.UPLOADS_DIR = uploadsDir;

/**
 * QA sweep for purchase orders, centred on what matters most: the money trail, a proper liquidation,
 * and stock. After EVERY scenario `audit()` re-derives the books from scratch and checks they agree:
 *  - each cash account's stored balance = opening + its non-voided movements;
 *  - every journal entry balances, and every PO cash movement has its journal entry;
 *  - "Cash Advances to Staff" (1300) = the advances still out, exactly;
 *  - every closed PO: advance + top-up − change = its receipts = its expenses, per department too;
 *  - stock: open FIFO batches = on hand (when not negative), and every PO batch ties to a receipt.
 * Refused actions must leave a byte-identical snapshot (no half-written liquidation).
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

describe.skipIf(!hasDb)('purchase orders QA (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const po = await import('./purchase-orders');
	const { seedFinanceDefaults } = await import('./finance/seed-defaults');
	const { recordManualMovement } = await import('./finance/cash');
	const { voidExpense, updateExpense } = await import('./finance/expenses');
	const { businessDateFor } = await import('./finance/shared');
	const { stockForecast } = await import('./stock-insights');

	const tag = `poqa-${Math.random().toString(36).slice(2, 10)}`;
	const today = businessDateFor('Asia/Manila');
	let H = ''; // main hotel
	let OTHER = ''; // another hotel, for cross-tenant checks
	let petty = '';
	let bank = '';
	let otherPetty = '';
	const item: Record<string, string> = {};
	let otherItem = '';
	const PHOTO = ['/uploads/x/r.jpg'];

	// ---------------------------------------------------------------- helpers
	const mkItem = async (hotelId: string, name: string, department: 'hotel' | 'dining', unit: 'g' | 'ml' | 'pcs', extra: Partial<typeof s.stockItems.$inferInsert> = {}) =>
		(await db.insert(s.stockItems).values({ hotelId, name, department, unit, ...extra }).returning())[0]!.id;
	const balance = async (id: string) => (await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.id, id)))[0]!.currentBalanceCentavos;
	const onHand = async (itemId: string) =>
		Number((await db.execute<{ q: string }>(sql`select coalesce(sum(qty_milli),0) q from stock_movements where item_id = ${itemId}`))[0]!.q);
	const openBatches = async (itemId: string) =>
		Number((await db.execute<{ q: string }>(sql`select coalesce(sum(qty_remaining_milli),0) q from stock_movements where item_id = ${itemId} and qty_remaining_milli > 0`))[0]!.q);

	async function draft(lines: [string, number][], est = 100_000, vendor = 'Puregold') {
		return po.createDraft({ hotelId: H, vendorName: vendor, estimateCentavos: est, note: null, lines: lines.map(([itemId, qtyMilli]) => ({ itemId, qtyMilli })), actor: null });
	}
	async function approved(lines: [string, number][], est = 100_000) {
		const id = await draft(lines, est);
		await po.submitPo(H, id, null);
		await po.approvePo(H, id, null);
		return id;
	}
	let buyerN = 0;
	async function cashOut(lines: [string, number][], advance: number, account = petty) {
		const id = await approved(lines, advance);
		await po.releaseCash({ hotelId: H, id, buyerName: `Buyer ${++buyerN}`, amountCentavos: advance, accountId: account, actor: null });
		return id;
	}
	type Receipt = Parameters<typeof po.liquidatePo>[0]['receipts'][number];
	const rc = (total: number, extra: Partial<Receipt> = {}): Receipt => ({ vendorName: 'Puregold', receiptNo: 'OR-1', receiptDate: today, totalCentavos: total, photoUrls: PHOTO, ...extra });
	const ln = (itemId: string, boughtQtyMilli: number, receipt = 0, expiresOn: string | null = null) => ({ itemId, boughtQtyMilli, receipt, expiresOn });
	const liquidate = (id: string, receipts: Receipt[], lines: ReturnType<typeof ln>[], changeCountedCentavos: number | null = null, settleAccountId: string | null = petty) =>
		po.liquidatePo({ hotelId: H, id, receipts, lines, changeCountedCentavos, settleAccountId, actor: null });

	/** Everything a refused action must not touch. */
	async function snapshot() {
		const [cash, moves, je, exp, stock, pos, receipts, vendors] = await Promise.all([
			db.execute(sql`select id, current_balance_centavos from cash_accounts where hotel_id = ${H} order by id`),
			db.execute(sql`select count(*)::int n from cash_movements where hotel_id = ${H}`),
			db.execute(sql`select count(*)::int n from journal_entries where hotel_id = ${H}`),
			db.execute(sql`select count(*)::int n, coalesce(sum(gross_centavos),0)::bigint g from expenses where hotel_id = ${H}`),
			db.execute(sql`select count(*)::int n, coalesce(sum(qty_milli),0)::bigint q, coalesce(sum(qty_remaining_milli),0)::bigint r from stock_movements where hotel_id = ${H}`),
			db.execute(sql`select id, status, buyer_name, advance_centavos from purchase_orders where hotel_id = ${H} order by id`),
			db.execute(sql`select count(*)::int n from purchase_order_receipts where hotel_id = ${H}`),
			db.execute(sql`select count(*)::int n from vendors where hotel_id = ${H}`)
		]);
		return JSON.stringify({ cash, moves, je, exp, stock, pos, receipts, vendors });
	}
	/** Asserts a call is refused with `msg` and changes nothing at all. */
	async function refused(call: () => Promise<unknown>, msg: RegExp) {
		const before = await snapshot();
		await expect(call()).rejects.toThrow(msg);
		expect(await snapshot()).toBe(before);
	}

	/** The money trail and stock, re-derived from scratch. */
	async function audit() {
		// 1. Stored cash balances = opening + non-voided movements.
		const drift = await db.execute<{ name: string; stored: string; derived: string }>(sql`
			select a.name, a.current_balance_centavos stored,
				a.opening_balance_centavos + coalesce(sum(case when m.direction = 'in' then m.amount_centavos else -m.amount_centavos end) filter (where m.voided_at is null), 0) derived
			from cash_accounts a left join cash_movements m on m.cash_account_id = a.id
			where a.hotel_id in (${H}, ${OTHER}) group by a.id`);
		for (const d of drift) expect(Number(d.stored), `balance of ${d.name}`).toBe(Number(d.derived));

		// 2. Every journal entry balances; every PO cash movement has one.
		const unbalanced = await db.execute(sql`
			select e.id from journal_entries e join journal_lines l on l.journal_entry_id = e.id
			where e.hotel_id = ${H} group by e.id having sum(l.debit_centavos) <> sum(l.credit_centavos)`);
		expect(unbalanced).toHaveLength(0);
		const unposted = await db.execute(sql`select id from cash_movements where hotel_id = ${H} and source_type = 'purchase_order' and journal_entry_id is null`);
		expect(unposted).toHaveLength(0);

		// 3. Advances account = advances still out.
		const [adv] = await db.execute<{ bal: string }>(sql`
			select coalesce(sum(l.debit_centavos - l.credit_centavos), 0) bal from journal_lines l
			join chart_of_accounts c on c.id = l.account_id where c.hotel_id = ${H} and c.code = '1300'`);
		const [out] = await db.execute<{ total: string }>(sql`select coalesce(sum(advance_centavos), 0) total from purchase_orders where hotel_id = ${H} and status = 'cash_out'`);
		expect(Number(adv!.bal), '1300 = advances out').toBe(Number(out!.total));

		// 4. Every closed PO reconciles: cash, receipts, expenses, per department.
		const closed = await db.select().from(s.purchaseOrders).where(and(eq(s.purchaseOrders.hotelId, H), eq(s.purchaseOrders.status, 'closed')));
		for (const p of closed) {
			const rs = await db.select().from(s.purchaseOrderReceipts).where(eq(s.purchaseOrderReceipts.purchaseOrderId, p.id));
			const spent = rs.reduce((n, r) => n + r.totalCentavos, 0);
			expect((p.advanceCentavos ?? 0) + (p.reimbursedCentavos ?? 0) - (p.changeCentavos ?? 0), `PO-${p.number} balances`).toBe(spent);
			for (const r of rs) {
				expect(r.hotelCentavos + r.diningCentavos).toBe(r.totalCentavos);
				for (const [eid, share, src] of [[r.hotelExpenseId, r.hotelCentavos, 'hotel'], [r.diningExpenseId, r.diningCentavos, 'dining']] as const) {
					if (share === 0) expect(eid).toBeNull();
					else {
						const [e] = await db.select().from(s.expenses).where(eq(s.expenses.id, eid!));
						expect([e!.grossCentavos, e!.source, e!.status, e!.vendorId]).toEqual([share, src, 'paid', r.vendorId]);
					}
				}
			}
			// Cash that moved for it: advance out + top-up out − change in = spent.
			const [cm] = await db.execute<{ net: string }>(sql`
				select coalesce(sum(case when direction = 'out' then amount_centavos else -amount_centavos end), 0) net
				from cash_movements where source_type = 'purchase_order' and source_id = ${p.id} and voided_at is null`);
			expect(Number(cm!.net), `PO-${p.number} cash out net`).toBe(spent);
			// Expense journal lines for it = spent.
			const [jl] = await db.execute<{ dr: string }>(sql`
				select coalesce(sum(l.credit_centavos), 0) dr from journal_entries e join journal_lines l on l.journal_entry_id = e.id
				join chart_of_accounts c on c.id = l.account_id where e.source_type = 'purchase_order' and e.source_id = ${p.id} and c.code = '1300'`);
			expect(Number(jl!.dr)).toBe(spent);
		}
		// Cancelled after release: everything came back.
		const cancelled = await db.select().from(s.purchaseOrders).where(and(eq(s.purchaseOrders.hotelId, H), eq(s.purchaseOrders.status, 'cancelled')));
		for (const p of cancelled) {
			const [cm] = await db.execute<{ net: string }>(sql`
				select coalesce(sum(case when direction = 'out' then amount_centavos else -amount_centavos end), 0) net
				from cash_movements where source_type = 'purchase_order' and source_id = ${p.id} and voided_at is null`);
			expect(Number(cm!.net), `cancelled PO-${p.number} nets to zero`).toBe(0);
		}

		// 5. Stock: open batches = on hand when not negative; PO batches tie to a receipt of a closed PO.
		const items = await db.select({ id: s.stockItems.id, name: s.stockItems.name }).from(s.stockItems).where(eq(s.stockItems.hotelId, H));
		for (const i of items) {
			const q = await onHand(i.id);
			expect(await openBatches(i.id), `open batches of ${i.name}`).toBe(Math.max(0, q));
		}
		const orphan = await db.execute(sql`
			select m.id from stock_movements m join purchase_order_receipts r on r.id = m.purchase_receipt_id
			join purchase_orders p on p.id = r.purchase_order_id where m.hotel_id = ${H} and p.status <> 'closed'`);
		expect(orphan).toHaveLength(0);
		// Per closed PO: stock added = bought quantities on its lines.
		const mismatch = await db.execute(sql`
			select l.id from purchase_order_lines l join purchase_orders p on p.id = l.purchase_order_id
			where p.hotel_id = ${H} and p.status = 'closed' and coalesce(l.bought_qty_milli, 0) <>
				coalesce((select sum(m.qty_milli) from stock_movements m join purchase_order_receipts r on r.id = m.purchase_receipt_id
					where r.purchase_order_id = p.id and m.item_id = l.item_id), 0)`);
		expect(mismatch).toHaveLength(0);
	}

	beforeAll(async () => {
		for (const k of ['a', 'b']) {
			const [h] = await db.insert(s.hotels).values({ slug: `${tag}-${k}`, name: `PO QA ${k}`, orgRef: mintRef('org') }).returning();
			if (k === 'a') H = h!.id;
			else OTHER = h!.id;
			await seedFinanceDefaults(db, h!.id);
		}
		const accts = await db.select().from(s.cashAccounts).where(inArray(s.cashAccounts.hotelId, [H, OTHER]));
		petty = accts.find((a) => a.hotelId === H && a.kind === 'petty_cash')!.id;
		bank = accts.find((a) => a.hotelId === H && a.kind === 'bank')!.id;
		otherPetty = accts.find((a) => a.hotelId === OTHER && a.kind === 'petty_cash')!.id;
		await recordManualMovement({ hotelId: H, businessDate: today, direction: 'in', category: 'owner_contribution', cashAccountId: petty, amountCentavos: 10_000_000, actor: null });
		await recordManualMovement({ hotelId: OTHER, businessDate: today, direction: 'in', category: 'owner_contribution', cashAccountId: otherPetty, amountCentavos: 10_000_000, actor: null });
		item.rice = await mkItem(H, 'Rice', 'dining', 'g', { reorderLevelMilli: 5_000_000 });
		item.oil = await mkItem(H, 'Oil', 'dining', 'ml');
		item.soap = await mkItem(H, 'Soap', 'hotel', 'pcs');
		item.towel = await mkItem(H, 'Towel', 'hotel', 'pcs', { kind: 'reusable' });
		item.garlic = await mkItem(H, 'Garlic', 'dining', 'g');
		item.old = await mkItem(H, 'Discontinued', 'hotel', 'pcs', { isActive: false });
		otherItem = await mkItem(OTHER, 'Other rice', 'dining', 'g');
	});

	afterAll(async () => {
		await db.delete(s.hotels).where(inArray(s.hotels.id, [H, OTHER]));
		fs.rmSync(uploadsDir, { recursive: true, force: true });
	});

	// ================================================================ draft
	describe('draft', () => {
		it('refuses bad drafts and writes nothing', async () => {
			const mk = (lines: { itemId: string; qtyMilli: number }[], est = 1000) =>
				po.createDraft({ hotelId: H, vendorName: '', estimateCentavos: est, note: null, lines, actor: null });
			await refused(() => mk([]), /at least one item/);
			await refused(() => mk([{ itemId: item.rice!, qtyMilli: 1000 }, { itemId: item.rice!, qtyMilli: 2000 }]), /listed twice/);
			await refused(() => mk([{ itemId: item.rice!, qtyMilli: 0 }]), /above zero/);
			await refused(() => mk([{ itemId: item.rice!, qtyMilli: -5 }]), /above zero/);
			await refused(() => mk([{ itemId: item.rice!, qtyMilli: 1.5 }]), /above zero/);
			await refused(() => mk([{ itemId: item.rice!, qtyMilli: 1000 }], 0), /estimated total/);
			await refused(() => mk([{ itemId: item.old!, qtyMilli: 1000 }]), /inactive/);
			await refused(() => mk([{ itemId: otherItem, qtyMilli: 1000 }]), /not found/);
			await audit();
		});

		it('numbers per hotel without gaps or clashes, even when created at the same moment', async () => {
			const ids = await Promise.all(Array.from({ length: 6 }, () => draft([[item.soap!, 1000]])));
			const nums = (await db.select({ n: s.purchaseOrders.number }).from(s.purchaseOrders).where(inArray(s.purchaseOrders.id, ids))).map((r) => r.n).sort((a, b) => a - b);
			expect(new Set(nums).size).toBe(6);
			expect(nums[5]! - nums[0]!).toBe(5);
			await Promise.all(ids.map((id) => po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: null, actor: null })));
			await audit();
		});

		it('flags items not on the shopping list, from the server, not the browser', async () => {
			// Rice: 0 on hand, at/below its reorder level → on the list. Oil: no level, no use → not.
			const id = await draft([[item.rice!, 1000], [item.oil!, 1000]]);
			const got = (await po.getPurchaseOrder(H, id))!;
			expect(Object.fromEntries(got.lines.map((l) => [l.name, l.fromShoppingList]))).toEqual({ Rice: true, Oil: false });
			await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: null, actor: null });
		});

		it('links a planned supplier to a saved one by name (any case), and never saves a new one at draft time', async () => {
			await db.insert(s.vendors).values({ hotelId: H, name: 'Puregold' });
			const a = await draft([[item.soap!, 1000]], 1000, 'PUREGOLD');
			const b = await draft([[item.soap!, 1000]], 1000, 'Brand New Mart');
			const [pa, pb] = await Promise.all([po.getPurchaseOrder(H, a), po.getPurchaseOrder(H, b)]);
			expect(pa!.po.plannedVendorId).not.toBeNull();
			expect([pb!.po.plannedVendorId, pb!.po.plannedVendorName]).toEqual([null, 'Brand New Mart']);
			expect((await db.select().from(s.vendors).where(and(eq(s.vendors.hotelId, H), eq(s.vendors.name, 'Brand New Mart'))))).toHaveLength(0);
			for (const id of [a, b]) await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: null, actor: null });
		});

		it('edits only while a draft; a rejected PO comes back editable with its reason', async () => {
			const id = await draft([[item.soap!, 1000]]);
			await po.updateDraft(id, { hotelId: H, vendorName: '', estimateCentavos: 2000, note: 'more', lines: [{ itemId: item.soap!, qtyMilli: 5000 }, { itemId: item.oil!, qtyMilli: 1000 }], actor: null });
			expect((await po.getPurchaseOrder(H, id))!.lines).toHaveLength(2);
			await po.submitPo(H, id, null);
			await refused(() => po.updateDraft(id, { hotelId: H, vendorName: '', estimateCentavos: 1, note: null, lines: [{ itemId: item.soap!, qtyMilli: 1 }], actor: null }), /moved on/);
			await refused(() => po.submitPo(H, id, null), /moved on/);
			await refused(() => po.rejectPo(H, id, '   ', null), /Say why/);
			await po.rejectPo(H, id, 'Too much soap', null);
			const back = (await po.getPurchaseOrder(H, id))!;
			expect([back.po.status, back.po.rejectReason]).toEqual(['draft', 'Too much soap']);
			await po.submitPo(H, id, null);
			await po.approvePo(H, id, null);
			await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: null, actor: null });
			await audit();
		});

		it('approving twice at once: exactly one wins', async () => {
			const id = await draft([[item.soap!, 1000]]);
			await po.submitPo(H, id, null);
			const r = await Promise.allSettled([po.approvePo(H, id, null), po.approvePo(H, id, null)]);
			expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
			await refused(() => po.approvePo(H, id, null), /moved on/);
			await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: null, actor: null });
		});
	});

	// ================================================================ cash advance
	describe('cash advance out', () => {
		it('refuses a bad release and moves no money', async () => {
			const notYet = await draft([[item.soap!, 1000]]);
			await refused(() => po.releaseCash({ hotelId: H, id: notYet, buyerName: 'X', amountCentavos: 1000, accountId: petty, actor: null }), /moved on/);
			const id = await approved([[item.soap!, 1000]]);
			const go = (o: Partial<Parameters<typeof po.releaseCash>[0]>) => po.releaseCash({ hotelId: H, id, buyerName: 'Ana', amountCentavos: 1000, accountId: petty, actor: null, ...o });
			await refused(() => go({ buyerName: '   ' }), /name/);
			await refused(() => go({ amountCentavos: 0 }), /amount/);
			await refused(() => go({ amountCentavos: -100 }), /amount/);
			await refused(() => go({ amountCentavos: 10.5 }), /amount/);
			await refused(() => go({ amountCentavos: 999_999_999_999 }), /only holds/);
			await refused(() => go({ accountId: otherPetty }), /valid cash account/); // another hotel's account
			await refused(() => go({ hotelId: OTHER }), /not found/); // another hotel's PO
			for (const x of [notYet, id]) await po.cancelPo({ hotelId: H, id: x, reason: 'qa', returnAccountId: null, actor: null });
			await audit();
		});

		it('releases once: money leaves the account once, sits in 1300, and is not an expense', async () => {
			const before = await balance(petty);
			const id = await approved([[item.soap!, 1000]], 50_000);
			const r = await Promise.allSettled([1, 2].map(() => po.releaseCash({ hotelId: H, id, buyerName: 'Ben', amountCentavos: 50_000, accountId: petty, actor: null })));
			expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
			expect(await balance(petty)).toBe(before - 50_000);
			expect((await db.select().from(s.expenses).where(eq(s.expenses.hotelId, H))).filter((e) => e.notes?.includes(`PO-`) && e.createdAt > new Date(Date.now() - 5000))).toHaveLength(0);
			await audit(); // 1300 = 50,000 now
			await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: petty, actor: null });
			expect(await balance(petty)).toBe(before);
			await audit();
		});

		it('one open advance per buyer, whatever the case or spacing, even when released at the same instant', async () => {
			const a = await approved([[item.soap!, 1000]], 1000);
			const b = await approved([[item.soap!, 1000]], 1000);
			const r = await Promise.allSettled([
				po.releaseCash({ hotelId: H, id: a, buyerName: 'Juan  dela Cruz', amountCentavos: 1000, accountId: petty, actor: null }),
				po.releaseCash({ hotelId: H, id: b, buyerName: '  JUAN DELA CRUZ ', amountCentavos: 1000, accountId: petty, actor: null })
			]);
			expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
			const winner = r[0]!.status === 'fulfilled' ? a : b;
			const loser = winner === a ? b : a;
			await refused(() => po.releaseCash({ hotelId: H, id: loser, buyerName: 'juan dela cruz', amountCentavos: 1000, accountId: petty, actor: null }), /still holds|already holds/);
			// Once the first is settled, the same buyer can take the next.
			await po.cancelPo({ hotelId: H, id: winner, reason: 'qa', returnAccountId: petty, actor: null });
			await po.releaseCash({ hotelId: H, id: loser, buyerName: 'Juan dela Cruz', amountCentavos: 1000, accountId: petty, actor: null });
			await po.cancelPo({ hotelId: H, id: loser, reason: 'qa', returnAccountId: petty, actor: null });
			await audit();
		});
	});

	// ================================================================ liquidation: refusals
	describe('liquidation refusals (nothing half-written)', () => {
		let id = '';
		beforeAll(async () => {
			id = await cashOut([[item.rice!, 5_000_000], [item.soap!, 12_000]], 100_000);
		});
		afterAll(async () => {
			const p = (await po.getPurchaseOrder(H, id))!;
			if (p.po.status === 'cash_out') await po.cancelPo({ hotelId: H, id, reason: 'qa', returnAccountId: petty, actor: null });
		});
		const good = () => [ln(item.rice!, 5_000_000), ln(item.soap!, 12_000)];
		const mixed = (h: number, d: number) => rc(90_000, { hotelCentavos: h, diningCentavos: d });

		it('every planned item must be answered, quantities sane', async () => {
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [ln(item.rice!, 5_000_000)], 10_000), /Fill in Bought/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [ln(item.rice!, -1), ln(item.soap!, 12_000)], 10_000), /zero or more/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [ln(item.rice!, 1.5), ln(item.soap!, 12_000)], 10_000), /zero or more/);
			await refused(() => liquidate(id, [rc(1)], [ln(item.rice!, 0), ln(item.soap!, 0)]), /Nothing was bought/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [...good(), ln(item.rice!, 1000)], 10_000), /twice/);
		});

		it('extras must be real, active, this hotel’s, and bought', async () => {
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [...good(), ln(item.garlic!, 0)], 10_000), /quantity above zero/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [...good(), ln(item.old!, 1000)], 10_000), /inactive/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [...good(), ln(otherItem, 1000)], 10_000), /not found/);
		});

		it('receipts: supplier, date, photo, total, items, and a split that adds up', async () => {
			await refused(() => liquidate(id, [], good()), /Add the receipt/);
			await refused(() => liquidate(id, [{ ...mixed(30_000, 60_000), vendorName: ' ' }], good(), 10_000), /who sold it/);
			await refused(() => liquidate(id, [{ ...mixed(30_000, 60_000), receiptDate: '29/11/2026' }], good(), 10_000), /date/);
			await refused(() => liquidate(id, [{ ...mixed(30_000, 60_000), photoUrls: [] }], good(), 10_000), /photo/);
			await refused(() => liquidate(id, [rc(0)], good()), /total/);
			await refused(() => liquidate(id, [rc(90_000)], good(), 10_000), /how much of it was each/);
			await refused(() => liquidate(id, [mixed(30_000, 59_999)], good(), 10_000), /₱0\.01 is not assigned/);
			await refused(() => liquidate(id, [mixed(30_001, 60_000)], good(), 10_000), /more than the total/);
			await refused(() => liquidate(id, [mixed(0, 90_000)], good(), 10_000), /how much of it was each/);
			// A second receipt nobody's items point at.
			await refused(() => liquidate(id, [mixed(30_000, 60_000), rc(5_000)], good(), 5_000), /Receipt #2 has no items/);
			// An item pointing at a receipt that doesn't exist.
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], [ln(item.rice!, 5_000_000, 3), ln(item.soap!, 12_000)], 10_000), /Pick the receipt/);
		});

		it('the change must be counted exactly, into a real account; a top-up needs the cash', async () => {
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), null), /should be ₱100\.00/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), 9_999), /should be ₱100\.00/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), 10_001), /should be ₱100\.00/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), 10_000, null), /cash account/);
			await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), 10_000, otherPetty), /valid cash account/);
			// Spent ₱1,000,000 more than the ₱1,000 advance, from an account that can't cover the top-up.
			await refused(() => liquidate(id, [rc(100_100_000, { hotelCentavos: 100_000, diningCentavos: 100_000_000 })], good(), null, bank), /only holds/);
			await audit();
		});

		it('a closed business day refuses the whole liquidation, stock included', async () => {
			await db.insert(s.dayCloses).values({ hotelId: H, businessDate: today });
			try {
				await refused(() => liquidate(id, [mixed(30_000, 60_000)], good(), 10_000), /closed/);
			} finally {
				await db.delete(s.dayCloses).where(eq(s.dayCloses.hotelId, H));
			}
			expect(await onHand(item.rice!)).toBe(0);
		});

		it('another hotel cannot liquidate or read it', async () => {
			await expect(po.liquidatePo({ hotelId: OTHER, id, receipts: [rc(1)], lines: good(), changeCountedCentavos: null, settleAccountId: null, actor: null })).rejects.toThrow(/not found/);
			expect(await po.getPurchaseOrder(OTHER, id)).toBeNull();
		});
	});

	// ================================================================ liquidation: the real thing
	describe('liquidation outcomes', () => {
		it('change back: under-spent, mixed receipt + dining receipt, partial buy, unit sizes, expiry, an extra', async () => {
			const pettyBefore = await balance(petty);
			const id = await cashOut([[item.rice!, 25_000_000], [item.oil!, 4_000_000], [item.soap!, 6_000], [item.towel!, 10_000]], 500_000);
			expect(await balance(petty)).toBe(pettyBefore - 500_000);
			await liquidate(
				id,
				[rc(285_000, { hotelCentavos: 75_000, diningCentavos: 210_000, vendorName: 'puregold' }), rc(140_000, { vendorName: 'Aling Nena', receiptNo: null })],
				[
					ln(item.rice!, 20_000_000, 0, '2027-01-31'), // bought less than planned
					ln(item.oil!, 0), // not bought
					ln(item.soap!, 6_000, 0),
					ln(item.towel!, 10_000, 0),
					ln(item.garlic!, 1_500_000, 1) // not on PO, from the second store
				],
				75_000
			);
			expect(await balance(petty)).toBe(pettyBefore - 500_000 + 75_000);
			expect([await onHand(item.rice!), await onHand(item.oil!), await onHand(item.soap!), await onHand(item.towel!), await onHand(item.garlic!)]).toEqual([20_000_000, 0, 6_000, 10_000, 1_500_000]);
			const batch = (await db.select().from(s.stockMovements).where(and(eq(s.stockMovements.itemId, item.rice!), eq(s.stockMovements.type, 'restock'))))[0]!;
			expect([batch.expiresOn, batch.qtyRemainingMilli]).toEqual(['2027-01-31', 20_000_000]);
			// The receipt typed "puregold" linked to the saved "Puregold"; "Aling Nena" got saved.
			const v = await db.select().from(s.vendors).where(eq(s.vendors.hotelId, H));
			expect(v.filter((x) => x.name.toLowerCase() === 'puregold')).toHaveLength(1);
			expect(v.some((x) => x.name === 'Aling Nena')).toBe(true);
			// Oil wasn't bought, so it's still to buy; the line says 0.
			const got = (await po.getPurchaseOrder(H, id))!;
			expect(got.lines.find((l) => l.itemId === item.oil)!.boughtQtyMilli).toBe(0);
			expect(got.lines.find((l) => l.itemId === item.garlic)!.plannedQtyMilli).toBeNull();
			// Shopping list: Rice now 20 kg > 5 kg level → off; its usual supplier is the receipt's.
			const fc = await stockForecast(H, 'Asia/Manila', today);
			expect(fc.find((r) => r.id === item.rice)!.usualSupplier).toBe('Puregold');
			expect(fc.find((r) => r.id === item.garlic)!.usualSupplier).toBe('Aling Nena');
			await audit();
		});

		it('exact spend: no change, no top-up, and no account needed', async () => {
			const before = await balance(petty);
			const id = await cashOut([[item.soap!, 1_000]], 12_345);
			await liquidate(id, [rc(12_345)], [ln(item.soap!, 1_000)], null, null);
			expect(await balance(petty)).toBe(before - 12_345);
			const p = (await po.getPurchaseOrder(H, id))!.po;
			expect([p.changeCentavos, p.reimbursedCentavos, p.settleAccountId]).toEqual([0, 0, null]);
			await audit();
		});

		it('over-spent: the buyer is paid back the difference, from the account picked', async () => {
			const pettyBefore = await balance(petty);
			const id = await cashOut([[item.soap!, 2_000]], 10_000);
			await liquidate(id, [rc(13_000)], [ln(item.soap!, 2_000)], null, petty);
			expect(await balance(petty)).toBe(pettyBefore - 13_000);
			expect((await po.getPurchaseOrder(H, id))!.po.reimbursedCentavos).toBe(3_000);
			await audit();
		});

		it('change can go into a different account than the advance came from', async () => {
			const [p0, b0] = [await balance(petty), await balance(bank)];
			const id = await cashOut([[item.soap!, 1_000]], 20_000);
			await liquidate(id, [rc(15_000)], [ln(item.soap!, 1_000)], 5_000, bank);
			expect([await balance(petty), await balance(bank)]).toEqual([p0 - 20_000, b0 + 5_000]);
			await audit();
		});

		it('three receipts, items spread across them, one receipt dining-only, one hotel-only, one mixed', async () => {
			const id = await cashOut([[item.rice!, 1_000_000], [item.oil!, 1_000_000], [item.soap!, 1_000], [item.towel!, 1_000]], 100_000);
			await liquidate(
				id,
				[rc(10_000, { vendorName: 'A' }), rc(20_000, { vendorName: 'B' }), rc(30_000, { vendorName: 'C', hotelCentavos: 10_000, diningCentavos: 20_000 })],
				[ln(item.rice!, 1_000_000, 0), ln(item.soap!, 1_000, 1), ln(item.oil!, 1_000_000, 2), ln(item.towel!, 1_000, 2)],
				40_000
			);
			const rs = (await po.getPurchaseOrder(H, id))!.receipts;
			expect(rs.map((r) => [r.position, r.vendor, r.diningCentavos, r.hotelCentavos, !!r.diningExpenseId, !!r.hotelExpenseId])).toEqual([
				[1, 'A', 10_000, 0, true, false],
				[2, 'B', 0, 20_000, false, true],
				[3, 'C', 20_000, 10_000, true, true]
			]);
			await audit();
		});

		it('a split typed on a one-department receipt is ignored: the whole total goes to that department', async () => {
			const id = await cashOut([[item.rice!, 1_000_000]], 5_000);
			await liquidate(id, [rc(5_000, { hotelCentavos: 1_000, diningCentavos: 4_000 })], [ln(item.rice!, 1_000_000)]);
			const r = (await po.getPurchaseOrder(H, id))!.receipts[0]!;
			expect([r.diningCentavos, r.hotelCentavos]).toEqual([5_000, 0]);
			await audit();
		});

		it('stock that went below zero is covered first: open batches never exceed what is really there', async () => {
			// Oversell 3 pcs of soap (a draw-down with no batch behind it).
			await db.insert(s.stockMovements).values({ hotelId: H, itemId: item.soap!, type: 'waste', qtyMilli: -(await onHand(item.soap!)) - 3_000, note: 'qa oversell' });
			expect(await onHand(item.soap!)).toBe(-3_000);
			await db.execute(sql`update stock_movements set qty_remaining_milli = 0 where item_id = ${item.soap!} and qty_remaining_milli > 0`);
			const id = await cashOut([[item.soap!, 10_000]], 1_000);
			await liquidate(id, [rc(1_000)], [ln(item.soap!, 10_000)]);
			expect([await onHand(item.soap!), await openBatches(item.soap!)]).toEqual([7_000, 7_000]);
			await audit();
		});

		it('a planned item switched off after approval can still be received', async () => {
			const id = await cashOut([[item.towel!, 2_000]], 1_000);
			await db.update(s.stockItems).set({ isActive: false }).where(eq(s.stockItems.id, item.towel!));
			try {
				const before = await onHand(item.towel!);
				await liquidate(id, [rc(1_000)], [ln(item.towel!, 2_000)]);
				expect(await onHand(item.towel!)).toBe(before + 2_000);
			} finally {
				await db.update(s.stockItems).set({ isActive: true }).where(eq(s.stockItems.id, item.towel!));
			}
			await audit();
		});

		it('liquidating twice at once: one wins, stock and money counted once', async () => {
			const before = { cash: await balance(petty), soap: await onHand(item.soap!) };
			const id = await cashOut([[item.soap!, 1_000]], 2_000);
			const r = await Promise.allSettled([1, 2].map(() => liquidate(id, [rc(1_500)], [ln(item.soap!, 1_000)], 500)));
			expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
			expect([await balance(petty), await onHand(item.soap!)]).toEqual([before.cash - 1_500, before.soap + 1_000]);
			await refused(() => liquidate(id, [rc(1_500)], [ln(item.soap!, 1_000)], 500), /moved on/);
			await audit();
		});

		it('a closed PO cannot be cancelled, and its expenses cannot be voided or edited on their own', async () => {
			const id = await cashOut([[item.soap!, 1_000]], 1_000);
			await liquidate(id, [rc(1_000)], [ln(item.soap!, 1_000)]);
			await refused(() => po.cancelPo({ hotelId: H, id, reason: 'oops', returnAccountId: petty, actor: null }), /moved on/);
			const eid = (await po.getPurchaseOrder(H, id))!.receipts[0]!.hotelExpenseId!;
			await refused(() => voidExpense(H, eid, 'oops', null), /purchase order/);
			await refused(() => updateExpense(H, eid, { grossCentavos: 1 }, null), /paid or voided/);
			expect(await po.purchaseForExpense(H, eid)).toMatchObject({ id });
			await audit();
		});
	});

	// ================================================================ drawer with an open cashier shift
	describe('cash advance from a front-desk drawer during an open shift', () => {
		it('the shift counts the advance out and the change back in, so the cashier closes at ₱0 variance', async () => {
			const { openShift, getShiftReconciliation, closeShift } = await import('./finance/shifts');
			const { recordCashMovement } = await import('./finance/cash');
			const drawer = (await db.select().from(s.cashAccounts).where(and(eq(s.cashAccounts.hotelId, H), eq(s.cashAccounts.kind, 'cash_drawer'))))[0]!.id;
			const { shiftId } = await openShift({ hotelId: H, cashAccountId: drawer, businessDate: today, openingFloatCentavos: 0, actor: null });
			// A cash sale during the shift puts ₱10,000 in the till.
			await recordCashMovement({ hotelId: H, businessDate: today, direction: 'in', category: 'other_revenue', cashAccountId: drawer, amountCentavos: 1_000_000, shiftId, actor: null });

			const id = await cashOut([[item.soap!, 1_000]], 500_000, drawer); // ₱5,000 out of the till
			expect((await getShiftReconciliation(H, shiftId))!.expectedCashCentavos).toBe(500_000);
			await liquidate(id, [rc(425_000)], [ln(item.soap!, 1_000)], 75_000, drawer); // ₱750 change back in
			const expected = (await getShiftReconciliation(H, shiftId))!.expectedCashCentavos;
			expect(expected).toBe(575_000);
			expect(await balance(drawer)).toBe(575_000);

			// A second advance from the till, cancelled: all of it comes back into the same shift.
			const id2 = await cashOut([[item.soap!, 1_000]], 100_000, drawer);
			await po.cancelPo({ hotelId: H, id: id2, reason: 'qa', returnAccountId: drawer, actor: null });
			expect((await getShiftReconciliation(H, shiftId))!.expectedCashCentavos).toBe(575_000);

			// The cashier counts what is really in the till: no shortage, no overage.
			const { varianceCentavos } = await closeShift({ hotelId: H, shiftId, countedCentavos: await balance(drawer), actor: null });
			expect(varianceCentavos).toBe(0);
			await audit();
		});
	});

	// ================================================================ cancel
	describe('cancel', () => {
		it('from every open state; after the cash went out the whole advance comes back, counted', async () => {
			const d = await draft([[item.soap!, 1000]]);
			const sub = await draft([[item.soap!, 1000]]);
			await po.submitPo(H, sub, null);
			const ap = await approved([[item.soap!, 1000]]);
			const co = await cashOut([[item.soap!, 1000]], 7_777);
			for (const x of [d, sub, ap]) await po.cancelPo({ hotelId: H, id: x, reason: 'qa', returnAccountId: null, actor: null });
			await refused(() => po.cancelPo({ hotelId: H, id: co, reason: ' ', returnAccountId: petty, actor: null }), /Say why/);
			await refused(() => po.cancelPo({ hotelId: H, id: co, reason: 'qa', returnAccountId: null, actor: null }), /returned advance/);
			await refused(() => po.cancelPo({ hotelId: H, id: co, reason: 'qa', returnAccountId: otherPetty, actor: null }), /valid cash account/);
			const before = await balance(bank);
			await po.cancelPo({ hotelId: H, id: co, reason: 'market closed', returnAccountId: bank, actor: null });
			expect(await balance(bank)).toBe(before + 7_777);
			await refused(() => po.cancelPo({ hotelId: H, id: co, reason: 'again', returnAccountId: bank, actor: null }), /moved on/);
			await refused(() => po.releaseCash({ hotelId: H, id: ap, buyerName: 'Z', amountCentavos: 1, accountId: petty, actor: null }), /moved on/);
			await audit();
		});
	});

	// ================================================================ badge + reads
	describe('attention badge and history', () => {
		it('counts waiting approvals for approvers, and advances out 2+ days for cash handlers', async () => {
			const both = await po.countPurchaseAttention(H, { approve: true, watchAdvances: true });
			const cashOnly = await po.countPurchaseAttention(H, { approve: false, watchAdvances: true });
			const w = await draft([[item.soap!, 1000]]);
			await po.submitPo(H, w, null);
			const co = await cashOut([[item.soap!, 1000]], 1000);
			expect(await po.countPurchaseAttention(H, { approve: true, watchAdvances: true })).toBe(both + 1); // fresh advance not yet overdue
			await db.update(s.purchaseOrders).set({ releasedAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(s.purchaseOrders.id, co));
			expect(await po.countPurchaseAttention(H, { approve: true, watchAdvances: true })).toBe(both + 2);
			expect(await po.countPurchaseAttention(H, { approve: false, watchAdvances: true })).toBe(cashOnly + 1);
			expect(await po.countPurchaseAttention(H, { approve: false, watchAdvances: false })).toBe(0);
			expect(await po.countPurchaseAttention(OTHER, { approve: true, watchAdvances: true })).toBe(0);
			await po.cancelPo({ hotelId: H, id: w, reason: 'qa', returnAccountId: null, actor: null });
			await po.cancelPo({ hotelId: H, id: co, reason: 'qa', returnAccountId: petty, actor: null });
			await audit();
		});

		it('Finance summary: waiting approvals and cash still out, exactly', async () => {
			const before = await po.purchaseSummary(H);
			const w = await draft([[item.soap!, 1000]], 12_300);
			await po.submitPo(H, w, null);
			const co = await cashOut([[item.soap!, 1000]], 45_600);
			const mid = await po.purchaseSummary(H);
			expect([mid.waiting - before.waiting, mid.waitingCentavos - before.waitingCentavos]).toEqual([1, 12_300]);
			expect([mid.out - before.out, mid.outCentavos - before.outCentavos]).toEqual([1, 45_600]);
			expect(mid.oldestOut).not.toBeNull();
			await po.cancelPo({ hotelId: H, id: w, reason: 'qa', returnAccountId: null, actor: null });
			await po.cancelPo({ hotelId: H, id: co, reason: 'qa', returnAccountId: petty, actor: null });
			expect(await po.purchaseSummary(H)).toEqual(before);
			expect((await po.purchaseSummary(OTHER)).out).toBe(0);
		});

		it('buyer names come back for the picker, newest first, once each', async () => {
			const names = await po.listBuyerNames(H);
			expect(names.length).toBe(new Set(names.map((n) => n.toLowerCase())).size);
			expect(names.some((n) => /juan dela cruz/i.test(n))).toBe(true);
		});
	});
});
