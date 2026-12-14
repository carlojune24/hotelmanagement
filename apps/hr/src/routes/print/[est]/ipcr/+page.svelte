<script lang="ts">
	import IpcrPrint from '$lib/components/print/ipcr-print.svelte';
	import { monthLabel } from '$lib/ipcr';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
</script>

<svelte:head>
	<title>IPCR — {data.month ? monthLabel(data.month) : ''}</title>
	{@html `<style>@page { size: A4 landscape; margin: 10mm; }</style>`}
</svelte:head>

<div class="ip-controls">
	<button type="button" onclick={() => window.print()}>Print</button>
	<span>{data.sheets.length} approved IPCR{data.sheets.length === 1 ? '' : 's'}</span>
</div>

{#if data.sheets.length === 0}
	<p class="ip-empty">No approved IPCRs for this month yet.</p>
{/if}

<IpcrPrint sheets={data.sheets} />

<style>
	:global(body) {
		background: #3a3a37;
	}
	.ip-controls {
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 16px;
		padding: 16px;
		color: #fff;
		font: 500 13px/1 'Inter Variable', system-ui, sans-serif;
	}
	button {
		border: 1px solid #1a1a1a;
		background: #fff;
		color: #1a1a1a;
		padding: 8px 14px;
		font: inherit;
		cursor: pointer;
	}
	.ip-empty {
		text-align: center;
		color: #fff;
		font: 400 14px/1.4 'Inter Variable', system-ui, sans-serif;
	}
	@media print {
		:global(body) {
			background: #fff;
		}
		.ip-controls {
			display: none;
		}
	}
</style>
