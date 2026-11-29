import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { settlement, splitReceipt } from './purchase-orders';

describe('purchase order money rules', () => {
	it('change when under the advance, a top-up when over, nothing when exact', () => {
		expect(settlement(500_000, 425_000)).toEqual({ changeCentavos: 75_000, reimburseCentavos: 0 });
		expect(settlement(500_000, 530_000)).toEqual({ changeCentavos: 0, reimburseCentavos: 30_000 });
		expect(settlement(500_000, 500_000)).toEqual({ changeCentavos: 0, reimburseCentavos: 0 });
	});

	it('a one-department receipt takes the whole total', () => {
		expect(splitReceipt({ totalCentavos: 1000 }, new Set(['dining']))).toEqual({ hotelCentavos: 0, diningCentavos: 1000 });
		expect(splitReceipt({ totalCentavos: 1000 }, new Set(['hotel']))).toEqual({ hotelCentavos: 1000, diningCentavos: 0 });
	});

	it('a mixed receipt needs Hotel + Dining to equal the total', () => {
		const both = new Set<'hotel' | 'dining'>(['hotel', 'dining']);
		expect(splitReceipt({ totalCentavos: 285_000, hotelCentavos: 75_000, diningCentavos: 210_000 }, both)).toEqual({ hotelCentavos: 75_000, diningCentavos: 210_000 });
		expect(splitReceipt({ totalCentavos: 285_000, hotelCentavos: 70_000, diningCentavos: 210_000 }, both)).toMatch(/₱50\.00 is not assigned/);
		expect(splitReceipt({ totalCentavos: 285_000, hotelCentavos: 80_000, diningCentavos: 210_000 }, both)).toMatch(/more than the total/);
		expect(splitReceipt({ totalCentavos: 285_000 }, both)).toMatch(/how much of it was each/);
	});

	it('a receipt with no items, or no total, is refused', () => {
		expect(splitReceipt({ totalCentavos: 1000 }, new Set())).toMatch(/has no items/);
		expect(splitReceipt({ totalCentavos: 0 }, new Set(['hotel']))).toMatch(/total/);
	});
});

