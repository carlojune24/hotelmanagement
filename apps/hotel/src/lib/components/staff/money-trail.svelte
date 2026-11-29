<script lang="ts">
	import { page } from '$app/state';
	import * as Table from '$lib/components/ui/table/index.js';
	import { formatTrailTime } from '$lib/dining-trail-doc';
	import type { MoneyStep } from '$lib/money-trail';

	let {
		steps,
		timezone,
		showHeld = false,
		current = null,
		links = true,
		empty = 'No money has moved yet.'
	}: {
		steps: MoneyStep[];
		timezone: string;
		/** Purchase orders: a running "Held by buyer" column. */
		showHeld?: boolean;
		/** The expense being viewed, marked "this expense" on its row. */
		current?: string | null;
		/** Link a receipt's expenses (off for readers without finance access). */
		links?: boolean;
		empty?: string;
	} = $props();

	const peso = (c: number) => `₱${(Math.abs(c) / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	const signed = (c: number) => `${c < 0 ? '−' : '+'}${peso(c)}`;
	const expenseHref = (id: string) => `/${page.params.hotel}/management/finance/expenses/${id}`;
	const last = $derived(steps.at(-1));
</script>

{#if steps.length === 0}
	<p class="rounded-xl border border-dashed border-border p-6 text-center text-sm text-ink-muted">{empty}</p>
{:else}
	<div class="overflow-x-auto rounded-xl border border-border">
		<Table.Root>
			<Table.Header>
				<Table.Row>
					<Table.Head class="hidden w-8 text-right sm:table-cell">#</Table.Head>
					<Table.Head class="hidden w-40 sm:table-cell">When</Table.Head>
					<Table.Head>What happened</Table.Head>
					<Table.Head class="w-32 text-right">Cash account</Table.Head>
					{#if showHeld}<Table.Head class="w-32 text-right">Held by buyer</Table.Head>{/if}
				</Table.Row>
			</Table.Header>
			<Table.Body>
				{#each steps as s, i (i)}
					{@const mine = !!current && !!s.expenses?.some((e) => e.id === current)}
					<Table.Row class={mine ? 'bg-surface-2' : ''}>
						<Table.Cell class="hidden align-top text-right text-xs tabular-nums text-ink-muted sm:table-cell">{i + 1}</Table.Cell>
						<Table.Cell class="hidden align-top text-xs tabular-nums whitespace-nowrap text-ink-muted sm:table-cell">{formatTrailTime(s.at, timezone)}</Table.Cell>
						<Table.Cell class="align-top whitespace-normal">
							<div class="text-sm text-ink {s.voided ? 'line-through' : ''}">
								{s.label}{#if mine}<span class="ml-1.5 text-xs font-medium text-ink-muted">this expense</span>{/if}
							</div>
							<div class="text-xs tabular-nums text-ink-muted sm:hidden">{i + 1}. {formatTrailTime(s.at, timezone)}</div>
							<div class="text-xs break-words text-ink-muted">
								{s.detail}{#each links ? (s.expenses?.filter((e) => e.id !== current) ?? []) : [] as e (e.id)}
									{' · '}<a href={expenseHref(e.id)} class="underline underline-offset-2 hover:text-ink">{e.label}</a>
								{/each}
							</div>
						</Table.Cell>
						<Table.Cell class="align-top text-right text-sm tabular-nums whitespace-nowrap {s.voided ? 'text-ink-muted line-through' : 'text-ink'}">
							{s.cashCentavos == null ? '—' : signed(s.cashCentavos)}
						</Table.Cell>
						{#if showHeld}
							<Table.Cell class="align-top text-right text-sm tabular-nums whitespace-nowrap text-ink">{peso(s.heldCentavos ?? 0)}</Table.Cell>
						{/if}
					</Table.Row>
				{/each}
			</Table.Body>
			{#if showHeld && last}
				<Table.Footer>
					<Table.Row>
						<Table.Cell colspan={2} class="text-sm font-medium text-ink sm:hidden">Still held by the buyer</Table.Cell>
						<Table.Cell colspan={4} class="hidden text-sm font-medium text-ink sm:table-cell">Still held by the buyer</Table.Cell>
						<Table.Cell class="text-right text-sm font-semibold tabular-nums {last.heldCentavos ? 'text-danger' : 'text-ink'}">
							{last.heldCentavos ? peso(last.heldCentavos) : 'Settled'}
						</Table.Cell>
					</Table.Row>
				</Table.Footer>
			{/if}
		</Table.Root>
	</div>
{/if}
