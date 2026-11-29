import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '$lib/server/db/index';
import {
	cashAccounts,
	cashierShifts,
	chartOfAccounts,
	expenseCategories,
	expenses,
	hotels,
	purchaseOrderLines,
	purchaseOrderReceipts,
	purchaseOrders,
	stockItems,
	stockMovements,
	vendors
} from '$lib/server/db/schema/index';
import type { SessionUser } from '$lib/server/auth/session';
import { auditForEntities, writeAudit } from '$lib/server/audit';
import { createExpense } from '$lib/server/finance/expenses';
import { movementsForSource, recordCashMovement } from '$lib/server/finance/cash';
import { postJournalEntry } from '$lib/server/finance/journal';
import { businessDateFor, pesos, type Tx } from '$lib/server/finance/shared';
import { batchCredit, lockItem, onHand } from '$lib/server/stock';
import { stockForecast } from '$lib/server/stock-insights';
import { formatQty } from '$lib/stock-units';
import { ADVANCE_AMBER_DAYS } from '$lib/purchase-orders';
import { movementStep, type MoneyStep } from '$lib/money-trail';

/**
 * Purchase orders — the only way stock is bought. Inventory drafts one (from the shopping list),
 * Finance approves it and hands a cash advance to the buyer, and the buyer liquidates it: each
 * receipt becomes an expense paid out of the advance, the items become stock, the change comes
 * back (or the buyer is paid back for spending their own money). The advance sits in the
 * "Cash Advances to Staff" ledger account (1300) while it is out; a closed PO nets it to zero.
 */
export class PurchaseError extends Error {}

type Status = (typeof purchaseOrders.$inferSelect)['status'];
type Department = 'hotel' | 'dining';

export const poCode = (n: number) => `PO-${String(n).padStart(4, '0')}`;

// ---------------------------------------------------------------------------
// Pure rules (unit-tested in purchase-orders.test.ts)
// ---------------------------------------------------------------------------

/** What closing the PO moves: change back to an account, or a top-up paid to the buyer. */
export function settlement(advanceCentavos: number, spentCentavos: number) {
	return {
		changeCentavos: Math.max(0, advanceCentavos - spentCentavos),
		reimburseCentavos: Math.max(0, spentCentavos - advanceCentavos)
	};
}

/**
 * Splits one receipt's total by department. A receipt whose items are all one department takes
 * the whole total there; a mixed one needs Hotel + Dining typed by hand and they must add up.
 * Returns the split or the problem to show.
 */
export function splitReceipt(
	r: { totalCentavos: number; hotelCentavos?: number | null; diningCentavos?: number | null },
	depts: Set<Department>
): { hotelCentavos: number; diningCentavos: number } | string {
	if (!Number.isSafeInteger(r.totalCentavos) || r.totalCentavos <= 0) return 'Enter the receipt total.';
	if (depts.size === 0) return 'has no items. Pick it in the Receipt column of the items it paid for, or remove it.';
	if (depts.size === 1) {
		return depts.has('hotel') ? { hotelCentavos: r.totalCentavos, diningCentavos: 0 } : { hotelCentavos: 0, diningCentavos: r.totalCentavos };
	}
	const h = r.hotelCentavos ?? 0;
	const d = r.diningCentavos ?? 0;
	if (!Number.isSafeInteger(h) || !Number.isSafeInteger(d) || h <= 0 || d <= 0) return 'has Hotel and Dining items. Enter how much of it was each.';
	if (h + d !== r.totalCentavos) {
		const gap = r.totalCentavos - (h + d);
		return gap > 0 ? `: ${pesos(gap)} is not assigned to Hotel or Dining.` : `: Hotel + Dining is ${pesos(-gap)} more than the total.`;
	}
	return { hotelCentavos: h, diningCentavos: d };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function lockPo(tx: Tx, hotelId: string, id: string) {
	const [po] = await tx
		.select()
		.from(purchaseOrders)
		.where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.hotelId, hotelId)))
		.for('update');
	if (!po) throw new PurchaseError('That purchase order was not found.');
	return po;
}

function mustBe(po: { status: Status }, ...ok: Status[]) {
	if (!ok.includes(po.status)) throw new PurchaseError('This purchase order has moved on. Reload the page.');
}

/** A typed supplier name → the saved vendor it matches (case-insensitive), saving it if new. */
async function vendorFor(tx: Tx, hotelId: string, name: string): Promise<string> {
	const clean = name.trim().slice(0, 200);
	const [found] = await tx
		.select({ id: vendors.id })
		.from(vendors)
		.where(and(eq(vendors.hotelId, hotelId), sql`lower(${vendors.name}) = lower(${clean})`, sql`${vendors.deletedAt} is null`))
		.limit(1);
	if (found) return found.id;
	const [row] = await tx.insert(vendors).values({ hotelId, name: clean }).returning({ id: vendors.id });
	return row!.id;
}

async function savedVendorId(hotelId: string, name: string): Promise<string | null> {
	const clean = name.trim();
	if (!clean) return null;
	const [v] = await db
		.select({ id: vendors.id })
		.from(vendors)
		.where(and(eq(vendors.hotelId, hotelId), sql`lower(${vendors.name}) = lower(${clean})`, sql`${vendors.deletedAt} is null`))
		.limit(1);
	return v?.id ?? null;
}

async function advancesAccountId(tx: Tx, hotelId: string): Promise<string> {
	const [a] = await tx
		.select({ id: chartOfAccounts.id })
		.from(chartOfAccounts)
		.where(and(eq(chartOfAccounts.hotelId, hotelId), eq(chartOfAccounts.code, '1300')))
		.limit(1);
	if (!a) throw new PurchaseError('The "Cash Advances to Staff" ledger account (1300) is missing. Run the database migrations.');
	return a.id;
}

