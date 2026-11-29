<script lang="ts">
	import { enhance } from '$app/forms';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Textarea } from '$lib/components/ui/textarea/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import VendorCombobox from '$lib/components/staff/vendor-combobox.svelte';
	import { COUNT_UNIT, UNITS, formatQty, toMilli } from '$lib/stock-units';
	import { peso, toCentavos } from '$lib/purchase-orders';

	type Item = { id: string; name: string; unit: 'g' | 'ml' | 'pcs'; department: 'hotel' | 'dining' };
	type Row = { itemId: string; qty: string; unit: string };

	/**
	 * The PO draft: items (pre-filled from the shopping list), planned supplier, one estimated total.
	 * Posts `lines` as JSON plus `intent` = save | submit. Used by New and by a draft's own page.
	 */
	let {
		items,
		vendors,
		shoppingIds,
		action,
		cancelHref,
		initial
	}: {
		items: Item[];
		vendors: { id: string; name: string }[];
		/** Items on today's shopping list; anything else is flagged "not on shopping list". */
		shoppingIds: string[];
		action: string;
		cancelHref: string;
		initial: { vendor: string; estimate: string; note: string; rows: Row[] };
	} = $props();

	const byId = (id: string) => items.find((i) => i.id === id);
	const listed = $derived(new Set(shoppingIds));

	// Own state, seeded once: the staff layout refreshes `data` every 30 s, which must not wipe a half-typed PO.
	// svelte-ignore state_referenced_locally
	let vendor = $state(initial.vendor);
	// svelte-ignore state_referenced_locally
	let estimate = $state(initial.estimate);
	// svelte-ignore state_referenced_locally
	let note = $state(initial.note);
	// svelte-ignore state_referenced_locally
	let rows = $state<Row[]>(initial.rows.length ? initial.rows : [{ itemId: '', qty: '', unit: 'pcs' }]);
	let busy = $state(false);

	function pick(row: Row, id: string) {
		row.itemId = id;
		// Same unit the pre-filled lines use (kg / L / pcs): a bare base unit invites ordering 1 g of garlic.
		const it = byId(id);
		row.unit = it ? COUNT_UNIT[it.unit].key : 'pcs';
	}
	const taken = $derived(new Set(rows.map((r) => r.itemId)));
	const valid = $derived(rows.filter((r) => r.itemId && Number(r.qty) > 0));
	const incomplete = $derived(rows.some((r) => !r.itemId || !(Number(r.qty) > 0)));
	const estC = $derived(toCentavos(estimate) ?? 0);
	const offList = $derived(valid.filter((r) => !listed.has(r.itemId)).length);
	const payload = $derived(JSON.stringify(valid.map((r) => ({ itemId: r.itemId, qty: Number(r.qty), unit: r.unit }))));
</script>

<form
	method="POST"
	{action}
	use:enhance={() => {
		busy = true;
		return async ({ update }) => {
			busy = false;
			await update({ reset: false });
		};
	}}
