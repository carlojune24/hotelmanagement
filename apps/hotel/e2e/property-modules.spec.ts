import { expect, test, type Page } from 'playwright/test';
import { sql } from './db';
import { SLUG } from './helpers';

/**
 * Hotel / Hotel + dining / Restaurant (config.modules). The platform admin switches the seeded hotel's
 * type on /admin/hotels/{id}; the guest site and staff sidebar follow. Every test switches it back to
 * "Hotel + dining" afterwards, so the rest of the suite still sees a full hotel.
 */

const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL ?? 'admin@example.com';
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD ?? 'admin12345';

async function adminLogin(page: Page) {
	await page.goto(`/${SLUG}/management/login`);
	await page.locator('input[name="email"]').fill(ADMIN_EMAIL);
	await page.locator('input[name="password"]').fill(ADMIN_PASSWORD);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await expect(page).not.toHaveURL(/\/management\/login/);
}

async function setKind(page: Page, label: string) {
	const [{ id }] = await sql<{ id: string }[]>`select id from hotels where slug = ${SLUG}`;
	await page.goto(`/admin/hotels/${id}`);
	const btn = page.getByRole('button', { name: label, exact: true });
	if (await btn.isEnabled()) {
		await btn.click();
		// Turning rooms off with live bookings asks once more.
		const again = page.getByRole('button', { name: 'Switch anyway' });
		await expect(btn.or(again).first()).toBeVisible();
		if (await again.isVisible()) await again.click();
		await expect(btn).toBeDisabled();
	}
}

test.beforeEach(async ({ page }) => adminLogin(page));
test.afterEach(async ({ page }) => setKind(page, 'Hotel + dining'));

test('a restaurant leads with its menu and has no rooms anywhere', async ({ page }) => {
	await setKind(page, 'Restaurant (dining only)');

	await page.goto(`/${SLUG}`);
	const nav = page.getByRole('navigation', { name: 'Main' });
	await expect(nav.getByRole('link', { name: 'Rooms', exact: true })).toHaveCount(0);
	await expect(nav.getByRole('link', { name: 'Menu', exact: true })).toBeVisible();
	await expect(nav.getByRole('link', { name: 'Book now' })).toHaveCount(0);
	await expect(page.locator('#menu')).toBeVisible();
	await expect(page.locator('#rooms')).toHaveCount(0);
	await expect(page.locator('#search')).toHaveCount(0);

	// Room pages are gone; dining pages stay.
	for (const path of ['dates', 'rooms', 'meetings-events']) {
		const res = await page.goto(`/${SLUG}/${path}`);
		expect(res?.status(), path).toBe(404);
	}
	// /dining is the home menu on a restaurant.
	await page.goto(`/${SLUG}/dining`);
	await expect(page).toHaveURL(new RegExp(`/${SLUG}/?#menu$`));

	// Staff: the dashboard sends to Dining; no front desk or housekeeping.
	await page.goto(`/${SLUG}/management/dashboard`);
	await expect(page).toHaveURL(new RegExp(`/${SLUG}/management/dining`));
	const sidebar = page.locator('[data-sidebar="sidebar"]');
	await expect(sidebar.getByRole('link', { name: 'Front desk' })).toHaveCount(0);
	await expect(sidebar.getByRole('link', { name: 'Housekeeping' })).toHaveCount(0);
	await expect(sidebar.getByRole('link', { name: 'Dining' })).toBeVisible();
	expect((await page.goto(`/${SLUG}/management/front-desk`))?.status()).toBe(404);
	expect((await page.goto(`/${SLUG}/management/finance/ota`))?.status()).toBe(404);
	await page.goto(`/${SLUG}/management/finance`);
	await expect(page.getByRole('link', { name: 'OTA payouts' })).toHaveCount(0);
});

test('a hotel without dining hides every dining page', async ({ page }) => {
	await setKind(page, 'Hotel (rooms only)');

	await page.goto(`/${SLUG}`);
	const nav = page.getByRole('navigation', { name: 'Main' });
	await expect(nav.getByRole('link', { name: 'Dining', exact: true })).toHaveCount(0);
	await expect(nav.getByRole('link', { name: 'Book now' })).toBeVisible();
	expect((await page.goto(`/${SLUG}/dining`))?.status()).toBe(404);
	expect((await page.goto(`/${SLUG}/management/dining`))?.status()).toBe(404);
	expect((await page.goto(`/${SLUG}/management/dashboard`))?.status()).toBe(200);
});

test('hotel + dining is unchanged', async ({ page }) => {
	await page.goto(`/${SLUG}`);
	const nav = page.getByRole('navigation', { name: 'Main' });
	await expect(nav.getByRole('link', { name: 'Rooms', exact: true })).toBeVisible();
	await expect(nav.getByRole('link', { name: 'Book now' })).toBeVisible();
	expect((await page.goto(`/${SLUG}/dates`))?.status()).toBe(200);
});
