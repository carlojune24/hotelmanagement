import { listPurchaseOrders } from '$lib/server/purchase-orders';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
	// shortcut: newest 300 POs, filtered in the browser, no paging; add server paging once a hotel outgrows it.
	return { orders: await listPurchaseOrders(locals.hotel!.id) };
};
