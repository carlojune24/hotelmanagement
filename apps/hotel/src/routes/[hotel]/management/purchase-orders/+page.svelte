<script lang="ts">
	import { page } from '$app/state';
	import { Button } from '$lib/components/ui/button/index.js';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import ClipboardListIcon from '@lucide/svelte/icons/clipboard-list';
	import { PO_STATUS_LABEL, advanceTone, daysOut, peso, type PoStatus } from '$lib/purchase-orders';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const base = $derived(`/${page.params.hotel}/management/purchase-orders`);
	type Row = PageData['orders'][number];

	// What each role has to act on comes first; "All" is the full history.
	const filters = $derived(
		[
			{ key: 'action', label: 'Needs action' },
			{ key: 'submitted', label: 'Waiting for approval' },
			{ key: 'cash_out', label: 'Cash out' },
			{ key: 'draft', label: 'Drafts' },
			{ key: 'closed', label: 'Closed' },
			{ key: 'all', label: 'All' }
		] as const
	);
	type FilterKey = (typeof filters)[number]['key'];
	const filter = $derived((page.url.searchParams.get('show') ?? 'action') as FilterKey);

	function needsMe(r: Row): boolean {
		if (r.status === 'submitted') return data.poCaps.canApprove;
		if (r.status === 'approved') return data.poCaps.canPay;
		if (r.status === 'cash_out') return data.poCaps.canPay || data.poCaps.canDraft;
		if (r.status === 'draft') return data.poCaps.canDraft;
		return false;
	}
	const shown = $derived(
		data.orders
			.filter((r) => (filter === 'all' ? true : filter === 'action' ? needsMe(r) : r.status === filter))
			// Oldest advance first on the cash-out list: that's the one to chase.
			.sort((a, b) => (filter === 'cash_out' ? +new Date(a.releasedAt ?? 0) - +new Date(b.releasedAt ?? 0) : 0))
	);
	const count = (k: FilterKey) =>
		k === 'all' ? data.orders.length : k === 'action' ? data.orders.filter(needsMe).length : data.orders.filter((r) => r.status === k).length;

	const dateFmt = new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric' });
	function detail(r: Row): string {
		const parts = [`${r.lineCount} item${r.lineCount === 1 ? '' : 's'}`];
		if (r.status === 'cash_out' && r.buyerName) parts.push(`held by ${r.buyerName}`);
		if (r.status === 'draft' && r.rejectReason) parts.push('rejected, fix and resubmit');
		if (r.offListCount && (r.status === 'submitted' || r.status === 'draft')) parts.push(`${r.offListCount} not on shopping list`);
		if (r.status === 'closed' && r.closedAt) parts.push(`closed ${dateFmt.format(new Date(r.closedAt))}`);
		return parts.join(' · ');
	}
	const STATUS_CLASS: Record<PoStatus, string> = {
		draft: 'text-ink-muted',
		submitted: 'text-ink',
		approved: 'text-ink',
		cash_out: 'text-ink',
		closed: 'text-ink-muted',
		cancelled: 'text-ink-muted'
	};
</script>

<svelte:head><title>Purchase orders</title></svelte:head>

<div class="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
	<div class="max-w-4xl">
		<div class="flex flex-wrap items-end justify-between gap-3">
			<div>
				<h1 class="text-base font-semibold text-ink">Purchase orders</h1>
				<p class="mt-1 text-sm text-ink-muted">
					Every stock purchase: Inventory lists what to buy, Finance approves and hands out the cash, the buyer brings back the receipts and the change.
				</p>
			</div>
			{#if data.poCaps.canDraft}
				<Button href="{base}/new"><PlusIcon class="size-4" />New purchase order</Button>
			{/if}
		</div>

		<nav class="mt-5 flex gap-1 overflow-x-auto border-b border-border" aria-label="Filter purchase orders">
			{#each filters as f (f.key)}
				{@const n = count(f.key)}
				<a
					href="?show={f.key}"
					data-sveltekit-replacestate
					aria-current={filter === f.key ? 'page' : undefined}
					class="-mb-px border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap {filter === f.key
						? 'border-ink text-ink'
						: 'border-transparent text-ink-muted hover:text-ink'}"
				>
					{f.label}{#if n && f.key !== 'all'}<span class="ml-1.5 font-normal tabular-nums text-ink-muted">{n}</span>{/if}
				</a>
			{/each}
		</nav>

		{#if shown.length}
			<ul class="divide-y divide-border">
				{#each shown as r (r.id)}
					{@const days = daysOut(r.releasedAt)}
					{@const tone = r.status === 'cash_out' ? advanceTone(days) : 'ok'}
					<li>
						<a href="{base}/{r.id}" class="flex items-center gap-3 py-2.5 hover:bg-surface-2">
							<div class="min-w-0 flex-1">
								<p class="truncate text-base {r.status === 'cancelled' ? 'text-ink-muted line-through decoration-1' : 'text-ink'}">
									<span class="font-medium tabular-nums">{r.code}</span>
									<span class="text-ink-muted"> · </span>{r.vendor ?? 'Any supplier'}
								</p>
								<p class="text-xs text-ink-muted">
									<span class={STATUS_CLASS[r.status]}>{PO_STATUS_LABEL[r.status]}</span> · {detail(r)}
								</p>
							</div>
							<div class="text-right">
								<p class="text-base font-medium tabular-nums text-ink">{peso(r.advanceCentavos ?? r.estimateCentavos)}</p>
								{#if r.status === 'cash_out'}
									<p
										class="text-xs tabular-nums {tone === 'red' ? 'font-medium text-danger' : tone === 'amber' ? 'font-medium text-ink' : 'text-ink-muted'}"
									>
										{#if tone !== 'ok'}<span class="mr-1 inline-block size-1.5 rounded-full align-middle {tone === 'red' ? 'bg-danger' : 'bg-warning'}" aria-hidden="true"></span>{/if}out {days === 0 ? 'today' : `${days} day${days === 1 ? '' : 's'}`}
									</p>
								{:else}
									<p class="text-xs text-ink-muted">{r.advanceCentavos != null ? 'advance' : 'estimate'}</p>
								{/if}
							</div>
							<ChevronRightIcon class="size-4 text-ink-muted" aria-hidden="true" />
						</a>
					</li>
				{/each}
			</ul>
		{:else}
			<div class="mt-8 rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-ink-muted">
				<ClipboardListIcon class="mx-auto mb-2 size-6" aria-hidden="true" />
				{#if filter === 'action'}
					<p class="font-medium text-ink">Nothing waiting on you.</p>
					<p class="mt-1">
						{#if data.poCaps.canDraft}Start one from the <a class="underline" href="/{page.params.hotel}/management/inventory/shopping-list">shopping list</a>.{:else}New purchase orders show here when Inventory submits them.{/if}
					</p>
				{:else}
					<p class="font-medium text-ink">No purchase orders here.</p>
				{/if}
			</div>
		{/if}
	</div>
</div>