/** Same default Restock used: Dining → "Food & Beverage Cost", Hotel → "Housekeeping Supplies". */
async function categoryFor(tx: Tx, hotelId: string, dept: Department) {
	const cats = await tx
		.select({ id: expenseCategories.id, name: expenseCategories.name, group: expenseCategories.group, coaAccountId: expenseCategories.coaAccountId })
		.from(expenseCategories)
		.where(and(eq(expenseCategories.hotelId, hotelId), eq(expenseCategories.isActive, true), isNull(expenseCategories.deletedAt)))
		.orderBy(asc(expenseCategories.name));
	const want = dept === 'dining' ? 'food & beverage cost' : 'housekeeping supplies';
	const c =
		cats.find((x) => x.name.toLowerCase() === want) ??
		cats.find((x) => x.group === (dept === 'dining' ? 'cogs' : 'supplies')) ??
		cats[0];
	if (!c) throw new PurchaseError('Finance has no expense categories yet. Add one in Finance → Settings.');
	let coa = c.coaAccountId;
	if (!coa) {
		const [other] = await tx
			.select({ id: chartOfAccounts.id })
			.from(chartOfAccounts)
			.where(and(eq(chartOfAccounts.hotelId, hotelId), eq(chartOfAccounts.code, '5900')))
			.limit(1);
		coa = other?.id ?? null;
	}
	if (!coa) throw new PurchaseError(`The expense category "${c.name}" has no ledger account. Run the chart-of-accounts backfill.`);
	return { id: c.id, coaAccountId: coa };
}

async function hotelToday(hotelId: string): Promise<string> {
	return businessDateFor(await hotelTimezone(hotelId));
}

/**
 * A drawer with an open cashier shift: PO cash in or out of it must be tagged with that shift (and its
 * business date), or the shift's expected cash ignores it and the cashier is counted short or over.
 * Locked so the shift can't close mid-movement.
 */
async function openShiftOn(tx: Tx, hotelId: string, accountId: string, today: string) {
	const [shift] = await tx
		.select({ id: cashierShifts.id, businessDate: cashierShifts.businessDate })
		.from(cashierShifts)
		.where(and(eq(cashierShifts.hotelId, hotelId), eq(cashierShifts.cashAccountId, accountId), eq(cashierShifts.status, 'open')))
		.for('update');
	return { shiftId: shift?.id ?? null, businessDate: shift?.businessDate ?? today };
}

function isUniqueViolation(e: unknown): boolean {
	const err = e as { code?: string; cause?: { code?: string } };
	return err?.code === '23505' || err?.cause?.code === '23505';
}

async function assertAccount(tx: Tx, hotelId: string, accountId: string, needCentavos = 0) {
	const [a] = await tx
		.select({ id: cashAccounts.id, name: cashAccounts.name, balance: cashAccounts.currentBalanceCentavos, isActive: cashAccounts.isActive })
		.from(cashAccounts)
		.where(and(eq(cashAccounts.id, accountId), eq(cashAccounts.hotelId, hotelId)))
		.limit(1);
	if (!a || !a.isActive) throw new PurchaseError('Pick a valid cash account.');
	if (a.balance < needCentavos) throw new PurchaseError(`${a.name} only holds ${pesos(a.balance)}, not enough for ${pesos(needCentavos)}.`);
	return a;
}

// ---------------------------------------------------------------------------
// Draft → submit → approve / reject
// ---------------------------------------------------------------------------

export interface DraftInput {
	hotelId: string;
	vendorName: string;
	estimateCentavos: number;
	note: string | null;
	lines: { itemId: string; qtyMilli: number }[];
	actor: SessionUser | null;
}

async function cleanDraft(input: DraftInput, timezone: string) {
	if (!input.lines.length) throw new PurchaseError('Add at least one item.');
	const ids = input.lines.map((l) => l.itemId);
	if (new Set(ids).size !== ids.length) throw new PurchaseError('An item is listed twice. Put its whole quantity on one line.');
	for (const l of input.lines) if (!Number.isSafeInteger(l.qtyMilli) || l.qtyMilli <= 0) throw new PurchaseError('Enter a quantity above zero for every item.');
	if (!Number.isSafeInteger(input.estimateCentavos) || input.estimateCentavos <= 0) throw new PurchaseError('Enter the estimated total.');
	const items = await db
		.select({ id: stockItems.id, name: stockItems.name, isActive: stockItems.isActive })
		.from(stockItems)
		.where(and(eq(stockItems.hotelId, input.hotelId), inArray(stockItems.id, ids), isNull(stockItems.deletedAt)));
	if (items.length !== ids.length) throw new PurchaseError('An item on the PO was not found.');
	const inactive = items.filter((i) => !i.isActive);
	if (inactive.length) throw new PurchaseError(`${inactive.map((i) => i.name).join(', ')} is inactive. Turn it back on first.`);
	// "Not on shopping list" is decided here, from today's list, not by the browser.
	const listed = new Set((await stockForecast(input.hotelId, timezone, businessDateFor(timezone))).filter((r) => r.needsOrder).map((r) => r.id));
	const vendorId = await savedVendorId(input.hotelId, input.vendorName);
	return {
		vendorId,
		vendorName: vendorId ? null : input.vendorName.trim().slice(0, 200) || null,
		lines: input.lines.map((l) => ({ itemId: l.itemId, plannedQtyMilli: l.qtyMilli, fromShoppingList: listed.has(l.itemId) }))
	};
}

async function hotelTimezone(hotelId: string) {
	const [h] = await db.select({ timezone: hotels.timezone }).from(hotels).where(eq(hotels.id, hotelId)).limit(1);
	return h?.timezone ?? 'Asia/Manila';
}

