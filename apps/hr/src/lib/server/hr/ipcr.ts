import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { db } from '$lib/server/db/index';
import {
	employeeAssignments,
	employees,
	establishmentMemberships,
	establishments,
	ipcrItems,
	ipcrs,
	users
} from '$lib/server/db/schema/index';
import { monthBounds } from '$lib/roster';
import { finalRating, prevMonth, submitBlocker, type IpcrStatus } from '$lib/ipcr';
import { roleCan } from '$lib/authz';

export class IpcrError extends Error {}

export const monthRe = /^\d{4}-(0[1-9]|1[0-2])$/;
const firstOf = (month: string) => `${month}-01`;

export interface ItemInput {
	indicator: string;
	target: string;
	actual: string;
	quality: number | null;
	efficiency: number | null;
	timeliness: number | null;
	remarks: string;
}

/** Employee ids at `establishmentId` whose login is a business manager there: Main HR rates their IPCR. */
export async function managerEmployeeIds(establishmentId: string): Promise<Set<string>> {
	const rows = await db
		.select({ employeeId: users.employeeId })
		.from(users)
		.innerJoin(establishmentMemberships, eq(establishmentMemberships.userId, users.id))
		.where(
			and(
				eq(establishmentMemberships.establishmentId, establishmentId),
				eq(establishmentMemberships.role, 'business_manager'),
				sql`${users.employeeId} is not null`
			)
		);
	return new Set(rows.map((r) => r.employeeId!));
}

/** The employee record linked to a login, if any. */
export async function selfEmployeeId(userId: string): Promise<string | null> {
	const [row] = await db.select({ id: users.employeeId }).from(users).where(eq(users.id, userId));
	return row?.id ?? null;
}