/**
 * Live-DB: one PO end to end on a throwaway hotel — draft, approve, ₱5,000 advance, liquidate with a
 * mixed receipt and a dining one, ₱750 change back. Stock, expenses, cash and the ledger must agree,
 * and "Cash Advances to Staff" must net to zero. Skipped without a database.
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

describe.skipIf(!hasDb)('purchase order lifecycle (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const po = await import('./purchase-orders');
	const { seedFinanceDefaults } = await import('./finance/seed-defaults');
	const { recordManualMovement } = await import('./finance/cash');
	const { voidExpense } = await import('./finance/expenses');
	const { businessDateFor } = await import('./finance/shared');
	const { trialBalance } = await import('./finance/ledger-reports');

	const tag = `po-${Math.random().toString(36).slice(2, 10)}`;
	const today = businessDateFor('Asia/Manila');
	let hotelId = '';
	let pettyId = '';
	let rice = '';
	let soap = '';
	let garlic = '';

	const balance = async (id: string) => (await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.id, id)))[0]!.currentBalanceCentavos;
	const onHand = async (itemId: string) =>
		(await db.select().from(s.stockMovements).where(eq(s.stockMovements.itemId, itemId))).reduce((n, m) => n + m.qtyMilli, 0);
	const item = async (name: string, department: 'hotel' | 'dining', unit: 'g' | 'pcs') =>
		(await db.insert(s.stockItems).values({ hotelId, name, department, unit }).returning())[0]!.id;
	const approved = async () => {
		const id = await po.createDraft({ hotelId, vendorName: 'Puregold', estimateCentavos: 420_000, note: null, lines: [{ itemId: rice, qtyMilli: 25_000_000 }, { itemId: soap, qtyMilli: 6_000 }], actor: null });
		await po.submitPo(hotelId, id, null);
		await po.approvePo(hotelId, id, null);
		return id;
	};

	beforeAll(async () => {
		const [h] = await db.insert(s.hotels).values({ slug: tag, name: 'PO test', orgRef: mintRef('org') }).returning();
		hotelId = h!.id;
		await seedFinanceDefaults(db, hotelId);
		pettyId = (await db.select().from(s.cashAccounts).where(and(eq(s.cashAccounts.hotelId, hotelId), eq(s.cashAccounts.kind, 'petty_cash'))))[0]!.id;
		await recordManualMovement({ hotelId, businessDate: today, direction: 'in', category: 'owner_contribution', cashAccountId: pettyId, amountCentavos: 2_000_000, actor: null });
		rice = await item('Rice', 'dining', 'g');
		soap = await item('Dish soap', 'hotel', 'pcs');
		garlic = await item('Garlic', 'dining', 'g');
	});

	afterAll(async () => {
		await db.delete(s.hotels).where(eq(s.hotels.id, hotelId));
	});

	it('runs draft → approved → cash out → closed, and everything agrees', async () => {
		const id = await approved();
		await po.releaseCash({ hotelId, id, buyerName: '  Juan ', amountCentavos: 500_000, accountId: pettyId, actor: null });
		expect(await balance(pettyId)).toBe(2_000_000 - 500_000);

		// One advance per buyer.
		const second = await approved();
		await expect(po.releaseCash({ hotelId, id: second, buyerName: 'juan', amountCentavos: 1000, accountId: pettyId, actor: null })).rejects.toThrow(/still holds/);

		// Wrong change count is refused and nothing is written.
		const liquidation = {
			hotelId,
			id,
			receipts: [
				{ vendorName: 'Puregold', receiptNo: 'OR 88123', receiptDate: today, totalCentavos: 285_000, hotelCentavos: 75_000, diningCentavos: 210_000, photoUrls: ['/uploads/x/a.jpg'] },
				{ vendorName: 'Aling Nena', receiptNo: null, receiptDate: today, totalCentavos: 140_000, photoUrls: ['/uploads/x/b.jpg'] }
			],
			lines: [
				{ itemId: rice, boughtQtyMilli: 25_000_000, expiresOn: null, receipt: 0 },
				{ itemId: soap, boughtQtyMilli: 6_000, expiresOn: null, receipt: 0 },
				{ itemId: garlic, boughtQtyMilli: 1_000_000, expiresOn: null, receipt: 1 }
			],
			changeCountedCentavos: 70_000,
			settleAccountId: pettyId,
			actor: null
		};
		await expect(po.liquidatePo(liquidation)).rejects.toThrow(/should be ₱750\.00/);
		expect(await onHand(rice)).toBe(0);

		await po.liquidatePo({ ...liquidation, changeCountedCentavos: 75_000 });

		const got = (await po.getPurchaseOrder(hotelId, id))!;
		expect(got.po.status).toBe('closed');
		expect(got.receipts).toHaveLength(2);
		expect(got.lines.find((l) => l.itemId === garlic)?.plannedQtyMilli).toBeNull(); // bought though not on the PO
		expect(await onHand(rice)).toBe(25_000_000);
		expect(await onHand(garlic)).toBe(1_000_000);
		expect(await balance(pettyId)).toBe(2_000_000 - 500_000 + 75_000);

		// Mixed receipt → two expenses; the dining one → one. All paid, totals = what was spent.
		const exp = await db.select().from(s.expenses).where(eq(s.expenses.hotelId, hotelId));
		expect(exp).toHaveLength(3);
		expect(exp.every((e) => e.status === 'paid')).toBe(true);
		expect(exp.filter((e) => e.source === 'dining').reduce((n, e) => n + e.grossCentavos, 0)).toBe(210_000 + 140_000);
		expect(exp.filter((e) => e.source === 'hotel').reduce((n, e) => n + e.grossCentavos, 0)).toBe(75_000);

		// New supplier saved automatically.
		expect((await db.select().from(s.vendors).where(eq(s.vendors.hotelId, hotelId))).map((v) => v.name).sort()).toEqual(['Aling Nena', 'Puregold']);

		// A PO expense can't be voided on its own.
		await expect(voidExpense(hotelId, exp[0]!.id, 'test', null)).rejects.toThrow(/purchase order/);

		// Cancelling the second (never released) leaves no money trail.
		await po.cancelPo({ hotelId, id: second, reason: 'not needed', returnAccountId: null, actor: null });

		// Ledger: balanced, and the advances account back to zero.
		const rows = await trialBalance({ hotelIds: [hotelId], dateFrom: today, dateTo: today });
		expect(rows.reduce((n, r) => n + r.debitMinor, 0)).toBe(rows.reduce((n, r) => n + r.creditMinor, 0));
		const adv = rows.find((r) => r.code === '1300')!;
		expect(adv.debitMinor - adv.creditMinor).toBe(0);
	});

	it('cancelling after the cash went out takes the whole advance back', async () => {
		const id = await approved();
		await po.releaseCash({ hotelId, id, buyerName: 'Maria', amountCentavos: 300_000, accountId: pettyId, actor: null });
		const before = await balance(pettyId);
		await expect(po.cancelPo({ hotelId, id, reason: 'market closed', returnAccountId: null, actor: null })).rejects.toThrow(/returned advance/);
		await po.cancelPo({ hotelId, id, reason: 'market closed', returnAccountId: pettyId, actor: null });
		expect(await balance(pettyId)).toBe(before + 300_000);
	});

	it('the buyer spending their own money is paid back from the account', async () => {
		const id = await approved();
		await po.releaseCash({ hotelId, id, buyerName: 'Pedro', amountCentavos: 100_000, accountId: pettyId, actor: null });
		const before = await balance(pettyId);
		// Soap wasn't bought, so the receipt is dining only and takes the whole total.
		await po.liquidatePo({
			hotelId,
			id,
			receipts: [{ vendorName: 'Puregold', receiptNo: null, receiptDate: today, totalCentavos: 130_000, photoUrls: ['/uploads/x/c.jpg'] }],
			lines: [
				{ itemId: rice, boughtQtyMilli: 5_000_000, expiresOn: null, receipt: 0 },
				{ itemId: soap, boughtQtyMilli: 0, expiresOn: null, receipt: 0 }
			],
			changeCountedCentavos: null,
			settleAccountId: pettyId,
			actor: null
		});
		expect(await balance(pettyId)).toBe(before - 30_000);
		const rows = await trialBalance({ hotelIds: [hotelId], dateFrom: today, dateTo: today });
		const adv = rows.find((r) => r.code === '1300')!;
		expect(adv.debitMinor - adv.creditMinor).toBe(0);
	});
});
