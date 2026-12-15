import { redirect } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

/** A restaurant's menu is its home page: send /dining there rather than show it twice. */
export const load: PageServerLoad = ({ locals, url }) => {
	if (!locals.hotel!.modules.rooms) redirect(302, `${url.pathname.replace(/\/dining\/?$/, '') || '/'}#menu`);
};
