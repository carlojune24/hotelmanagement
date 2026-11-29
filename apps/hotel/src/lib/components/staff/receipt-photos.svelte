<script lang="ts">
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import { Button } from '$lib/components/ui/button/index.js';
	import ChevronLeftIcon from '@lucide/svelte/icons/chevron-left';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import ExpandIcon from '@lucide/svelte/icons/expand';

	/**
	 * Receipt photos, never cropped. `tiles`: equal portrait tiles (a PO's receipts). `rail`: one large
	 * preview with a thumbnail strip (the expense page's side rail). Either opens the same viewer.
	 */
	let { urls, alt, variant = 'tiles' }: { urls: string[]; alt: string; variant?: 'tiles' | 'rail' } = $props();

	let open = $state(false);
	let at = $state(0);
	const many = $derived(urls.length > 1);
	const label = (i: number) => `${alt}${many ? ` photo ${i + 1}` : ''}`;
	const show = (i: number) => {
		at = i;
		open = true;
	};
	const step = (d: number) => (at = (at + d + urls.length) % urls.length);
	function onkeydown(e: KeyboardEvent) {
		if (!many) return;
		if (e.key === 'ArrowRight') step(1);
		else if (e.key === 'ArrowLeft') step(-1);
	}
	const frame = 'rounded-lg border border-border bg-surface-2 transition-colors hover:border-ink/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';
</script>

{#if variant === 'rail'}
	{#if urls.length === 0}
		<p class="rounded-lg border border-dashed border-border px-4 py-10 text-center text-sm text-ink-muted">No receipt photo attached</p>
	{:else}
		<button type="button" class="block w-full overflow-hidden {frame}" aria-label="View {label(at)}" onclick={() => show(at)}>
			<img src={urls[at]} alt={label(at)} class="mx-auto max-h-[70vh] w-full object-contain" />
		</button>
		{#if many}
			<ul class="mt-2 flex flex-wrap gap-2 print:hidden" aria-label="Photos">
				{#each urls as url, i (url)}
					<li>
						<button
							type="button"
							class="block aspect-[3/4] w-12 overflow-hidden {frame} {i === at ? 'ring-2 ring-ink' : ''}"
							aria-label="Show {label(i)}"
							aria-pressed={i === at}
							onclick={() => (at = i)}
						>
							<img src={url} alt="" class="size-full object-contain" loading="lazy" />
						</button>
					</li>
				{/each}
			</ul>
		{/if}
		<div class="mt-2 flex items-center justify-between gap-2 print:hidden">
			<span class="text-xs tabular-nums text-ink-muted">{many ? `Photo ${at + 1} of ${urls.length}` : '1 photo'}</span>
			<div class="flex gap-1">
				<Button variant="ghost" size="sm" onclick={() => show(at)}><ExpandIcon class="size-4" />View</Button>
				<Button variant="ghost" size="sm" href={urls[at]} target="_blank" rel="noopener"><ExternalLinkIcon class="size-4" />Open full size</Button>
			</div>
		</div>
	{/if}
{:else}
	<ul class="flex flex-wrap gap-3">
		{#each urls as url, i (url)}
			<li>
				<button
					type="button"
					class="relative block aspect-[3/4] w-28 overflow-hidden sm:w-36 {frame}"
					aria-label="View {alt}{many ? ` photo ${i + 1} of ${urls.length}` : ''}"
					onclick={() => show(i)}
				>
					<img src={url} alt={label(i)} class="size-full object-contain" loading="lazy" />
					{#if many}
						<span class="absolute right-1.5 bottom-1.5 rounded bg-background/90 px-1.5 py-0.5 text-[11px] tabular-nums text-ink-muted print:hidden">{i + 1}/{urls.length}</span>
					{/if}
				</button>
			</li>
		{/each}
	</ul>
{/if}

<Dialog.Root bind:open>
	<Dialog.Content class="gap-4 sm:max-w-3xl" {onkeydown}>
		<Dialog.Header>
			<Dialog.Title>{alt}</Dialog.Title>
			{#if many}<Dialog.Description class="tabular-nums">Photo {at + 1} of {urls.length}</Dialog.Description>{/if}
		</Dialog.Header>
		<div class="flex items-center justify-center rounded-lg bg-surface-2">
			<img src={urls[at]} alt={label(at)} class="max-h-[70vh] w-full object-contain" />
		</div>
		<div class="flex flex-wrap items-center justify-between gap-2">
			{#if many}
				<div class="flex gap-2">
					<Button variant="outline" size="sm" onclick={() => step(-1)}><ChevronLeftIcon class="size-4" />Previous</Button>
					<Button variant="outline" size="sm" onclick={() => step(1)}>Next<ChevronRightIcon class="size-4" /></Button>
				</div>
			{:else}
				<span></span>
			{/if}
			<Button variant="ghost" size="sm" href={urls[at]} target="_blank" rel="noopener"><ExternalLinkIcon class="size-4" />Open full size</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>
