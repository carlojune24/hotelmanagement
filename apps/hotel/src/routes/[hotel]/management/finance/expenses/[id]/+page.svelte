<script lang="ts">
	import { page } from '$app/state';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import MoneyTrail from '$lib/components/staff/money-trail.svelte';
	import ActivityLog from '$lib/components/staff/activity-log.svelte';
	import ReceiptPhotos from '$lib/components/staff/receipt-photos.svelte';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import { formatQty } from '$lib/stock-units';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const e = $derived(data.expense);
	const po = $derived(data.purchase);
	const mgmt = $derived(`/${page.params.hotel}/management`);
	const listHref = $derived(`${mgmt}/finance/expenses`);
	const peso = (c: number) => `₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	const when = (d: string | Date | null) => (d ? new Date(d).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
	// paidAt is midnight of the picked "Paid on" day, so a time of day would be invented.
	const day = (d: string | Date | null) => (d ? new Date(d).toLocaleDateString('en-PH', { dateStyle: 'medium' }) : '—');
	const tag = (a: { entityType: string; entityId: string | null }) =>
		a.entityType === 'purchase_order' ? (po?.code ?? 'Purchase order') : a.entityId === e.id ? null : 'another receipt';
	const paidFrom = $derived(po ? `${po.buyerName ?? 'the buyer'}'s cash advance` : e.paidFromName);
	const paidHow = $derived([e.paymentMethod?.replace('_', ' '), e.paymentReferenceNo ? `ref ${e.paymentReferenceNo}` : null].filter(Boolean).join(' · '));
	// A PO expense's note is written by the system and repeats "Came from"; only what a person added (or a void reason) shows.
	const notes = $derived(
		(e.notes ?? '')
			.split('\n')
			.filter((l) => !(po && l.startsWith('From purchase order')))
			.join('\n')
			.trim()
	);

	const statusClass: Record<string, string> = {
		draft: 'border-border bg-surface-2 text-ink-muted',
		approved: 'border-transparent bg-brand/15 text-brand',
		paid: 'border-transparent bg-ok/15 text-ok',
		void: 'border-transparent bg-danger/15 text-danger'
	};
</script>

<svelte:head><title>{e.description} · Expenses</title></svelte:head>

