<script lang="ts">
	import { Combobox } from 'bits-ui';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';

	/** Pick a stock item by typing part of its name (the PO draft's item rows). `value` is the item id. */
	let {
		items,
		value,
		onPick,
		disabledIds,
		label
	}: {
		items: { id: string; name: string; department: 'hotel' | 'dining' }[];
		value: string;
		onPick: (id: string) => void;
		/** Items already on another row. */
		disabledIds: Set<string>;
		label: string;
	} = $props();

	let search = $state('');
	const selectedName = $derived(items.find((i) => i.id === value)?.name ?? '');
	const matches = $derived(search.trim() ? items.filter((i) => i.name.toLowerCase().includes(search.trim().toLowerCase())) : items);
</script>

<Combobox.Root
	type="single"
	{value}
	inputValue={selectedName}
	onValueChange={(v) => {
		if (v) onPick(v);
		search = '';
	}}
	onOpenChange={(o) => {
		if (!o) search = '';
	}}
>
	<div class="relative">
		<Combobox.Input
			aria-label={label}
			placeholder="Type to find an item"
			oninput={(e) => (search = e.currentTarget.value)}
			class="h-9 w-full min-w-0 rounded-md border border-input bg-transparent py-1 pr-9 pl-2.5 text-base shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm dark:bg-input/30"
		/>
		<Combobox.Trigger aria-label="Show all items" class="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-ink-muted hover:text-ink">
			<ChevronsUpDownIcon class="size-4" aria-hidden="true" />
		</Combobox.Trigger>
	</div>
	<Combobox.Portal>
		<Combobox.Content
			sideOffset={4}
			class="z-50 max-h-64 w-(--bits-combobox-anchor-width) min-w-48 overflow-y-auto rounded-md bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
		>
			{#each matches as it (it.id)}
				<Combobox.Item
					value={it.id}
					label={it.name}
					disabled={disabledIds.has(it.id) && it.id !== value}
					class="relative flex w-full cursor-default items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden select-none data-disabled:opacity-50 data-highlighted:bg-accent data-highlighted:text-accent-foreground"
				>
					{#snippet children({ selected })}
						<span class="truncate">{it.name}</span>
						<span class="text-xs text-ink-muted">{it.department === 'dining' ? 'Dining' : 'Hotel'}</span>
						{#if selected}<CheckIcon class="absolute right-2 size-4" aria-hidden="true" />{/if}
					{/snippet}
				</Combobox.Item>
			{:else}
				<p class="px-2 py-1.5 text-sm text-ink-muted">No item matches “{search.trim()}”.</p>
			{/each}
		</Combobox.Content>
	</Combobox.Portal>
</Combobox.Root>
