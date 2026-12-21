<script lang="ts">
	import { money } from '$lib/components/payroll/money';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const STATE = { saving: 'Saving', complete: 'Complete', stopped: 'Stopped' } as const;
	const monthLabel = (ym: string) =>
		new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'short', year: 'numeric' });
	const printed = new Date().toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
</script>

<svelte:head>
	<title>{data.title}</title>
	<style>
		@page {
			size: A4 landscape;
			margin: 12mm;
		}
	</style>
</svelte:head>

<div class="mx-auto flex max-w-5xl justify-end p-4 print:hidden">
	<button class="rounded-full bg-primary px-5 py-2 text-sm font-medium text-primary-foreground" onclick={() => window.print()}>
		Print / save as PDF
	</button>
</div>

<article class="mx-auto my-4 max-w-5xl bg-white p-8 text-sm text-ink shadow-sm print:my-0 print:shadow-none">
	<header class="flex items-start justify-between border-b border-ink/30 pb-4">
		<div>
			{#if data.logoUrl}<img src={data.logoUrl} alt="" class="mb-2 h-12 w-auto max-w-48 object-contain" />{/if}
			<h1 class="text-xl font-semibold">{data.company}</h1>
			<p class="text-ink-muted">{data.title}{data.query ? ` · matching "${data.query}"` : ''}</p>
			<p class="text-ink-muted">Target per member {money(data.target)}</p>
		</div>
		<p class="text-right text-ink-muted">Printed {printed}</p>
	</header>

	<table class="mt-4 w-full border-collapse">
		<thead>
			<tr class="border-b border-ink/30 text-left">
				<th class="py-1.5">Member</th>
				<th>From</th>
				<th class="text-right">Per month</th>
				<th class="text-right">Before this system</th>
				<th class="text-right">From payroll</th>
				<th class="text-right">Total savings</th>
				<th class="pl-4">Status</th>
			</tr>
		</thead>
		<tbody>
			{#each data.rows as m (m.id)}
				<tr class="break-inside-avoid border-b border-dotted border-ink/25">
					<td class="py-1.5">{m.employeeName} <span class="text-ink-muted">#{m.employeeNo}</span></td>
					<td>{monthLabel(m.startPeriod)}</td>
					<td class="text-right tabular-nums">{money(m.monthly)}</td>
					<td class="text-right tabular-nums">{money(m.opening)}</td>
					<td class="text-right tabular-nums">{money(m.saved)}</td>
					<td class="text-right font-medium tabular-nums">{money(m.balance)}</td>
					<td class="pl-4">{STATE[m.state]}</td>
				</tr>
			{:else}
				<tr><td colspan="7" class="py-6 text-center text-ink-muted">No members match.</td></tr>
			{/each}
		</tbody>
		{#if data.rows.length > 0}
			<tfoot>
				<tr class="font-medium">
					<td colspan="3" class="pt-3">{data.rows.length} member{data.rows.length === 1 ? '' : 's'}</td>
					<td class="pt-3 text-right tabular-nums">{money(data.opening)}</td>
					<td class="pt-3 text-right tabular-nums">{money(data.saved)}</td>
					<td class="pt-3 text-right tabular-nums">{money(data.balance)}</td>
					<td></td>
				</tr>
			</tfoot>
		{/if}
	</table>
</article>
