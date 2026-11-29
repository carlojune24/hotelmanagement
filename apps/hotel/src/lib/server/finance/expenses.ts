import { and, asc, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db/index';
import {
	cashAccounts,
	cashMovements,
	expenseCategories,
	expenses,
	hotels,
	purchaseOrderReceipts,
	purchaseOrders,
	recurringExpenses,
	users,
	vendors,
	type Expense,
	type NewExpense
} from '../db/schema/index';
import { writeAudit } from '../audit';
import type { SessionUser } from '../auth/session';
import { FinanceError, businessDateFor, type Tx } from './shared';
import { advanceDueDate, inputVatOf } from './calc';
import { recordCashMovement } from './cash';
import { getFinanceSettings } from './settings';

export { advanceDueDate, inputVatOf } from './calc';

type PaymentMethod = NonNullable<Expense['paymentMethod']>;

async function hotelVatRate(hotelId: string): Promise<number> {
	const [h] = await db
		.select({ bps: hotels.vatRateBps })
		.from(hotels)
		.where(eq(hotels.id, hotelId))
		.limit(1);
	// Input VAT is the supplier's VAT, so a non-VAT hotel (rate 0) still records the standard 12%.
	return h?.bps || 1200;
}

function assertWithholding(wht: number, gross: number): void {
	if (!Number.isInteger(wht) || wht < 0 || wht >= gross) {
		throw new FinanceError('Withholding tax must be less than the amount on the receipt.');
	}
}

export interface CreateExpenseInput {
	hotelId: string;
	expenseDate: string;
	categoryId: string;
	vendorId?: string | null;
	/** One-off vendor name, used only when no saved `vendorId`. */
	vendorName?: string | null;
	description: string;
	/** Hotel or dining; defaults to hotel. */
	source?: Expense['source'];
	vendorInvoiceNo?: string | null;
	grossCentavos: number;
	isVatable: boolean;
	/** Override the auto-computed input VAT; omit to use `inputVatOf`. */
	inputVatCentavos?: number | null;
	withholdingTaxCentavos?: number;
	notes?: string | null;
	attachmentUrls?: string[];
	actor: SessionUser | null;
	/** Run inside the caller's transaction (an Inventory restock adds its stock in the same one). */
	tx?: Tx;
}

export async function createExpense(
	input: CreateExpenseInput
): Promise<{ expenseId: string; status: Expense['status'] }> {
	if (!Number.isInteger(input.grossCentavos) || input.grossCentavos <= 0) {
		throw new FinanceError('Enter an expense amount greater than zero.');
	}
	if (!input.description.trim()) throw new FinanceError('Give the expense a description.');
	assertWithholding(input.withholdingTaxCentavos ?? 0, input.grossCentavos);

	const [cat] = await db
		.select({ id: expenseCategories.id })
		.from(expenseCategories)
		.where(
			and(eq(expenseCategories.id, input.categoryId), eq(expenseCategories.hotelId, input.hotelId))
		)
		.limit(1);
	if (!cat) throw new FinanceError('Pick a valid expense category.');

	const vatRate = await hotelVatRate(input.hotelId);
	const inputVat = input.isVatable
		? Math.min(
				input.grossCentavos,
				input.inputVatCentavos ?? inputVatOf(input.grossCentavos, vatRate)
			)
		: 0;
	const settings = await getFinanceSettings(input.hotelId);
	const status: Expense['status'] = settings.requireExpenseApproval ? 'draft' : 'approved';

	const values: NewExpense = {
		hotelId: input.hotelId,
		expenseDate: input.expenseDate,
		categoryId: input.categoryId,
		vendorId: input.vendorId ?? null,
		vendorName: input.vendorId ? null : input.vendorName?.trim() || null,
		description: input.description.trim(),
		source: input.source ?? 'hotel',
		vendorInvoiceNo: input.vendorInvoiceNo?.trim() || null,
		grossCentavos: input.grossCentavos,
		inputVatCentavos: inputVat,
		netOfVatCentavos: input.grossCentavos - inputVat,
		isVatable: input.isVatable,
		withholdingTaxCentavos: input.withholdingTaxCentavos ?? 0,
		status,
		notes: input.notes?.trim() || null,
		attachmentUrls: input.attachmentUrls ?? [],
		createdByUserId: input.actor?.id ?? null,
		approvedByUserId: status === 'approved' ? (input.actor?.id ?? null) : null,
		approvedAt: status === 'approved' ? new Date() : null
	};

	const [row] = await (input.tx ?? db).insert(expenses).values(values).returning({ id: expenses.id });
	await writeAudit({
		hotelId: input.hotelId,
		actor: input.actor,
		action: 'finance.create_expense',
		entityType: 'expense',
		entityId: row!.id,
		after: { grossCentavos: input.grossCentavos, status },
		tx: input.tx
	});
	return { expenseId: row!.id, status };
}

export async function updateExpense(
	hotelId: string,
	expenseId: string,
	patch: Partial<CreateExpenseInput>,
	actor: SessionUser | null
): Promise<void> {
	const [e] = await db
		.select()
		.from(expenses)
		.where(and(eq(expenses.id, expenseId), eq(expenses.hotelId, hotelId)))
		.limit(1);
	if (!e) throw new FinanceError('Expense not found.');
	if (e.status === 'paid' || e.status === 'void')
		throw new FinanceError("A paid or voided expense can't be edited.");

	const gross = patch.grossCentavos ?? e.grossCentavos;
	const wht = patch.withholdingTaxCentavos ?? e.withholdingTaxCentavos;
	assertWithholding(wht, gross);
	const isVatable = patch.isVatable ?? e.isVatable;
	const vatRate = await hotelVatRate(hotelId);
	const inputVat = isVatable
		? Math.min(gross, patch.inputVatCentavos ?? inputVatOf(gross, vatRate))
		: 0;

	await db
		.update(expenses)
		.set({
			expenseDate: patch.expenseDate ?? e.expenseDate,
			categoryId: patch.categoryId ?? e.categoryId,
			vendorId: patch.vendorId === undefined ? e.vendorId : patch.vendorId,
			vendorName: patch.vendorName === undefined ? e.vendorName : patch.vendorName?.trim() || null,
			description: patch.description?.trim() ?? e.description,
			vendorInvoiceNo:
				patch.vendorInvoiceNo === undefined
					? e.vendorInvoiceNo
					: patch.vendorInvoiceNo?.trim() || null,
			grossCentavos: gross,
			isVatable,
			inputVatCentavos: inputVat,
			netOfVatCentavos: gross - inputVat,
			withholdingTaxCentavos: wht,
			notes: patch.notes === undefined ? e.notes : patch.notes?.trim() || null,
			attachmentUrls: patch.attachmentUrls === undefined ? e.attachmentUrls : patch.attachmentUrls,
			updatedAt: new Date()
		})
		.where(eq(expenses.id, expenseId));

	await writeAudit({
		hotelId,
		actor,
		action: 'finance.update_expense',
		entityType: 'expense',
		entityId: expenseId,
		after: patch
	});
}

export async function approveExpense(
	hotelId: string,
	expenseId: string,
	actor: SessionUser | null
): Promise<void> {
	const [e] = await db
		.select()
		.from(expenses)
		.where(and(eq(expenses.id, expenseId), eq(expenses.hotelId, hotelId)))
		.limit(1);
	if (!e) throw new FinanceError('Expense not found.');
	if (e.status !== 'draft') throw new FinanceError('Only a draft expense can be approved.');
	await db
		.update(expenses)
		.set({
			status: 'approved',
			approvedByUserId: actor?.id ?? null,
			approvedAt: new Date(),
			updatedAt: new Date()
		})
		.where(eq(expenses.id, expenseId));
	await writeAudit({
		hotelId,
		actor,
		action: 'finance.approve_expense',
		entityType: 'expense',
		entityId: expenseId
	});
}

export async function markExpensePaid(input: {
	hotelId: string;
	expenseId: string;
	paidFromAccountId: string;
	paymentMethod: PaymentMethod;
	paymentReferenceNo?: string | null;
	paidOn?: string | null;
	actor: SessionUser | null;
}): Promise<void> {
	const [e] = await db
		.select()
		.from(expenses)
		.where(and(eq(expenses.id, input.expenseId), eq(expenses.hotelId, input.hotelId)))
		.limit(1);
	if (!e) throw new FinanceError('Expense not found.');
	if (e.status === 'paid') throw new FinanceError('That expense is already paid.');
	if (e.status === 'void') throw new FinanceError('That expense is voided.');

	const [account] = await db
		.select()
		.from(cashAccounts)
		.where(
			and(eq(cashAccounts.id, input.paidFromAccountId), eq(cashAccounts.hotelId, input.hotelId))
		)
		.limit(1);
	if (!account || !account.isActive) throw new FinanceError('Pick a valid account to pay from.');
	// The withheld part is not paid to the vendor; it stays here until remitted to BIR.
	const payout = e.grossCentavos - e.withholdingTaxCentavos;
	if (payout <= 0) throw new FinanceError('Withholding tax must be less than the amount on the receipt.');
	if (account.currentBalanceCentavos < payout) {
		throw new FinanceError(`${account.name} doesn't hold enough to cover this expense.`);
	}

	const [hotel] = await db
		.select({ timezone: hotels.timezone })
		.from(hotels)
		.where(eq(hotels.id, input.hotelId))
		.limit(1);
	const businessDate = businessDateFor(hotel?.timezone ?? 'Asia/Manila');
	const [cat] = await db
		.select({
				group: expenseCategories.group,
				name: expenseCategories.name,
				coaAccountId: expenseCategories.coaAccountId
			})
		.from(expenseCategories)
		.where(eq(expenseCategories.id, e.categoryId))
		.limit(1);
	const category =
		cat?.group === 'payroll'
			? 'payroll'
			: cat?.group === 'taxes_licenses'
				? 'statutory_remittance'
				: 'expense';
	const [vendor] = e.vendorId
		? await db
				.select({ name: vendors.name })
				.from(vendors)
				.where(eq(vendors.id, e.vendorId))
				.limit(1)
		: [undefined];

	await db.transaction(async (tx: Tx) => {
		await recordCashMovement(
			{
				hotelId: input.hotelId,
				businessDate,
				direction: 'out',
				category,
				cashAccountId: input.paidFromAccountId,
				amountCentavos: payout,
				counterpartyType: 'vendor',
				counterpartyName: vendor?.name ?? e.vendorName ?? null,
				counterpartyId: e.vendorId ?? null,
				sourceType: 'expense',
				sourceId: e.id,
				memo: `${cat?.name ?? 'Expense'} — ${e.description}`,
				actor: input.actor,
				// Only override for the generic 'expense' category — 'payroll' and
				// 'statutory_remittance' already map to their own specific accounts via
				// cash_category_accounts, which the category's own coaAccountId (grouped
				// by expenseGroup, not by cash category) would otherwise contradict.
				coaAccountId: category === 'expense' ? (cat?.coaAccountId ?? null) : null
			},
			tx
		);
		await tx
			.update(expenses)
			.set({
				status: 'paid',
				paidFromAccountId: input.paidFromAccountId,
				paymentMethod: input.paymentMethod,
				paymentReferenceNo: input.paymentReferenceNo?.trim() || null,
				paidAt: input.paidOn ? new Date(`${input.paidOn}T00:00:00`) : new Date(),
				approvedByUserId: e.approvedByUserId ?? input.actor?.id ?? null,
				approvedAt: e.approvedAt ?? new Date(),
				updatedAt: new Date()
			})
			.where(eq(expenses.id, e.id));
	});

	await writeAudit({
		hotelId: input.hotelId,
		actor: input.actor,
		action: 'finance.pay_expense',
		entityType: 'expense',
		entityId: e.id,
		after: {
			paidFromAccountId: input.paidFromAccountId,
			amountCentavos: payout,
			withholdingTaxCentavos: e.withholdingTaxCentavos
		}
	});
}

export async function voidExpense(
	hotelId: string,
	expenseId: string,
	reason: string,
	actor: SessionUser | null,
	/** Run inside the caller's transaction (voiding an Inventory restock undoes its stock too). */
	outerTx?: Tx
): Promise<void> {
	if (!reason.trim()) throw new FinanceError('A void needs a reason.');
	const run = <T>(fn: (tx: Tx) => Promise<T>) => (outerTx ? fn(outerTx) : db.transaction(fn));
	await run(async (tx: Tx) => {
		const [e] = await tx
			.select()
			.from(expenses)
			.where(and(eq(expenses.id, expenseId), eq(expenses.hotelId, hotelId)))
			.limit(1);
		if (!e) throw new FinanceError('Expense not found.');
		if (e.status === 'void') throw new FinanceError('Already voided.');
		// Paid from a purchase order's cash advance: voiding it alone would leave the advance unbalanced.
		const [po] = await tx
			.select({ number: purchaseOrders.number })
			.from(purchaseOrderReceipts)
			.innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseOrderReceipts.purchaseOrderId))
			.where(sql`${purchaseOrderReceipts.hotelExpenseId} = ${expenseId} or ${purchaseOrderReceipts.diningExpenseId} = ${expenseId}`)
			.limit(1);
		if (po) throw new FinanceError(`This expense came from purchase order PO-${String(po.number).padStart(4, '0')} and was paid from its cash advance. It can't be voided on its own.`);

		if (e.status === 'paid') {
			const movements = await tx
				.select()
				.from(cashMovements)
				.where(
					and(
						eq(cashMovements.sourceType, 'expense'),
						eq(cashMovements.sourceId, expenseId),
						sql`${cashMovements.voidedAt} is null`
					)
				);
			for (const m of movements) {
				const reverse = m.direction === 'in' ? -m.amountCentavos : m.amountCentavos;
				await tx
					.update(cashAccounts)
					.set({
						currentBalanceCentavos: sql`${cashAccounts.currentBalanceCentavos} + ${reverse}`,
						updatedAt: new Date()
					})
					.where(eq(cashAccounts.id, m.cashAccountId));
				await tx
					.update(cashMovements)
					.set({
						voidedAt: new Date(),
						voidedByUserId: actor?.id ?? null,
						voidReason: 'Expense voided'
					})
					.where(eq(cashMovements.id, m.id));
			}
		}

		await tx
			.update(expenses)
			.set({
				status: 'void',
				notes: sql`coalesce(${expenses.notes} || E'\n', '') || ${'Voided: ' + reason.trim()}`,
				updatedAt: new Date()
			})
			.where(eq(expenses.id, expenseId));
	});
	await writeAudit({
		hotelId,
		actor,
		action: 'finance.void_expense',
		entityType: 'expense',
		entityId: expenseId,
		after: { reason },
		tx: outerTx
	});
}