<div class="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
	<div class="mb-4 flex items-center justify-between print:hidden">
		<a href={listHref} class="text-sm text-ink-muted underline underline-offset-2 hover:text-ink">← Expenses</a>
		<Button size="sm" variant="outline" onclick={() => window.print()}>
			<PrinterIcon class="size-4" aria-hidden="true" /> Print
		</Button>
	</div>

	<!-- Phone: header → receipt → record. Desktop: the record on the left, the receipt held beside it. -->
	<div class="grid gap-8 lg:grid-cols-[minmax(0,1fr)_24rem] print:block">
		<header class="min-w-0 lg:col-start-1 lg:row-start-1">
			<div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
				<div class="min-w-0">
					<h1 class="text-xl font-semibold tracking-tight text-balance text-ink">{e.description}</h1>
					<p class="mt-1 flex flex-wrap items-center gap-2 text-sm text-ink-muted">
						<span class="tabular-nums">{e.expenseDate}</span>
						<span class="rounded px-1.5 py-0.5 text-[11px] font-medium {e.source === 'dining' ? 'bg-warning/20 text-ink' : 'bg-brand/10 text-brand'}">{e.source === 'dining' ? 'Dining' : 'Hotel'}</span>
						<Badge variant="outline" class={statusClass[e.status]}>{e.status}</Badge>
						{#if data.restock}
							<a class="underline underline-offset-2 hover:text-ink" href="{mgmt}/inventory/restock/{data.restock.id}">From Inventory restock{data.restock.receiptNo ? ` ${data.restock.receiptNo}` : ''}</a>
						{/if}
						{#if po}
							<a class="underline underline-offset-2 hover:text-ink" href="{mgmt}/purchase-orders/{po.id}">From purchase order {po.code}</a>
						{/if}
					</p>
				</div>
				<div class="text-right">
					<p class="text-xs text-ink-muted">Amount</p>
					<p class="text-3xl font-semibold tabular-nums text-ink {e.status === 'void' ? 'line-through' : ''}">{peso(e.grossCentavos)}</p>
				</div>
			</div>

			<dl class="mt-6 grid grid-cols-2 gap-x-6 gap-y-4 text-sm sm:grid-cols-3" data-testid="expense-facts">
				<div><dt class="text-xs text-ink-muted">Category</dt><dd class="text-ink">{e.categoryName}</dd></div>
				<div><dt class="text-xs text-ink-muted">Vendor</dt><dd class="text-ink">{e.vendorName ?? '—'}</dd></div>
				<div><dt class="text-xs text-ink-muted">Invoice / OR no.</dt><dd class="break-all text-ink">{e.vendorInvoiceNo ?? '—'}</dd></div>
				<div class="col-span-2 sm:col-span-3">
					<dt class="text-xs text-ink-muted">Paid</dt>
					{#if e.paidAt}
						<dd class="text-ink">{day(e.paidAt)}{paidFrom ? ` from ${paidFrom}` : ''}</dd>
						{#if paidHow}<dd class="text-xs text-ink-muted capitalize-first">{paidHow}</dd>{/if}
					{:else}
						<dd class="text-ink-muted">Not paid yet</dd>
					{/if}
				</div>
			</dl>
			{#if data.activity.length === 0}
				<!-- Older entries with no activity log keep who recorded and approved them. -->
				<p class="mt-3 text-xs text-ink-muted">
					Recorded {when(e.createdAt)}{e.createdByName ? ` by ${e.createdByName}` : ''}{e.approvedAt ? ` · approved ${when(e.approvedAt)}${e.approvedByName ? ` by ${e.approvedByName}` : ''}` : ''}
				</p>
			{/if}
			{#if e.recurringExpenseId}
				<p class="mt-3 text-sm text-ink-muted">Created from a <a href="{listHref}/recurring" class="underline underline-offset-2 hover:text-ink">recurring template</a>.</p>
			{/if}
		</header>

		<aside class="min-w-0 lg:sticky lg:top-6 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start print:mt-8" aria-labelledby="receipt" data-testid="receipt-rail">
			<h2 id="receipt" class="mb-2 text-sm font-semibold text-ink">Receipt</h2>
			<ReceiptPhotos urls={e.attachmentUrls} alt="Receipt for {e.description}" variant="rail" />
			{#if notes}
				<section class="mt-6" aria-labelledby="notes">
					<h2 id="notes" class="mb-1 text-sm font-semibold text-ink">Notes</h2>
					<p class="text-sm whitespace-pre-line text-ink">{notes}</p>
				</section>
			{/if}
		</aside>

		<div class="min-w-0 space-y-8 lg:col-start-1 lg:row-start-2">
			{#if po}
				<section aria-labelledby="came-from">
					<h2 id="came-from" class="mb-2 text-sm font-semibold text-ink">Came from</h2>
					<div class="overflow-hidden rounded-xl border border-border">
						<div class="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-3 py-2.5 text-sm">
							<p class="text-ink">
								<a href="{mgmt}/purchase-orders/{po.id}" class="font-medium underline underline-offset-2">{po.code}</a>
								· receipt #{po.receipt.position}{po.receipt.vendor ? ` · ${po.receipt.vendor}` : ''}{po.receipt.receiptNo ? ` · OR ${po.receipt.receiptNo}` : ''}
								<span class="text-ink-muted">· {po.receipt.date} · bought by {po.buyerName ?? 'the buyer'}</span>
							</p>
							<p class="text-ink-muted">
								Receipt <span class="tabular-nums text-ink">{peso(po.receipt.totalCentavos)}</span>
								{#if po.receipt.shareCentavos !== po.receipt.totalCentavos}· {po.department === 'dining' ? 'Dining' : 'Hotel'} share <span class="tabular-nums text-ink">{peso(po.receipt.shareCentavos)}</span>{/if}
							</p>
						</div>
						{#if po.lines.length}
							<ul class="divide-y divide-border border-t border-border">
								{#each po.lines as l (l.itemId)}
									<li class="flex flex-wrap items-center gap-x-4 gap-y-0.5 px-3 py-2 text-sm">
										<span class="min-w-0 flex-1 text-ink">{l.name}</span>
										<span class="tabular-nums text-ink">{formatQty(l.boughtQtyMilli ?? 0, l.unit)}</span>
										<span class="w-36 text-xs text-ink-muted">
											{l.plannedQtyMilli != null ? `planned ${formatQty(l.plannedQtyMilli, l.unit)}` : 'not on PO'}{l.expiresOn ? ` · exp ${l.expiresOn}` : ''}
										</span>
										<a href="{mgmt}/inventory/movements?item={l.itemId}" class="text-xs text-ink-muted underline underline-offset-2 hover:text-ink print:hidden">Stock</a>
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				</section>
			{/if}

			<section aria-labelledby="money-trail">
				<h2 id="money-trail" class="mb-2 text-sm font-semibold text-ink">Money trail</h2>
				<MoneyTrail steps={data.steps} timezone={data.timezone} showHeld={!!po} current={e.id} empty={e.status === 'void' ? 'Voided before it was paid.' : 'Not paid yet.'} />
			</section>

			<section aria-labelledby="activity">
				<h2 id="activity" class="mb-3 text-sm font-semibold text-ink">Activity</h2>
				<ActivityLog entries={data.activity} timezone={data.timezone} {tag} />
			</section>
		</div>
	</div>
</div>

<style>
	.capitalize-first::first-letter {
		text-transform: uppercase;
	}
</style>
