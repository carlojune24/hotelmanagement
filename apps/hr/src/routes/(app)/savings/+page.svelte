<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { toast } from 'svelte-sonner';
	import CheckIcon from '@lucide/svelte/icons/check';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import SearchIcon from '@lucide/svelte/icons/search';
	import { money } from '$lib/components/payroll/money';
	import FundLoan from '$lib/components/savings/fund-loan.svelte';
	import SavingsGuide from '$lib/components/savings/savings-guide.svelte';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	type Filter = PageData['params']['state'];
	const FILTERS: Array<{ key: Filter; label: string }> = [
		{ key: 'all', label: 'All' },
		{ key: 'loan', label: 'With loan' },
		{ key: 'saving', label: 'Saving' },
		{ key: 'complete', label: 'Complete' },
		{ key: 'stopped', label: 'Stopped' }
	];
	const STATE = {
		saving: { label: 'Saving', variant: 'ok' },
		complete: { label: 'Complete', variant: 'gold' },
		stopped: { label: 'Stopped', variant: 'muted' }
	} as const;

	let adding = $state(false);
	let busy = $state(false);
	let employeeId = $state('');
	let newMonthly = $state<number | null>(null);
	let newOpening = $state<number | null>(null);

	const pesos = (c: number) => (c / 100).toFixed(2);
	/** `2026-10` → "Oct 2026". */
	const monthLabel = (ym: string) =>
		new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-PH', { month: 'short', year: 'numeric' });
	const dayLabel = (d: Date | string) =>
		new Date(d).toLocaleDateString('en-PH', { day: '2-digit', month: 'short', year: 'numeric' });
	const percent = (balance: number) => Math.min(100, Math.floor((balance / data.target) * 100));

	const open = $derived(data.openMember);
	const corrections = $derived(data.entries.filter((e) => e.kind === 'opening'));
	const employeeLabel = $derived(data.people.find((p) => p.id === employeeId)?.name ?? 'Choose a person');
	const monthsToTarget = $derived(
		newMonthly && newMonthly > 0 ? Math.max(0, Math.ceil((data.target / 100 - (newOpening ?? 0)) / newMonthly)) : null
	);

	/** Search, filters and paging live in the address, so a reload keeps your place. */
	const href = (o: { page?: number; size?: number; state?: Filter; member?: string } = {}) => {
		const sp = new URLSearchParams({
			page: String(o.page ?? data.page),
			size: String(o.size ?? data.pageSize),
			state: o.state ?? data.params.state
		});
		if (data.params.q) sp.set('q', data.params.q);
		if (o.member) sp.set('member', o.member);
		return `?${sp}`;
	};
	const printHref = $derived(`/print/savings?${new URLSearchParams({ state: data.params.state, q: data.params.q })}`);
	const show = (id: string | null) => goto(href({ member: id ?? undefined }), { noScroll: true, keepFocus: true });

	$effect(() => {
		if (form && 'error' in form && form.error) toast.error(form.error);
		else if (form && 'ok' in form && form.ok) {
			toast.success(form.ok);
			adding = false;
		}
	});

	function startAdding() {
		employeeId = '';
		newMonthly = null;
		newOpening = null;
		adding = true;
	}

	function submit() {
		busy = true;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			busy = false;
		};
	}
</script>

<svelte:head><title>Savings · HR</title></svelte:head>

