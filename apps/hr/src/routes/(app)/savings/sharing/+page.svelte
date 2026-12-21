<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { toast } from 'svelte-sonner';
	import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import { money } from '$lib/components/payroll/money';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let busy = $state(false);
	let adding = $state(false);
	/** What the reason dialog is about to take back. */
	let undoing = $state<{ action: 'undo' | 'voidExpense'; id: string; title: string; effect: string } | null>(null);

	const f = $derived(data.figures);
	const basisTotal = $derived(data.rows.reduce((t, r) => t + r.basis, 0));
	const receivers = $derived(data.rows.filter((r) => r.share > 0).length);
	const cashShort = $derived(f.pool > data.cash);
	const people = (n: number) => `${n} member${n === 1 ? '' : 's'}`;
	const dayLabel = (d: string) =>
		new Date(`${d}T00:00:00`).toLocaleDateString('en-PH', { day: '2-digit', month: 'short', year: 'numeric' });

	$effect(() => {
		if (form && 'error' in form && form.error) toast.error(form.error);
		else if (form && 'ok' in form && form.ok) {
			toast.success(form.ok);
			adding = false;
			undoing = null;
		}
	});

	function submit() {
		busy = true;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = false;
		};
	}
</script>

<svelte:head><title>Yearly sharing {data.year} · Savings · HR</title></svelte:head>