export async function createDraft(input: DraftInput): Promise<string> {
	const v = await cleanDraft(input, await hotelTimezone(input.hotelId));
	return db.transaction(async (tx) => {
		// Serialises numbering per hotel; the unique index is the backstop.
		await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'po:' + input.hotelId}))`);
		const [{ n }] = (await tx.execute<{ n: number }>(sql`select coalesce(max(number), 0) + 1 as n from purchase_orders where hotel_id = ${input.hotelId}`)) as unknown as [{ n: number }];
		const [po] = await tx
			.insert(purchaseOrders)
			.values({
				hotelId: input.hotelId,
				number: Number(n),
				plannedVendorId: v.vendorId,
				plannedVendorName: v.vendorName,
				estimateCentavos: input.estimateCentavos,
				note: input.note?.trim() || null,
				createdBy: input.actor?.id ?? null
			})
			.returning({ id: purchaseOrders.id, number: purchaseOrders.number });
		await tx.insert(purchaseOrderLines).values(v.lines.map((l) => ({ ...l, purchaseOrderId: po!.id })));
		await writeAudit({ hotelId: input.hotelId, actor: input.actor, action: 'purchase_order.create', entityType: 'purchase_order', entityId: po!.id, refCode: poCode(po!.number), tx });
		return po!.id;
	});
}

export async function updateDraft(id: string, input: DraftInput): Promise<void> {
	const v = await cleanDraft(input, await hotelTimezone(input.hotelId));
	await db.transaction(async (tx) => {
		const po = await lockPo(tx, input.hotelId, id);
		mustBe(po, 'draft');
		await tx
			.update(purchaseOrders)
			.set({ plannedVendorId: v.vendorId, plannedVendorName: v.vendorName, estimateCentavos: input.estimateCentavos, note: input.note?.trim() || null, updatedAt: new Date() })
			.where(eq(purchaseOrders.id, id));
		await tx.delete(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id));
		await tx.insert(purchaseOrderLines).values(v.lines.map((l) => ({ ...l, purchaseOrderId: id })));
		await writeAudit({ hotelId: input.hotelId, actor: input.actor, action: 'purchase_order.update', entityType: 'purchase_order', entityId: id, refCode: poCode(po.number), tx });
	});
}

async function transition(
	hotelId: string,
	id: string,
	from: Status[],
	set: (po: typeof purchaseOrders.$inferSelect) => Partial<typeof purchaseOrders.$inferInsert>,
	action: string,
	actor: SessionUser | null,
	after?: Record<string, unknown>
) {
	await db.transaction(async (tx) => {
		const po = await lockPo(tx, hotelId, id);
		mustBe(po, ...from);
		await tx.update(purchaseOrders).set({ ...set(po), updatedAt: new Date() }).where(eq(purchaseOrders.id, id));
		await writeAudit({ hotelId, actor, action, entityType: 'purchase_order', entityId: id, refCode: poCode(po.number), after, tx });
	});
}

export const submitPo = (hotelId: string, id: string, actor: SessionUser | null) =>
	transition(hotelId, id, ['draft'], () => ({ status: 'submitted', submittedAt: new Date(), submittedBy: actor?.id ?? null }), 'purchase_order.submit', actor);

export const approvePo = (hotelId: string, id: string, actor: SessionUser | null) =>
	transition(hotelId, id, ['submitted'], () => ({ status: 'approved', approvedAt: new Date(), approvedBy: actor?.id ?? null }), 'purchase_order.approve', actor);

export async function rejectPo(hotelId: string, id: string, reason: string, actor: SessionUser | null) {
	const why = reason.trim();
	if (!why) throw new PurchaseError('Say why it is rejected, so Inventory can fix it.');
	await transition(
		hotelId,
		id,
		['submitted'],
		() => ({ status: 'draft', rejectedAt: new Date(), rejectedBy: actor?.id ?? null, rejectReason: why.slice(0, 500) }),
		'purchase_order.reject',
		actor,
		{ reason: why }
	);
}

// ---------------------------------------------------------------------------
// Cash advance out
// ---------------------------------------------------------------------------

export async function releaseCash(input: {
	hotelId: string;
	id: string;
	buyerName: string;
	amountCentavos: number;
	accountId: string;
	actor: SessionUser | null;
}): Promise<void> {
	const buyer = input.buyerName.trim().replace(/\s+/g, ' ').slice(0, 120);
	if (!buyer) throw new PurchaseError('Type the name of who takes the cash.');
	if (!Number.isSafeInteger(input.amountCentavos) || input.amountCentavos <= 0) throw new PurchaseError('Enter the amount handed over.');
	const today = await hotelToday(input.hotelId);
	try {
		await db.transaction(async (tx) => {
			const po = await lockPo(tx, input.hotelId, input.id);
			mustBe(po, 'approved');
			const [open] = await tx
				.select({ number: purchaseOrders.number })
				.from(purchaseOrders)
				.where(and(eq(purchaseOrders.hotelId, input.hotelId), eq(purchaseOrders.status, 'cash_out'), sql`lower(btrim(${purchaseOrders.buyerName})) = lower(${buyer})`))
				.limit(1);
			if (open) throw new PurchaseError(`${buyer} still holds the advance for ${poCode(open.number)}. Liquidate that one first.`);
			await assertAccount(tx, input.hotelId, input.accountId, input.amountCentavos);
			await recordCashMovement(
				{
					hotelId: input.hotelId,
					...(await openShiftOn(tx, input.hotelId, input.accountId, today)),
					direction: 'out',
					category: 'cash_advance',
					cashAccountId: input.accountId,
					amountCentavos: input.amountCentavos,
					counterpartyType: 'other',
					counterpartyName: buyer,
					sourceType: 'purchase_order',
					sourceId: po.id,
					memo: `${poCode(po.number)} cash advance to ${buyer}`,
					actor: input.actor,
					coaAccountId: await advancesAccountId(tx, input.hotelId)
				},
				tx
			);
			await tx
				.update(purchaseOrders)
				.set({
					status: 'cash_out',
					buyerName: buyer,
					advanceCentavos: input.amountCentavos,
					advanceAccountId: input.accountId,
					releasedAt: new Date(),
					releasedBy: input.actor?.id ?? null,
					updatedAt: new Date()
				})
				.where(eq(purchaseOrders.id, po.id));
			await writeAudit({
				hotelId: input.hotelId,
				actor: input.actor,
				action: 'purchase_order.release_cash',
				entityType: 'purchase_order',
				entityId: po.id,
				refCode: poCode(po.number),
				after: { buyer, amountCentavos: input.amountCentavos, accountId: input.accountId },
				tx
			});
		});
	} catch (e) {
		if (isUniqueViolation(e)) throw new PurchaseError(`${buyer} already holds an open advance. Liquidate that one first.`);
		throw e;
	}
}

// ---------------------------------------------------------------------------
// Liquidate (close)
// ---------------------------------------------------------------------------

export interface LiquidateInput {
	hotelId: string;
	id: string;
	receipts: {
		vendorName: string;
		receiptNo: string | null;
		receiptDate: string;
		totalCentavos: number;
		hotelCentavos?: number | null;
		diningCentavos?: number | null;
		photoUrls: string[];
	}[];
	/** Every planned line (0 = not bought) plus anything bought that wasn't on the PO. `receipt` is an index into `receipts`. */
	lines: { itemId: string; boughtQtyMilli: number; expiresOn: string | null; receipt: number }[];
	/** Change the buyer handed back, as counted. Must match exactly when there is change. */
	changeCountedCentavos: number | null;
	/** Where the change goes, or where a top-up for the buyer comes from. */
	settleAccountId: string | null;
	actor: SessionUser | null;
}

export async function liquidatePo(input: LiquidateInput): Promise<void> {
	if (!input.receipts.length) throw new PurchaseError('Add the receipt.');
	const today = await hotelToday(input.hotelId);

	await db.transaction(async (tx) => {
		const po = await lockPo(tx, input.hotelId, input.id);
		mustBe(po, 'cash_out');
		const code = poCode(po.number);
		const planned = await tx.select().from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, po.id));
		const plannedIds = new Set(planned.map((l) => l.itemId));

		// Lines: every planned item answered, extras bought, no duplicates.
		const ids = input.lines.map((l) => l.itemId);
		if (new Set(ids).size !== ids.length) throw new PurchaseError('An item is listed twice.');
		const missing = planned.filter((l) => !ids.includes(l.itemId));
		if (missing.length) throw new PurchaseError('Fill in Bought for every item (0 if it was not bought).');
		for (const l of input.lines) {
			if (!Number.isSafeInteger(l.boughtQtyMilli) || l.boughtQtyMilli < 0) throw new PurchaseError('Bought quantities must be zero or more.');
			if (!plannedIds.has(l.itemId) && l.boughtQtyMilli === 0) throw new PurchaseError('An item added as bought needs a quantity above zero.');
			if (l.boughtQtyMilli > 0 && (l.receipt < 0 || l.receipt >= input.receipts.length)) throw new PurchaseError('Pick the receipt for every item bought.');
		}
		const bought = input.lines.filter((l) => l.boughtQtyMilli > 0);
		if (!bought.length) throw new PurchaseError('Nothing was bought. Cancel the PO and return the cash instead.');

		const items = await tx
			.select({ id: stockItems.id, name: stockItems.name, unit: stockItems.unit, department: stockItems.department, isActive: stockItems.isActive })
			.from(stockItems)
			.where(and(eq(stockItems.hotelId, input.hotelId), inArray(stockItems.id, ids), isNull(stockItems.deletedAt)));
		if (items.length !== ids.length) throw new PurchaseError('An item on the PO was not found.');
		const byId = new Map(items.map((i) => [i.id, i]));
		const extraInactive = bought.filter((l) => !plannedIds.has(l.itemId) && !byId.get(l.itemId)!.isActive);
		if (extraInactive.length) throw new PurchaseError(`${extraInactive.map((l) => byId.get(l.itemId)!.name).join(', ')} is inactive.`);

		// Receipts: supplier, date, photo, and a split that adds up.
		const splits = input.receipts.map((r, i) => {
			const n = i + 1;
			if (!r.vendorName.trim()) throw new PurchaseError(`Receipt #${n}: who sold it?`);
			if (!/^\d{4}-\d{2}-\d{2}$/.test(r.receiptDate)) throw new PurchaseError(`Receipt #${n}: enter the date on it.`);
			if (!r.photoUrls.length) throw new PurchaseError(`Receipt #${n}: add a photo of it for Finance.`);
			const depts = new Set(bought.filter((l) => l.receipt === i).map((l) => byId.get(l.itemId)!.department));
			const s = splitReceipt(r, depts);
			if (typeof s === 'string') throw new PurchaseError(`Receipt #${n} ${s}`.replace(' :', ':'));
			return s;
		});

		// The money has to balance before anything is written.
		const advance = po.advanceCentavos ?? 0;
		const spent = input.receipts.reduce((s, r) => s + r.totalCentavos, 0);
		const { changeCentavos, reimburseCentavos } = settlement(advance, spent);
		if ((changeCentavos > 0 || reimburseCentavos > 0) && !input.settleAccountId) throw new PurchaseError('Pick the cash account for the change.');
		if (changeCentavos > 0 && input.changeCountedCentavos !== changeCentavos)
			throw new PurchaseError(`The change should be ${pesos(changeCentavos)}. Count it again; the PO can't close until it matches.`);
		if (input.settleAccountId) await assertAccount(tx, input.hotelId, input.settleAccountId, reimburseCentavos);
		const advCoa = await advancesAccountId(tx, input.hotelId);

		// Receipts → rows, then expenses paid from the advance (Dr expense / Cr advances, no cash moves).
		const receiptIds: string[] = [];
		for (const [i, r] of input.receipts.entries()) {
			const vendorId = await vendorFor(tx, input.hotelId, r.vendorName);
			const [row] = await tx
				.insert(purchaseOrderReceipts)
				.values({
					hotelId: input.hotelId,
					purchaseOrderId: po.id,
					position: i + 1,
					receiptDate: r.receiptDate,
					vendorId,
					receiptNo: r.receiptNo?.trim().slice(0, 120) || null,
					totalCentavos: r.totalCentavos,
					hotelCentavos: splits[i]!.hotelCentavos,
					diningCentavos: splits[i]!.diningCentavos,
					photoUrls: r.photoUrls
				})
				.returning({ id: purchaseOrderReceipts.id });
			receiptIds.push(row!.id);

			const expenseIds: Partial<Record<Department, string>> = {};
			for (const dept of ['hotel', 'dining'] as const) {
				const share = dept === 'hotel' ? splits[i]!.hotelCentavos : splits[i]!.diningCentavos;
				if (share <= 0) continue;
				const cat = await categoryFor(tx, input.hotelId, dept);
				const listed = bought
					.filter((l) => l.receipt === i && byId.get(l.itemId)!.department === dept)
					.map((l) => `${byId.get(l.itemId)!.name} ${formatQty(l.boughtQtyMilli, byId.get(l.itemId)!.unit)}`)
					.join('; ');
				const { expenseId } = await createExpense({
					hotelId: input.hotelId,
					expenseDate: r.receiptDate,
					categoryId: cat.id,
					vendorId,
					description: `${code} receipt #${i + 1}`,
					source: dept,
					vendorInvoiceNo: r.receiptNo?.trim() || null,
					grossCentavos: share,
					isVatable: false,
					notes: `From purchase order ${code}, paid from ${po.buyerName}'s cash advance: ${listed}`.slice(0, 1000),
					attachmentUrls: r.photoUrls,
					actor: input.actor,
					tx
				});
				await tx
					.update(expenses)
					.set({
						status: 'paid',
						paidAt: new Date(),
						paymentMethod: 'cash',
						paymentReferenceNo: code,
						approvedByUserId: input.actor?.id ?? null,
						approvedAt: new Date(),
						updatedAt: new Date()
					})
					.where(eq(expenses.id, expenseId));
				await postJournalEntry(
					{
						hotelId: input.hotelId,
						entryDate: today,
						memo: `${code} receipt #${i + 1} paid from cash advance`,
						sourceType: 'purchase_order',
						sourceId: po.id,
						actor: input.actor,
						lines: [
							{ accountId: cat.coaAccountId, debitCentavos: share, creditCentavos: 0 },
							{ accountId: advCoa, debitCentavos: 0, creditCentavos: share }
						]
					},
					tx
				);
				expenseIds[dept] = expenseId;
			}
			await tx
				.update(purchaseOrderReceipts)
				.set({ hotelExpenseId: expenseIds.hotel ?? null, diningExpenseId: expenseIds.dining ?? null })
				.where(eq(purchaseOrderReceipts.id, row!.id));
		}

		// Lines: record what was bought, add the extras.
		for (const l of input.lines) {
			const values = {
				boughtQtyMilli: l.boughtQtyMilli,
				expiresOn: l.boughtQtyMilli > 0 ? l.expiresOn || null : null,
				receiptId: l.boughtQtyMilli > 0 ? receiptIds[l.receipt]! : null
			};
			if (plannedIds.has(l.itemId)) {
				await tx
					.update(purchaseOrderLines)
					.set(values)
					.where(and(eq(purchaseOrderLines.purchaseOrderId, po.id), eq(purchaseOrderLines.itemId, l.itemId)));
			} else {
				await tx.insert(purchaseOrderLines).values({ purchaseOrderId: po.id, itemId: l.itemId, plannedQtyMilli: null, ...values });
			}
		}

		// Stock in: one FIFO batch per item bought, locked in item order like every other stock write.
		for (const l of [...bought].sort((a, b) => a.itemId.localeCompare(b.itemId))) {
			await lockItem(tx, input.hotelId, l.itemId);
			const before = await onHand(tx, l.itemId);
			await tx.insert(stockMovements).values({
				hotelId: input.hotelId,
				itemId: l.itemId,
				type: 'restock',
				qtyMilli: l.boughtQtyMilli,
				qtyRemainingMilli: batchCredit(before, l.boughtQtyMilli),
				expiresOn: l.expiresOn || null,
				note: `${code} receipt #${l.receipt + 1}`,
				purchaseReceiptId: receiptIds[l.receipt]!,
				createdBy: input.actor?.id ?? null
			});
		}

		// Settle the advance: change back in, or the buyer paid back.
		const settleMove = async (direction: 'in' | 'out', amount: number, memo: string) =>
			recordCashMovement(
				{
					hotelId: input.hotelId,
					...(await openShiftOn(tx, input.hotelId, input.settleAccountId!, today)),
					direction,
					category: direction === 'in' ? 'cash_advance_return' : 'cash_advance',
					cashAccountId: input.settleAccountId!,
					amountCentavos: amount,
					counterpartyType: 'other',
					counterpartyName: po.buyerName,
					sourceType: 'purchase_order',
					sourceId: po.id,
					memo,
					actor: input.actor,
					coaAccountId: advCoa
				},
				tx
			);
		if (changeCentavos > 0) await settleMove('in', changeCentavos, `${code} change returned by ${po.buyerName}`);
		if (reimburseCentavos > 0) await settleMove('out', reimburseCentavos, `${code} paid back to ${po.buyerName} (spent own money)`);

		await tx
			.update(purchaseOrders)
			.set({
				status: 'closed',
				changeCentavos,
				reimbursedCentavos: reimburseCentavos,
				settleAccountId: changeCentavos || reimburseCentavos ? input.settleAccountId : null,
				closedAt: new Date(),
				closedBy: input.actor?.id ?? null,
				updatedAt: new Date()
			})
			.where(eq(purchaseOrders.id, po.id));
		await writeAudit({
			hotelId: input.hotelId,
			actor: input.actor,
			action: 'purchase_order.liquidate',
			entityType: 'purchase_order',
			entityId: po.id,
			refCode: code,
			after: { spentCentavos: spent, changeCentavos, reimburseCentavos, receipts: input.receipts.length, items: bought.length },
			tx
		});
	});
}

