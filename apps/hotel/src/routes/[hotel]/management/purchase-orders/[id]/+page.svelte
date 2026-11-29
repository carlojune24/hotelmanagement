<script lang="ts">
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import { toast } from 'svelte-sonner';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Textarea } from '$lib/components/ui/textarea/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import CheckIcon from '@lucide/svelte/icons/check';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import PoDraftForm from '$lib/components/staff/po-draft-form.svelte';
	import MoneyTrail from '$lib/components/staff/money-trail.svelte';
	import ActivityLog from '$lib/components/staff/activity-log.svelte';
	import ReceiptPhotos from '$lib/components/staff/receipt-photos.svelte';
	import VendorCombobox from '$lib/components/staff/vendor-combobox.svelte';
	import { COUNT_UNIT, UNITS, formatQty, toMilli } from '$lib/stock-units';
	import { PO_STATUS_LABEL, PO_STEPS, advanceTone, daysOut, peso, toCentavos } from '$lib/purchase-orders';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	const base = $derived(`/${page.params.hotel}/management/purchase-orders`);
	const po = $derived(data.po);
	const status = $derived(po.status);
	const caps = $derived(data.poCaps);
	const stepIndex = $derived(PO_STEPS.indexOf(status));
	const when = new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
	const fmt = (d: Date | string | null) => (d ? when.format(new Date(d)) : '');
	const days = $derived(daysOut(po.releasedAt));
	// Only an approved list goes to the market: nothing prints before Finance says yes.
	const printable = $derived(status === 'approved' || status === 'cash_out' || status === 'closed');
	const tone = $derived(advanceTone(days));
	const today = new Date().toISOString().slice(0, 10);
	const accountName = (id: string) => data.accounts.find((a) => a.id === id)?.name ?? 'Pick an account';

	$effect(() => {
		if (form?.error) toast.error(form.error);
		else if (form && 'ok' in form && form.ok) toast.success(form.ok);
	});

	let busy = $state(false);
	const submitting = () => {
		busy = true;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			busy = false;
			await update({ reset: false });
			// The PO has moved on (or come back): any half-open reject / cancel box must not linger.
			rejecting = false;
			cancelling = false;
		};
	};

	// --- Reject / cancel -------------------------------------------------------
	let rejecting = $state(false);
	let cancelling = $state(false);
	let returnAccountId = $state('');
	const canCancel = $derived(
		status === 'cash_out'
			? caps.canPay
			: status === 'approved'
				? caps.canApprove || caps.canPay
				: status === 'draft' || status === 'submitted'
					? caps.canDraft || caps.canApprove
					: false
	);

	// --- Release cash ----------------------------------------------------------
	let buyer = $state('');
	// svelte-ignore state_referenced_locally
	let amount = $state(String(data.po.estimateCentavos / 100));
	let advanceAccountId = $state('');
	const amountC = $derived(toCentavos(amount) ?? 0);
	const advanceAccount = $derived(data.accounts.find((a) => a.id === advanceAccountId));
	const shortOfCash = $derived(!!advanceAccount && advanceAccount.balance < amountC);

	// --- Liquidate ---------------------------------------------------------------
	type Item = { id: string; name: string; unit: 'g' | 'ml' | 'pcs'; department: 'hotel' | 'dining' };
	type Receipt = { key: number; vendor: string; receiptNo: string; date: string; total: string; hotel: string; dining: string; photos: number };
	type Line = { itemId: string; name: string; unit: Item['unit']; department: Item['department']; planned: number | null; qty: string; qtyUnit: string; expiresOn: string; receipt: number };

	let nextKey = 1;
	const newReceipt = (vendor = ''): Receipt => ({ key: nextKey++, vendor, receiptNo: '', date: today, total: '', hotel: '', dining: '', photos: 0 });
	// svelte-ignore state_referenced_locally
	let receipts = $state<Receipt[]>([newReceipt(data.vendor ?? '')]);
	// svelte-ignore state_referenced_locally
	let lines = $state<Line[]>(
		data.lines
			.filter((l) => l.plannedQtyMilli != null)
			.map((l) => ({ itemId: l.itemId, name: l.name, unit: l.unit, department: l.department, planned: l.plannedQtyMilli, qty: '', qtyUnit: COUNT_UNIT[l.unit].key, expiresOn: '', receipt: 0 }))
	);
	let changeCounted = $state('');
	let settleAccountId = $state('');

	const items = $derived((data.form?.items ?? []) as Item[]);
	const onPo = $derived(new Set(lines.map((l) => l.itemId)));
	const extraChoices = $derived(items.filter((i) => !onPo.has(i.id)));
	let addPick = $state('');
	function addExtra(id: string) {
		const it = items.find((i) => i.id === id);
		if (!it) return;
		lines.push({ itemId: it.id, name: it.name, unit: it.unit, department: it.department, planned: null, qty: '', qtyUnit: COUNT_UNIT[it.unit].key, expiresOn: '', receipt: 0 });
		addPick = '';
	}
	function removeReceipt(i: number) {
		receipts.splice(i, 1);
		for (const l of lines) if (l.receipt === i) l.receipt = 0;
			else if (l.receipt > i) l.receipt -= 1;
	}

	const bought = (l: Line) => Number(l.qty) > 0;
	const multi = $derived(receipts.length > 1);
	const receiptState = $derived(
		receipts.map((r, i) => {
			const depts = new Set(lines.filter((l) => bought(l) && l.receipt === i).map((l) => l.department));
			const total = toCentavos(r.total) ?? 0;
			const mixed = depts.size === 2;
			const h = toCentavos(r.hotel) ?? 0;
			const d = toCentavos(r.dining) ?? 0;
			const gap = total - h - d;
			let problem = '';
			if (!r.vendor.trim()) problem = 'Who sold it?';
			else if (total <= 0) problem = 'Enter the total.';
			else if (r.photos === 0) problem = 'Add a photo of the receipt.';
			else if (depts.size === 0) problem = 'No items on this receipt yet.';
			else if (mixed && (h <= 0 || d <= 0)) problem = 'Split it between Hotel and Dining.';
			else if (mixed && gap !== 0) problem = gap > 0 ? `${peso(gap)} not assigned.` : `${peso(-gap)} too much assigned.`;
			return { total, mixed, gap, problem, depts };
		})
	);
	const spent = $derived(receiptState.reduce((n, r) => n + r.total, 0));
	const advance = $derived(po.advanceCentavos ?? 0);
	const change = $derived(Math.max(0, advance - spent));
	const topUp = $derived(Math.max(0, spent - advance));
	const countedC = $derived(toCentavos(changeCounted));
	const unanswered = $derived(lines.filter((l) => l.planned != null && l.qty === '').length);
	const badExtras = $derived(lines.some((l) => l.planned == null && !bought(l)));
	const diningSpent = $derived(
		receipts.reduce((n, r, i) => n + (receiptState[i]!.mixed ? (toCentavos(r.dining) ?? 0) : receiptState[i]!.depts.has('dining') ? receiptState[i]!.total : 0), 0)
	);
	const closeProblem = $derived(
		unanswered
			? `Fill in Bought for ${unanswered} item${unanswered === 1 ? '' : 's'} (0 if not bought).`
			: badExtras
				? 'An added item needs a quantity.'
				: !lines.some(bought)
					? 'Nothing bought? Cancel the PO and return the cash instead.'
					: receiptState.findIndex((r) => r.problem) >= 0
						? `Receipt #${receiptState.findIndex((r) => r.problem) + 1}: ${receiptState.find((r) => r.problem)!.problem}`
						: (change > 0 || topUp > 0) && !settleAccountId
							? 'Pick the cash account.'
							: change > 0 && countedC !== change
								? `Count the change: it should be ${peso(change)}.`
								: ''
	);
	const receiptsJson = $derived(JSON.stringify(receipts.map((r) => ({ vendor: r.vendor, receiptNo: r.receiptNo, date: r.date, total: r.total, hotel: r.hotel, dining: r.dining }))));
	const linesJson = $derived(
		JSON.stringify(lines.map((l) => ({ itemId: l.itemId, qty: Number(l.qty) || 0, unit: l.qtyUnit, expiresOn: l.expiresOn, receipt: multi ? l.receipt : 0 })))
	);
	// Read-only figures, from what was recorded.
	const spentRec = $derived(data.receipts.reduce((n, r) => n + r.totalCentavos, 0));
	const diningRec = $derived(data.receipts.reduce((n, r) => n + r.diningCentavos, 0));
	const overEstimate = $derived(spentRec - po.estimateCentavos);
	const signedQty = (m: number, unit: Item['unit']) => `${m > 0 ? '+' : '−'}${formatQty(Math.abs(m), unit)}`;
	const tag = (a: { entityType: string; entityId: string | null }) => {
		if (a.entityType === 'purchase_order') return null;
		const r = data.receipts.find((x) => x.hotelExpenseId === a.entityId || x.diningExpenseId === a.entityId);
		return r ? `receipt #${r.position} ${r.hotelExpenseId === a.entityId ? 'Hotel' : 'Dining'} expense` : 'expense';
	};
	const receiptLabel = (i: number) => `#${i + 1}${receipts[i]?.vendor.trim() ? ` ${receipts[i]!.vendor.trim()}` : ''}`;
