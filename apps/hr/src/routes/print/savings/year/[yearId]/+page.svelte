<script lang="ts">
	import { money } from '$lib/components/payroll/money';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const y = $derived(data.year);
	const dayLabel = (d: string) =>
		new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
</script>

<svelte:head>
	<title>Savings fund shares {y.year}</title>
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

<article class="mx-auto my-4 max-w-5xl bg-white p-8 text-sm text-ink shadow-sm print:my-0 print:p-0 print:shadow-none">
	<header class="flex items-start justify-between border-b border-ink/30 pb-4">
		<div>
			{#if data.logoUrl}<img src={data.logoUrl} alt="" class="mb-2 h-12 w-auto max-w-48 object-contain" />{/if}
			<h1 class="text-xl font-semibold">{data.company}</h1>
			<p class="text-ink-muted">Savings fund shares for {y.year}</p>
			{#if y.voidedAt}<p class="font-semibold text-danger">UNDONE: {y.voidReason}</p>{/if}
		</div>
		<p class="text-right text-ink-muted">Paid {dayLabel(y.paidOn)}</p>
	</header>

	<dl class="mt-4 grid grid-cols-4 gap-6">
		<div><dt class="text-ink-muted">Interest received</dt><dd class="tabular-nums">{money(y.interestCentavos)}</dd></div>
		<div><dt class="text-ink-muted">Less expenses</dt><dd class="tabular-nums">{money(y.expensesCentavos)}</dd></div>
		<div><dt class="text-ink-muted">Carried from earlier years</dt><dd class="tabular-nums">{money(y.carriedCentavos)}</dd></div>
		<div><dt class="text-ink-muted">Shared</dt><dd class="font-semibold tabular-nums">{money(y.sharedCentavos)}</dd></div>
	</dl>

	<table class="mt-5 w-full border-collapse">
		<thead>
			<tr class="border-b border-ink/30 text-left">
				<th class="py-1.5">Member</th>
				<th class="text-right">Savings × months</th>
				<th class="text-right">Share</th>
				<th class="w-2/5 pl-8">Received by, signature and date</th>
			</tr>
		</thead>
		<tbody>
			{#each data.shares as s (s.memberId)}
				<tr class="break-inside-avoid border-b border-ink/25">
					<td class="py-3">{s.employeeName} <span class="text-ink-muted">#{s.employeeNo}</span></td>
					<td class="text-right tabular-nums">{money(s.basisCentavos)}</td>
					<td class="text-right font-medium tabular-nums">{money(s.amountCentavos)}</td>
					<td></td>
				</tr>
			{/each}
			<!-- A body row, not a footer: a footer would repeat the total on every printed page. -->
			<tr class="break-inside-avoid font-semibold">
				<td class="pt-3">{data.shares.length} member{data.shares.length === 1 ? '' : 's'}</td>
				<td class="pt-3 text-right tabular-nums">{money(data.shares.reduce((t, s) => t + s.basisCentavos, 0))}</td>
				<td class="pt-3 text-right tabular-nums">{money(y.sharedCentavos)}</td>
				<td></td>
			</tr>
		</tbody>
	</table>
	<p class="mt-4 text-xs text-ink-muted">
		Savings × months adds up what a member had saved at the end of each month of the year. Each share follows that figure.
	</p>

	<div class="mt-14 grid break-inside-avoid grid-cols-2 gap-12">
		{#each ['Prepared by', 'Approved by'] as who (who)}
			<div class="border-t border-ink/50 pt-1 text-center text-ink-muted">{who}, signature and date</div>
		{/each}
	</div>
</article>
