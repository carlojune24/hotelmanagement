import { expect, test, type Page } from 'playwright/test';
import { SLUG, staffLogin } from './helpers';
import { closeDb, hotelIdFor, sql } from './db';

/**
 * Purchase orders through the real UI, as staff would use them, including the wrong turns:
 * shopping list → PO (with an off-list item) → rejected → fixed → approved → cash handed out
 * (not enough cash, buyer already holding one) → liquidated with two receipts, a mixed split,
 * an item not on the PO, a wrong change count, then the right one. Money and stock read back.
 *
 * Run against a THROWAWAY hotel (scripts/qa-po-hotel.ts up), never a real one:
 *   E2E_HOTEL_SLUG=qa-po-browser E2E_BASE_URL=http://localhost:5199 pnpm exec playwright test e2e/purchase-orders.spec.ts
 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let hotelId = '';
let poId = '';
const shot = (page: Page, n: string) => page.screenshot({ path: `test-results/po-${n}.png`, fullPage: true });
const balance = async (kind: string) =>
	Number((await sql`select current_balance_centavos b from cash_accounts where hotel_id = ${hotelId} and kind = ${kind}`)[0]!.b);
const onHand = async (name: string) =>
	Number((await sql`select coalesce(sum(m.qty_milli),0) q from stock_items i left join stock_movements m on m.item_id = i.id where i.hotel_id = ${hotelId} and i.name = ${name} group by i.id`)[0]!.q);
async function choose(page: Page, trigger: ReturnType<Page['locator']>, option: string | RegExp) {
	await trigger.click();
	await page.getByRole('option', { name: typeof option === 'string' ? new RegExp(`^${option}\\s*(Dining|Hotel)?$`) : option }).click();
}
async function noSideScroll(page: Page) {
	const [sw, iw] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
	expect(sw, 'no horizontal page scroll').toBeLessThanOrEqual(iw + 1);
}

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
	hotelId = (await hotelIdFor(SLUG)) ?? '';
	if (!SLUG.startsWith('qa-po')) throw new Error('Run this only against the throwaway QA hotel (qa-po-browser).');
});
test.afterAll(closeDb);
test.beforeEach(async ({ page }) => {
	test.skip(!hotelId, `No hotel ${SLUG}. Run scripts/qa-po-hotel.ts up first.`);
	await staffLogin(page);
});

test('sidebar has Purchase orders; the empty list says what to do', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders`, { waitUntil: 'networkidle' });
	await expect(page.getByRole('link', { name: /Purchase orders/ }).first()).toBeVisible();
	await expect(page.getByText('Nothing waiting on you.')).toBeVisible();
	await shot(page, '01-empty');
});

test('shopping list → PO with an off-list item → submitted', async ({ page }) => {
	await page.goto(`/${SLUG}/management/inventory/shopping-list`, { waitUntil: 'networkidle' });
	await shot(page, '02-shopping-list');
	await page.getByRole('link', { name: 'Create PO' }).first().click();
	await page.waitForURL(/\/purchase-orders\/new\?item=/);
	await page.waitForLoadState('networkidle');
	// The three items under their reorder level are pre-filled, none flagged.
	for (const n of ['Rice', 'Cooking oil', 'Dish soap']) await expect(page.locator('[aria-label^="Item "]', { hasText: n })).toBeVisible();
	await expect(page.getByText('Not on shopping list')).toHaveCount(0);
	// Submit stays off until every line and the estimate are filled.
	await expect(page.getByRole('button', { name: 'Submit for approval' })).toBeDisabled();
	// Fill each pre-filled line by its item, whatever order the list is in.
	const want: Record<string, string> = { Rice: '25', 'Cooking oil': '4', 'Dish soap': '6' };
	for (let i = 1; i <= 3; i++) {
		const n = (await page.locator(`[aria-label="Item ${i}"]`).innerText()).trim();
		await page.getByRole('spinbutton', { name: `Quantity of item ${i}` }).fill(want[n]!);
	}
	// Pre-filled lines are in kg / L / pcs, not g / ml.
	expect((await page.locator('[aria-label^="Unit of item"]').allInnerTexts()).map((t) => t.trim()).sort()).toEqual(['L', 'kg', 'pcs']);
	await page.getByRole('button', { name: 'Add an item' }).click();
	await choose(page, page.locator('[aria-label="Item 4"]'), 'Garlic');
	await expect(page.getByText('Not on shopping list')).toBeVisible();
	// A hand-added line starts in kg too (never grams by accident).
	await expect(page.locator('[aria-label="Unit of item 4"]')).toHaveText(/^\s*kg\s*$/);
	await page.getByRole('spinbutton', { name: 'Quantity of item 4' }).fill('1');
	await page.locator('#po-vendor').fill('Puregold');
	await page.locator('#po-estimate').fill('5000');
	await expect(page.getByText('4 items · about ₱5,000.00 · 1 not on shopping list')).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll(page);
	await shot(page, '03-draft-mobile');
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.getByRole('button', { name: 'Submit for approval' }).click();
	await page.waitForURL(/\/purchase-orders\/[0-9a-f-]{36}$/);
	poId = page.url().split('/').pop()!;
	await expect(page.locator('[aria-current="step"]')).toContainText('Waiting for approval');
	await expect(page.getByText('1 of them not on the shopping list')).toBeVisible();
	// Nothing prints before Finance approves: no button, and the print page itself refuses.
	await expect(page.getByRole('link', { name: /Print/ })).toHaveCount(0);
	expect((await page.request.get(`/${SLUG}/print/purchase-order/${poId}`)).status()).toBe(409);
	await shot(page, '04-waiting');
});

test('Finance rejects with a reason; Inventory sees it, fixes and resubmits; Finance approves', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders/${poId}`, { waitUntil: 'networkidle' });
	await page.getByRole('button', { name: 'Reject…' }).click();
	// The reason is required: an empty submit doesn't go through.
	await page.getByRole('button', { name: 'Reject', exact: true }).click();
	expect((await sql`select status from purchase_orders where id = ${poId}`)[0]!.status).toBe('submitted');
	await page.locator('#po-reject').fill('Garlic is not needed this week');
	await page.getByRole('button', { name: 'Reject', exact: true }).click();
	await expect(page.getByRole('strong').getByText('Garlic is not needed this week')).toBeVisible();
	await expect(page.locator('[aria-current="step"]')).toContainText('Draft');
	await shot(page, '05-rejected');
	// Remove garlic (wherever it sits) and resubmit.
	const triggers = page.locator('[aria-label^="Item "]');
	const names = await triggers.allInnerTexts();
	await page.getByRole('button', { name: `Remove item ${names.findIndex((n) => n.includes('Garlic')) + 1}` }).click();
	await page.getByRole('button', { name: 'Submit for approval' }).click();
	await expect(page.locator('[aria-current="step"]')).toContainText('Waiting for approval');
	await page.getByRole('button', { name: 'Approve', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Hand out the cash' })).toBeVisible();
	expect((await sql`select count(*)::int n from purchase_order_lines where purchase_order_id = ${poId}`)[0]!.n).toBe(3);
	// Approved: the buyer's list opens on its own print page (no sidebar, A4).
	const [sheetPage] = await Promise.all([page.waitForEvent('popup'), page.getByRole('link', { name: "Print buyer's list" }).click()]);
	await sheetPage.waitForLoadState('networkidle');
	const sheet = sheetPage.getByRole('article', { name: "Buyer's list" });
	await expect(sheet.getByRole('heading', { name: /^Purchase order PO-\d+$/ })).toBeVisible();
	await expect(sheet.locator('tbody tr')).toHaveCount(3);
	await expect(sheet).toContainText('Cash received by (buyer)');
	await sheetPage.emulateMedia({ media: 'print' });
	await sheetPage.screenshot({ path: 'test-results/po-06-approved-print.png', fullPage: true });
	await sheetPage.close();
});

test('hand out the cash: not enough in the account is caught; then ₱5,000 to Juan', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders/${poId}`, { waitUntil: 'networkidle' });
	const handOver = page.getByRole('button', { name: /^Hand over/ });
	await expect(handOver).toBeDisabled();
	await page.locator('#po-buyer').fill('Juan');
	await choose(page, page.locator('#po-from'), /^Petty Cash ·/);
	await page.locator('#po-amount').fill('999999');
	await expect(page.getByText(/Petty Cash only holds ₱20,000\.00/)).toBeVisible();
	await expect(handOver).toBeDisabled();
	await page.locator('#po-amount').fill('5000');
	const before = await balance('petty_cash');
	await handOver.click();
	await expect(page.getByRole('heading', { name: 'Settle the advance' })).toBeVisible();
	expect(await balance('petty_cash')).toBe(before - 500_000);
	const sheetPage = await page.context().newPage();
	await sheetPage.goto(`/${SLUG}/print/purchase-order/${poId}`, { waitUntil: 'networkidle' });
	await expect(sheetPage.getByRole('article', { name: "Buyer's list" })).toContainText('Juan');
	await expect(sheetPage.getByRole('article', { name: "Buyer's list" })).toContainText('₱5,000.00');
	await sheetPage.emulateMedia({ media: 'print' });
	await sheetPage.screenshot({ path: 'test-results/po-07-cash-out-print.png', fullPage: true });
	await sheetPage.close();
	await shot(page, '07-cash-out');
});

test('a second PO to the same buyer is refused while Juan still holds the first', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders/new`, { waitUntil: 'networkidle' });
	await choose(page, page.locator('[aria-label="Item 1"]'), 'Toilet paper');
	await page.getByRole('spinbutton', { name: 'Quantity of item 1' }).fill('10');
	await page.locator('#po-estimate').fill('300');
	await page.getByRole('button', { name: 'Submit for approval' }).click();
	await page.waitForURL(/\/purchase-orders\/[0-9a-f-]{36}$/);
	await page.getByRole('button', { name: 'Approve', exact: true }).click();
	await page.locator('#po-buyer').fill('  JUAN ');
	await choose(page, page.locator('#po-from'), /^Petty Cash ·/);
	await page.getByRole('button', { name: /^Hand over/ }).click();
	await expect(page.getByText(/JUAN still holds the advance for PO-0001|still holds/)).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Hand out the cash' })).toBeVisible(); // still approved
	// Cancel it (no cash went out).
	await page.getByText('Cancel this purchase order').click();
	await page.locator('#po-cancel-reason').fill('QA: duplicate');
	await page.getByRole('button', { name: 'Cancel purchase order' }).click();
	await expect(page.getByRole('paragraph').getByText(/^Cancelled .*QA: duplicate/)).toBeVisible();
});

test('liquidate: two stores, a mixed receipt, an item not on the PO, wrong change then right change', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders/${poId}`, { waitUntil: 'networkidle' });
	const close = page.getByRole('button', { name: 'Close PO' });
	await expect(close).toBeDisabled();
	await expect(page.getByText('Fill in Bought for 3 items (0 if not bought).')).toBeVisible();

	// Receipt #1 Puregold (pre-filled from the plan), #2 a palengke stall.
	await page.locator('#lq-no-1').fill('OR-88123');
	await page.locator('#lq-total-1').fill('2850');
	await page.locator('#lq-photos-1').setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: PNG }]);
	await expect(page.locator('[aria-label^="Receipt for"]')).toHaveCount(0); // hidden with one receipt
	await page.getByRole('button', { name: 'Add receipt' }).click();
	await expect(page.locator('[aria-label^="Receipt for"]').first()).toBeVisible();
	await page.locator('#lq-vendor-2').fill('Aling Nena');
	await page.locator('#lq-total-2').fill('1400');
	await page.locator('#lq-photos-2').setInputFiles([{ name: 'b.png', mimeType: 'image/png', buffer: PNG }, { name: 'c.png', mimeType: 'image/png', buffer: PNG }]);

	// Rice 20 kg (less than planned) on #1, oil not bought, soap 6 on #1, garlic (not on PO) 1 kg on #2.
	await page.getByRole('spinbutton', { name: 'Bought of Rice' }).fill('20');
	await page.getByLabel('Expiry of Rice').fill('2027-03-31');
	await page.getByRole('spinbutton', { name: 'Bought of Cooking oil' }).fill('0');
	await page.getByRole('spinbutton', { name: 'Bought of Dish soap' }).fill('6');
	await choose(page, page.locator('[aria-label="Add an item bought that was not on the PO"]'), 'Garlic');
	await expect(page.getByText(/· Not on PO/)).toBeVisible();
	await page.getByRole('spinbutton', { name: 'Bought of Garlic' }).fill('1');
	await choose(page, page.locator('[aria-label="Receipt for Garlic"]'), '#2 Aling Nena');

	// #1 now has Rice (Dining) + Soap (Hotel): it asks for the split, and checks it adds up.
	await expect(page.getByText('Has Hotel and Dining items. How much was each?')).toBeVisible();
	await expect(close).toBeDisabled();
	await page.locator('#lq-din-1').fill('2100');
	await page.locator('#lq-hot-1').fill('700');
	await expect(page.getByText('₱50.00 not assigned').first()).toBeVisible();
	await page.locator('#lq-hot-1').fill('750');

	// ₱5,000 − ₱4,250 = ₱750 change. A wrong count keeps the PO open.
	await expect(page.getByText('Change to return')).toBeVisible();
	await choose(page, page.locator('#lq-account'), /^Petty Cash ·/);
	await page.locator('#lq-counted').fill('700');
	await expect(page.getByText('Should be ₱750.00. Count again.')).toBeVisible();
	await expect(close).toBeDisabled();
	await page.locator('#lq-counted').fill('750');
	await expect(page.getByText(/Adds 3 items to stock · 2 receipts \(₱4,250\.00\) to Finance · ₱750\.00 back/)).toBeVisible();
	await shot(page, '08-liquidate-ready');
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll(page);
	await shot(page, '09-liquidate-mobile');
	await page.setViewportSize({ width: 1280, height: 900 });

	const before = await balance('petty_cash');
	const [resp] = await Promise.all([page.waitForResponse((r) => r.url().includes('liquidate')), close.click()]);
	expect(await resp.text()).toContain('"type":"success"');
	await expect(page.getByText('Liquidated.')).toBeVisible();
	await expect(page.locator('ol[aria-label="Status"] li').last()).toContainText('Closed');
	expect(await balance('petty_cash')).toBe(before + 75_000);
	expect([await onHand('Rice'), await onHand('Cooking oil'), await onHand('Dish soap'), await onHand('Garlic')]).toEqual([20_000_000, 0, 6_000, 1_000_000]);
	const exp = await sql`select e.source, e.gross_centavos::int g, e.status, v.name vendor from expenses e join vendors v on v.id = e.vendor_id where e.hotel_id = ${hotelId} order by e.gross_centavos`;
	expect(exp.map((e) => [e.source, e.g, e.status, e.vendor])).toEqual([
		['hotel', 75_000, 'paid', 'Puregold'],
		['dining', 140_000, 'paid', 'Aling Nena'],
		['dining', 210_000, 'paid', 'Puregold']
	]);
	await shot(page, '10-closed');

	// The closed PO shows its receipts and photos; each expense is linked from the receipts and the money trail.
	await expect(page.locator('img[alt^="Receipt #2"]')).toHaveCount(2);
	await expect(page.getByRole('link', { name: 'Dining expense' })).toHaveCount(4);
	await expect(page.getByRole('link', { name: 'Hotel expense' })).toHaveCount(2);

	// Figures, money trail (advance → receipts → change, buyer ends holding nothing) and activity.
	await expect(page.getByText('Spent vs estimate')).toBeVisible();
	await expect(page.getByText('under the estimate')).toBeVisible();
	const trail = page.locator('section[aria-labelledby="po-trail"]');
	await expect(trail.getByText('Cash advance handed to Juan')).toBeVisible();
	await expect(trail.getByText(/^Receipt #1 · Puregold: ₱2,850\.00 spent$/)).toBeVisible();
	await expect(trail.getByText(/^Receipt #2 · Aling Nena: ₱1,400\.00 spent$/)).toBeVisible();
	await expect(trail.getByText('Cash returned by Juan')).toBeVisible();
	await expect(trail.getByText('Settled')).toBeVisible();
	const activity = page.locator('section[aria-labelledby="po-activity"]');
	for (const a of ['Drafted the purchase order', 'Rejected the purchase order', 'Approved the purchase order', 'Handed out the cash advance', 'Liquidated and closed the purchase order'])
		await expect(activity.getByText(a, { exact: true })).toBeVisible();
	// Receipt photos: equal tiles whatever the photo's shape, and a viewer that steps through them.
	const tiles = page.getByRole('button', { name: /^View Receipt #2 photo/ });
	await expect(tiles).toHaveCount(2);
	const [a, b] = [await tiles.nth(0).boundingBox(), await tiles.nth(1).boundingBox()];
	expect([a!.width, a!.height]).toEqual([b!.width, b!.height]);
	expect(a!.height).toBeGreaterThan(a!.width);
	await tiles.first().click();
	const viewer = page.getByRole('dialog');
	await expect(viewer.getByText('Photo 1 of 2')).toBeVisible();
	await viewer.getByRole('button', { name: 'Next' }).click();
	await expect(viewer.getByText('Photo 2 of 2')).toBeVisible();
	await page.keyboard.press('ArrowRight');
	await expect(viewer.getByText('Photo 1 of 2')).toBeVisible();
	await expect(viewer.getByRole('link', { name: 'Open full size' })).toHaveAttribute('href', /\/uploads\//);
	await shot(page, '10a-photo-viewer');
	await page.keyboard.press('Escape');
	await expect(viewer).toHaveCount(0);
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll(page);
	await shot(page, '10b-closed-mobile');
	await page.setViewportSize({ width: 1280, height: 900 });

	// The expense: one amount (no VAT), where it came from, the PO's money trail with its own row marked.
	await page.getByRole('link', { name: 'Hotel expense' }).first().click();
	await expect(page.getByRole('link', { name: /^From purchase order PO-\d+$/ })).toBeVisible();
	await expect(page.getByText('Input VAT')).toHaveCount(0);
	await expect(page.getByText('Withholding')).toHaveCount(0);
	await expect(page.getByText('₱750.00', { exact: true }).first()).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Came from' })).toBeVisible();
	await expect(page.getByText('this expense')).toBeVisible();
	await expect(page.getByText('Recorded the expense').first()).toBeVisible();
	// The receipt rides beside the record on a desktop.
	const [facts, rail] = [await page.getByTestId('expense-facts').boundingBox(), await page.getByTestId('receipt-rail').boundingBox()];
	expect(rail!.x).toBeGreaterThanOrEqual(facts!.x + facts!.width);
	await expect(page.getByText(/from Juan's cash advance/)).toBeVisible();
	await page.getByRole('button', { name: /^View Receipt for/ }).first().click();
	await expect(page.getByRole('dialog').getByRole('img')).toBeVisible();
	await page.keyboard.press('Escape');
	await shot(page, '11-expense');
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll(page);
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.getByRole('link', { name: 'Stock' }).first().click();
	await page.waitForURL(/\/inventory\/movements\?item=/);
});

test('cancel after the cash went out takes the whole advance back; the list filters agree', async ({ page }) => {
	await page.goto(`/${SLUG}/management/purchase-orders/new`, { waitUntil: 'networkidle' });
	await choose(page, page.locator('[aria-label="Item 1"]'), 'Toilet paper');
	await page.getByRole('spinbutton', { name: 'Quantity of item 1' }).fill('20');
	await page.locator('#po-estimate').fill('600');
	await page.getByRole('button', { name: 'Submit for approval' }).click();
	await page.waitForURL(/\/purchase-orders\/[0-9a-f-]{36}$/);
	await page.getByRole('button', { name: 'Approve', exact: true }).click();
	await page.locator('#po-buyer').fill('Maria');
	await choose(page, page.locator('#po-from'), /^Petty Cash ·/);
	const before = await balance('petty_cash');
	await page.getByRole('button', { name: /^Hand over/ }).click();
	await expect(page.getByRole('heading', { name: 'Settle the advance' })).toBeVisible();
	expect(await balance('petty_cash')).toBe(before - 60_000);

	// Finance sees it from its own section: the tab, the dashboard, and a note on Expenses.
	await page.goto(`/${SLUG}/management/finance`, { waitUntil: 'networkidle' });
	await expect(page.getByRole('link', { name: 'Purchase orders', exact: true }).first()).toBeVisible();
	await expect(page.getByRole('link', { name: /Cash advances still out with buyers\s*1 · ₱600\.00/ })).toBeVisible();
	await shot(page, '12a-finance-dashboard');
	await page.goto(`/${SLUG}/management/finance/expenses`, { waitUntil: 'networkidle' });
	await expect(page.getByText('₱600.00 is out in 1 purchase-order cash advance.')).toBeVisible();
	// The list reads as a ledger: no VAT column, the amount clear of the description, no sideways scroll.
	await expect(page.getByText('Input VAT')).toHaveCount(0);
	await expect(page.getByRole('link', { name: /receipt photos?$/ }).first()).toBeVisible();
	// The table itself never scrolls sideways (the staff shell's own width at 1280 is a separate matter).
	const tableBox = page.locator('[data-slot="table-container"]').first();
	expect(await tableBox.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
	await shot(page, '12b-finance-expenses');
	await page.setViewportSize({ width: 390, height: 844 });
	await noSideScroll(page);
	await shot(page, '12c-finance-expenses-mobile');
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.getByRole('link', { name: 'See them' }).click();
	await expect(page.getByText('held by Maria')).toBeVisible();
	await page.getByText('held by Maria').click();
	await page.getByText('Cancel this purchase order').click();
	await expect(page.getByRole('button', { name: 'Cancel and take back ₱600.00' })).toBeDisabled();
	await choose(page, page.locator('#po-return'), 'Petty Cash');
	await page.locator('#po-cancel-reason').fill('QA: market closed');
	await page.getByRole('button', { name: 'Cancel and take back ₱600.00' }).click();
	await expect(page.getByText(/went back into Petty Cash/)).toBeVisible();
	expect(await balance('petty_cash')).toBe(before);

	await page.goto(`/${SLUG}/management/purchase-orders?show=all`, { waitUntil: 'networkidle' });
	await expect(page.locator('ul.divide-y > li')).toHaveCount(3);
	await shot(page, '12-all');
});
