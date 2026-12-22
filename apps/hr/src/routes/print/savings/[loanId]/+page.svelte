<script lang="ts">
	import { money } from '$lib/components/payroll/money';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const monthLabel = (ym: string) =>
		new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
	const dayLabel = (d: string) =>
		new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { month: 'long', day: 'numeric', year: 'numeric' });
</script>

<svelte:head>
	<title>Savings fund loan · {data.employee.name}</title>
	<style>
		@page {
			size: A4;
			margin: 14mm;
		}
	</style>
</svelte:head>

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
			<p class="text-ink-muted">Savings fund loan agreement</p>
		</div>
		<div class="text-right">
			<p class="text-lg font-semibold">{data.employee.name}</p>
			<p class="text-ink-muted tabular-nums">#{data.employee.no}</p>
		</div>
	</header>

	<dl class="mt-4 grid grid-cols-2 gap-x-8 gap-y-1">
		<div class="flex justify-between"><dt class="text-ink-muted">Amount received</dt><dd class="font-medium tabular-nums">{money(data.received)}</dd></div>
		<div class="flex justify-between"><dt class="text-ink-muted">Released on</dt><dd>{data.releasedOn ? dayLabel(data.releasedOn) : '—'}</dd></div>
		<div class="flex justify-between"><dt class="text-ink-muted">Interest</dt><dd class="tabular-nums">{money(data.interest)}</dd></div>
		<div class="flex justify-between"><dt class="text-ink-muted">Rate</dt><dd>{data.ratePercent}% a month on the remaining balance</dd></div>
		<div class="flex justify-between"><dt class="text-ink-muted">Total to pay back</dt><dd class="font-medium tabular-nums">{money(data.total)}</dd></div>
		<div class="flex justify-between"><dt class="text-ink-muted">Payment</dt><dd class="tabular-nums">{money(data.payment)} a month, {data.rows.length} month{data.rows.length === 1 ? '' : 's'}</dd></div>
	</dl>

	<p class="mt-5">
		I received the amount above from the employee savings fund. I agree that the payment below is deducted from my salary each month
		until the loan is paid. If I leave before then, the fund may take what I still owe from my savings and my final pay. If I pay
		it off early, I do not owe interest for the months that are left.
	</p>

	<table class="mt-5 w-full border-collapse text-xs">
		<thead>
			<tr class="border-b border-ink/30 text-right">
				<th class="py-1.5 text-left">Month</th>
				<th>Payment</th>
				<th>Interest</th>
				<th>Principal</th>
				<th>Still owed</th>
			</tr>
		</thead>
		<tbody>
			{#each data.rows as r (r.month)}
				<tr class="break-inside-avoid border-b border-ink/10 text-right tabular-nums">
					<td class="py-1 text-left">{monthLabel(r.month)}</td>
					<td>{money(r.payment)}</td>
					<td>{money(r.interest)}</td>
					<td>{money(r.payment - r.interest)}</td>
					<td>{money(r.balance)}</td>
				</tr>
			{/each}
		</tbody>
		<tfoot>
			<tr class="text-right font-semibold tabular-nums">
				<td class="py-1.5 text-left">Total</td>
				<td>{money(data.total)}</td>
				<td>{money(data.interest)}</td>
				<td>{money(data.received)}</td>
				<td></td>
			</tr>
		</tfoot>
	</table>

	<div class="mt-14 grid break-inside-avoid grid-cols-2 gap-12">
		{#each ['Borrower, signature and date', 'For the savings fund, signature and date'] as who (who)}
			<div class="border-t border-ink/50 pt-1 text-center text-ink-muted">{who}</div>
		{/each}
	</div>
</article>