{#snippet line(label: string, amount: number)}
	<div class="flex justify-between gap-4 border-b border-dotted border-ink/20 py-1 last:border-0">
		<dt class="text-ink-muted">{label}</dt>
		<dd class="font-medium tabular-nums {amount < 0 ? 'text-danger' : ''}">{money(amount)}</dd>
	</div>
{/snippet}

{#snippet bar(balance: number)}
	<div class="h-1.5 w-full rounded-full bg-ink/10" aria-hidden="true">
		<div class="h-1.5 rounded-full bg-gold-deep" style="width: {percent(balance)}%"></div>
	</div>
{/snippet}

<div class="mx-auto max-w-5xl space-y-6">
	<div class="flex flex-wrap items-end justify-between gap-3">
		<div>
			<h1 class="text-5xl font-light tracking-tight">Savings</h1>
			<p class="mt-2 max-w-2xl text-sm text-ink-muted">
				The employee savings fund. Each member's monthly amount is taken when you generate payroll, half in each cutoff,
				until they have saved {money(data.target)}. Members can borrow from the fund and share the interest it earns.
			</p>
		</div>
		<div class="flex flex-wrap items-center gap-2">
			<SavingsGuide target={data.target} />
			<Button variant="outline" size="sm" href="/savings/sharing">Yearly sharing</Button>
		</div>
	</div>

	<section class="panel space-y-5 p-5 md:p-6" aria-label="Savings">
		{#if data.summary.members === 0}
			<div class="hatch rounded-2xl px-6 py-14 text-center">
				<p class="text-lg">No members yet</p>
				<p class="mx-auto mt-1 mb-5 max-w-sm text-sm text-ink-muted">
					Add an employee once they have signed the deduction consent. Payroll saves for them from the month you choose.
				</p>
				<Button variant="gold" onclick={startAdding}><PlusIcon /> Add member</Button>
			</div>
		{:else}
			<div class="grid gap-x-10 gap-y-5 md:grid-cols-[auto_1fr_1fr] md:items-end">
				<div>
					<h2 class="text-sm text-ink-muted">Total fund</h2>
					<p class="font-display text-4xl font-light tabular-nums">{money(data.summary.fund)}</p>
					<p class="mt-1 text-sm text-ink-muted tabular-nums">
						{data.summary.members} member{data.summary.members === 1 ? '' : 's'}, {data.summary.complete} at the target
					</p>
				</div>
				<div>
					<h3 class="mb-1 text-sm font-medium">What it is made of</h3>
					<dl class="text-sm">
						{@render line("Members' savings", data.summary.savings)}
						{@render line('Earnings not yet shared', data.summary.unshared)}
					</dl>
				</div>
				<div>
					<h3 class="mb-1 text-sm font-medium">Where it is</h3>
					<dl class="text-sm">
						{@render line('Cash to lend', data.summary.cash)}
						{@render line(`Lent to ${data.summary.borrowers} member${data.summary.borrowers === 1 ? '' : 's'}`, data.summary.lent)}
					</dl>
				</div>
			</div>
			{#if data.summary.cash < 0}
				<p class="rounded-lg border border-dashed border-danger/50 px-4 py-2 text-sm">
					The fund has lent more than it holds, because savings were unlocked or corrected after a loan was released. Lock the
					payroll again or check the corrected amounts.
				</p>
			{/if}
			{#if data.summary.leftCount > 0}
				<p class="rounded-lg border border-dashed border-danger/50 px-4 py-2 text-sm">
					{data.summary.leftCount} member{data.summary.leftCount === 1 ? ' has' : 's have'} left the company with {money(
						data.summary.leftAmount
					)} still in the fund.
				</p>
			{/if}

			<div class="flex flex-wrap items-center gap-3">
				<form method="GET" class="relative min-w-56 flex-1" role="search">
					<input type="hidden" name="state" value={data.params.state} />
					<input type="hidden" name="size" value={data.pageSize} />
					<SearchIcon class="pointer-events-none absolute top-1/2 left-4 size-4 -translate-y-1/2 text-ink-muted" />
					<Input
						name="q"
						type="search"
						placeholder="Search name or number, then press Enter"
						aria-label="Search members"
						class="pl-10"
						value={data.params.q}
					/>
				</form>
				<Button variant="outline" href={printHref} target="_blank" rel="noopener"><PrinterIcon /> Print</Button>
				<Button variant="gold" onclick={startAdding}><PlusIcon /> Add member</Button>
			</div>

			<div class="flex flex-wrap gap-2" role="group" aria-label="Status">
				{#each FILTERS as f (f.key)}
					<a
						href={href({ state: f.key, page: 1 })}
						aria-current={data.params.state === f.key}
						class="rounded-full px-4 py-1.5 text-sm font-medium transition-colors {data.params.state === f.key
							? 'bg-ink text-white'
							: 'bg-ink/10 text-ink hover:bg-ink/15'}">{f.label}</a
					>
				{/each}
			</div>

			<Table.Root>
				<Table.Header>
					<Table.Row class="hover:bg-transparent">
						<Table.Head>Member</Table.Head>
						<Table.Head class="min-w-44">Savings</Table.Head>
						<Table.Head class="text-right">Est. earnings</Table.Head>
						<Table.Head class="text-right">Total owned</Table.Head>
						<Table.Head class="text-right">Owes</Table.Head>
						<Table.Head>Status</Table.Head>
						<Table.Head class="w-24"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.members as m (m.id)}
						<Table.Row>
							<Table.Cell>
								<p class="font-medium">{m.employeeName}</p>
								<p class="text-xs text-ink-muted">#{m.employeeNo}</p>
								{#if m.separated}
									<p class="text-xs font-medium text-danger">
										Has left{#if m.separationId}
											{' '}· <a href="/separations/{m.separationId}" class="underline underline-offset-4">Open separation</a>{/if}
									</p>
								{/if}
							</Table.Cell>
							<Table.Cell>
								<p class="mb-1.5 tabular-nums">
									<span class="font-medium">{money(m.balance)}</span>
									<span class="text-xs text-ink-muted">of {money(data.target)}</span>
								</p>
								{@render bar(m.balance)}
								{#if m.short}
									<p class="mt-1 text-xs font-medium text-danger tabular-nums">
										Last payslip saved {money(m.short.deducted)} of {money(m.short.due)}
									</p>
								{/if}
							</Table.Cell>
							<Table.Cell class="text-right tabular-nums">{m.estimated > 0 ? money(m.estimated) : '–'}</Table.Cell>
							<Table.Cell class="text-right font-medium tabular-nums">{money(m.owned)}</Table.Cell>
							<Table.Cell class="text-right tabular-nums">
								{#if m.loan}
									<p class="font-medium">{money(m.owes)}</p>
									<p class="text-xs text-ink-muted">
										{#if m.loan.paused}Paused{:else}{money(m.loan.payment)} a month{#if m.loan.expectedEnd}, ends {monthLabel(m.loan.expectedEnd)}{/if}{/if}
									</p>
									{#if m.loan.behind > 0}<p class="text-xs font-medium text-danger">Behind {money(m.loan.behind)}</p>{/if}
									{#if m.uncovered > 0}<p class="text-xs text-danger">{money(m.uncovered)} not covered by savings</p>{/if}
								{:else}–{/if}
							</Table.Cell>
							<Table.Cell>
								<Badge variant={STATE[m.state].variant}>
									{#if m.state === 'complete'}<CheckIcon />{:else}<span class="size-1.5 rounded-full bg-current opacity-70"></span>{/if}
									{STATE[m.state].label}
								</Badge>
							</Table.Cell>
							<Table.Cell class="text-right">
								<Button variant="outline" size="sm" aria-label="Open {m.employeeName}" onclick={() => show(m.id)}>Open</Button>
							</Table.Cell>
						</Table.Row>
					{:else}
						<Table.Row class="hover:bg-transparent">
							<Table.Cell colspan={7} class="py-10 text-center text-ink-muted">
								{data.params.state === 'loan' && !data.params.q ? 'Nobody owes the fund.' : 'No members match.'}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>

			<div class="flex flex-wrap items-center justify-between gap-3 text-sm text-ink-muted">
				<div class="flex items-center gap-2">
					<span id="rows-label">Rows per page</span>
					<Select.Root
						type="single"
						value={String(data.pageSize)}
						onValueChange={(v) => goto(href({ size: Number(v), page: 1 }), { keepFocus: true })}
					>
						<Select.Trigger size="sm" class="rounded-full bg-white px-3 text-ink" aria-labelledby="rows-label">
							{data.pageSize}
						</Select.Trigger>
						<Select.Content>
							{#each data.pageSizes as n (n)}<Select.Item value={String(n)} label={String(n)} />{/each}
						</Select.Content>
					</Select.Root>
				</div>
				<div class="flex items-center gap-2">
					<span class="tabular-nums">Page {data.page} of {data.pageCount} · {data.total} member{data.total === 1 ? '' : 's'}</span>
					{#if data.page <= 1}
						<Button variant="outline" size="sm" disabled>Previous</Button>
					{:else}
						<Button href={href({ page: data.page - 1 })} variant="outline" size="sm">Previous</Button>
					{/if}
					{#if data.page >= data.pageCount}
						<Button variant="outline" size="sm" disabled>Next</Button>
					{:else}
						<Button href={href({ page: data.page + 1 })} variant="outline" size="sm">Next</Button>
					{/if}
				</div>
			</div>
		{/if}
	</section>
</div>

<Dialog.Root bind:open={adding}>
	<Dialog.Content class="sm:max-w-xl">
		<Dialog.Header>
			<Dialog.Title class="font-display text-2xl font-light">Add member</Dialog.Title>
			<Dialog.Description>
				The monthly amount is taken half in each cutoff, after tax, contributions and loans.
			</Dialog.Description>
		</Dialog.Header>
		<form method="POST" action="?/add" use:enhance={submit} class="space-y-4">
			<div class="grid gap-4 sm:grid-cols-2">
				<div class="space-y-1.5 sm:col-span-2">
					<Label for="employeeId">Employee</Label>
					<Select.Root type="single" name="employeeId" bind:value={employeeId} required>
						<Select.Trigger id="employeeId" class="h-10 w-full rounded-full bg-white px-4">{employeeLabel}</Select.Trigger>
						<Select.Content class="max-h-72">
							{#each data.people as p (p.id)}
								<Select.Item value={p.id} label={p.name}>{p.name} · #{p.employeeNo}</Select.Item>
							{:else}
								<p class="px-3 py-2 text-sm text-ink-muted">Every current employee is already a member.</p>
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
				<div class="space-y-1.5">
					<Label for="monthly">Per month (₱)</Label>
					<Input id="monthly" name="monthly" type="number" min="1" step="0.01" bind:value={newMonthly} required />
				</div>
				<div class="space-y-1.5">
					<Label for="startPeriod">First deducted in</Label>
					<Input id="startPeriod" name="startPeriod" type="month" value={data.thisMonth} required />
				</div>
				<div class="space-y-1.5">
					<Label for="opening">Already saved (₱)</Label>
					<Input id="opening" name="opening" type="number" min="0" step="0.01" placeholder="0.00" bind:value={newOpening} />
					<p class="text-xs text-ink-muted">Saved before this system. Leave blank for a new saver.</p>
				</div>
				<div class="space-y-1.5">
					<Label for="consentOn">Consent signed on</Label>
					<Input id="consentOn" name="consentOn" type="date" max={data.today} required />
					<p class="text-xs text-ink-muted">Their written consent to have this deducted from pay.</p>
				</div>
			</div>
			<p class="min-h-5 text-sm tabular-nums" aria-live="polite">
				{#if monthsToTarget !== null}
					{monthsToTarget === 0
						? `Already at the ${money(data.target)} target, so nothing will be deducted.`
						: `Reaches ${money(data.target)} in ${monthsToTarget} month${monthsToTarget === 1 ? '' : 's'}.`}
				{/if}
			</p>
			<Dialog.Footer class="gap-2">
				<Button type="button" variant="outline" onclick={() => (adding = false)}>Cancel</Button>
				<Button type="submit" disabled={busy || !employeeId}>Add member</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root open={open !== null} onOpenChange={(o) => !o && show(null)}>
	<Dialog.Content class="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
		{#if open}
			<Dialog.Header class="bg-gold px-7 py-5 pr-14 text-ink">
				<Dialog.Title class="font-display text-2xl font-light">{open.employeeName}</Dialog.Title>
				<Dialog.Description class="text-ink/70">
					#{open.employeeNo} · saving from {monthLabel(open.startPeriod)} · consent signed {dayLabel(open.consentOn)}
				</Dialog.Description>
			</Dialog.Header>

			<div class="min-h-0 flex-1 space-y-6 overflow-y-auto px-7 py-6">
				<div class="space-y-2">
					<p class="flex flex-wrap items-baseline justify-between gap-2 tabular-nums">
						<span class="font-display text-3xl font-light">{money(open.balance)}</span>
						<span class="text-sm text-ink-muted">{percent(open.balance)}% of {money(data.target)}</span>
					</p>
					{@render bar(open.balance)}
					<p class="text-sm text-ink-muted tabular-nums">
						{#if open.opening > 0}{money(open.opening)} before this system + {money(open.saved)} from payroll.{/if}
						{#if open.withdrawn > 0}{money(open.withdrawn)} was settled when they left.{/if}
						{#if open.state === 'complete'}
							Target reached. Payroll no longer deducts savings.
						{:else if open.state === 'stopped'}
							Stopped: {open.statusNote}
						{:else if open.reaches}
							Reaches the target about {monthLabel(open.reaches)}.
						{/if}
					</p>
				</div>

				<dl class="text-sm">
					{@render line('Estimated earnings, not final until the year is shared out', open.estimated)}
					{@render line('Total owned', open.owned)}
				</dl>
				{#if data.shares.length > 0}
					<div class="space-y-1.5">
						<h3 class="text-sm font-medium">Shares paid out</h3>
						<dl class="text-sm">
							{#each data.shares as s (s.year)}
								{@render line(`${s.year}, paid ${dayLabel(s.paidOn)}`, s.amountCentavos)}
							{/each}
						</dl>
					</div>
				{/if}
				<Button variant="outline" size="sm" href="/print/savings/member/{open.id}" target="_blank" rel="noopener"><PrinterIcon /> Statement</Button>

				{#key open.id + (open.loan?.id ?? '')}
					<FundLoan member={open} rules={data.rules} today={data.today} nextMonth={data.nextMonth} {busy} {submit} />
				{/key}

				<div class="space-y-1.5">
					<h3 class="text-sm font-medium">Savings from payroll</h3>
					{#if data.history.length === 0}
						<p class="text-sm text-ink-muted">Not on any payslip yet.</p>
					{:else}
						<ul class="max-h-52 divide-y divide-dotted divide-ink/20 overflow-y-auto text-sm">
							{#each data.history as h (h.cutoffStart + h.cutoffEnd)}
								<li class="flex flex-wrap justify-between gap-x-3 py-1.5 tabular-nums">
									<span>
										{dayLabel(h.cutoffStart)} – {dayLabel(h.cutoffEnd)}
										{#if h.status === 'draft'}<span class="text-ink-muted"> · draft, not counted yet</span>{/if}
									</span>
									<span>
										{money(h.deductedCentavos)}{#if h.deductedCentavos < h.dueCentavos}<span class="text-danger">
												of {money(h.dueCentavos)}</span
											>{/if}
									</span>
								</li>
							{/each}
						</ul>
					{/if}
				</div>

				{#if corrections.some((e) => e.voidedAt)}
					<div class="space-y-1.5">
						<h3 class="text-sm font-medium">Corrections to savings before this system</h3>
						<ul class="text-sm text-ink-muted tabular-nums">
							{#each corrections as e (e.id)}
								<li class="flex justify-between gap-3 py-0.5">
									<span>{dayLabel(e.createdAt)}{e.by ? ` · ${e.by}` : ''}</span>
									<span class={e.voidedAt ? 'line-through' : 'text-ink'}>{money(e.amountCentavos)}{#if e.voidedAt}<span class="sr-only"> (replaced)</span>{/if}</span>
								</li>
							{/each}
						</ul>
					</div>
				{/if}

				<form method="POST" action="?/edit" use:enhance={submit} class="space-y-4 border-t border-dotted border-ink/20 pt-5">
					<h3 class="text-sm font-medium">Savings details</h3>
					<input type="hidden" name="memberId" value={open.id} />
					<div class="grid gap-4 sm:grid-cols-2">
						<div class="space-y-1.5">
							<Label for="eMonthly">Per month (₱)</Label>
							<Input id="eMonthly" name="monthly" type="number" min="1" step="0.01" value={pesos(open.monthly)} required />
						</div>
						<div class="space-y-1.5">
							<Label for="eStart">First deducted in</Label>
							<Input id="eStart" name="startPeriod" type="month" value={open.startPeriod} disabled={open.saved > 0} required />
							{#if open.saved > 0}<p class="text-xs text-ink-muted">Fixed, because a locked payslip already saved.</p>{/if}
						</div>
						<div class="space-y-1.5">
							<Label for="eOpening">Already saved (₱)</Label>
							<Input id="eOpening" name="opening" type="number" min="0" step="0.01" value={pesos(open.opening)} required />
						</div>
						<div class="space-y-1.5">
							<Label for="eConsent">Consent signed on</Label>
							<Input id="eConsent" name="consentOn" type="date" value={open.consentOn} max={data.today} required />
						</div>
					</div>
					<Button type="submit" variant="outline" disabled={busy}>Save changes</Button>
				</form>

				<form method="POST" action="?/status" use:enhance={submit} class="space-y-3 border-t border-dotted border-ink/20 pt-5">
					<input type="hidden" name="memberId" value={open.id} />
					{#if open.status === 'active'}
						<input type="hidden" name="to" value="stopped" />
						<div class="space-y-1.5">
							<Label for="sNote">Reason to stop saving</Label>
							<Input id="sNote" name="note" maxlength={300} required />
							<p class="text-xs text-ink-muted">Payroll stops deducting. Their savings stay in the fund.</p>
						</div>
						<Button type="submit" variant="outline" disabled={busy}>Stop saving</Button>
					{:else}
						<input type="hidden" name="to" value="active" />
						<Button type="submit" variant="gold" disabled={busy}>Resume saving</Button>
					{/if}
				</form>
			</div>
		{/if}
	</Dialog.Content>
</Dialog.Root>