>
	<input type="hidden" name="lines" value={payload} />

	<section class="mt-8" aria-labelledby="po-items">
		<h2 id="po-items" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">
			Items to buy<span class="ml-1 font-normal tabular-nums text-ink-muted">{valid.length}</span>
		</h2>
		{#if items.length === 0}
			<p class="mt-4 text-sm text-ink-muted">No stock items yet. Add them in Inventory → Items first.</p>
		{:else}
			<div class="mt-3 hidden grid-cols-[minmax(0,1fr)_6rem_5.5rem_2.25rem] gap-2 text-xs font-medium text-ink-muted sm:grid">
				<span>Item</span><span>Quantity</span><span>Unit</span><span></span>
			</div>
			<ul class="mt-2 space-y-2">
				{#each rows as row, i (i)}
					{@const it = byId(row.itemId)}
					<li class="grid grid-cols-[minmax(0,1fr)_2.25rem] gap-2 sm:grid-cols-[minmax(0,1fr)_6rem_5.5rem_2.25rem]">
						<Select.Root type="single" value={row.itemId} onValueChange={(v) => pick(row, v)}>
							<Select.Trigger class="w-full min-w-0" aria-label="Item {i + 1}">
								<span class="truncate {it ? '' : 'text-muted-foreground'}">{it?.name ?? 'Choose an item'}</span>
							</Select.Trigger>
							<Select.Content>
								{#each items as o (o.id)}
									<Select.Item value={o.id} label={o.name} disabled={taken.has(o.id) && o.id !== row.itemId} />
								{/each}
							</Select.Content>
						</Select.Root>
						<Button
							type="button"
							variant="ghost"
							size="icon"
							class="sm:col-start-4 sm:row-start-1"
							aria-label="Remove item {i + 1}"
							disabled={rows.length === 1}
							onclick={() => rows.splice(i, 1)}
						>
							<XIcon class="size-4" />
						</Button>
						<div class="col-span-2 grid grid-cols-[6rem_5.5rem] gap-2 sm:col-span-2 sm:grid-cols-subgrid">
							<Input bind:value={row.qty} type="number" min="0" step="any" inputmode="decimal" placeholder="Qty" class="tabular-nums" aria-label="Quantity of item {i + 1}" />
							<Select.Root type="single" bind:value={row.unit} disabled={!it}>
								<Select.Trigger class="w-full" aria-label="Unit of item {i + 1}">
									{it ? (UNITS[it.unit].find((u) => u.key === row.unit)?.label ?? row.unit) : '—'}
								</Select.Trigger>
								<Select.Content>
									{#each UNITS[it?.unit ?? 'pcs'] as u (u.key)}<Select.Item value={u.key} label={u.label} />{/each}
								</Select.Content>
							</Select.Root>
						</div>
						{#if it}
							<p class="col-span-full -mt-1 flex flex-wrap gap-x-3 text-xs text-ink-muted">
								<span>{it.department === 'dining' ? 'Dining' : 'Hotel'}</span>
								{#if !listed.has(it.id)}<span class="font-medium text-ink">Not on shopping list</span>{/if}
								{#if Number(row.qty) > 0 && row.unit !== it.unit}
									{@const m = toMilli(Number(row.qty), row.unit, it.unit)}
									{#if m}<span>= {formatQty(m, it.unit)}</span>{/if}
								{/if}
							</p>
						{/if}
					</li>
				{/each}
			</ul>
			<Button type="button" variant="ghost" size="sm" class="mt-2" onclick={() => rows.push({ itemId: '', qty: '', unit: 'pcs' })}>
				<PlusIcon class="size-4" /> Add an item
			</Button>
		{/if}
	</section>

	<section class="mt-8" aria-labelledby="po-plan">
		<h2 id="po-plan" class="border-b border-border pb-2 text-sm font-semibold tracking-wide text-ink uppercase">Plan</h2>
		<div class="mt-4 grid gap-4 sm:grid-cols-2">
			<div>
				<Label for="po-vendor">Planned supplier (optional)</Label>
				<VendorCombobox {vendors} bind:value={vendor} id="po-vendor" />
				<p class="mt-1.5 text-xs text-ink-muted">The buyer can still buy elsewhere; the receipt says where.</p>
			</div>
			<div>
				<Label for="po-estimate">Estimated total (₱)</Label>
				<Input id="po-estimate" name="estimate" type="number" min="0.01" step="0.01" inputmode="decimal" required bind:value={estimate} class="mt-1.5 tabular-nums" />
				<p class="mt-1.5 text-xs text-ink-muted">Finance hands out about this much as the cash advance.</p>
			</div>
		</div>
		<div class="mt-4">
			<Label for="po-note">Note for Finance (optional)</Label>
			<Textarea id="po-note" name="note" rows={2} maxlength={500} bind:value={note} class="mt-1.5" />
		</div>
	</section>

	<div class="sticky bottom-0 mt-8 flex flex-wrap items-center gap-3 border-t border-border bg-background py-3">
		<p class="flex-1 text-sm text-ink-muted" aria-live="polite">
			{#if valid.length && estC > 0}
				{valid.length} item{valid.length === 1 ? '' : 's'} · about <span class="tabular-nums text-ink">{peso(estC)}</span>{#if offList}{` · ${offList} not on shopping list`}{/if}
			{:else}
				Add the items and the estimated total.
			{/if}
		</p>
		<Button type="button" variant="outline" href={cancelHref}>Cancel</Button>
		<Button type="submit" variant="outline" name="intent" value="save" disabled={busy || incomplete || estC <= 0}>Save draft</Button>
		<Button type="submit" name="intent" value="submit" disabled={busy || incomplete || estC <= 0}>Submit for approval</Button>
	</div>
</form>
