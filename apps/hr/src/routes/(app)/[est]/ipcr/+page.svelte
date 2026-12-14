<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { toast } from 'svelte-sonner';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import { Badge, type BadgeVariant } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import { IPCR_STATUS_LABEL, adjective, monthLabel, type IpcrStatus } from '$lib/ipcr';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	let busy = $state(false);

	type Row = PageData['rows'][number];
	const noTargets = (r: Row) => r.targets === 0;
	// Gaps first, so a manager can't miss who still has no targets.
	const rows = $derived([...data.rows].sort((a, b) => Number(noTargets(b)) - Number(noTargets(a))));

	const counts = $derived({
		none: data.rows.filter(noTargets).length,
		draft: data.rows.filter((r) => r.targets > 0 && r.status === 'draft').length,
		submitted: data.rows.filter((r) => r.status === 'submitted').length,
		returned: data.rows.filter((r) => r.status === 'returned').length,
		approved: data.rows.filter((r) => r.status === 'approved').length
	});

	function badge(r: Row): { variant: BadgeVariant; label: string } {
		if (noTargets(r) && r.status !== 'approved') return { variant: 'destructive', label: 'No targets yet' };
		const s = r.status as IpcrStatus;
		const variant: BadgeVariant =
			s === 'approved' ? 'ok' : s === 'submitted' ? 'gold' : s === 'returned' ? 'destructive' : 'muted';
		return { variant, label: IPCR_STATUS_LABEL[s] };
	}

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
			if (result.type === 'success' && d?.ok) toast.success(d.ok);
			else if (result.type === 'failure') toast.error(d?.message ?? 'Could not open it.');
		};
	}
</script>

<svelte:head><title>IPCR · HR</title></svelte:head>

<div class="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6">
	<div class="flex flex-wrap items-start justify-between gap-3">
		<div>
			<h2 class="text-base font-semibold text-ink">IPCR — {monthLabel(data.month)}</h2>
			<p class="max-w-xl text-sm text-ink-muted">
				Set each person’s targets early in the month and score them at month end, then submit to Main HR.
				A manager’s own IPCR is written and rated by Main HR.
			</p>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<Input
				type="month"
				value={data.month}
				aria-label="Month"
				class="h-10 w-44"
				onchange={(e) => goto(`?month=${e.currentTarget.value}`, { keepFocus: true })}
			/>
			{#if data.canRate && counts.none > 0}
				<form method="POST" action="?/copyAll" use:enhance={run}>
					<input type="hidden" name="month" value={data.month} />
					<Button type="submit" variant="outline" disabled={busy}><CopyIcon /> Copy last month to all without targets</Button>
				</form>
			{/if}
			{#if counts.approved > 0}
				<Button variant="outline" href="/print/{data.establishment.slug}/ipcr?month={data.month}" target="_blank">
					<PrinterIcon /> Print approved
				</Button>
			{/if}
		</div>
	</div>

	{#if data.rows.length}
		<dl class="flex flex-wrap gap-2 text-sm">
			{#each [['No targets yet', counts.none], ['Draft', counts.draft], ['Waiting for Main HR', counts.submitted], ['Returned', counts.returned], ['Approved', counts.approved]] as [label, n] (label)}
				<div class="flex items-baseline gap-2 rounded-full bg-white/70 px-4 py-2">
					<dd class="font-display text-xl font-light tabular-nums">{n}</dd>
					<dt class="text-ink-muted">{label}</dt>
				</div>
			{/each}
		</dl>

		<Table.Root>
			<Table.Header>
				<Table.Row class="hover:bg-transparent">
					<Table.Head>Employee</Table.Head>
					<Table.Head class="text-right">Targets</Table.Head>
					<Table.Head class="text-right">Rating</Table.Head>
					<Table.Head>Status</Table.Head>
					<Table.Head class="w-32"><span class="sr-only">Open</span></Table.Head>
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{#each rows as r (r.employeeId)}
					{@const b = badge(r)}
					<Table.Row>
						<Table.Cell>
							<p class="font-medium">{r.name}</p>
							<p class="text-xs text-ink-muted">{r.position}{r.mainHrRates ? ' · rated by Main HR' : ''}</p>
						</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{r.targets || '—'}</Table.Cell>
						<Table.Cell class="text-right tabular-nums">
							{#if r.rating != null}
								{r.rating.toFixed(2)} <span class="text-xs text-ink-muted">{adjective(r.rating)}</span>
							{:else}—{/if}
						</Table.Cell>
						<Table.Cell>
							<Badge variant={b.variant}><span class="size-1.5 rounded-full bg-current opacity-70"></span>{b.label}</Badge>
						</Table.Cell>
						<Table.Cell class="text-right">
							{#if !r.canOpen}
								<span class="text-xs text-ink-muted">Handled by Main HR</span>
							{:else if r.ipcrId}
								<Button size="sm" variant="outline" href="/{data.establishment.slug}/ipcr/{r.ipcrId}">Open</Button>
							{:else if r.canStart}
								<form method="POST" action="?/start" use:enhance={run}>
									<input type="hidden" name="employeeId" value={r.employeeId} />
									<input type="hidden" name="month" value={data.month} />
									<Button size="sm" type="submit" disabled={busy}>Set targets</Button>
								</form>
							{:else}
								<span class="text-xs text-ink-muted">Not started</span>
							{/if}
						</Table.Cell>
					</Table.Row>
				{/each}
			</Table.Body>
		</Table.Root>
	{:else}
		<div class="hatch rounded-3xl px-6 py-16 text-center">
			<p class="text-lg">Nobody was assigned here in {monthLabel(data.month)}</p>
			<p class="mx-auto mt-1 max-w-sm text-sm text-ink-muted">IPCRs are listed for everyone assigned to this establishment during the month.</p>
		</div>
	{/if}
</div>
