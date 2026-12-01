import { error } from '@sveltejs/kit';
import { z } from 'zod';
import { requireAnyCap } from '$lib/server/auth/rbac';
import { getExpense } from '$lib/server/finance/expenses';
import { movementsForSource } from '$lib/server/finance/cash';
import { auditForEntities } from '$lib/server/audit';
import { restockForExpense } from '$lib/server/stock';
import { purchaseForExpense, purchaseTrail } from '$lib/server/purchase-orders';
import { movementStep } from '$lib/money-trail';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params }) => {
	requireAnyCap(locals.user, locals.role, ['finance:read', 'expense:read']);
	const hotel = locals.hotel!;
	// A malformed id would make Postgres throw on the uuid cast; treat it as not found.
	if (!z.string().uuid().safeParse(params.id).success) error(404, 'Expense not found');
	const expense = await getExpense(hotel.id, params.id);
	if (!expense) error(404, 'Expense not found');
	// An expense made by an old Inventory restock, or by liquidating a purchase order, links back to it.
	const [restock, purchase] = await Promise.all([restockForExpense(hotel.id, params.id), purchaseForExpense(hotel.id, params.id)]);
	// A PO expense was paid from the buyer's advance, so its money trail is the PO's; any other is its own payment.
	const { steps, activity } = purchase
		? await purchaseTrail(hotel.id, purchase.id)
		: await Promise.all([movementsForSource(hotel.id, 'expense', [params.id]), auditForEntities(hotel.id, [{ type: 'expense', id: params.id }])]).then(
				([moves, activity]) => ({ steps: moves.map((m) => movementStep(m)), activity })
			);
	return { expense, restock, purchase, steps, activity, timezone: hotel.timezone };
};
