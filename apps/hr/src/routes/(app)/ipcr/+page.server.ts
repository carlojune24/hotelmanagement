import { requireCap } from '$lib/server/auth/rbac';
import { businessDateFor } from '$lib/server/time';
import { companyBoard, monthRe } from '$lib/server/hr/ipcr';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
	// Company-wide on purpose: this is Main HR's (and the owner's) view across every establishment.
	requireCap(locals.user, locals.access, 'ipcr:read');
	const m = url.searchParams.get('month');
	const month = m && monthRe.test(m) ? m : businessDateFor('Asia/Manila').slice(0, 7);
	return { month, board: await companyBoard(month) };
};
