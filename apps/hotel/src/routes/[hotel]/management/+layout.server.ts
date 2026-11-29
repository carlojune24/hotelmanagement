import { redirect } from '@sveltejs/kit';
import { requireHotelRole, roleCan } from '$lib/server/auth/rbac';
import { NO_BADGES, listDiningBadges } from '$lib/server/dining-badges';
import { countUnreadGuestMessages } from '$lib/server/guest-messages';
import { countUpcomingReservations } from '$lib/server/reservations';
import { countSupportAttention } from '$lib/server/support-chat';
import { countLowStock } from '$lib/server/stock';
import { countPurchaseAttention } from '$lib/server/purchase-orders';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals, url, route, params, depends }) => {
	// The hotel-scoped login page lives inside this same route tree — it must never be
	// gated by the very guard it exists to satisfy, or an unauthenticated visitor could
	// never reach it (an infinite redirect back to itself).
	if (route.id === '/[hotel]/management/login') {
		return {
			user: locals.user,
			hotel: locals.hotel,
			role: locals.role,
			lowStockCount: 0,
			purchaseBadge: 0,
			unreadMessageCount: 0,
			upcomingReservationCount: 0,
			supportBadge: 0,
			badges: NO_BADGES
		};
	}

	if (!locals.user) {
		// On a hotel's custom domain `reroute` maps `/management/...` back to `/{slug}/management/...`
		// internally, so the redirect stays slug-free and the slug never shows in the URL bar.
		const prefix = locals.isCustomDomain ? '' : `/${params.hotel}`;
		redirect(302, `${prefix}/management/login?next=${encodeURIComponent(url.pathname)}`);
	}

	// Any hotel role (or platform admin) may enter the staff shell; per-area
	// guards refine this in later phases.
	requireHotelRole(locals.user, locals.role);

	depends('app:guest-messages');
	const canSeeMessages =
		locals.user.isPlatformAdmin ||
		(locals.role ? roleCan(locals.role.capabilities, 'booking:read') : false);
	const unreadMessageCount = canSeeMessages ? await countUnreadGuestMessages(locals.hotel!.id) : 0;

	// Same polled invalidation as the unread-messages badge, so both stay fresh together.
	const upcomingReservationCount = canSeeMessages
		? await countUpcomingReservations(locals.hotel!.id)
		: 0;

	// The number bubbles on the Dining and Kitchen tabs and sidebar items: work waiting that staff
	// would otherwise only find by opening each tab. Counted only for roles that may see that work.
	depends('app:staff-badges');
	const can = (cap: string) =>
		locals.user!.isPlatformAdmin || (locals.role ? roleCan(locals.role.capabilities, cap) : false);
	const badges = await listDiningBadges(locals.hotel!.id, {
		dining: can('dining:read'),
		kitchen: can('kitchen:read')
	});

	// Guest chats waiting for an agent, plus this agent's live chats with an unread guest message.
	const supportAttention = can('support:read')
		? await countSupportAttention(locals.hotel!.id, locals.user.id)
		: { queued: 0, unreadMine: 0 };

	// Stock items low or below zero, for the Inventory sidebar item.
	const lowStockCount = can('inventory:read') ? await countLowStock(locals.hotel!.id) : 0;
	// POs waiting for approval (approvers), plus cash advances out 2+ days (whoever hands out or holds the cash).
	const purchaseBadge = await countPurchaseAttention(locals.hotel!.id, {
		approve: can('expense:approve'),
		watchAdvances: can('expense:pay') || can('inventory:write')
	});

	return {
		user: locals.user,
		hotel: locals.hotel,
		role: locals.role,
		lowStockCount,
		purchaseBadge,
		unreadMessageCount,
		upcomingReservationCount,
		supportBadge: supportAttention.queued + supportAttention.unreadMine,
		badges
	};
};