export interface ExpenseFilters {
	from?: string;
	to?: string;
	status?: Expense['status'];
	categoryId?: string;
	vendorId?: string;
	source?: Expense['source'];
	limit?: number;
}

const EXPENSE_STATUSES = ['draft', 'approved', 'paid', 'void'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The Expenses list's filters from a URL (the page, its CSV and its print view all read the same ones). */
export function parseExpenseFilter(url: URL) {
	const p = url.searchParams;
	const status = p.get('status');
	const src = p.get('src');
	const from = p.get('from') ?? '';
	const to = p.get('to') ?? '';
	return {
		status: EXPENSE_STATUSES.includes(status as never) ? (status as Expense['status']) : undefined,
		source: src === 'hotel' || src === 'dining' ? (src as Expense['source']) : undefined,
		from: ISO_DATE.test(from) ? from : undefined,
		to: ISO_DATE.test(to) ? to : undefined
	};
}

export async function listExpenses(hotelId: string, filters: ExpenseFilters = {}) {
	const conds = [eq(expenses.hotelId, hotelId), sql`${expenses.deletedAt} is null`];
	if (filters.from) conds.push(gte(expenses.expenseDate, filters.from));
	if (filters.to) conds.push(lte(expenses.expenseDate, filters.to));
	if (filters.status) conds.push(eq(expenses.status, filters.status));
	if (filters.categoryId) conds.push(eq(expenses.categoryId, filters.categoryId));
	if (filters.vendorId) conds.push(eq(expenses.vendorId, filters.vendorId));
	if (filters.source) conds.push(eq(expenses.source, filters.source));

	return db
		.select({
			id: expenses.id,
			expenseDate: expenses.expenseDate,
			description: expenses.description,
			source: expenses.source,
			categoryName: expenseCategories.name,
			categoryGroup: expenseCategories.group,
			vendorName: sql<string | null>`coalesce(${vendors.name}, ${expenses.vendorName})`,
			grossCentavos: expenses.grossCentavos,
			inputVatCentavos: expenses.inputVatCentavos,
			netOfVatCentavos: expenses.netOfVatCentavos,
			withholdingTaxCentavos: expenses.withholdingTaxCentavos,
			status: expenses.status,
			paidAt: expenses.paidAt,
			attachmentUrls: expenses.attachmentUrls,
			vendorInvoiceNo: expenses.vendorInvoiceNo
		})
		.from(expenses)
		.innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
		.leftJoin(vendors, eq(vendors.id, expenses.vendorId))
		.where(and(...conds))
		.orderBy(desc(expenses.expenseDate), desc(expenses.createdAt))
		.limit(filters.limit ?? 500);
}

/** One expense with everything the detail page shows, or null if it isn't this hotel's. */
export async function getExpense(hotelId: string, expenseId: string) {
	const createdBy = alias(users, 'created_by');
	const approvedBy = alias(users, 'approved_by');
	const [row] = await db
		.select({
			id: expenses.id,
			expenseDate: expenses.expenseDate,
			description: expenses.description,
			source: expenses.source,
			status: expenses.status,
			categoryName: expenseCategories.name,
			vendorName: sql<string | null>`coalesce(${vendors.name}, ${expenses.vendorName})`,
			vendorInvoiceNo: expenses.vendorInvoiceNo,
			grossCentavos: expenses.grossCentavos,
			isVatable: expenses.isVatable,
			inputVatCentavos: expenses.inputVatCentavos,
			netOfVatCentavos: expenses.netOfVatCentavos,
			withholdingTaxCentavos: expenses.withholdingTaxCentavos,
			paidAt: expenses.paidAt,
			paidFromName: cashAccounts.name,
			paymentMethod: expenses.paymentMethod,
			paymentReferenceNo: expenses.paymentReferenceNo,
			notes: expenses.notes,
			attachmentUrls: expenses.attachmentUrls,
			recurringExpenseId: expenses.recurringExpenseId,
			createdAt: expenses.createdAt,
			createdByName: createdBy.name,
			approvedAt: expenses.approvedAt,
			approvedByName: approvedBy.name
		})
		.from(expenses)
		.innerJoin(expenseCategories, eq(expenseCategories.id, expenses.categoryId))
		.leftJoin(vendors, eq(vendors.id, expenses.vendorId))
		.leftJoin(cashAccounts, eq(cashAccounts.id, expenses.paidFromAccountId))
		.leftJoin(createdBy, eq(createdBy.id, expenses.createdByUserId))
		.leftJoin(approvedBy, eq(approvedBy.id, expenses.approvedByUserId))
		.where(
			and(
				eq(expenses.id, expenseId),
				eq(expenses.hotelId, hotelId),
				sql`${expenses.deletedAt} is null`
			)
		)
		.limit(1);
	return row ?? null;
}

/** Creates a draft expense for every active recurring template due on/before `asOf`,
 *  then advances each template. Manual for now (a button in the UI); a cron can call
 *  this later. */
export async function generateDueRecurringExpenses(
	hotelId: string,
	asOf: string,
	actor: SessionUser | null
): Promise<{ created: number }> {
	const due = await db
		.select()
		.from(recurringExpenses)
		.where(
			and(
				eq(recurringExpenses.hotelId, hotelId),
				eq(recurringExpenses.isActive, true),
				lte(recurringExpenses.nextDueOn, asOf),
				sql`${recurringExpenses.deletedAt} is null`
			)
		)
		.orderBy(asc(recurringExpenses.nextDueOn));

	const vatRate = await hotelVatRate(hotelId);
	let created = 0;
	for (const t of due) {
		const inputVat = t.isVatable ? inputVatOf(t.amountCentavos, vatRate) : 0;
		await db.transaction(async (tx: Tx) => {
			await tx.insert(expenses).values({
				hotelId,
				expenseDate: t.nextDueOn,
				categoryId: t.categoryId,
				vendorId: t.vendorId,
				description: t.description,
				source: t.source,
				grossCentavos: t.amountCentavos,
				inputVatCentavos: inputVat,
				netOfVatCentavos: t.amountCentavos - inputVat,
				isVatable: t.isVatable,
				status: 'draft',
				recurringExpenseId: t.id,
				createdByUserId: actor?.id ?? null
			});
			await tx
				.update(recurringExpenses)
				.set({
					nextDueOn: advanceDueDate(t.nextDueOn, t.cadence, t.anchorDay),
					updatedAt: new Date()
				})
				.where(eq(recurringExpenses.id, t.id));
		});
		created += 1;
	}

	if (created > 0) {
		await writeAudit({
			hotelId,
			actor,
			action: 'finance.generate_recurring_expenses',
			entityType: 'hotel',
			entityId: hotelId,
			after: { created, asOf }
		});
	}
	return { created };
}