/** Everyone assigned to the establishment at any point in the month (one row each), plus their IPCR. */
export async function listMonth(establishmentId: string, month: string) {
	const { start, end } = monthBounds(firstOf(month));
	const assigned = await db
		.select({
			employeeId: employees.id,
			name: sql<string>`${employees.lastName} || ', ' || ${employees.firstName}`,
			position: employeeAssignments.position,
			startDate: employeeAssignments.startDate
		})
		.from(employeeAssignments)
		.innerJoin(employees, eq(employees.id, employeeAssignments.employeeId))
		.where(
			and(
				eq(employeeAssignments.establishmentId, establishmentId),
				lte(employeeAssignments.startDate, end),
				or(isNull(employeeAssignments.endDate), gte(employeeAssignments.endDate, start)),
				isNull(employees.deletedAt)
			)
		)
		.orderBy(desc(employeeAssignments.startDate));

	const people = new Map<string, (typeof assigned)[number]>();
	for (const a of assigned) if (!people.has(a.employeeId)) people.set(a.employeeId, a);

	const [rows, managers] = await Promise.all([
		db
			.select()
			.from(ipcrs)
			.where(and(eq(ipcrs.establishmentId, establishmentId), eq(ipcrs.month, start))),
		managerEmployeeIds(establishmentId)
	]);
	const items = rows.length
		? await db.select().from(ipcrItems).where(inArray(ipcrItems.ipcrId, rows.map((r) => r.id)))
		: [];

	return [...people.values()]
		.map((p) => {
			const ipcr = rows.find((r) => r.employeeId === p.employeeId);
			const mine = ipcr ? items.filter((i) => i.ipcrId === ipcr.id) : [];
			return {
				employeeId: p.employeeId,
				name: p.name,
				position: ipcr?.position || p.position,
				ipcrId: ipcr?.id ?? null,
				status: (ipcr?.status ?? null) as IpcrStatus | null,
				targets: mine.length,
				rating: finalRating(mine),
				mainHrRates: managers.has(p.employeeId)
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

export type IpcrRow = Awaited<ReturnType<typeof listMonth>>[number];

/** Get (or create) the employee's IPCR for the month. The employee must be assigned there that month. */
export async function startIpcr(establishmentId: string, employeeId: string, month: string): Promise<string> {
	if (!monthRe.test(month)) throw new IpcrError('Pick a month.');
	const person = (await listMonth(establishmentId, month)).find((p) => p.employeeId === employeeId);
	if (!person) throw new IpcrError('That person was not assigned here that month.');
	if (person.ipcrId) return person.ipcrId;
	await db
		.insert(ipcrs)
		.values({ establishmentId, employeeId, month: firstOf(month), position: person.position })
		.onConflictDoNothing();
	const [row] = await db
		.select({ id: ipcrs.id })
		.from(ipcrs)
		.where(and(eq(ipcrs.establishmentId, establishmentId), eq(ipcrs.employeeId, employeeId), eq(ipcrs.month, firstOf(month))));
	return row!.id;
}

/** One IPCR with its items and names, scoped to the establishment. */
export async function getIpcr(establishmentId: string, id: string) {
	const [row] = await db
		.select({
			ipcr: ipcrs,
			employeeName: sql<string>`${employees.firstName} || ' ' || ${employees.lastName}`,
			establishmentName: sql<string>`coalesce(${establishments.legalName}, ${establishments.name})`
		})
		.from(ipcrs)
		.innerJoin(employees, eq(employees.id, ipcrs.employeeId))
		.innerJoin(establishments, eq(establishments.id, ipcrs.establishmentId))
		.where(and(eq(ipcrs.establishmentId, establishmentId), eq(ipcrs.id, id)));
	if (!row) return null;
	const items = await db.select().from(ipcrItems).where(eq(ipcrItems.ipcrId, id)).orderBy(asc(ipcrItems.sort));
	const managers = await managerEmployeeIds(establishmentId);
	return {
		...row.ipcr,
		status: row.ipcr.status as IpcrStatus,
		month: row.ipcr.month.slice(0, 7),
		employeeName: row.employeeName,
		establishmentName: row.establishmentName,
		mainHrRates: managers.has(row.ipcr.employeeId),
		items
	};
}

export type IpcrDetail = NonNullable<Awaited<ReturnType<typeof getIpcr>>>;

const editable = inArray(ipcrs.status, ['draft', 'returned']);

/** Replace all items on an open IPCR and record who rated it. */
export async function saveItems(id: string, items: ItemInput[], user: { id: string; name: string }) {
	if (items.length > 20) throw new IpcrError('Keep it to 20 targets or fewer.');
	await db.transaction(async (tx) => {
		const [row] = await tx
			.update(ipcrs)
			.set({ ratedByUserId: user.id, ratedByName: user.name, updatedAt: new Date() })
			.where(and(eq(ipcrs.id, id), editable))
			.returning({ id: ipcrs.id });
		if (!row) throw new IpcrError('This IPCR is no longer open for changes.');
		await tx.delete(ipcrItems).where(eq(ipcrItems.ipcrId, id));
		if (items.length) await tx.insert(ipcrItems).values(items.map((i, sort) => ({ ...i, ipcrId: id, sort })));
	});
}

/** Copy last month's targets (not results or scores) onto an IPCR that has none. Returns how many. */
export async function copyLastMonth(id: string): Promise<number> {
	const [cur] = await db.select().from(ipcrs).where(eq(ipcrs.id, id));
	if (!cur || !['draft', 'returned'].includes(cur.status)) throw new IpcrError('This IPCR is no longer open for changes.');
	const [have] = await db.select({ n: sql<number>`count(*)::int` }).from(ipcrItems).where(eq(ipcrItems.ipcrId, id));
	if ((have?.n ?? 0) > 0) throw new IpcrError('This month already has targets.');
	const [prev] = await db
		.select({ id: ipcrs.id })
		.from(ipcrs)
		.where(
			and(
				eq(ipcrs.establishmentId, cur.establishmentId),
				eq(ipcrs.employeeId, cur.employeeId),
				eq(ipcrs.month, firstOf(prevMonth(cur.month.slice(0, 7))))
			)
		);
	if (!prev) return 0;
	const src = await db.select().from(ipcrItems).where(eq(ipcrItems.ipcrId, prev.id)).orderBy(asc(ipcrItems.sort));
	if (src.length) {
		await db
			.insert(ipcrItems)
			.values(src.map((s) => ({ ipcrId: id, sort: s.sort, indicator: s.indicator, target: s.target })));
	}
	return src.length;
}

/**
 * For everyone the manager rates (not managers, not `skipEmployeeId`) who has no targets this month,
 * copy last month's. Returns how many people got targets.
 */
export async function copyLastMonthToAll(establishmentId: string, month: string, skipEmployeeId: string | null) {
	const rows = await listMonth(establishmentId, month);
	let done = 0;
	for (const r of rows) {
		if (r.targets > 0 || r.mainHrRates || r.employeeId === skipEmployeeId) continue;
		if (r.status && !['draft', 'returned'].includes(r.status)) continue;
		const id = r.ipcrId ?? (await startIpcr(establishmentId, r.employeeId, month));
		if ((await copyLastMonth(id)) > 0) done++;
	}
	return done;
}

/** Manager sends a fully scored IPCR to Main HR. */
export async function submitIpcr(id: string) {
	const items = await db.select().from(ipcrItems).where(eq(ipcrItems.ipcrId, id));
	const why = submitBlocker(items);
	if (why) throw new IpcrError(why);
	const [row] = await db
		.update(ipcrs)
		.set({ status: 'submitted', submittedAt: new Date(), returnNote: null, updatedAt: new Date() })
		.where(and(eq(ipcrs.id, id), editable))
		.returning();
	if (!row) throw new IpcrError('This IPCR is no longer open for changes.');
	return row;
}

/** Main HR: approve a manager's own IPCR they wrote and rated, in one step. */
export async function finalizeIpcr(id: string, user: { id: string; name: string }) {
	const items = await db.select().from(ipcrItems).where(eq(ipcrItems.ipcrId, id));
	const why = submitBlocker(items);
	if (why) throw new IpcrError(why.replace('submitting', 'finalizing'));
	const now = new Date();
	const [row] = await db
		.update(ipcrs)
		.set({ status: 'approved', submittedAt: now, decidedAt: now, decidedByUserId: user.id, decidedByName: user.name, updatedAt: now })
		.where(and(eq(ipcrs.id, id), editable))
		.returning();
	if (!row) throw new IpcrError('This IPCR is no longer open for changes.');
	return row;
}

/** Main HR: approve or return a submitted IPCR. Returning needs a note. */
export async function decideIpcr(id: string, decision: 'approved' | 'returned', note: string, user: { id: string; name: string }) {
	if (decision === 'returned' && !note.trim()) throw new IpcrError('Say what needs fixing so the manager knows.');
	const [row] = await db
		.update(ipcrs)
		.set({
			status: decision,
			decidedAt: new Date(),
			decidedByUserId: user.id,
			decidedByName: user.name,
			returnNote: decision === 'returned' ? note.trim() : null,
			updatedAt: new Date()
		})
		.where(and(eq(ipcrs.id, id), eq(ipcrs.status, 'submitted')))
		.returning();
	if (!row) throw new IpcrError('That IPCR is no longer waiting for a decision.');
	return row;
}

/** Main HR: send an approved IPCR back to whoever rates it, to fix and send again. Needs a reason. */
export async function reopenIpcr(id: string, note: string, user: { id: string; name: string }) {
	if (!note.trim()) throw new IpcrError('Say why it is being reopened.');
	const [row] = await db
		.update(ipcrs)
		.set({
			status: 'returned',
			decidedAt: new Date(),
			decidedByUserId: user.id,
			decidedByName: user.name,
			returnNote: note.trim(),
			updatedAt: new Date()
		})
		.where(and(eq(ipcrs.id, id), eq(ipcrs.status, 'approved')))
		.returning();
	if (!row) throw new IpcrError('Only an approved IPCR can be reopened.');
	return row;
}

/** Submitted IPCRs across the company, oldest first — for the Approvals inbox. */
export async function listSubmittedIpcrs() {
	return db
		.select({
			id: ipcrs.id,
			establishmentName: establishments.name,
			establishmentSlug: establishments.slug,
			person: sql<string>`${employees.lastName} || ', ' || ${employees.firstName}`,
			month: sql<string>`to_char(${ipcrs.month}, 'YYYY-MM')`,
			ratedBy: ipcrs.ratedByName,
			submittedAt: ipcrs.submittedAt
		})
		.from(ipcrs)
		.innerJoin(establishments, eq(establishments.id, ipcrs.establishmentId))
		.innerJoin(employees, eq(employees.id, ipcrs.employeeId))
		.where(eq(ipcrs.status, 'submitted'))
		.orderBy(asc(ipcrs.submittedAt));
}

/** Company view for one month: per-establishment counts, plus every manager's own IPCR. */
export async function companyBoard(month: string) {
	const ests = await db
		.select({ id: establishments.id, name: establishments.name, slug: establishments.slug })
		.from(establishments)
		.where(eq(establishments.status, 'active'))
		.orderBy(asc(establishments.name));
	const boards = await Promise.all(
		ests.map(async (e) => {
			const rows = await listMonth(e.id, month);
			const count = (f: (r: IpcrRow) => boolean) => rows.filter(f).length;
			return {
				...e,
				people: rows.length,
				noTargets: count((r) => r.targets === 0),
				submitted: count((r) => r.status === 'submitted'),
				approved: count((r) => r.status === 'approved'),
				managers: rows.filter((r) => r.mainHrRates)
			};
		})
	);
	return boards;
}

/** Who is acting, for `ipcrRights`. Main HR = can decide approvals org-wide (or the system admin). */
export async function ipcrActor(
	user: { id: string; isSystemAdmin: boolean },
	access: { orgCaps: string[]; establishments: Record<string, string[]> },
	establishmentId: string
) {
	const isMainHr = user.isSystemAdmin || roleCan(access.orgCaps, 'approval:*');
	return {
		isMainHr,
		isManagerHere: !isMainHr && roleCan(access.establishments[establishmentId] ?? [], 'ipcr:write'),
		selfEmployeeId: await selfEmployeeId(user.id)
	};
}
