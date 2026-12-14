<script lang="ts">
	import { goto } from '$app/navigation';
	import { Badge, type BadgeVariant } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import { IPCR_STATUS_LABEL, adjective, monthLabel, type IpcrStatus } from '$lib/ipcr';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const managers = $derived(data.board.flatMap((e) => e.managers.map((m) => ({ ...m, est: e }))));
	const gaps = $derived(data.board.reduce((n, e) => n + e.noTargets, 0));

	function badge(status: IpcrStatus | null, targets: number): { variant: BadgeVariant; label: string } {
		if (!status || (targets === 0 && status !== 'approved')) return { variant: 'destructive', label: 'No targets yet' };
		const variant: BadgeVariant = status === 'approved' ? 'ok' : status === 'returned' ? 'destructive' : 'muted';
		return { variant, label: status === 'draft' ? 'Draft' : IPCR_STATUS_LABEL[status] };
	}
</script>

<svelte:head><title>IPCR · HR</title></svelte:head>

<div class="mx-auto max-w-5xl space-y-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-5xl font-light tracking-tight">IPCR</h1>
			<p class="mt-1 text-sm text-ink-muted">
				{monthLabel(data.month)} · {gaps === 0 ? 'Everyone has targets.' : `${gaps} ${gaps === 1 ? 'person has' : 'people have'} no targets yet.`}
				Submitted IPCRs wait for you in Approvals.
			</p>
		</div>
		<Input
			type="month"
			value={data.month}
			aria-label="Month"
			class="h-10 w-44"
			onchange={(e) => goto(`?month=${e.currentTarget.value}`, { keepFocus: true })}
		/>
	</div>

	<section class="panel space-y-3 p-5" aria-label="By establishment">
		<h2 class="text-xl font-light">By establishment</h2>
		{#if data.board.length === 0}
			<p class="text-sm text-ink-muted">No active establishments.</p>
		{:else}
			<Table.Root>
				<Table.Header>
					<Table.Row class="hover:bg-transparent">
						<Table.Head>Establishment</Table.Head>
						<Table.Head class="text-right">People</Table.Head>
						<Table.Head class="text-right">No targets yet</Table.Head>
						<Table.Head class="text-right">Waiting for you</Table.Head>
						<Table.Head class="text-right">Approved</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.board as e (e.id)}
						<Table.Row>
							<Table.Cell>
								<a class="font-medium underline-offset-4 hover:underline" href="/{e.slug}/ipcr?month={data.month}">{e.name}</a>
							</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{e.people}</Table.Cell>
							<Table.Cell class="text-right tabular-nums {e.noTargets ? 'font-medium text-destructive' : 'text-ink-muted'}">{e.noTargets}</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{e.submitted}</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{e.approved} <span class="text-ink-muted">/ {e.people}</span></Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</section>

	<section class="panel space-y-3 p-5" aria-label="Managers">
		<div>
			<h2 class="text-xl font-light">Managers</h2>
			<p class="text-sm text-ink-muted">
				You write, rate and finalize each establishment manager’s own IPCR. A manager appears here once their
				login is linked to their employee record (Users → edit).
			</p>
		</div>
		{#if managers.length === 0}
			<p class="text-sm text-ink-muted">No manager logins are linked to an employee record yet.</p>
		{:else}
			<ul class="divide-y divide-dotted divide-foreground/20">
				{#each managers as m (m.est.id + m.employeeId)}
					{@const b = badge(m.status, m.targets)}
					<li class="flex flex-wrap items-center justify-between gap-3 py-2.5">
						<div>
							<p class="font-medium">{m.name}</p>
							<p class="text-xs text-ink-muted">{m.position} · {m.est.name}</p>
						</div>
						<div class="flex items-center gap-3">
							{#if m.rating != null}
								<span class="text-sm tabular-nums">{m.rating.toFixed(2)} <span class="text-xs text-ink-muted">{adjective(m.rating)}</span></span>
							{/if}
							<Badge variant={b.variant}><span class="size-1.5 rounded-full bg-current opacity-70"></span>{b.label}</Badge>
							<Button size="sm" variant="outline" href="/{m.est.slug}/ipcr?month={data.month}">Open</Button>
						</div>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>
