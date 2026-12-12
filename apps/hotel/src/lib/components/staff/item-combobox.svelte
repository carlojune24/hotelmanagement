<script lang="ts">
	import { flushSync } from 'svelte';
	import { Combobox } from 'bits-ui';
	import CheckIcon from '@lucide/svelte/icons/check';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';

	/** Pick a stock item: click to browse, or type part of its name (PO rows, ingredients, amenity kit). `value` is the item id. */
	let {
		items,
		value,
		onPick,
		disabledIds,
		label
	}: {
		items: { id: string; name: string; department?: 'hotel' | 'dining' }[];
		value: string;
		onPick: (id: string) => void;
		/** Items already on another row. */
		disabledIds: Set<string>;
		label: string;
	} = $props();

	let open = $state(false);
	/** What is being typed; null when not searching, so the field shows the picked item. */
	let search = $state<string | null>(null);
	const selectedName = $derived(items.find((i) => i.id === value)?.name ?? '');
	const matches = $derived(items.filter((i) => i.name.toLowerCase().includes((search ?? '').trim().toLowerCase())));
</script>

<Combobox.Root
	type="single"
	{value}
	bind:open
	allowDeselect={false}
	onValueChange={onPick}
	onOpenChange={(o) => {
		if (!o) search = null;
	}}
>
	<div class="relative">
		<Combobox.Input
			aria-label={label}
			placeholder="Type to find an item"
			autocomplete="off"
			onclick={(e) => {
				if (open) return;
				open = true;
				e.currentTarget.select();
			}}
			oninput={(e) => {
				const text = e.currentTarget.value;
				// Filter the list now: bits-ui highlights its first option right after this, and Enter picks that one.
				flushSync(() => {
					search = text;
					open = true;
				});
			}}
			class="h-9 w-full min-w-0 rounded-md border border-input bg-transparent py-1 pr-9 pl-2.5 text-base shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm dark:bg-input/30"
		>
			<!-- Own the text: bits-ui's `inputValue` keeps what was typed after closing without a pick. -->
			{#snippet child({ props })}<input {...props} value={search ?? selectedName} />{/snippet}
		</Combobox.Input>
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
						{#if it.department}<span class="text-xs text-ink-muted">{it.department === 'dining' ? 'Dining' : 'Hotel'}</span>{/if}
						{#if selected}<CheckIcon class="absolute right-2 size-4" aria-hidden="true" />{/if}
					{/snippet}
				</Combobox.Item>
			{:else}
				<p class="px-2 py-1.5 text-sm text-ink-muted">No item matches “{(search ?? '').trim()}”.</p>
			{/each}
		</Combobox.Content>
	</Combobox.Portal>
</Combobox.Root>
