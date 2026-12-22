<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import { money } from '$lib/components/payroll/money';
	import { loanTerms, monthsAfter, type BorrowLimit } from '$lib/savings-core';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';

	interface Loan {
		id: string;
		paused: boolean;
		received: number;
		rateBps: number;
		payment: number;
		total: number;
		paid: number;
		interestToCome: number;
		behind: number;
		expectedEnd: string | null;
	}
	interface Props {
		member: {
			id: string;
			monthly: number;
			state: 'saving' | 'complete' | 'stopped';
			separated: boolean;
			separationId: string | null;
			owes: number;
			uncovered: number;
			canBorrow: BorrowLimit;
			loan: Loan | null;
		};
		rules: { interestBps: number; maxTermMonths: number; loanMultiple: number };
		today: string;
		nextMonth: string;
		busy: boolean;
		submit: SubmitFunction;
	}
	let { member, rules, today, nextMonth, busy, submit }: Props = $props();

	let amount = $state<number | null>(null);
	// svelte-ignore state_referenced_locally
	let startPeriod = $state(nextMonth);

	const monthLabel = (ym: string) =>
		new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'short', year: 'numeric' });
	const limitReason = $derived(
		{
			savings: `${rules.loanMultiple} times their savings`,
			max: 'the largest loan allowed',
			cash: 'all the cash the fund has'
		}[member.canBorrow.by]
	);
	const wanted = $derived(Math.round((amount ?? 0) * 100));
	const over = $derived(wanted > member.canBorrow.limit);
	// The server works this out again and refuses if the total differs from what is shown here.
	const terms = $derived(
		wanted >= 100 && !over
			? loanTerms({ amount: wanted, rateBps: rules.interestBps, contribution: member.monthly, maxTermMonths: rules.maxTermMonths })
			: null
	);
	const saving = $derived(member.state === 'saving' ? member.monthly : 0);
</script>

{#snippet row(label: string, value: string, strong = false)}
	<div class="flex justify-between gap-4 py-1">
		<dt class={strong ? 'font-medium' : 'text-ink-muted'}>{label}</dt>
		<dd class="text-right tabular-nums {strong ? 'font-medium' : ''}">{value}</dd>
	</div>
{/snippet}

<section class="space-y-3 border-t border-dotted border-ink/20 pt-5" aria-label="Loan from the fund">
	{#if member.loan}
		{@const l = member.loan}
		<div class="flex flex-wrap items-baseline justify-between gap-2">
			<h3 class="text-sm font-medium">Loan from the fund{l.paused ? ' (paused)' : ''}</h3>
			<p class="text-lg font-medium tabular-nums">{money(member.owes)} owed</p>
		</div>
		<dl class="divide-y divide-dotted divide-ink/20 text-sm">
			{@render row('Received', `${money(l.received)} at ${l.rateBps / 100}% a month`)}
			{@render row('Paid so far', money(l.paid))}
			{@render row('Payment', `${money(l.payment)} a month${l.expectedEnd ? `, ends ${monthLabel(l.expectedEnd)}` : ''}`)}
			{@render row('Interest still to come if paid on schedule', money(l.interestToCome))}
		</dl>
		{#if l.behind > 0}<p class="text-sm font-medium text-danger tabular-nums">Behind schedule by {money(l.behind)}.</p>{/if}
		{#if member.uncovered > 0}
			<p class="text-sm text-danger tabular-nums">{money(member.uncovered)} of this is not covered by their savings.</p>
		{/if}
		<div class="flex flex-wrap gap-2">
			<Button variant="outline" size="sm" href="/print/savings/{l.id}" target="_blank" rel="noopener"><PrinterIcon /> Agreement</Button>
			<Button variant="outline" size="sm" href="/loans?status=all&loan={l.id}">Payments, skips and pause</Button>
		</div>
		<form method="POST" action="?/payoff" use:enhance={submit} class="flex flex-wrap items-end gap-3 pt-1">
			<input type="hidden" name="loanId" value={l.id} />
			<input type="hidden" name="expected" value={member.owes} />
			<div class="space-y-1.5">
				<Label for="payoffOn">Paid in full on</Label>
				<Input id="payoffOn" name="paidOn" type="date" value={today} max={today} required />
			</div>
			<Button type="submit" variant="outline" disabled={busy}>Record {money(member.owes)} payoff</Button>
		</form>
		{#if l.paid === 0}
			<form method="POST" action="?/cancelLoan" use:enhance={submit} class="flex flex-wrap items-end gap-3">
				<input type="hidden" name="loanId" value={l.id} />
				<div class="min-w-48 flex-1 space-y-1.5">
					<Label for="cancelNote">Money was never released? Say why</Label>
					<Input id="cancelNote" name="note" minlength={3} maxlength={500} required />
				</div>
				<Button type="submit" variant="outline" disabled={busy}>Cancel loan</Button>
			</form>
		{/if}
	{:else}
		<h3 class="text-sm font-medium">Loan from the fund</h3>
		{#if member.separated || member.separationId}
			<p class="text-sm text-ink-muted">They are leaving, so the fund cannot lend to them.</p>
		{:else if member.canBorrow.limit < 100}
			<p class="text-sm text-ink-muted">
				{member.canBorrow.by === 'savings' ? 'They can borrow once a locked payslip has saved for them.' : 'The fund has no cash to lend right now.'}
			</p>
		{:else}
			<p class="text-sm text-ink-muted tabular-nums">Can borrow up to {money(member.canBorrow.limit)}, {limitReason}.</p>
			<form method="POST" action="?/lend" use:enhance={submit} class="space-y-4">
				<input type="hidden" name="memberId" value={member.id} />
				<input type="hidden" name="expectedTotal" value={terms?.total ?? ''} />
				<div class="grid gap-4 sm:grid-cols-3">
					<div class="space-y-1.5">
						<Label for="lendAmount">Amount (₱)</Label>
						<Input
							id="lendAmount"
							name="amount"
							type="number"
							min="1"
							step="0.01"
							bind:value={amount}
							aria-invalid={over}
							aria-describedby="lendResult"
							required
						/>
					</div>
					<div class="space-y-1.5">
						<Label for="lendOn">Released on</Label>
						<Input id="lendOn" name="releasedOn" type="date" value={today} max={today} required />
					</div>
					<div class="space-y-1.5">
						<Label for="lendStart">First deducted in</Label>
						<Input id="lendStart" name="startPeriod" type="month" bind:value={startPeriod} required />
					</div>
				</div>
				<div id="lendResult" aria-live="polite">
					{#if over}
						<p class="text-sm font-medium text-danger tabular-nums">
							The most they can borrow now is {money(member.canBorrow.limit)}, {limitReason}.
						</p>
					{:else if terms}
						<dl class="divide-y divide-dotted divide-ink/20 rounded-2xl bg-gold-soft px-4 py-2 text-sm">
							{@render row(`Interest at ${rules.interestBps / 100}% a month`, money(terms.interest))}
							{@render row('Total to pay back', money(terms.total))}
							{@render row(
								'Payment',
								`${money(terms.payment)} a month for ${terms.months} month${terms.months === 1 ? '' : 's'}${startPeriod ? `, ends ${monthLabel(monthsAfter(startPeriod, terms.months - 1))}` : ''}`
							)}
							{@render row(
								saving > 0 ? 'Deducted each month, savings and loan' : 'Deducted each month',
								money(saving + terms.payment),
								true
							)}
						</dl>
					{/if}
				</div>
				<Button type="submit" disabled={busy || !terms}>Release loan</Button>
			</form>
		{/if}
	{/if}
</section>
