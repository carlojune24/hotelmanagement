import { error, redirect } from '@sveltejs/kit';
import { roleCan } from '$lib/authz';
import type { LayoutServerLoad } from './$types';

/** Inventory drafts and liquidates; Finance approves (`expense:approve`) and hands out / takes back cash (`expense:pay`). */
export const load: LayoutServerLoad = async ({ locals, url }) => {
	if (!locals.user) redirect(302, `/auth/login?next=${encodeURIComponent(url.pathname)}`);
	const can = (cap: string) => locals.user!.isPlatformAdmin || (locals.role ? roleCan(locals.role.capabilities, cap) : false);
	const poCaps = { canDraft: can('inventory:write'), canApprove: can('expense:approve'), canPay: can('expense:pay'), canManageItems: can('inventory:manage') };
	if (!poCaps.canDraft && !poCaps.canApprove && !poCaps.canPay) error(403, 'You do not have access to purchase orders');
	return { poCaps };
};
