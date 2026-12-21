<script lang="ts">
	import { money } from '$lib/components/payroll/money';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const dayLabel = (d: string) =>
		new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
</script>

<svelte:head>
	<title>Savings statement · {data.employee.name}</title>
	<style>
		@page {
			size: A4;
			margin: 14mm;
		}
	</style>
</svelte:head>

{#snippet item(label: string, amount: number)}
	<div class="flex justify-between"><dt class="text-ink-muted">{label}</dt><dd class="font-medium tabular-nums">{money(amount)}</dd></div>
{/snippet}

<div class="mx-auto flex max-w-3xl justify-end p-4 print:hidden">
	<button class="rounded-full bg-primary px-5 py-2 text-sm font-medium text-primary-foreground" onclick={() => window.print()}>
		Print / save as PDF
	</button>
</div>

<article class="mx-auto my-4 max-w-3xl bg-white p-8 text-sm text-ink shadow-sm print:my-0 print:p-0 print:shadow-none">
	<header class="flex items-start justify-between border-b border-ink/30 pb-4">
		<div>
			{#if data.logoUrl}<img src={data.logoUrl} alt="" class="mb-2 h-12 w-auto max-w-48 object-contain" />{/if}
			<h1 class="text-xl font-semibold">{data.company}</h1>
			<p class="text-ink-muted">Savings fund statement</p>
		</div>
		<div class="text-right">
			<p class="text-lg font-semibold">{data.employee.name}</p>
			<p class="text-ink-muted tabular-nums">#{data.employee.no} · as of {dayLabel(data.asOf)}</p>
		</div>
	</header>

	<dl class="mt-4 grid grid-cols-2 gap-x-8 gap-y-1">
		{@render item('Savings', data.balance)}
		{@render item('Estimated earnings, not shared yet', data.estimated)}
		{#if data.loan}
			{@render item('Loan received', data.loan.received)}
			{@render item('Loan paid so far', data.loan.paid)}
			{@render item('Loan payment a month', data.loan.payment)}
			{@render item('Still owed if paid off today', data.loan.owes)}
		{/if}
	</dl>

	<h2 class="mt-6 font-semibold">Savings</h2>
	<table class="mt-1 w-full border-collapse">
		<thead>
			<tr class="border-b border-ink/30 text-left">
				<th class="py-1.5">Payroll or date</th>
				<th class="text-right">Amount</th>
				<th class="text-right">Balance</th>
			</tr>
		</thead>
		<tbody>
			{#if data.opening > 0}
				<tr class="border-b border-ink/10">
					<td class="py-1.5">Saved before this system</td>
					<td class="text-right tabular-nums">{money(data.opening)}</td>
					<td class="text-right tabular-nums">{money(data.opening)}</td>
				</tr>
			{/if}
			{#each data.rows as r, i (i)}
				<tr class="break-inside-avoid border-b border-ink/10">
					<td class="py-1.5 tabular-nums">{r.from ? `${dayLabel(r.from)} – ${dayLabel(r.on)}` : `${dayLabel(r.on)}, ${r.label?.toLowerCase()}`}</td>
					<td class="text-right tabular-nums">{money(r.amount)}</td>
					<td class="text-right tabular-nums">{money(r.balance)}</td>
				</tr>
			{:else}
				{#if data.opening === 0}<tr><td colspan="3" class="py-3 text-ink-muted">Nothing saved yet.</td></tr>{/if}
			{/each}
		</tbody>
	</table>

	{#if data.shares.length > 0}
		<h2 class="mt-6 font-semibold">Shares paid to the member</h2>
		<table class="mt-1 w-full border-collapse">
			<thead>
				<tr class="border-b border-ink/30 text-left">
					<th class="py-1.5">Year</th>
					<th>Paid on</th>
					<th class="text-right">Amount</th>
				</tr>
			</thead>
			<tbody>
				{#each data.shares as s (s.year)}
					<tr class="break-inside-avoid border-b border-ink/10 tabular-nums">
						<td class="py-1.5">{s.year}</td>
						<td>{dayLabel(s.paidOn)}</td>
						<td class="text-right">{money(s.amountCentavos)}</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}

	<p class="mt-6 text-xs text-ink-muted">
		Payroll savings are listed once the payslip is locked. Estimated earnings can change until the year is shared. Shares are paid
		out and are not added to savings.
	</p>
</article>
