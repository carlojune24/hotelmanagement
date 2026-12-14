<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from 'svelte-sonner';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import XIcon from '@lucide/svelte/icons/x';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import { Badge, type BadgeVariant } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { IPCR_STATUS_LABEL, adjective, finalRating, itemAverage, monthLabel, submitBlocker } from '$lib/ipcr';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type Item = {
		indicator: string;
		target: string;
		actual: string;
		quality: number | null;
		efficiency: number | null;
		timeliness: number | null;
		remarks: string;
	};
	const blank = (): Item => ({ indicator: '', target: '', actual: '', quality: null, efficiency: null, timeliness: null, remarks: '' });
	const fromData = (): Item[] =>
		data.ipcr.items.map((i) => ({
			indicator: i.indicator,
			target: i.target,
			actual: i.actual,
			quality: i.quality,
			efficiency: i.efficiency,
			timeliness: i.timeliness,
			remarks: i.remarks
		}));

	let items = $state<Item[]>(fromData());
	let busy = $state(false);
	let note = $state('');
	// Reload from the server after every action (copy, save, decide) so what's shown is what's stored.
	$effect(() => {
		data.ipcr;
		items = fromData();
		if (items.length === 0 && data.rights.edit) items = [blank()];
	});

	const edit = $derived(data.rights.edit);
	const rating = $derived(finalRating(items));
	const filled = $derived(items.filter((i) => i.indicator.trim()));
	const blocker = $derived(submitBlocker(filled));
	const payload = $derived(JSON.stringify(items));

	const statusVariant: Record<string, BadgeVariant> = { draft: 'muted', submitted: 'gold', returned: 'destructive', approved: 'ok' };
	const SCORES = [
		{ key: 'quality', label: 'Quality', short: 'Q' },
		{ key: 'efficiency', label: 'Efficiency', short: 'E' },
		{ key: 'timeliness', label: 'Timeliness', short: 'T' }
	] as const;

	function run() {
		busy = true;
		return async ({
			result,
			update
		}: {
			result: { type: string; data?: unknown };
			update: (o?: { reset?: boolean }) => Promise<void>;
		}) => {
			await update({ reset: false });
			busy = false;
			const d = result.data as { ok?: string; message?: string } | undefined;
			if (result.type === 'success') {
				note = '';
				toast.success(d?.ok ?? 'Saved.');
			} else if (result.type === 'failure') toast.error(d?.message ?? 'Could not save.');
		};
	}
	const when = (d: Date | string | null) =>
		d ? new Date(d).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '';
</script>

<svelte:head><title>IPCR · {data.ipcr.employeeName} · HR</title></svelte:head>

