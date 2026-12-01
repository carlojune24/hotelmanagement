import { requireAnyCap } from '$lib/server/auth/rbac';
import { roleCan } from '$lib/authz';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
	requireAnyCap(locals.user, locals.role, ['finance:read', 'expense:read']);
	const role = locals.role;
	const isAdmin = locals.user?.isPlatformAdmin ?? false;
	const can = (cap: string) => isAdmin || (role ? roleCan(role.capabilities, cap) : false);

	return {
		finance: {
			// Expense-only accounts (a bookkeeper) get the Expenses + PO tabs and nothing else of Finance.
			canFinance: can('finance:read'),
			canWrite: can('finance:write'),
			canExpense: can('expense:create') || can('expense:read'),
			canReceivable: can('receivable:write'),
			canDayClose: can('dayclose:run'),
			canAdmin: can('hotel:admin'),
			canShift: can('shift:write'),
			// Approving POs / handing out their cash — the PO section lives outside Finance, the tab links there.
			canPo: can('expense:approve') || can('expense:pay')
		}
	};
};
