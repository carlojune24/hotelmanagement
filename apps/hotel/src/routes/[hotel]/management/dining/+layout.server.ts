import { roleCan } from '$lib/authz';
import { requireCap } from '$lib/server/auth/rbac';
import { listServiceAlerts } from '$lib/server/dining-orders';
import { diningDiscountRates } from '$lib/server/dining';
import { countUnreadDiningMessages } from '$lib/server/dining-messages';
import { listDiningPromos } from '$lib/server/promo-codes';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, depends }) => {
	// Refreshed with the Orders board's own polling, and by the layout's own alert poll, so the
	// tab badges stay current on every Dining tab.
	depends('app:dining-orders');
	depends('app:dining-alerts');
	requireCap(locals.user, locals.role, 'dining:read');
	const can = (cap: string) =>
		!!locals.user?.isPlatformAdmin || (!!locals.role && roleCan(locals.role.capabilities, cap));
	const [alerts, unreadMessages, promos] = await Promise.all([
		listServiceAlerts(locals.hotel!.id),
		countUnreadDiningMessages(locals.hotel!.id),
		can('promo:apply') ? listDiningPromos(locals.hotel!.id) : Promise.resolve([])
	]);
	return {
		canManageMenu: can('dining:manage') || can('hotel:admin'),
		/** The dining register's own off-menu till, separate from taking orders. */
		canSell: can('dining:sell'),
		canEditSettings: can('hotel:admin'),
		/** Dining's own till: its own `dining:shift`, or the hotel-wide `shift:write`. */
		canRunDrawer: can('dining:shift') || can('shift:write'),
		/** Table-QR orders waiting for a waiter, shown as a badge on the Orders tab. */
		awaitingAcceptance: alerts.qrWaiting.length,
		/** Guest messages nobody has opened yet, shown as a badge on the Messages tab. */
		unreadMessages,
		/** Food the kitchen has finished and nobody has served yet, and QR orders to accept. */
		alerts,
		/** What the Settle dialog offers (Dining settings → Discounts). */
		discountRates: diningDiscountRates(locals.hotel!.config),
		/** Promo codes this person may apply at settle (`promo:apply`; Dining or Both, active, in dates). */
		diningPromos: promos
	};
};