// ---------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------

/** Before the cash goes out it just stops. After, the whole advance must come back, counted, into `returnAccountId`. */
export async function cancelPo(input: { hotelId: string; id: string; reason: string; returnAccountId: string | null; actor: SessionUser | null }) {
	const why = input.reason.trim();
	if (!why) throw new PurchaseError('Say why it is cancelled.');
	const today = await hotelToday(input.hotelId);
	await db.transaction(async (tx) => {
		const po = await lockPo(tx, input.hotelId, input.id);
		mustBe(po, 'draft', 'submitted', 'approved', 'cash_out');
		if (po.status === 'cash_out') {
			if (!input.returnAccountId) throw new PurchaseError('Pick the cash account the returned advance goes into.');
			await assertAccount(tx, input.hotelId, input.returnAccountId);
			await recordCashMovement(
				{
					hotelId: input.hotelId,
					...(await openShiftOn(tx, input.hotelId, input.returnAccountId, today)),
					direction: 'in',
					category: 'cash_advance_return',
					cashAccountId: input.returnAccountId,
					amountCentavos: po.advanceCentavos!,
					counterpartyType: 'other',
					counterpartyName: po.buyerName,
					sourceType: 'purchase_order',
					sourceId: po.id,
					memo: `${poCode(po.number)} cancelled, advance returned by ${po.buyerName}`,
					actor: input.actor,
					coaAccountId: await advancesAccountId(tx, input.hotelId)
				},
				tx
			);
		}
		await tx
			.update(purchaseOrders)
			.set({
				status: 'cancelled',
				cancelledAt: new Date(),
				cancelledBy: input.actor?.id ?? null,
				cancelReason: why.slice(0, 500),
				settleAccountId: po.status === 'cash_out' ? input.returnAccountId : null,
				updatedAt: new Date()
			})
			.where(eq(purchaseOrders.id, po.id));
		await writeAudit({ hotelId: input.hotelId, actor: input.actor, action: 'purchase_order.cancel', entityType: 'purchase_order', entityId: po.id, refCode: poCode(po.number), after: { reason: why, wasCashOut: po.status === 'cash_out' }, tx });
	});
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const vendorLabel = sql<string | null>`coalesce((select v.name from vendors v where v.id = ${purchaseOrders.plannedVendorId}), ${purchaseOrders.plannedVendorName})`;

export async function listPurchaseOrders(hotelId: string, statuses?: Status[]) {
	const rows = await db
		.select({
			id: purchaseOrders.id,
			number: purchaseOrders.number,
			status: purchaseOrders.status,
			vendor: vendorLabel,
			estimateCentavos: purchaseOrders.estimateCentavos,
			buyerName: purchaseOrders.buyerName,
			advanceCentavos: purchaseOrders.advanceCentavos,
			releasedAt: purchaseOrders.releasedAt,
			createdAt: purchaseOrders.createdAt,
			submittedAt: purchaseOrders.submittedAt,
			closedAt: purchaseOrders.closedAt,
			rejectReason: purchaseOrders.rejectReason,
			lineCount: sql<number>`(select count(*)::int from purchase_order_lines l where l.purchase_order_id = ${purchaseOrders.id})`,
			offListCount: sql<number>`(select count(*)::int from purchase_order_lines l where l.purchase_order_id = ${purchaseOrders.id} and l.planned_qty_milli is not null and not l.from_shopping_list)`
		})
		.from(purchaseOrders)
		.where(and(eq(purchaseOrders.hotelId, hotelId), statuses?.length ? inArray(purchaseOrders.status, statuses) : undefined))
		.orderBy(desc(purchaseOrders.number))
		.limit(300);
	return rows.map((r) => ({ ...r, code: poCode(r.number), lineCount: Number(r.lineCount), offListCount: Number(r.offListCount) }));
}

export async function getPurchaseOrder(hotelId: string, id: string) {
	const [po] = await db
		.select({
			po: purchaseOrders,
			vendor: vendorLabel,
			createdByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.createdBy})`,
			approvedByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.approvedBy})`,
			rejectedByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.rejectedBy})`,
			releasedByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.releasedBy})`,
			closedByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.closedBy})`,
			cancelledByName: sql<string | null>`(select u.name from users u where u.id = ${purchaseOrders.cancelledBy})`,
			advanceAccountName: sql<string | null>`(select a.name from cash_accounts a where a.id = ${purchaseOrders.advanceAccountId})`,
			settleAccountName: sql<string | null>`(select a.name from cash_accounts a where a.id = ${purchaseOrders.settleAccountId})`
		})
		.from(purchaseOrders)
		.where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.hotelId, hotelId)))
		.limit(1);
	if (!po) return null;
	const [lines, receipts] = await Promise.all([
		db
			.select({
				id: purchaseOrderLines.id,
				itemId: purchaseOrderLines.itemId,
				name: stockItems.name,
				unit: stockItems.unit,
				department: stockItems.department,
				isActive: stockItems.isActive,
				plannedQtyMilli: purchaseOrderLines.plannedQtyMilli,
				fromShoppingList: purchaseOrderLines.fromShoppingList,
				boughtQtyMilli: purchaseOrderLines.boughtQtyMilli,
				expiresOn: purchaseOrderLines.expiresOn,
				receiptId: purchaseOrderLines.receiptId
			})
			.from(purchaseOrderLines)
			.innerJoin(stockItems, eq(stockItems.id, purchaseOrderLines.itemId))
			.where(eq(purchaseOrderLines.purchaseOrderId, id))
			.orderBy(sql`${purchaseOrderLines.plannedQtyMilli} is null`, asc(stockItems.name)),
		db
			.select({
				id: purchaseOrderReceipts.id,
				position: purchaseOrderReceipts.position,
				receiptDate: purchaseOrderReceipts.receiptDate,
				vendor: vendors.name,
				receiptNo: purchaseOrderReceipts.receiptNo,
				totalCentavos: purchaseOrderReceipts.totalCentavos,
				hotelCentavos: purchaseOrderReceipts.hotelCentavos,
				diningCentavos: purchaseOrderReceipts.diningCentavos,
				photoUrls: purchaseOrderReceipts.photoUrls,
				hotelExpenseId: purchaseOrderReceipts.hotelExpenseId,
				diningExpenseId: purchaseOrderReceipts.diningExpenseId
			})
			.from(purchaseOrderReceipts)
			.leftJoin(vendors, eq(vendors.id, purchaseOrderReceipts.vendorId))
			.where(eq(purchaseOrderReceipts.purchaseOrderId, id))
			.orderBy(asc(purchaseOrderReceipts.position))
	]);
	return { ...po, code: poCode(po.po.number), lines, receipts };
}

/** Names typed before, for the buyer picker (newest first). */
export async function listBuyerNames(hotelId: string): Promise<string[]> {
	const rows = await db.execute<{ name: string }>(sql`
		select name from (
			select distinct on (lower(btrim(buyer_name))) btrim(buyer_name) as name, released_at
			from purchase_orders where hotel_id = ${hotelId} and buyer_name is not null
			order by lower(btrim(buyer_name)), released_at desc
		) t order by released_at desc limit 50`);
	return rows.map((r) => r.name);
}

/** The sidebar badge: POs waiting for this person's approval, plus advances out 2+ days. */
export async function countPurchaseAttention(hotelId: string, can: { approve: boolean; watchAdvances: boolean }): Promise<number> {
	if (!can.approve && !can.watchAdvances) return 0;
	const [r] = await db
		.select({
			waiting: sql<number>`count(*) filter (where ${purchaseOrders.status} = 'submitted')::int`,
			overdue: sql<number>`count(*) filter (where ${purchaseOrders.status} = 'cash_out' and ${purchaseOrders.releasedAt} < now() - make_interval(days => ${ADVANCE_AMBER_DAYS}))::int`
		})
		.from(purchaseOrders)
		.where(and(eq(purchaseOrders.hotelId, hotelId), inArray(purchaseOrders.status, ['submitted', 'cash_out'])));
	return (can.approve ? Number(r?.waiting ?? 0) : 0) + (can.watchAdvances ? Number(r?.overdue ?? 0) : 0);
}

/** For Finance: POs waiting for approval, and cash still out with buyers (not expenses until liquidated). */
export async function purchaseSummary(hotelId: string) {
	const [r] = await db
		.select({
			waiting: sql<number>`count(*) filter (where ${purchaseOrders.status} = 'submitted')::int`,
			waitingCentavos: sql<number>`coalesce(sum(${purchaseOrders.estimateCentavos}) filter (where ${purchaseOrders.status} = 'submitted'), 0)::bigint`,
			out: sql<number>`count(*) filter (where ${purchaseOrders.status} = 'cash_out')::int`,
			outCentavos: sql<number>`coalesce(sum(${purchaseOrders.advanceCentavos}) filter (where ${purchaseOrders.status} = 'cash_out'), 0)::bigint`,
			oldestOut: sql<string | null>`min(${purchaseOrders.releasedAt}) filter (where ${purchaseOrders.status} = 'cash_out')`
		})
		.from(purchaseOrders)
		.where(and(eq(purchaseOrders.hotelId, hotelId), inArray(purchaseOrders.status, ['submitted', 'cash_out'])));
	return {
		waiting: Number(r?.waiting ?? 0),
		waitingCentavos: Number(r?.waitingCentavos ?? 0),
		out: Number(r?.out ?? 0),
		outCentavos: Number(r?.outCentavos ?? 0),
		oldestOut: r?.oldestOut ? new Date(r.oldestOut).toISOString() : null
	};
}

/** The PO an expense came from, if any — Finance links back, and voiding it alone is refused.
 *  Also the receipt behind it and that department's items on the receipt, for the expense page. */
export async function purchaseForExpense(hotelId: string, expenseId: string) {
	const [r] = await db
		.select({
			id: purchaseOrders.id,
			number: purchaseOrders.number,
			buyerName: purchaseOrders.buyerName,
			advanceCentavos: purchaseOrders.advanceCentavos,
			receiptId: purchaseOrderReceipts.id,
			position: purchaseOrderReceipts.position,
			receiptDate: purchaseOrderReceipts.receiptDate,
			receiptNo: purchaseOrderReceipts.receiptNo,
			vendor: vendors.name,
			totalCentavos: purchaseOrderReceipts.totalCentavos,
			hotelCentavos: purchaseOrderReceipts.hotelCentavos,
			diningCentavos: purchaseOrderReceipts.diningCentavos,
			hotelExpenseId: purchaseOrderReceipts.hotelExpenseId
		})
		.from(purchaseOrderReceipts)
		.innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderReceipts.purchaseOrderId))
		.leftJoin(vendors, eq(vendors.id, purchaseOrderReceipts.vendorId))
		.where(
			and(
				eq(purchaseOrderReceipts.hotelId, hotelId),
				sql`(${purchaseOrderReceipts.hotelExpenseId} = ${expenseId} or ${purchaseOrderReceipts.diningExpenseId} = ${expenseId})`
			)
		)
		.limit(1);
	if (!r) return null;
	const department: Department = r.hotelExpenseId === expenseId ? 'hotel' : 'dining';
	const lines = await db
		.select({
			itemId: purchaseOrderLines.itemId,
			name: stockItems.name,
			unit: stockItems.unit,
			plannedQtyMilli: purchaseOrderLines.plannedQtyMilli,
			boughtQtyMilli: purchaseOrderLines.boughtQtyMilli,
			expiresOn: purchaseOrderLines.expiresOn
		})
		.from(purchaseOrderLines)
		.innerJoin(stockItems, eq(stockItems.id, purchaseOrderLines.itemId))
		.where(and(eq(purchaseOrderLines.receiptId, r.receiptId), eq(stockItems.department, department)))
		.orderBy(asc(stockItems.name));
	return {
		id: r.id,
		code: poCode(r.number),
		buyerName: r.buyerName,
		advanceCentavos: r.advanceCentavos ?? 0,
		department,
		receipt: {
			position: r.position,
			date: r.receiptDate,
			receiptNo: r.receiptNo,
			vendor: r.vendor,
			totalCentavos: r.totalCentavos,
			shareCentavos: department === 'hotel' ? r.hotelCentavos : r.diningCentavos
		},
		lines
	};
}

/** Where a PO's money went, step by step, with what the buyer still holds after each step (it ends
 *  at zero once closed), plus the activity on the PO and on the expenses its receipts made. */
export async function purchaseTrail(hotelId: string, poId: string) {
	const [movements, receipts] = await Promise.all([
		movementsForSource(hotelId, 'purchase_order', [poId]),
		db
			.select({
				position: purchaseOrderReceipts.position,
				createdAt: purchaseOrderReceipts.createdAt,
				vendor: vendors.name,
				receiptNo: purchaseOrderReceipts.receiptNo,
				totalCentavos: purchaseOrderReceipts.totalCentavos,
				hotelCentavos: purchaseOrderReceipts.hotelCentavos,
				diningCentavos: purchaseOrderReceipts.diningCentavos,
				hotelExpenseId: purchaseOrderReceipts.hotelExpenseId,
				diningExpenseId: purchaseOrderReceipts.diningExpenseId
			})
			.from(purchaseOrderReceipts)
			.leftJoin(vendors, eq(vendors.id, purchaseOrderReceipts.vendorId))
			.where(and(eq(purchaseOrderReceipts.hotelId, hotelId), eq(purchaseOrderReceipts.purchaseOrderId, poId)))
			.orderBy(asc(purchaseOrderReceipts.position))
	]);
	const receiptSteps: MoneyStep[] = receipts.map((r) => {
		const bits = ['paid from the advance, no cash moved'];
		if (r.receiptNo) bits.push(`OR ${r.receiptNo}`);
		if (r.hotelCentavos > 0 && r.diningCentavos > 0) bits.push(`Dining ${pesos(r.diningCentavos)} · Hotel ${pesos(r.hotelCentavos)}`);
		const exp = [
			r.diningExpenseId && { id: r.diningExpenseId, label: 'Dining expense' },
			r.hotelExpenseId && { id: r.hotelExpenseId, label: 'Hotel expense' }
		].filter((e): e is { id: string; label: string } => !!e);
		return {
			at: r.createdAt.toISOString(),
			label: `Receipt #${r.position}${r.vendor ? ` · ${r.vendor}` : ''}: ${pesos(r.totalCentavos)} spent`,
			detail: bits.join(' · '),
			cashCentavos: null,
			voided: false,
			expenses: exp,
			// Spending lowers what the buyer holds; the cash account doesn't move.
			heldCentavos: -r.totalCentavos
		};
	});
	// The advance goes out first, the receipts are liquidated, then the change / top-up settles it.
	const moves = movements.map((m, i) => {
		const s = movementStep(m, i === 0);
		// Cash out to the buyer raises what they hold; cash back from them lowers it.
		return { ...s, heldCentavos: m.voidedAt ? 0 : -(s.cashCentavos ?? 0) };
	});
	const ordered = [...moves.slice(0, 1), ...receiptSteps, ...moves.slice(1)];
	let held = 0;
	const steps = ordered.map((s) => ({ ...s, heldCentavos: (held += s.heldCentavos ?? 0) }));
	const expenseIds = receipts.flatMap((r) => [r.hotelExpenseId, r.diningExpenseId]).filter((id): id is string => !!id);
	const activity = await auditForEntities(hotelId, [{ type: 'purchase_order', id: poId }, ...expenseIds.map((id) => ({ type: 'expense', id }))]);
	return { steps, activity };
}
