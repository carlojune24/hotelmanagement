import { error } from '@sveltejs/kit';
import { requireCap, requireUser } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { getSharedYear } from '$lib/server/hr/savings-fund';
import type { PageServerLoad } from './$types';

/** The register members sign when they receive their share of a year. Main HR only; audited. */
export const load: PageServerLoad = async ({ locals, params, url }) => {
	requireUser(locals.user, url.pathname);
	requireCap(locals.user, locals.access, 'payroll:*');
	// A malformed id would be a Postgres uuid error, not a 404.
	if (!/^[0-9a-f-]{36}$/i.test(params.yearId)) error(404, 'Not found');
	const org = await getOrganization();
	const shared = await getSharedYear(org.id, params.yearId);
	if (!shared) error(404, 'Not found');
	await writeAudit({ actor: locals.user, action: 'savings.register_print', entityType: 'savings_year', entityId: shared.year.id });
	return { company: org.name, ...shared };
};
