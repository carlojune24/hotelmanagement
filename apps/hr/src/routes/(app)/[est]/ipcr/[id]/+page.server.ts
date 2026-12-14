import { error, fail } from '@sveltejs/kit';
import { z } from 'zod';
import { requireCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import { ipcrRights, type IpcrRights } from '$lib/ipcr';
import {
	IpcrError,
	copyLastMonth,
	decideIpcr,
	finalizeIpcr,
	getIpcr,
	ipcrActor,
	reopenIpcr,
	saveItems,
	submitIpcr,
	type ItemInput
} from '$lib/server/hr/ipcr';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

/** The IPCR and what this user may do with it; 404 when they may not even see it. */
async function load_(event: Pick<RequestEvent, 'locals' | 'params'>) {
	const est = event.locals.establishment!;
	requireCap(event.locals.user, event.locals.access, 'ipcr:read', est.id);
	const ipcr = await getIpcr(est.id, event.params.id);
	if (!ipcr) error(404, 'IPCR not found');
	const rights = ipcrRights(await ipcrActor(event.locals.user!, event.locals.access!, est.id), ipcr);
	// A manager never sees their own IPCR — it is Main HR's to write.
	if (!rights.view) error(404, 'IPCR not found');
	return { ipcr, rights };
}

export const load: PageServerLoad = async (event) => load_(event);

const score = z.union([z.literal(''), z.null(), z.coerce.number().int().min(1).max(5)]).transform((v) => (v === '' || v == null ? null : v));
const itemsSchema = z
	.array(
		z.object({
			indicator: z.string().trim().max(300),
			target: z.string().trim().max(500).default(''),
			actual: z.string().trim().max(500).default(''),
			quality: score,
			efficiency: score,
			timeliness: score,
			remarks: z.string().trim().max(300).default('')
		})
	)
	.max(20, 'Keep it to 20 targets or fewer.');

/** Items from the editor's JSON field; rows with nothing typed are dropped, a scored row needs a target. */
function readItems(raw: FormDataEntryValue | null): ItemInput[] {
	let json: unknown;
	try {
		json = JSON.parse(String(raw ?? '[]'));
	} catch {
		throw new IpcrError('Could not read the targets. Reload and try again.');
	}
	const parsed = itemsSchema.safeParse(json);
	if (!parsed.success) throw new IpcrError(parsed.error.issues[0]?.message ?? 'Check the targets.');
	const rows = parsed.data.filter(
		(i) => i.indicator || i.target || i.actual || i.remarks || i.quality || i.efficiency || i.timeliness
	);
	if (rows.some((i) => !i.indicator)) throw new IpcrError('Every row needs an output or duty filled in.');
	return rows;
}

function failure(e: unknown) {
	if (e instanceof IpcrError) return fail(400, { message: e.message });
	throw e;
}

/** Load, check the right, run, audit. Edits always save the items first so Submit never loses typing. */
async function act(
	event: RequestEvent,
	need: keyof IpcrRights,
	run: (ctx: { id: string; fd: FormData; user: { id: string; name: string } }) => Promise<string>,
	action: string
) {
	const { ipcr, rights } = await load_(event);
	if (!rights[need]) return fail(403, { message: 'You can’t do that on this IPCR.' });
	const user = { id: event.locals.user!.id, name: event.locals.user!.name };
	try {
		const fd = await event.request.formData();
		const ok = await run({ id: ipcr.id, fd, user });
		await writeAudit({
			establishmentId: ipcr.establishmentId,
			actor: event.locals.user,
			action,
			entityType: 'ipcr',
			entityId: ipcr.id,
			after: { month: ipcr.month, employeeId: ipcr.employeeId }
		});
		return { ok };
	} catch (e) {
		return failure(e);
	}
}

export const actions: Actions = {
	save: (event) =>
		act(event, 'edit', async ({ id, fd, user }) => {
			await saveItems(id, readItems(fd.get('items')), user);
			return 'Saved.';
		}, 'ipcr.save'),

	copyLast: (event) =>
		act(event, 'edit', async ({ id }) => {
			const n = await copyLastMonth(id);
			return n ? `Copied ${n} target${n === 1 ? '' : 's'} from last month.` : 'There were no targets last month to copy.';
		}, 'ipcr.copy_last'),

	submit: (event) =>
		act(event, 'submit', async ({ id, fd, user }) => {
			await saveItems(id, readItems(fd.get('items')), user);
			await submitIpcr(id);
			return 'Sent to Main HR.';
		}, 'ipcr.submit'),

	finalize: (event) =>
		act(event, 'finalize', async ({ id, fd, user }) => {
			await saveItems(id, readItems(fd.get('items')), user);
			await finalizeIpcr(id, user);
			return 'IPCR finalized.';
		}, 'ipcr.finalize'),

	approve: (event) =>
		act(event, 'decide', async ({ id, user }) => {
			await decideIpcr(id, 'approved', '', user);
			return 'IPCR approved.';
		}, 'ipcr.approved'),

	return: (event) =>
		act(event, 'decide', async ({ id, fd, user }) => {
			await decideIpcr(id, 'returned', String(fd.get('note') ?? '').slice(0, 300), user);
			return 'Sent back to the manager.';
		}, 'ipcr.returned'),

	reopen: (event) =>
		act(event, 'reopen', async ({ id, fd, user }) => {
			await reopenIpcr(id, String(fd.get('note') ?? '').slice(0, 300), user);
			return 'Reopened.';
		}, 'ipcr.reopened')
};
