<script lang="ts">
	import { formatQty } from '$lib/stock-units';
	import { peso } from '$lib/purchase-orders';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const po = $derived(data.po);
	const closed = $derived(po.status === 'closed');
	// The hotel's own clock, so the server render and the browser agree.
	const when = $derived(new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: data.timezone }));
	const fmt = (d: Date | string | null) => (d ? when.format(new Date(d)) : '');
	// Once closed the sheet is a record, so it lists extras bought too; before that, only what was approved.
	const rows = $derived(data.lines.filter((l) => l.plannedQtyMilli != null || closed));
	const spent = $derived(data.receipts.reduce((n, r) => n + r.totalCentavos, 0));
</script>

<svelte:head><title>{data.code} buyer's list</title></svelte:head>

<!-- What the buyer takes to the market: the approved list, the cash they got, and signatures. -->
<article class="po-sheet" aria-label="Buyer's list">
	<header class="po-head">
		<div>
			<p class="po-hotel">{data.hotelName}</p>
			<h1>Purchase order <span class="po-num">{data.code}</span></h1>
		</div>
		<p class="po-printed">Printed {fmt(data.printedAt)}</p>
	</header>

	<dl class="po-meta">
		<div><dt>Planned supplier</dt><dd>{data.vendor ?? 'Any supplier'}</dd></div>
		<div><dt>Approved by</dt><dd>{data.approvedByName ?? 'Finance'} · {fmt(po.approvedAt)}</dd></div>
		<div><dt>Estimated total</dt><dd class="po-num">{peso(po.estimateCentavos)}</dd></div>
		<div><dt>Cash advance</dt><dd class="po-num">{#if po.advanceCentavos}{peso(po.advanceCentavos)}{:else}<span class="po-blank"></span>{/if}</dd></div>
		<div><dt>Buyer</dt><dd>{#if po.buyerName}{po.buyerName}{:else}<span class="po-blank"></span>{/if}</dd></div>
		<div>
			<dt>Cash from</dt>
			<dd>{#if data.advanceAccountName}{data.advanceAccountName}{po.releasedAt ? ` · ${fmt(po.releasedAt)}` : ''}{:else}<span class="po-blank"></span>{/if}</dd>
		</div>
	</dl>
	{#if po.note}<p class="po-note"><strong>Note:</strong> {po.note}</p>{/if}

	<table class="po-items">
		<thead>
			<tr><th class="po-n">#</th><th>Item</th><th class="po-for">For</th><th class="po-qty">To buy</th><th class="po-bought">Bought</th></tr>
		</thead>
		<tbody>
			{#each rows as l, i (l.id)}
				<tr>
					<td class="po-n">{i + 1}</td>
					<td>{l.name}{l.plannedQtyMilli == null ? ' (not on PO)' : ''}</td>
					<td class="po-for">{l.department === 'dining' ? 'Dining' : 'Hotel'}</td>
					<td class="po-qty po-num">{l.plannedQtyMilli != null ? formatQty(l.plannedQtyMilli, l.unit) : '—'}</td>
					<td class="po-bought po-num">
						{#if closed}{l.boughtQtyMilli ? formatQty(l.boughtQtyMilli, l.unit) : 'Not bought'}{:else}<span class="po-blank"></span>{/if}
					</td>
				</tr>
			{/each}
		</tbody>
	</table>

	{#if closed}
		<p class="po-foot">
			Spent <strong class="po-num">{peso(spent)}</strong> on {data.receipts.length} receipt{data.receipts.length === 1 ? '' : 's'}{po.changeCentavos
				? ` · change returned ${peso(po.changeCentavos)}`
				: ''}{po.reimbursedCentavos ? ` · paid back to buyer ${peso(po.reimbursedCentavos)}` : ''} · closed {fmt(po.closedAt)}
		</p>
	{:else}
		<p class="po-foot">Write what you actually bought (0 if not bought). Bring back every receipt and all the change. Buying elsewhere is fine; the receipt says where.</p>
	{/if}

	<div class="po-signs">
		{#each ['Cash received by (buyer)', 'Cash released by (Finance)', 'Receipts and change received by'] as label (label)}
			<div>
				<div class="po-line"></div>
				<p>{label}</p>
				<p class="po-hint">Signature over printed name · date</p>
			</div>
		{/each}
	</div>
</article>

<style>
	.po-sheet {
		--ink: #1a1a1a;
		--soft: #55524c;
		--rule: #b7b2a8;
		box-sizing: border-box;
		width: 210mm;
		min-height: 297mm;
		margin: 0 auto;
		padding: 12mm;
		background: #fff;
		color: var(--ink);
		font-family: 'Inter Variable', 'Inter', system-ui, sans-serif;
		font-size: 10pt;
		line-height: 1.4;
	}
	.po-sheet :global(*) {
		box-sizing: border-box;
	}
	.po-num {
		font-variant-numeric: tabular-nums;
	}
	.po-head {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
		border-bottom: 2px solid var(--ink);
		padding-bottom: 6px;
	}
	.po-hotel {
		margin: 0;
		color: var(--soft);
	}
	h1 {
		margin: 2px 0 0;
		font-size: 17pt;
		font-weight: 600;
	}
	.po-printed {
		margin: 0;
		font-size: 8.5pt;
		color: var(--soft);
		text-align: right;
	}
	.po-meta {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 5px 10mm;
		margin: 12px 0 0;
	}
	.po-meta div {
		display: flex;
		gap: 8px;
	}
	.po-meta dt {
		width: 32mm;
		flex-shrink: 0;
		color: var(--soft);
	}
	.po-meta dd {
		flex: 1;
		margin: 0;
		font-weight: 600;
	}
	.po-blank {
		display: inline-block;
		width: 100%;
		min-height: 1.2em;
		border-bottom: 1px solid var(--ink);
	}
	.po-note {
		margin: 10px 0 0;
	}
	.po-items {
		width: 100%;
		margin-top: 16px;
		border-collapse: collapse;
	}
	.po-items th {
		text-align: left;
		font-weight: 600;
		padding: 5px 4px;
		border-bottom: 1.5px solid var(--ink);
	}
	.po-items td {
		padding: 9px 4px;
		border-bottom: 1px solid var(--rule);
		vertical-align: bottom;
	}
	.po-items tr {
		break-inside: avoid;
	}
	.po-n {
		width: 8mm;
	}
	.po-for {
		width: 20mm;
	}
	.po-qty {
		width: 26mm;
		text-align: right !important;
	}
	.po-bought {
		width: 34mm;
		padding-left: 6mm !important;
	}
	.po-foot {
		margin: 12px 0 0;
	}
	.po-signs {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 8mm;
		margin-top: 22mm;
		break-inside: avoid;
		font-size: 9pt;
	}
	.po-signs p {
		margin: 3px 0 0;
	}
	.po-line {
		height: 10mm;
		border-bottom: 1px solid var(--ink);
	}
	.po-hint {
		color: var(--soft);
		font-size: 8pt;
	}
	@media screen {
		.po-sheet {
			margin: 24px auto;
			border: 1px solid var(--rule);
		}
	}
	@page {
		size: A4 portrait;
		margin: 10mm;
	}
	@media print {
		.po-sheet {
			margin: 0;
			padding: 0;
			width: auto;
			min-height: auto;
		}
	}
</style>
