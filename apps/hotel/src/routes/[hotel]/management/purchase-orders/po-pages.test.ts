import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';

// Receipt photos uploaded through the liquidate action go to a throwaway folder, never the real uploads directory.
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mmhotel-po-pages-uploads-'));
process.env.UPLOADS_DIR = uploadsDir;

/**
 * Purchase order pages, server side: who may do what (Inventory drafts, Finance approves / hands out
 * cash / liquidates), how the forms are parsed (units, pesos, JSON, photos), and that a page can't
 * reach another hotel's PO. Own throwaway hotels and user; skipped without a database.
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

describe.skipIf(!hasDb)('purchase order pages (live DB)', async () => {
	const { db } = await import('$lib/server/db/index');
	const s = await import('$lib/server/db/schema/index');
	const { mintRef } = await import('$lib/server/ids');
	const { seedFinanceDefaults } = await import('$lib/server/finance/seed-defaults');
	const { recordManualMovement } = await import('$lib/server/finance/cash');
	const { businessDateFor } = await import('$lib/server/finance/shared');
	const layout = await import('./+layout.server');
	const newPage = await import('./new/+page.server');
	const detail = await import('./[id]/+page.server');

	const tag = `popages-${Math.random().toString(36).slice(2, 10)}`;
	const today = businessDateFor('Asia/Manila');
	let userId = '';
	let A: { id: string; slug: string; timezone: string; vatRateBps: number };
	let B: typeof A;
	let petty = '';
	let rice = '';
	let soap = '';

	const role = (capabilities: string[]) => ({ id: 'r', slug: 'r', name: 'Role', isProtected: false, capabilities });
	const as = (hotel: typeof A, caps: string[]) => ({ hotel, user: { id: userId, email: 'x@x', name: 'Tester', isPlatformAdmin: false }, role: role(caps) }) as never;
	const INVENTORY = ['inventory:read', 'inventory:write'];
	const APPROVER = ['finance:read', 'expense:approve'];
	const CASHIER = ['finance:read', 'expense:pay'];
	const ACCOUNTANT = ['finance:*', 'expense:*'];

	const form = (o: Record<string, string | File | File[]>) => {
		const f = new FormData();
		for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
		return f;
	};
	const call = (fn: unknown, locals: never, body: Record<string, string | File | File[]>, params: Record<string, string> = {}) =>
		(fn as (e: unknown) => Promise<any>)({ locals, params: { hotel: A.slug, ...params }, request: { formData: async () => form(body) }, url: new URL('http://x/') });
	const status = async (p: Promise<unknown>) => {
		try {
			const r = (await p) as { status?: number };
			return r?.status ?? 200;
		} catch (e) {
			return (e as { status?: number }).status ?? 500;
		}
	};
	const newPo = async (locals: never, intent: 'save' | 'submit' = 'submit') => {
		try {
			await call(newPage.actions.default, locals, {
				estimate: '1000',
				vendor: 'Puregold',
				note: '',
				intent,
				lines: JSON.stringify([{ itemId: rice, qty: 2, unit: 'kg' }, { itemId: soap, qty: 1, unit: 'dozen' }])
			});
		} catch (e) {
			const loc = (e as { location?: string }).location;
			if (loc) return loc.split('/').pop()!;
			throw e;
		}
		throw new Error('expected a redirect');
	};
	const statusOf = async (id: string) => (await db.select().from(s.purchaseOrders).where(eq(s.purchaseOrders.id, id)))[0]!.status;
	const png = () => new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')], 'or.png', { type: 'image/png' });

	beforeAll(async () => {
		const [u] = await db.insert(s.users).values({ email: `${tag}@example.test`, name: 'PO pages tester', passwordHash: null }).returning({ id: s.users.id });
		userId = u!.id;
		const hs = await db
			.insert(s.hotels)
			.values([
				{ slug: `${tag}-a`, name: 'PO pages A', orgRef: mintRef('org') },
				{ slug: `${tag}-b`, name: 'PO pages B', orgRef: mintRef('org') }
			])
			.returning();
		[A, B] = hs.map((h) => ({ id: h.id, slug: h.slug, timezone: h.timezone, vatRateBps: h.vatRateBps })) as [typeof A, typeof A];
		for (const h of [A, B]) await seedFinanceDefaults(db, h.id);
		petty = (await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.hotelId, A.id))).find((a) => a.kind === 'petty_cash')!.id;
		await recordManualMovement({ hotelId: A.id, businessDate: today, direction: 'in', category: 'owner_contribution', cashAccountId: petty, amountCentavos: 1_000_000, actor: null });
		rice = (await db.insert(s.stockItems).values({ hotelId: A.id, name: 'Rice', department: 'dining', unit: 'g' }).returning())[0]!.id;
		soap = (await db.insert(s.stockItems).values({ hotelId: A.id, name: 'Soap', department: 'hotel', unit: 'pcs' }).returning())[0]!.id;
	});

	afterAll(async () => {
		await db.delete(s.hotels).where(inArray(s.hotels.id, [A.id, B.id]));
		await db.delete(s.users).where(eq(s.users.id, userId));
		fs.rmSync(uploadsDir, { recursive: true, force: true });
	});

	it('the section opens for Inventory or Finance cash/approval roles only', async () => {
		const load = (caps: string[]) => status(layout.load({ locals: as(A, caps), url: new URL('http://x/') } as never) as Promise<unknown>);
		expect(await load(['booking:read', 'finance:read'])).toBe(403); // front desk: no
		expect(await load(['kitchen:read'])).toBe(403);
		for (const caps of [INVENTORY, APPROVER, CASHIER, ACCOUNTANT]) expect(await load(caps)).toBe(200);
	});

	it('only Inventory drafts; units convert (2 kg → 2,000 g, 1 dozen → 12 pcs)', async () => {
		expect(await status(newPo(as(A, APPROVER)))).toBe(403);
		const id = await newPo(as(A, INVENTORY), 'save');
		const lines = await db.select().from(s.purchaseOrderLines).where(eq(s.purchaseOrderLines.purchaseOrderId, id));
		expect(Object.fromEntries(lines.map((l) => [l.itemId === rice ? 'rice' : 'soap', l.plannedQtyMilli]))).toEqual({ rice: 2_000_000, soap: 12_000 });
		expect(await statusOf(id)).toBe('draft');
		// Garbage in → a plain error, nothing saved.
		const bad = await call(newPage.actions.default, as(A, INVENTORY), { estimate: 'abc', lines: '[]' });
		expect(bad.status).toBe(400);
		const badJson = await call(newPage.actions.default, as(A, INVENTORY), { estimate: '10', lines: '{nope' });
		expect(badJson.data.error).toMatch(/quantities/);
		const badUnit = await call(newPage.actions.default, as(A, INVENTORY), { estimate: '10', lines: JSON.stringify([{ itemId: rice, qty: 1, unit: 'dozen' }]) });
		expect(badUnit.data.error).toMatch(/units/);
	});

	it('each step needs its own role; a cashier can’t approve, an approver can’t hand out cash, Inventory can’t do either', async () => {
		const id = await newPo(as(A, INVENTORY));
		expect(await status(call(detail.actions.approve, as(A, INVENTORY), {}, { id }))).toBe(403);
		expect(await status(call(detail.actions.approve, as(A, CASHIER), {}, { id }))).toBe(403);
		expect(await status(call(detail.actions.reject, as(A, INVENTORY), { reason: 'x' }, { id }))).toBe(403);
		expect((await call(detail.actions.approve, as(A, APPROVER), {}, { id })).ok).toMatch(/Approved/);
		const release = { buyer: 'Mang Jose', amount: '1000.00', accountId: petty };
		expect(await status(call(detail.actions.release, as(A, APPROVER), release, { id }))).toBe(403);
		expect(await status(call(detail.actions.release, as(A, INVENTORY), release, { id }))).toBe(403);
		expect((await call(detail.actions.release, as(A, CASHIER), { ...release, amount: 'abc' }, { id })).status).toBe(400);
		expect((await call(detail.actions.release, as(A, CASHIER), release, { id })).ok).toMatch(/handed out/);
		expect(await statusOf(id)).toBe('cash_out');
		// Inventory can't cancel a PO whose cash is out, nor liquidate it.
		expect(await status(call(detail.actions.cancel, as(A, INVENTORY), { reason: 'x', returnAccountId: petty }, { id }))).toBe(403);
		expect(await status(call(detail.actions.liquidate, as(A, INVENTORY), { receipts: '[]', lines: '[]' }, { id }))).toBe(403);
	});

	it('liquidates through the page: pesos and units parsed, photos uploaded, stock and money right', async () => {
		const id = await newPo(as(A, INVENTORY));
		await call(detail.actions.approve, as(A, APPROVER), {}, { id });
		await call(detail.actions.release, as(A, CASHIER), { buyer: 'Aling Rosa', amount: '1,500.00', accountId: petty }, { id });
		const before = (await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.id, petty)))[0]!.currentBalanceCentavos;

		// Malformed payloads are refused politely.
		expect((await call(detail.actions.liquidate, as(A, CASHIER), { receipts: 'nope', lines: '[]' }, { id })).status).toBe(400);
		// No photo → refused, nothing written, and the uploaded-nothing leaves no file.
		const receipts = JSON.stringify([{ vendor: 'SM Hypermarket', receiptNo: 'OR 77', date: today, total: '₱1,234.50', hotel: '234.50', dining: '1,000' }]);
		const lines = JSON.stringify([
			{ itemId: rice, qty: 1.5, unit: 'kg', expiresOn: '2027-06-30', receipt: 0 },
			{ itemId: soap, qty: 1, unit: 'dozen', expiresOn: 'not-a-date', receipt: 0 }
		]);
		const noPhoto = await call(detail.actions.liquidate, as(A, CASHIER), { receipts, lines, changeCounted: '265.50', settleAccountId: petty }, { id });
		expect(noPhoto.data.error).toMatch(/photo/);
		expect(await statusOf(id)).toBe('cash_out');

		// What the browser really sends: a bound number input gives numbers (and null when empty), not text.
		const asNumbers = JSON.stringify([{ vendor: 'SM Hypermarket', receiptNo: 'OR 77', date: today, total: 1234.5, hotel: 234.5, dining: 1000 }]);
		const ok = await call(detail.actions.liquidate, as(A, CASHIER), { receipts: asNumbers, lines, changeCounted: '265.50', settleAccountId: petty, photos_0: [png(), png()] }, { id });
		expect(ok.ok).toMatch(/Liquidated/);
		expect(await statusOf(id)).toBe('closed');

		const moves = await db.select().from(s.stockMovements).where(inArray(s.stockMovements.itemId, [rice, soap]));
		const riceIn = moves.filter((m) => m.itemId === rice).reduce((n, m) => n + m.qtyMilli, 0);
		const soapIn = moves.filter((m) => m.itemId === soap).reduce((n, m) => n + m.qtyMilli, 0);
		expect([riceIn, soapIn]).toEqual([1_500_000, 12_000]);
		expect(moves.find((m) => m.itemId === rice)!.expiresOn).toBe('2027-06-30');
		expect(moves.find((m) => m.itemId === soap)!.expiresOn).toBeNull(); // a junk date is dropped, not stored
		expect((await db.select().from(s.cashAccounts).where(eq(s.cashAccounts.id, petty)))[0]!.currentBalanceCentavos).toBe(before + 26_550);
		const [r] = await db.select().from(s.purchaseOrderReceipts).where(eq(s.purchaseOrderReceipts.purchaseOrderId, id));
		expect([r!.totalCentavos, r!.diningCentavos, r!.hotelCentavos, r!.photoUrls.length]).toEqual([123_450, 100_000, 23_450, 2]);
		const files = fs.readdirSync(uploadsDir, { recursive: true }).filter((f) => String(f).endsWith('.png') || String(f).includes('.'));
		expect(files.length).toBeGreaterThanOrEqual(2);
	});

	it('a page can never open or act on another hotel’s purchase order', async () => {
		const id = await newPo(as(A, INVENTORY));
		const load = detail.load({ locals: as(B, ACCOUNTANT), params: { id }, parent: async () => ({ poCaps: { canDraft: true, canApprove: true, canPay: true } }) } as never);
		expect(await status(load as Promise<unknown>)).toBe(404);
		const res = await call(detail.actions.approve, as(B, ACCOUNTANT), {}, { id });
		expect(res.status).toBe(400); // "not found" from B's side
		expect(await statusOf(id)).toBe('submitted');
		expect(await status(call(detail.actions.cancel, as(B, ACCOUNTANT), { reason: 'x' }, { id }))).toBe(404);
	});
});
