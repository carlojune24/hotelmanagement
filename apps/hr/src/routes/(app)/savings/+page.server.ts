import { fail } from '@sveltejs/kit';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { getOrganization } from '$lib/server/establishments';
import { businessDateFor } from '$lib/server/time';
import {
	MEMBER_FILTERS,
	SavingsError,
	addMember,
	editMember,
	eligibleEmployees,
	filterMembers,
	getSavingsSettings,
	listEntries,
	listMembers,
	memberEditSchema,
	memberFormSchema,
	memberState,
	memberStatusSchema,
	reachMonth,
	savedInYear,
	savingsHistory,
	setMemberStatus,
	shortSavings
} from '$lib/server/hr/savings';
import type { Actions, PageServerLoad } from './$types';

const TZ = 'Asia/Manila';
const PAGE_SIZES = [10, 25, 50, 100];

export const load: PageServerLoad = async ({ locals, url }) => {
	requireCap(locals.user, locals.access, 'payroll:*');
	const org = await getOrganization();
	const today = businessDateFor(TZ);
	const thisMonth = today.slice(0, 7);
	const sp = url.searchParams;
	const state = MEMBER_FILTERS.find((k) => k === sp.get('state')) ?? 'all';
	const q = (sp.get('q') ?? '').trim().slice(0, 60);
	const size = Number(sp.get('size'));
	const pageSize = PAGE_SIZES.includes(size) ? size : 10;

	const [members, settings, people, savedThisYear] = await Promise.all([
		listMembers(org.id),
		getSavingsSettings(org.id),
		eligibleEmployees(org.id),
		savedInYear(org.id, today.slice(0, 4))
	]);
	const target = settings.targetCentavos;
	const matches = filterMembers(members, { state, q, target });
	const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
	const page = Math.min(Math.max(1, Math.trunc(Number(sp.get('page'))) || 1), pageCount);
	const pageRows = matches.slice((page - 1) * pageSize, page * pageSize);
	const openMember = members.find((m) => m.id === sp.get('member')) ?? null;
	const [short, history, entries] = await Promise.all([
		shortSavings(pageRows.map((m) => m.id)),
		openMember ? savingsHistory(openMember.id) : Promise.resolve([]),
		openMember ? listEntries(openMember.id) : Promise.resolve([])
	]);

	const toRow = (m: (typeof members)[number]) => {
		const s = memberState(m, target);
		return {
			id: m.id,
			employeeName: m.employeeName,
			employeeNo: m.employeeNo,
			separated: m.employeeStatus === 'separated',
			separationId: m.separationId,
			monthly: m.monthlyCentavos,
			startPeriod: m.startPeriod,
			consentOn: m.consentOn,
			status: m.status as 'active' | 'stopped',
			statusNote: m.statusNote,
			state: s,
			opening: m.openingCentavos,
			saved: m.savedCentavos,
			balance: m.balanceCentavos,
			reaches:
				s === 'saving'
					? reachMonth({
							balance: m.balanceCentavos,
							target,
							monthly: m.monthlyCentavos,
							from: m.startPeriod > thisMonth ? m.startPeriod : thisMonth
						})
					: null,
			short: short.get(m.id) ?? null
		};
	};
	const states = members.map((m) => memberState(m, target));
	return {
		members: pageRows.map(toRow),
		openMember: openMember ? toRow(openMember) : null,
		history,
		entries,
		people,
		target,
		summary: {
			fund: members.reduce((t, m) => t + m.balanceCentavos, 0),
			savedThisYear,
			members: members.length,
			complete: states.filter((s) => s === 'complete').length,
			leftCount: members.filter((m) => m.employeeStatus === 'separated' && m.balanceCentavos > 0).length,
			leftAmount: members.filter((m) => m.employeeStatus === 'separated').reduce((t, m) => t + m.balanceCentavos, 0)
		},
		params: { q, state },
		page,
		pageCount,
		pageSize,
		pageSizes: PAGE_SIZES,
		total: matches.length,
		thisMonth,
		today
	};
};

const fd = async (request: Request) => Object.fromEntries(await request.formData());

export const actions: Actions = {
	add: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberFormSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the member details.' });
		try {
			const org = await getOrganization();
			const { member, openingCentavos } = await addMember(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.member_add',
				entityType: 'savings_member',
				entityId: member.id,
				after: {
					employeeId: member.employeeId,
					monthlyCentavos: member.monthlyCentavos,
					openingCentavos,
					startPeriod: member.startPeriod,
					consentOn: member.consentOn
				}
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Member added. Savings start with the next payroll you generate.' };
	},

	edit: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberEditSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the amounts.' });
		try {
			const org = await getOrganization();
			const { before, after, openingBefore, openingAfter } = await editMember(org.id, parsed.data, locals.user!.id);
			await writeAudit({
				actor: locals.user,
				action: 'savings.member_edit',
				entityType: 'savings_member',
				entityId: after.id,
				before: {
					monthlyCentavos: before.monthlyCentavos,
					openingCentavos: openingBefore,
					startPeriod: before.startPeriod,
					consentOn: before.consentOn
				},
				after: {
					monthlyCentavos: after.monthlyCentavos,
					openingCentavos: openingAfter,
					startPeriod: after.startPeriod,
					consentOn: after.consentOn
				}
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return { ok: 'Saved. Regenerate any draft payroll to pick up the change.' };
	},

	status: async ({ request, locals }) => {
		requireCap(locals.user, locals.access, 'payroll:*');
		const parsed = memberStatusSchema.safeParse(await fd(request));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Check the reason.' });
		try {
			const org = await getOrganization();
			const member = await setMemberStatus(org.id, parsed.data);
			await writeAudit({
				actor: locals.user,
				action: `savings.member_${member.status}`,
				entityType: 'savings_member',
				entityId: member.id,
				after: { status: member.status, note: member.statusNote }
			});
		} catch (e) {
			if (e instanceof SavingsError) return fail(400, { error: e.message });
			throw e;
		}
		return {
			ok:
				parsed.data.to === 'stopped'
					? 'Saving stopped. Regenerate any draft payroll to apply it.'
					: 'Saving resumed. Regenerate any draft payroll to apply it.'
		};
	}
};
