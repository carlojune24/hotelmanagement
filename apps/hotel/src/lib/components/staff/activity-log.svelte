<script lang="ts">
	type Entry = { id: string; at: string; who: string; label: string; detail: string; amountCentavos: number | null; entityType: string; entityId: string | null };

	let {
		entries,
		timezone,
		tag
	}: {
		entries: Entry[];
		timezone: string;
		/** A short name for which record a row belongs to, when the log spans several (PO-0004, Dining expense). */
		tag?: (e: { entityType: string; entityId: string | null }) => string | null;
	} = $props();

	const peso = (c: number) => `₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	const dayFmt = $derived(new Intl.DateTimeFormat('en-PH', { timeZone: timezone, dateStyle: 'medium' }));
	const timeFmt = $derived(new Intl.DateTimeFormat('en-PH', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }));
	// Grouped by the hotel's own calendar day, oldest first (entries already arrive in order).
	const days = $derived(
		entries.reduce<{ day: string; items: Entry[] }[]>((out, e) => {
			const day = dayFmt.format(new Date(e.at));
			if (out.at(-1)?.day === day) out.at(-1)!.items.push(e);
			else out.push({ day, items: [e] });
			return out;
		}, [])
	);
</script>

{#if entries.length === 0}
	<p class="rounded-xl border border-dashed border-border p-6 text-center text-sm text-ink-muted">Nothing recorded yet.</p>
{:else}
	<div class="space-y-5">
		{#each days as d (d.day)}
			<section>
				<h3 class="mb-2 text-xs font-medium text-ink-muted">{d.day}</h3>
				<ol class="border-l border-border">
					{#each d.items as e (e.id)}
						{@const t = tag?.(e)}
						<li class="relative pb-3 pl-5 last:pb-0">
							<span class="absolute top-1.5 -left-[4.5px] size-2 rounded-full border border-background bg-ink-muted" aria-hidden="true"></span>
							<div class="flex flex-wrap items-baseline gap-x-3">
								<time datetime={e.at} class="w-16 shrink-0 text-xs tabular-nums text-ink-muted">{timeFmt.format(new Date(e.at))}</time>
								<p class="min-w-0 flex-1 text-sm text-ink">
									{e.label}{#if t}<span class="ml-1.5 text-xs text-ink-muted">{t}</span>{/if}
								</p>
								{#if e.amountCentavos != null}<p class="text-sm tabular-nums text-ink">{peso(e.amountCentavos)}</p>{/if}
							</div>
							<p class="text-xs break-words text-ink-muted sm:pl-[4.75rem]">by {e.who}{e.detail ? ` · ${e.detail}` : ''}</p>
						</li>
					{/each}
				</ol>
			</section>
		{/each}
	</div>
{/if}
