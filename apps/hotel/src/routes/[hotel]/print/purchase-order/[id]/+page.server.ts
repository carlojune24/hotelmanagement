import { error, redirect } from '@sveltejs/kit';
import { roleCan } from '$lib/authz';
import { getPurchaseOrder } from '$lib/server/purchase-orders';
import type { PageServerLoad } from './$types';

/** The buyer's list for a purchase order. Same people as the PO pages; only once Finance has approved it. */
export const load: PageServerLoad = async ({ locals, params, url }) => {
	if (!locals.user) redirect(302, `/auth/login?next=${encodeURIComponent(url.pathname)}`);
	const can = (cap: string) => locals.user!.isPlatformAdmin || (locals.role ? roleCan(locals.role.capabilities, cap) : false);
	if (!can('inventory:write') && !can('expense:approve') && !can('expense:pay')) error(403, 'You do not have access to purchase orders');
	const found = await getPurchaseOrder(locals.hotel!.id, params.id);
	if (!found) error(404, 'Purchase order not found');
	// Nothing goes to the market before Finance says yes.
	if (!['approved', 'cash_out', 'closed'].includes(found.po.status)) error(409, `${found.code} isn't approved yet, so it can't be printed.`);
	return { ...found, hotelName: locals.hotel!.name, timezone: locals.hotel!.timezone, printedAt: new Date().toISOString() };
};