<div class="mx-auto w-full max-w-5xl space-y-5 px-4 py-6 sm:px-6">
	<a href="/{data.establishment.slug}/ipcr?month={data.ipcr.month}" class="inline-flex items-center gap-1.5 text-sm text-ink-muted hover:text-ink">
		<ArrowLeftIcon class="size-4" /> IPCR — {monthLabel(data.ipcr.month)}
	</a>

	<header class="flex flex-wrap items-start justify-between gap-3">
		<div>
			<h2 class="font-display text-3xl font-light tracking-tight">{data.ipcr.employeeName}</h2>
			<p class="text-sm text-ink-muted">
				{data.ipcr.position || 'No post'} · {monthLabel(data.ipcr.month)}
				{#if data.ipcr.mainHrRates} · rated by Main HR{/if}
			</p>
		</div>
		<div class="flex items-center gap-2">
			<Badge variant={statusVariant[data.ipcr.status]}>
				<span class="size-1.5 rounded-full bg-current opacity-70"></span>{IPCR_STATUS_LABEL[data.ipcr.status]}
			</Badge>
			{#if data.ipcr.status === 'approved'}
				<Button variant="outline" size="sm" href="/print/{data.establishment.slug}/ipcr?id={data.ipcr.id}" target="_blank">
					<PrinterIcon /> Print
				</Button>
			{/if}
		</div>
	</header>

	{#if data.ipcr.status === 'returned' && data.ipcr.returnNote}
		<div role="status" class="rounded-2xl bg-destructive/10 px-4 py-3 text-sm">
			<p class="font-medium">Returned by {data.ipcr.decidedByName || 'Main HR'} · {when(data.ipcr.decidedAt)}</p>
			<p class="mt-0.5">{data.ipcr.returnNote}</p>
		</div>
	{:else if data.ipcr.status === 'submitted'}
		<p class="rounded-2xl bg-gold-soft px-4 py-3 text-sm">
			Sent by {data.ipcr.ratedByName || 'the manager'} · {when(data.ipcr.submittedAt)}. Locked while Main HR reviews it.
		</p>
	{:else if data.ipcr.status === 'approved'}
		<p class="rounded-2xl bg-ok/15 px-4 py-3 text-sm">
			Approved by {data.ipcr.decidedByName || 'Main HR'} · {when(data.ipcr.decidedAt)}. Locked.
		</p>
	{/if}

	<form id="ipcr" method="POST" action="?/save" use:enhance={run} class="space-y-3">
		<input type="hidden" name="items" value={payload} />

		{#if items.length === 0}
			<div class="hatch rounded-3xl px-6 py-12 text-center">
				<p class="text-lg">No targets</p>
				<p class="mx-auto mt-1 max-w-sm text-sm text-ink-muted">This IPCR has no targets set.</p>
			</div>
		{/if}

		<ol class="space-y-3">
			{#each items as item, i (i)}
				{@const avg = itemAverage(item)}
				<li class="rounded-2xl bg-white/70 p-4">
					<div class="flex items-start gap-3">
						<span class="mt-2 w-5 shrink-0 text-right font-display text-lg font-light tabular-nums text-ink-muted">{i + 1}</span>
						<div class="min-w-0 flex-1 space-y-3">
							{#if edit}
								<div class="grid gap-2 md:grid-cols-2">
									<label class="space-y-1">
										<span class="text-xs text-ink-muted">Output or duty</span>
										<Input bind:value={item.indicator} maxlength={300} placeholder="e.g. Room cleaning" />
									</label>
									<label class="space-y-1">
										<span class="text-xs text-ink-muted">Target (success indicator)</span>
										<Input bind:value={item.target} maxlength={500} placeholder="e.g. 12 rooms per shift, no complaints" />
									</label>
									<label class="space-y-1">
										<span class="text-xs text-ink-muted">Actual accomplishment</span>
										<Input bind:value={item.actual} maxlength={500} placeholder="Fill in at month end" />
									</label>
									<label class="space-y-1">
										<span class="text-xs text-ink-muted">Remarks</span>
										<Input bind:value={item.remarks} maxlength={300} />
									</label>
								</div>
							{:else}
								<dl class="grid gap-x-6 gap-y-2 text-sm md:grid-cols-2">
									<div><dt class="text-xs text-ink-muted">Output or duty</dt><dd class="font-medium">{item.indicator}</dd></div>
									<div><dt class="text-xs text-ink-muted">Target</dt><dd>{item.target || '—'}</dd></div>
									<div><dt class="text-xs text-ink-muted">Actual accomplishment</dt><dd>{item.actual || '—'}</dd></div>
									<div><dt class="text-xs text-ink-muted">Remarks</dt><dd>{item.remarks || '—'}</dd></div>
								</dl>
							{/if}

							<div class="flex flex-wrap items-center gap-x-5 gap-y-2">
								{#each SCORES as s (s.key)}
									<div class="flex items-center gap-1.5" role="radiogroup" aria-label="{s.label} for target {i + 1}">
										<span class="w-4 text-xs font-medium text-ink-muted" title={s.label}>{s.short}</span>
										{#each [1, 2, 3, 4, 5] as n (n)}
											<button
												type="button"
												role="radio"
												aria-checked={item[s.key] === n}
												aria-label="{s.label} {n}"
												disabled={!edit}
												onclick={() => (item[s.key] = item[s.key] === n ? null : n)}
												class="size-8 rounded-full text-sm tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-default {item[s.key] === n
													? 'bg-primary text-primary-foreground'
													: edit
														? 'bg-white shadow-sm hover:bg-gold-soft'
														: 'text-ink-muted/50'}">{n}</button
											>
										{/each}
									</div>
								{/each}
								<p class="ml-auto text-sm">
									<span class="text-xs text-ink-muted">Average</span>
									<span class="ml-1 font-display text-xl font-light tabular-nums">{avg != null ? avg.toFixed(2) : '—'}</span>
								</p>
							</div>
						</div>
						{#if edit}
							<Button
								type="button"
								variant="ghost"
								size="icon-sm"
								aria-label="Remove target {i + 1}"
								onclick={() => (items = items.filter((_, j) => j !== i))}><XIcon /></Button
							>
						{/if}
					</div>
				</li>
			{/each}
		</ol>

		{#if edit}
			<div class="flex flex-wrap gap-2">
				<Button type="button" variant="outline" disabled={items.length >= 20} onclick={() => (items = [...items, blank()])}>
					<PlusIcon /> Add target
				</Button>
				{#if filled.length === 0}
					<Button type="submit" variant="ghost" formaction="?/copyLast" disabled={busy}><CopyIcon /> Copy last month’s targets</Button>
				{/if}
			</div>
		{/if}
	</form>

	<!-- The overall rating, and the one next step this person can take. (Not sticky: the establishment panel clips overflow.) -->
	<div class="flex flex-wrap items-center justify-between gap-3 rounded-3xl bg-white px-5 py-4 shadow-sm">
		<p class="flex items-baseline gap-2">
			<span class="text-xs text-ink-muted">Overall</span>
			<span class="font-display text-3xl font-light tabular-nums">{rating != null ? rating.toFixed(2) : '—'}</span>
			<span class="text-sm font-medium">{adjective(rating)}</span>
		</p>

		<div class="flex flex-wrap items-center gap-2">
			{#if edit}
				<Button type="submit" form="ipcr" variant="outline" disabled={busy}>Save</Button>
				{#if data.rights.submit}
					<Button type="submit" form="ipcr" formaction="?/submit" disabled={busy || !!blocker} title={blocker ?? undefined}>Submit to Main HR</Button>
				{:else if data.rights.finalize}
					<Button type="submit" form="ipcr" formaction="?/finalize" disabled={busy || !!blocker} title={blocker ?? undefined}>Finalize</Button>
				{/if}
			{:else if data.rights.decide}
				<form method="POST" action="?/return" use:enhance={run} class="flex items-center gap-2">
					<Input name="note" bind:value={note} placeholder="What needs fixing (to return)" maxlength={300} class="h-10 w-64" aria-label="Return note" />
					<Button type="submit" variant="outline" disabled={busy || !note.trim()}>Return</Button>
				</form>
				<form method="POST" action="?/approve" use:enhance={run}>
					<Button type="submit" variant="gold" disabled={busy}>Approve</Button>
				</form>
			{:else if data.rights.reopen}
				<form method="POST" action="?/reopen" use:enhance={run} class="flex items-center gap-2">
					<Input name="note" bind:value={note} placeholder="Why reopen it" maxlength={300} class="h-10 w-64" aria-label="Reason to reopen" />
					<Button type="submit" variant="outline" disabled={busy || !note.trim()}>Reopen</Button>
				</form>
			{/if}
		</div>
		{#if edit && blocker && filled.length > 0}
			<p class="w-full text-right text-xs text-ink-muted">{blocker}</p>
		{/if}
	</div>
</div>