</script>

<svelte:head><title>{data.code} · Purchase orders</title></svelte:head>

<div class="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
	<div class="max-w-4xl">
		<a href={base} class="text-sm text-ink-muted hover:text-ink">← Purchase orders</a>
		<div class="mt-2 flex flex-wrap items-start justify-between gap-3">
			<div>
				<h1 class="text-base font-semibold text-ink"><span class="tabular-nums">{data.code}</span> · {data.vendor ?? 'Any supplier'}</h1>
				<p class="mt-1 text-sm text-ink-muted">
					Estimate <span class="tabular-nums text-ink">{peso(po.estimateCentavos)}</span>
					{#if data.createdByName}· drafted by {data.createdByName}{/if}
					{#if po.approvedAt}· approved by {data.approvedByName ?? 'Finance'} {fmt(po.approvedAt)}{/if}
				</p>
			</div>
			{#if printable}
				<Button variant="outline" href="/{page.params.hotel}/print/purchase-order/{po.id}" target="_blank" rel="noopener"><PrinterIcon class="size-4" />Print buyer's list</Button>
			{/if}
		</div>

		<!-- Status rail -->
		{#if status === 'cancelled'}
			<p class="mt-5 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-ink">
				Cancelled {fmt(po.cancelledAt)}{data.cancelledByName ? ` by ${data.cancelledByName}` : ''}: {po.cancelReason}
				{#if po.advanceCentavos}· the {peso(po.advanceCentavos)} advance went back into {data.settleAccountName ?? 'the account'}.{/if}
			</p>
		{:else}
			<ol class="mt-5 grid grid-cols-5 gap-1" aria-label="Status">
				{#each PO_STEPS as s, i (s)}
					{@const done = i < stepIndex || status === 'closed'}
					{@const current = i === stepIndex && status !== 'closed'}
					<li class="min-w-0" aria-current={current ? 'step' : undefined}>
						<div class="h-1 rounded-full {done ? 'bg-ink' : current ? 'bg-ink/60' : 'bg-border'}"></div>
						<p class="mt-1.5 hidden items-center gap-1 truncate text-xs sm:flex {current ? 'font-semibold text-ink' : done ? 'text-ink' : 'text-ink-muted'}">
							{#if done}<CheckIcon class="size-3 shrink-0" aria-hidden="true" />{/if}{PO_STATUS_LABEL[s]}
						</p>
					</li>
				{/each}
			</ol>
			<!-- Five labels don't fit a phone: there, one line names the step. -->
			<p class="mt-1.5 text-xs font-semibold text-ink sm:hidden">Step {Math.min(stepIndex, 4) + 1} of 5 · {PO_STATUS_LABEL[status]}</p>
		{/if}

		{#if status === 'draft' && po.rejectReason}
			<p class="mt-4 flex gap-2 rounded-md border border-danger/40 bg-danger/5 px-3 py-2 text-sm text-ink">
				<TriangleAlertIcon class="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
				<span>Rejected{data.rejectedByName ? ` by ${data.rejectedByName}` : ''} {fmt(po.rejectedAt)}: <strong class="font-medium">{po.rejectReason}</strong>. Fix it and submit again.</span>
			</p>
		{/if}
		{#if po.note}<p class="mt-4 text-sm text-ink"><span class="text-ink-muted">Note:</span> {po.note}</p>{/if}

		{#if status === 'draft' && caps.canDraft && data.form}
			<!-- Draft: edit in place -->
			<PoDraftForm
				items={data.form.items}
				vendors={data.form.vendors}
				shoppingIds={data.form.shoppingIds}
				action="?/save"
				cancelHref={base}
				initial={{ vendor: data.vendor ?? '', estimate: String(po.estimateCentavos / 100), note: po.note ?? '', rows: data.draftRows }}
			/>
		{:else if status === 'cash_out' && caps.canPay}
			<!-- Liquidation -->
			<p class="mt-5 text-sm {tone === 'red' ? 'text-danger' : 'text-ink'}">
				<span class="font-medium tabular-nums">{peso(advance)}</span> held by <span class="font-medium">{po.buyerName}</span>, from {data.advanceAccountName}, handed over by {data.releasedByName ?? 'Finance'}
				{fmt(po.releasedAt)} · out {days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'}`}
			</p>
			<form method="POST" action="?/liquidate" enctype="multipart/form-data" use:enhance={submitting}>
				<input type="hidden" name="receipts" value={receiptsJson} />
				<input type="hidden" name="lines" value={linesJson} />

				<section class="mt-8" aria-labelledby="lq-receipts">
					<div class="flex items-center justify-between border-b border-border pb-2">
						<h2 id="lq-receipts" class="text-sm font-semibold tracking-wide text-ink uppercase">
							Receipts<span class="ml-1 font-normal tabular-nums text-ink-muted">{receipts.length}</span>
						</h2>
						<Button type="button" variant="ghost" size="sm" onclick={() => receipts.push(newReceipt())}><PlusIcon class="size-4" />Add receipt</Button>
					</div>
					<ul class="divide-y divide-border">
						{#each receipts as r, i (r.key)}
							{@const st = receiptState[i]!}
							<li class="py-4">
								<div class="flex items-center justify-between gap-2">
									<p class="text-sm font-semibold text-ink">Receipt #{i + 1}</p>
									{#if multi}
										<Button type="button" variant="ghost" size="icon" aria-label="Remove receipt {i + 1}" onclick={() => removeReceipt(i)}><XIcon class="size-4" /></Button>
									{/if}
								</div>
								<div class="mt-2 grid gap-3 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_9.5rem_8.5rem]">
									<div>
										<Label for="lq-vendor-{r.key}">Supplier</Label>
										<VendorCombobox vendors={data.form?.vendors ?? []} bind:value={r.vendor} id="lq-vendor-{r.key}" name="vendor_{i}" />
										{#if data.vendor && r.vendor.trim() && r.vendor.trim().toLowerCase() !== data.vendor.toLowerCase()}
											<p class="mt-1 text-xs text-ink-muted">Supplier changed (planned: {data.vendor})</p>
										{/if}
									</div>
									<div>
										<Label for="lq-no-{r.key}">OR / receipt no.</Label>
										<Input id="lq-no-{r.key}" bind:value={r.receiptNo} maxlength={120} class="mt-1" />
									</div>
									<div>
										<Label for="lq-date-{r.key}">Date on it</Label>
										<Input id="lq-date-{r.key}" type="date" bind:value={r.date} class="mt-1" />
									</div>
									<div>
										<Label for="lq-total-{r.key}">Total (₱)</Label>
										<Input id="lq-total-{r.key}" type="number" min="0.01" step="0.01" inputmode="decimal" bind:value={r.total} class="mt-1 tabular-nums" />
									</div>
								</div>
								{#if st.mixed}
									<div class="mt-3 rounded-md bg-surface-2 px-3 py-2.5">
										<p class="text-sm text-ink">Has Hotel and Dining items. How much was each?</p>
										<div class="mt-2 flex flex-wrap items-end gap-3">
											<div>
												<Label for="lq-din-{r.key}" class="text-xs">Dining (₱)</Label>
												<Input id="lq-din-{r.key}" type="number" min="0" step="0.01" inputmode="decimal" bind:value={r.dining} class="mt-1 w-36 tabular-nums" />
											</div>
											<div>
												<Label for="lq-hot-{r.key}" class="text-xs">Hotel (₱)</Label>
												<Input id="lq-hot-{r.key}" type="number" min="0" step="0.01" inputmode="decimal" bind:value={r.hotel} class="mt-1 w-36 tabular-nums" />
											</div>
											<p class="pb-2 text-sm tabular-nums {st.gap === 0 && st.total > 0 ? 'text-ink' : 'text-danger'}" aria-live="polite">
												{#if st.total > 0 && st.gap === 0}= {peso(st.total)} <CheckIcon class="inline size-3.5" aria-label="balanced" />{:else if st.gap > 0}{peso(st.gap)} not assigned{:else if st.gap < 0}{peso(-st.gap)} too much{/if}
											</p>
										</div>
									</div>
								{/if}
								<div class="mt-3">
									<Label for="lq-photos-{r.key}">Receipt photo{r.photos > 1 ? `s (${r.photos})` : ''}</Label>
									<Input
										id="lq-photos-{r.key}"
										name="photos_{i}"
										type="file"
										accept="image/*"
										capture="environment"
										multiple
										class="mt-1"
										onchange={(e) => (r.photos = e.currentTarget.files?.length ?? 0)}
									/>
								</div>
							</li>
						{/each}
					</ul>
				</section>

				<section class="mt-6" aria-labelledby="lq-items">
					<h2 id="lq-items" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">
						Items bought<span class="ml-1 font-normal tabular-nums text-ink-muted">{lines.filter(bought).length}</span>
					</h2>
					<p class="mt-2 text-xs text-ink-muted">Type what actually came back. 0 = not bought; it goes back on the shopping list.</p>
					<div
						class="mt-3 hidden gap-2 text-xs font-medium text-ink-muted sm:grid {multi
							? 'grid-cols-[minmax(0,1fr)_6rem_5.5rem_5.5rem_9.5rem_10rem]'
							: 'grid-cols-[minmax(0,1fr)_6rem_5.5rem_5.5rem_9.5rem]'}"
					>
						<span>Item</span><span>Planned</span><span>Bought</span><span>Unit</span><span>Expiry (optional)</span>{#if multi}<span>Receipt</span>{/if}
					</div>
					<ul class="mt-2 space-y-3 sm:space-y-2">
						{#each lines as l, i (l.itemId)}
							<li
								class="grid grid-cols-2 gap-2 border-b border-border pb-3 sm:border-0 sm:pb-0 {multi
									? 'sm:grid-cols-[minmax(0,1fr)_6rem_5.5rem_5.5rem_9.5rem_10rem]'
									: 'sm:grid-cols-[minmax(0,1fr)_6rem_5.5rem_5.5rem_9.5rem]'} sm:items-center"
							>
								<div class="col-span-2 min-w-0 sm:col-span-1">
									<p class="truncate text-sm text-ink">{l.name}</p>
									<p class="text-xs text-ink-muted">
										{l.department === 'dining' ? 'Dining' : 'Hotel'}{#if l.planned == null}<span class="font-medium text-ink">{' · Not on PO'}</span>{/if}
									</p>
								</div>
								<p class="self-center text-sm tabular-nums text-ink-muted"><span class="sm:hidden">{'Planned '}</span>{l.planned != null ? formatQty(l.planned, l.unit) : '—'}</p>
								<Input bind:value={l.qty} type="number" min="0" step="any" inputmode="decimal" placeholder="Bought" required class="tabular-nums" aria-label="Bought of {l.name}" />
								<Select.Root type="single" bind:value={l.qtyUnit}>
									<Select.Trigger class="w-full" aria-label="Unit of {l.name}">{UNITS[l.unit].find((u) => u.key === l.qtyUnit)?.label ?? l.qtyUnit}</Select.Trigger>
									<Select.Content>
										{#each UNITS[l.unit] as u (u.key)}<Select.Item value={u.key} label={u.label} />{/each}
									</Select.Content>
								</Select.Root>
								<Input bind:value={l.expiresOn} type="date" disabled={!bought(l)} aria-label="Expiry of {l.name}" />
								{#if multi}
									<Select.Root type="single" value={String(l.receipt)} onValueChange={(v) => (l.receipt = Number(v))} disabled={!bought(l)}>
										<Select.Trigger class="w-full min-w-0" aria-label="Receipt for {l.name}"><span class="truncate">{receiptLabel(l.receipt)}</span></Select.Trigger>
										<Select.Content>
											{#each receipts as _, ri (ri)}<Select.Item value={String(ri)} label={receiptLabel(ri)} />{/each}
										</Select.Content>
									</Select.Root>
								{/if}
								{#if l.planned == null}
									<Button type="button" variant="ghost" size="sm" class="col-span-2 justify-self-start sm:col-span-full" onclick={() => lines.splice(i, 1)}>
										<XIcon class="size-4" />Remove {l.name}
									</Button>
								{/if}
								{#if bought(l) && l.qtyUnit !== l.unit}
									{@const m = toMilli(Number(l.qty), l.qtyUnit, l.unit)}
									{#if m}<p class="col-span-full -mt-1 text-xs text-ink-muted">= {formatQty(m, l.unit)}</p>{/if}
								{/if}
							</li>
						{/each}
					</ul>
					{#if extraChoices.length}
						<div class="mt-3 max-w-sm">
							<Select.Root type="single" value={addPick} onValueChange={addExtra}>
								<Select.Trigger class="w-full" aria-label="Add an item bought that was not on the PO">
									<span class="flex items-center gap-1.5 text-ink-muted"><PlusIcon class="size-4" />Add an item bought (not on PO)</span>
								</Select.Trigger>
								<Select.Content>
									{#each extraChoices as o (o.id)}<Select.Item value={o.id} label={o.name} />{/each}
								</Select.Content>
							</Select.Root>
						</div>
					{/if}
				</section>

				<section class="mt-8" aria-labelledby="lq-settle">
					<h2 id="lq-settle" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">Settle the advance</h2>
					<dl class="mt-3 grid max-w-md grid-cols-[1fr_auto] gap-y-1 text-sm">
						<dt class="text-ink-muted">Advance</dt>
						<dd class="text-right tabular-nums text-ink">{peso(advance)}</dd>
						<dt class="text-ink-muted">Spent <span class="text-xs">(Dining {peso(diningSpent)} · Hotel {peso(spent - diningSpent)})</span></dt>
						<dd class="text-right tabular-nums text-ink">− {peso(spent)}</dd>
						<dt class="border-t border-border pt-1 font-medium text-ink">{topUp > 0 ? `Pay back to ${po.buyerName}` : 'Change to return'}</dt>
						<dd class="border-t border-border pt-1 text-right font-semibold tabular-nums text-ink">{peso(topUp > 0 ? topUp : change)}</dd>
					</dl>
					{#if change > 0 || topUp > 0}
						<div class="mt-4 grid max-w-xl gap-4 sm:grid-cols-2">
							{#if change > 0}
								<div>
									<Label for="lq-counted">Change counted (₱)</Label>
									<Input id="lq-counted" name="changeCounted" type="number" min="0" step="0.01" inputmode="decimal" bind:value={changeCounted} class="mt-1.5 tabular-nums" />
									{#if countedC != null && countedC !== change}<p class="mt-1 text-xs text-danger">Should be {peso(change)}. Count again.</p>{/if}
								</div>
							{/if}
							<div>
								<Label for="lq-account">{change > 0 ? 'Put the change into' : 'Pay it from'}</Label>
								<input type="hidden" name="settleAccountId" value={settleAccountId} />
								<Select.Root type="single" bind:value={settleAccountId}>
									<Select.Trigger id="lq-account" class="mt-1.5 w-full">{accountName(settleAccountId)}</Select.Trigger>
									<Select.Content>
										{#each data.accounts as a (a.id)}<Select.Item value={a.id} label="{a.name} · {peso(a.balance)}" />{/each}
									</Select.Content>
								</Select.Root>
							</div>
						</div>
					{/if}
				</section>

				<div class="sticky bottom-0 mt-8 flex flex-wrap items-center gap-3 border-t border-border bg-background py-3">
					<p class="flex-1 text-sm {closeProblem ? 'text-ink-muted' : 'text-ink'}" aria-live="polite">
						{#if closeProblem}{closeProblem}{:else}
							Adds {lines.filter(bought).length} item{lines.filter(bought).length === 1 ? '' : 's'} to stock · {receipts.length} receipt{multi ? 's' : ''} ({peso(spent)}) to Finance{change ? ` · ${peso(change)} back` : ''}{topUp ? ` · ${peso(topUp)} to ${po.buyerName}` : ''}
						{/if}
					</p>
					<Button type="submit" disabled={busy || !!closeProblem}>Close PO</Button>
				</div>
			</form>
		{:else}
			<!-- Figures: once cash has gone out -->
			{#if po.advanceCentavos != null}
				<dl class="mt-6 grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border text-sm sm:grid-cols-5">
					<div class="bg-background p-3">
						<dt class="text-xs text-ink-muted">Estimate</dt>
						<dd class="mt-0.5 text-base font-medium tabular-nums text-ink">{peso(po.estimateCentavos)}</dd>
					</div>
					<div class="bg-background p-3">
						<dt class="text-xs text-ink-muted">Advance</dt>
						<dd class="mt-0.5 text-base font-medium tabular-nums text-ink">{peso(po.advanceCentavos)}</dd>
						<dd class="text-xs text-ink-muted">to {po.buyerName} · {data.advanceAccountName ?? 'account'}</dd>
					</div>
					<div class="bg-background p-3">
						<dt class="text-xs text-ink-muted">Spent</dt>
						<dd class="mt-0.5 text-base font-medium tabular-nums text-ink">{status === 'closed' ? peso(spentRec) : '—'}</dd>
						{#if status === 'closed'}<dd class="text-xs tabular-nums text-ink-muted">Dining {peso(diningRec)} · Hotel {peso(spentRec - diningRec)}</dd>{/if}
					</div>
					<div class="bg-background p-3">
						<dt class="text-xs text-ink-muted">{po.reimbursedCentavos ? 'Paid back to buyer' : status === 'cancelled' ? 'Returned' : 'Change back'}</dt>
						<dd class="mt-0.5 text-base font-medium tabular-nums text-ink">
							{status === 'closed' ? peso(po.reimbursedCentavos || po.changeCentavos || 0) : status === 'cancelled' ? peso(po.advanceCentavos) : '—'}
						</dd>
						{#if data.settleAccountName}<dd class="text-xs text-ink-muted">{po.reimbursedCentavos ? 'from' : 'into'} {data.settleAccountName}</dd>{/if}
					</div>
					<div class="col-span-2 bg-background p-3 sm:col-span-1">
						<dt class="text-xs text-ink-muted">Spent vs estimate</dt>
						{#if status === 'closed'}
							<dd class="mt-0.5 text-base font-medium tabular-nums {overEstimate > 0 ? 'text-danger' : 'text-ink'}">
								{overEstimate === 0 ? 'On estimate' : `${overEstimate > 0 ? '+' : '−'}${peso(Math.abs(overEstimate))}`}
							</dd>
							{#if overEstimate !== 0}<dd class="text-xs text-ink-muted">{overEstimate > 0 ? 'over' : 'under'} the estimate</dd>{/if}
						{:else}
							<dd class="mt-0.5 text-base font-medium text-ink">—</dd>
						{/if}
					</div>
				</dl>
			{/if}

			<!-- Read-only items -->
			<section class="mt-8" aria-labelledby="po-items">
				<h2 id="po-items" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">
					Items<span class="ml-1 font-normal tabular-nums text-ink-muted">{data.lines.length}</span>
				</h2>
				<div class="overflow-x-auto">
					<table class="w-full text-sm">
						<thead>
							<tr class="border-b border-border text-left text-xs text-ink-muted">
								<th class="py-2 pr-3 font-medium">Item</th>
								<th class="py-2 pr-3 text-right font-medium">Planned</th>
								{#if status === 'closed'}
									<th class="py-2 pr-3 text-right font-medium">Bought</th>
									<th class="hidden py-2 pr-3 text-right font-medium sm:table-cell">Difference</th>
									<th class="hidden py-2 pr-3 font-medium sm:table-cell">Receipt</th>
									<th class="hidden py-2 pr-3 font-medium sm:table-cell">Expiry</th>
								{/if}
								<th class="py-2 font-medium print:hidden"><span class="sr-only">Stock</span></th>
							</tr>
						</thead>
						<tbody class="divide-y divide-border">
							{#each data.lines as l (l.id)}
								{@const rc = data.receipts.find((r) => r.id === l.receiptId)}
								{@const diff = l.plannedQtyMilli != null && l.boughtQtyMilli != null ? l.boughtQtyMilli - l.plannedQtyMilli : null}
								<tr>
									<td class="py-2.5 pr-3">
										<p class="text-base text-ink">{l.name}</p>
										<p class="text-xs text-ink-muted">
											{l.department === 'dining' ? 'Dining' : 'Hotel'}{#if l.plannedQtyMilli == null}<span class="font-medium text-ink">{' · Not on PO'}</span>{:else if !l.fromShoppingList}<span class="font-medium text-ink">{' · Not on shopping list'}</span>{/if}
										</p>
										{#if status === 'closed'}
											<!-- On a phone the receipt, expiry and difference columns fold in here. -->
											<p class="text-xs tabular-nums text-ink-muted sm:hidden">
												{[rc ? `receipt #${rc.position}` : null, l.expiresOn ? `exp ${l.expiresOn}` : null, diff ? signedQty(diff, l.unit) : null].filter(Boolean).join(' · ')}
											</p>
										{/if}
									</td>
									<td class="py-2.5 pr-3 text-right tabular-nums whitespace-nowrap {status === 'closed' ? 'text-ink-muted' : 'text-base font-medium text-ink'}">
										{l.plannedQtyMilli != null ? formatQty(l.plannedQtyMilli, l.unit) : '—'}
									</td>
									{#if status === 'closed'}
										<td class="py-2.5 pr-3 text-right text-base font-medium tabular-nums whitespace-nowrap {l.boughtQtyMilli ? 'text-ink' : 'text-ink-muted'}">
											{l.boughtQtyMilli ? formatQty(l.boughtQtyMilli, l.unit) : 'Not bought'}
										</td>
										<td class="hidden py-2.5 pr-3 text-right tabular-nums whitespace-nowrap text-ink-muted sm:table-cell">
											{l.plannedQtyMilli == null ? 'extra' : diff ? signedQty(diff, l.unit) : '—'}
										</td>
										<td class="hidden py-2.5 pr-3 tabular-nums text-ink-muted sm:table-cell">{rc ? `#${rc.position}` : '—'}</td>
										<td class="hidden py-2.5 pr-3 tabular-nums whitespace-nowrap text-ink-muted sm:table-cell">{l.expiresOn ?? '—'}</td>
									{/if}
									<td class="py-2.5 text-right print:hidden">
										<a href="/{page.params.hotel}/management/inventory/movements?item={l.itemId}" class="text-xs text-ink-muted underline underline-offset-2 hover:text-ink">Stock</a>
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
			</section>

			{#if status === 'submitted' && caps.canApprove}
				<section class="mt-8 rounded-lg border border-border p-4 print:hidden" aria-labelledby="po-approve">
					<h2 id="po-approve" class="text-sm font-semibold text-ink">Approve this purchase?</h2>
					<p class="mt-1 text-sm text-ink-muted">
						About <span class="tabular-nums text-ink">{peso(po.estimateCentavos)}</span> for {data.lines.length} item{data.lines.length === 1 ? '' : 's'}{#if data.lines.some((l) => !l.fromShoppingList)}, {data.lines.filter((l) => !l.fromShoppingList).length} of them not on the shopping list{/if}.
					</p>
					{#if rejecting}
						<form method="POST" action="?/reject" use:enhance={submitting} class="mt-3">
							<Label for="po-reject">Why? Inventory sees this.</Label>
							<Textarea id="po-reject" name="reason" rows={2} maxlength={500} required class="mt-1.5" />
							<div class="mt-3 flex gap-2">
								<Button type="submit" variant="destructive" disabled={busy}>Reject</Button>
								<Button type="button" variant="outline" onclick={() => (rejecting = false)}>Back</Button>
							</div>
						</form>
					{:else}
						<div class="mt-3 flex gap-2">
							<form method="POST" action="?/approve" use:enhance={submitting}><Button type="submit" disabled={busy}>Approve</Button></form>
							<Button type="button" variant="outline" onclick={() => (rejecting = true)}>Reject…</Button>
						</div>
					{/if}
				</section>
			{:else if status === 'submitted'}
				<p class="mt-6 text-sm text-ink-muted">Waiting for Finance to approve.</p>
			{/if}

			{#if status === 'approved' && caps.canPay}
				<section class="mt-8 rounded-lg border border-border p-4 print:hidden" aria-labelledby="po-release">
					<h2 id="po-release" class="text-sm font-semibold text-ink">Hand out the cash</h2>
					<form method="POST" action="?/release" use:enhance={submitting} class="mt-3 grid gap-4 sm:grid-cols-3">
						<div>
							<Label for="po-buyer">Buyer</Label>
							<Input id="po-buyer" name="buyer" list="po-buyers" bind:value={buyer} maxlength={120} required autocomplete="off" class="mt-1.5" placeholder="Pick or type a name" />
							<datalist id="po-buyers">{#each data.buyers as b (b)}<option value={b}></option>{/each}</datalist>
						</div>
						<div>
							<Label for="po-amount">Amount (₱)</Label>
							<Input id="po-amount" name="amount" type="number" min="0.01" step="0.01" inputmode="decimal" bind:value={amount} required class="mt-1.5 tabular-nums" />
						</div>
						<div>
							<Label for="po-from">From</Label>
							<input type="hidden" name="accountId" value={advanceAccountId} />
							<Select.Root type="single" bind:value={advanceAccountId}>
								<Select.Trigger id="po-from" class="mt-1.5 w-full">{accountName(advanceAccountId)}</Select.Trigger>
								<Select.Content>
									{#each data.accounts as a (a.id)}<Select.Item value={a.id} label="{a.name} · {peso(a.balance)}" />{/each}
								</Select.Content>
							</Select.Root>
							{#if shortOfCash}<p class="mt-1 text-xs text-danger">{advanceAccount?.name} only holds {peso(advanceAccount?.balance ?? 0)}.</p>{/if}
						</div>
						<div class="flex items-center gap-3 sm:col-span-3">
							<Button type="submit" disabled={busy || !buyer.trim() || amountC <= 0 || !advanceAccountId || shortOfCash}>Hand over {amountC > 0 ? peso(amountC) : ''}</Button>
							<p class="text-xs text-ink-muted">Recorded as an advance held by the buyer, not an expense, until it is liquidated.</p>
						</div>
					</form>
				</section>
			{:else if status === 'approved'}
				<p class="mt-6 text-sm text-ink-muted">Approved. Waiting for Finance to hand out the cash.</p>
			{/if}

			{#if status === 'cash_out'}
				<p class="mt-6 text-sm {tone === 'red' ? 'text-danger' : 'text-ink'}">
					{peso(advance)} held by <span class="font-medium">{po.buyerName}</span> since {fmt(po.releasedAt)}. Finance liquidates it with the buyer when they are back with the receipts and change.
				</p>
			{/if}

			{#if status === 'closed'}
				<section class="mt-8" aria-labelledby="po-receipts">
					<h2 id="po-receipts" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">Receipts</h2>
					<ul class="divide-y divide-border">
						{#each data.receipts as r (r.id)}
							<li class="py-3">
								<div class="flex items-start gap-3">
									<div class="min-w-0 flex-1">
										<p class="text-base text-ink">#{r.position} {r.vendor ?? 'Supplier'}{r.receiptNo ? ` · ${r.receiptNo}` : ''}</p>
										<p class="text-xs text-ink-muted">
											{r.receiptDate}
											{#if r.hotelCentavos && r.diningCentavos}· Dining {peso(r.diningCentavos)} · Hotel {peso(r.hotelCentavos)}{:else}· {r.diningCentavos ? 'Dining' : 'Hotel'}{/if}
											{#if data.canSeeExpenses}
												{#each [['Dining', r.diningExpenseId], ['Hotel', r.hotelExpenseId]].filter(([, e]) => e) as [label, eid] (eid)}
													{' · '}<a class="underline" href="/{page.params.hotel}/management/finance/expenses/{eid}">{label} expense</a>
												{/each}
											{/if}
										</p>
									</div>
									<p class="text-base font-medium tabular-nums text-ink">{peso(r.totalCentavos)}</p>
								</div>
								{#if r.photoUrls.length}
									<div class="mt-2">
										<ReceiptPhotos urls={r.photoUrls} alt="Receipt #{r.position}" />
									</div>
								{/if}
							</li>
						{/each}
					</ul>
				</section>
			{/if}
		{/if}

		<section class="mt-10" aria-labelledby="po-trail">
			<h2 id="po-trail" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">Money trail</h2>
			<div class="mt-3">
				<MoneyTrail steps={data.steps} timezone={data.timezone} showHeld links={data.canSeeExpenses} empty="No cash has gone out for this purchase order yet." />
			</div>
		</section>

		<section class="mt-8" aria-labelledby="po-activity">
			<h2 id="po-activity" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">Activity</h2>
			<div class="mt-3">
				<ActivityLog entries={data.activity} timezone={data.timezone} {tag} />
			</div>
		</section>

		{#if canCancel}
			<details class="mt-10 border-t border-border pt-4 print:hidden" bind:open={cancelling}>
				<summary class="cursor-pointer text-sm text-ink-muted hover:text-ink">Cancel this purchase order</summary>
				<form method="POST" action="?/cancel" use:enhance={submitting} class="mt-3 max-w-xl space-y-3">
					{#if status === 'cash_out'}
						<p class="text-sm text-ink">The buyer must hand back all {peso(advance)}. Count it before you cancel.</p>
						<div>
							<Label for="po-return">Put it back into</Label>
							<input type="hidden" name="returnAccountId" value={returnAccountId} />
							<Select.Root type="single" bind:value={returnAccountId}>
								<Select.Trigger id="po-return" class="mt-1.5 w-full">{accountName(returnAccountId)}</Select.Trigger>
								<Select.Content>
									{#each data.accounts as a (a.id)}<Select.Item value={a.id} label={a.name} />{/each}
								</Select.Content>
							</Select.Root>
						</div>
					{/if}
					<div>
						<Label for="po-cancel-reason">Why?</Label>
						<Textarea id="po-cancel-reason" name="reason" rows={2} maxlength={500} required class="mt-1.5" />
					</div>
					<Button type="submit" variant="destructive" disabled={busy || (status === 'cash_out' && !returnAccountId)}>
						{status === 'cash_out' ? `Cancel and take back ${peso(advance)}` : 'Cancel purchase order'}
					</Button>
				</form>
			</details>
		{/if}
	</div>
</div>