{#snippet line(label: string, amount: number)}
	<div class="flex justify-between gap-6 border-b border-dotted border-ink/20 py-1 last:border-0">
		<dt class="text-ink-muted">{label}</dt>
		<dd class="font-medium tabular-nums {amount < 0 ? 'text-danger' : ''}">{money(amount)}</dd>
	</div>
{/snippet}

<div class="mx-auto max-w-5xl space-y-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<a href="/savings" class="inline-flex items-center gap-1.5 text-sm text-ink-muted hover:text-ink">
				<ArrowLeftIcon class="size-4" aria-hidden="true" /> Savings
			</a>
			<h1 class="mt-2 text-5xl font-light tracking-tight">Yearly sharing</h1>
			<p class="mt-2 max-w-2xl text-sm text-ink-muted">
				What borrowers paid in interest, less expenses, is shared once a year. Each part follows how much a member had saved
				and for how many months.
			</p>
		</div>
		<Select.Root
			type="single"
			value={String(data.year)}
			onValueChange={(v) => goto(`?year=${v}`, { keepFocus: true, noScroll: true })}
		>
			<Select.Trigger class="h-10 rounded-full bg-white px-4" aria-label="Year">{data.year}</Select.Trigger>
			<Select.Content>
				{#each data.years as y (y)}<Select.Item value={String(y)} label={String(y)} />{/each}
			</Select.Content>
		</Select.Root>
	</div>

	<section class="panel space-y-5 p-5 md:p-6" aria-label="Shares of {data.year}">
		<div class="grid gap-x-10 gap-y-5 md:grid-cols-2 md:items-end">
			<div>
				<h2 class="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
					{data.shared ? `Shared for ${data.year}` : data.ended ? `To share for ${data.year}` : `So far in ${data.year}`}
					{#if data.shared}<Badge variant="ok">Paid {dayLabel(data.shared.paidOn)}</Badge>
					{:else if !data.ended}<Badge variant="muted">Estimate</Badge>{/if}
				</h2>
				<p class="font-display text-4xl font-light tabular-nums">{money(data.shared ? f.pool : Math.max(0, f.pool))}</p>
			</div>
			<dl class="text-sm">
				{@render line('Interest received', f.interest)}
				{@render line('Less expenses', f.expenses === 0 ? 0 : -f.expenses)}
				{@render line('Carried from earlier years', f.carried)}
			</dl>
		</div>

		{#if data.drafts > 0}
			<p class="rounded-lg border border-dashed border-danger/50 px-4 py-2 text-sm">
				{data.drafts === 1 ? `1 payroll of ${data.year} is still a draft and is` : `${data.drafts} payrolls of ${data.year} are still drafts and are`}
				not counted. Lock {data.drafts === 1 ? 'it' : 'them'} before you share the year.
			</p>
		{/if}

		{#if data.rows.length === 0}
			<p class="hatch rounded-2xl px-6 py-10 text-center text-sm text-ink-muted">
				Nobody had savings in {data.year} yet. Savings count once their payroll is locked.
			</p>
		{:else}
			<Table.Root>
				<Table.Header>
					<Table.Row class="hover:bg-transparent">
						<Table.Head>Member</Table.Head>
						<Table.Head class="text-right">Savings × months</Table.Head>
						<Table.Head class="text-right">Part</Table.Head>
						<Table.Head class="text-right">{data.shared ? 'Share' : 'Share if paid now'}</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.rows as r (r.id)}
						<Table.Row>
							<Table.Cell>
								<p class="font-medium">{r.name}</p>
								<p class="text-xs text-ink-muted">#{r.no}</p>
							</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{money(r.basis)}</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{((r.basis / basisTotal) * 100).toFixed(1)}%</Table.Cell>
							<Table.Cell class="text-right font-medium tabular-nums">{money(r.share)}</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
				<Table.Footer>
					<Table.Row class="font-medium hover:bg-transparent">
						<Table.Cell>Total</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{money(basisTotal)}</Table.Cell>
						<Table.Cell class="text-right tabular-nums">100%</Table.Cell>
						<Table.Cell class="text-right tabular-nums">{money(data.rows.reduce((t, r) => t + r.share, 0))}</Table.Cell>
					</Table.Row>
				</Table.Footer>
			</Table.Root>
			<p class="text-xs text-ink-muted">
				Savings × months adds up what a member had saved at the end of each month. ₱1,000 kept for 12 months counts as ₱12,000.
			</p>
		{/if}

		{#if data.shared}
			<div class="flex flex-wrap gap-2">
				<Button variant="gold" href="/print/savings/year/{data.shared.id}" target="_blank" rel="noopener"><PrinterIcon /> Print register</Button>
				{#if data.shared.latest}
					<Button
						variant="outline"
						onclick={() =>
							(undoing = {
								action: 'undo',
								id: data.shared!.id,
								title: `Undo the sharing of ${data.year}`,
								effect: `${money(f.pool)} goes back into the fund's cash. Collect any shares already handed over.`
							})}>Undo</Button
					>
				{/if}
			</div>
		{:else if !data.ended}
			<p class="text-sm text-ink-muted">Can be shared from January 1, {data.year + 1}. The figures change until then.</p>
		{:else if f.pool <= 0}
			<p class="text-sm text-ink-muted">Nothing to share for {data.year}.{f.pool < 0 ? ' The shortfall moves into the next year.' : ''}</p>
		{:else if data.firstShare}
			<p class="text-sm text-ink-muted">
				<a href="?year={data.firstShare}" class="underline underline-offset-4">Share {data.firstShare}</a> first. Years are shared in order.
			</p>
		{:else if data.drafts === 0 && cashShort}
			<p class="text-sm font-medium text-danger tabular-nums">
				The fund has {money(Math.max(0, data.cash))} in cash and needs {money(f.pool)}. Wait for loan payments to come in.
			</p>
		{:else if data.drafts === 0}
			<form method="POST" action="?/share" use:enhance={submit} class="flex flex-wrap items-end gap-3">
				<input type="hidden" name="year" value={data.year} />
				<input type="hidden" name="expected" value={data.stamp} />
				<div class="space-y-1.5">
					<Label for="paidOn">Paid on</Label>
					<Input id="paidOn" name="paidOn" type="date" min="{data.year + 1}-01-01" max={data.today} value={data.today} required />
				</div>
				<Button type="submit" variant="gold" disabled={busy}>Share {money(f.pool)} with {people(receivers)}</Button>
			</form>
		{/if}

		{#each data.undone as u (u.id)}
			<p class="text-xs text-ink-muted tabular-nums">Undone: {money(u.amount)} paid {dayLabel(u.paidOn)}. {u.reason}</p>
		{/each}
	</section>

	<section class="panel space-y-4 p-5 md:p-6" aria-label="Expenses">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div>
				<h2 class="text-xl font-light">Expenses in {data.year}</h2>
				<p class="text-sm text-ink-muted">Costs paid from the fund, such as bank charges.</p>
			</div>
			<Button variant="outline" onclick={() => (adding = true)}><PlusIcon /> Add expense</Button>
		</div>
		{#if data.expenses.length === 0}
			<p class="text-sm text-ink-muted">None recorded.</p>
		{:else}
			<ul class="divide-y divide-dotted divide-ink/20 text-sm">
				{#each data.expenses as x (x.id)}
					<li class="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 {x.voidedAt ? 'text-ink-muted' : ''}">
						<span class="w-28 tabular-nums">{dayLabel(x.spentOn)}</span>
						<span class="min-w-40 flex-1">
							<span class={x.voidedAt ? 'line-through' : ''}>{x.note}</span>
							<span class="block text-xs text-ink-muted">
								{x.voidedAt ? `Voided: ${x.voidReason}` : `Added by ${x.by ?? 'unknown'}`}
							</span>
						</span>
						<span class="tabular-nums {x.voidedAt ? 'line-through' : 'font-medium'}">{money(x.amountCentavos)}</span>
						{#if !x.voidedAt}
							<Button
								variant="ghost"
								size="sm"
								aria-label="Void {x.note}, {money(x.amountCentavos)}"
								onclick={() =>
									(undoing = {
										action: 'voidExpense',
										id: x.id,
										title: 'Void this expense',
										effect: data.shared
											? `${x.note}, ${money(x.amountCentavos)}. ${data.year} is already shared, so this money is added to the next year.`
											: `${x.note}, ${money(x.amountCentavos)}. The money goes back into the fund.`
									})}>Void</Button
							>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>

<Dialog.Root bind:open={adding}>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title class="font-display text-2xl font-light">Add expense</Dialog.Title>
			<Dialog.Description>
				It is taken from the fund's cash and from the year it is dated in. If that year is already shared, it comes off the next one.
			</Dialog.Description>
		</Dialog.Header>
		<form method="POST" action="?/addExpense" use:enhance={submit} class="space-y-4">
			<div class="grid gap-4 sm:grid-cols-2">
				<div class="space-y-1.5">
					<Label for="spentOn">Paid on</Label>
					<Input id="spentOn" name="spentOn" type="date" max={data.today} value={data.today} required />
				</div>
				<div class="space-y-1.5">
					<Label for="exAmount">Amount (₱)</Label>
					<Input id="exAmount" name="amount" type="number" min="0.01" step="0.01" required />
				</div>
				<div class="space-y-1.5 sm:col-span-2">
					<Label for="exNote">What it was for</Label>
					<Input id="exNote" name="note" minlength={3} maxlength={300} placeholder="Bank charge" required />
				</div>
			</div>
			<Dialog.Footer class="gap-2">
				<Button type="button" variant="outline" onclick={() => (adding = false)}>Cancel</Button>
				<Button type="submit" disabled={busy}>Add expense</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root open={undoing !== null} onOpenChange={(o) => !o && (undoing = null)}>
	<Dialog.Content class="sm:max-w-md">
		{#if undoing}
			<Dialog.Header>
				<Dialog.Title class="font-display text-2xl font-light">{undoing.title}</Dialog.Title>
				<Dialog.Description>{undoing.effect}</Dialog.Description>
			</Dialog.Header>
			<form method="POST" action="?/{undoing.action}" use:enhance={submit} class="space-y-4">
				<input type="hidden" name="id" value={undoing.id} />
				<div class="space-y-1.5">
					<Label for="undoReason">Reason</Label>
					<Input id="undoReason" name="reason" minlength={3} maxlength={300} required />
				</div>
				<Dialog.Footer class="gap-2">
					<Button type="button" variant="outline" onclick={() => (undoing = null)}>Keep it</Button>
					<Button type="submit" disabled={busy}>{undoing.action === 'undo' ? 'Undo sharing' : 'Void expense'}</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
