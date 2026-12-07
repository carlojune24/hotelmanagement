<script lang="ts" module>
	/** What the picker reports: the discounted amount and its parts, for a worked breakdown. */
	export type DiscountPreview = { net: number; less: number; label: string; share: number; vatRemoved: number; discountOnly: number; guests: number; diners: number; bps: number };
</script>

<script lang="ts">
	import { page } from '$app/state';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import * as ToggleGroup from '$lib/components/ui/toggle-group/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import XIcon from '@lucide/svelte/icons/x';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { computeDiningDiscount, promoShares, type DiningDiscountKind, type DiningPromoTerms } from '$lib/dining-discount';

	/**
	 * The discount picker shared by Take payment and Settle: None / Senior·PWD / Staff, and for SC/PWD
	 * each qualifying guest's name + OSCA/PWD ID and how many dined; below it a separate Promo row
	 * (`promo:apply`). Both can be filled in; only the one taking more off is posted. Posts `discountKind`, `claimants`
	 * (JSON) and `diners`, read by `parseDiscount` in `lib/server/dining-check-actions.ts`. Rates come
	 * from the Dining layout (Dining settings → Discounts).
	 */
	let {
		orders,
		off = false,
		only = null,
		defaultDiners = null,
		discount = $bindable(null),
		ready = $bindable(true)
	}: {
		/** The orders being paid; the preview is worked out per order then summed, like the server. */
		orders: { totalCentavos: number; vatCentavos: number }[];
		/** True for a room charge: only a promo can be given here; other discounts go on the room bill. */
		off?: boolean;
		/** Offer only this discount, already picked (Senior / PWD after payment). */
		only?: DiningDiscountKind | null;
		/** Starting "Diners at the table", e.g. the seated reservation's party size. */
		defaultDiners?: number | null;
		/** Out: the discounted amount and what came off (with its parts, for a worked breakdown), or null
		 *  when no discount applies. */
		discount?: DiscountPreview | null;
		/** Out: false while an SC/PWD discount is missing a name, an ID or the diner count. */
		ready?: boolean;
	} = $props();

	const rates = $derived((page.data as { discountRates?: { scPwdBps: number; staffBps: number } }).discountRates ?? { scPwdBps: 0, staffBps: 0 });
	const pct = (bps: number) => `${bps / 100}%`;
	type Promo = DiningPromoTerms & { code: string; description: string | null };
	/** Codes this person may apply (`promo:apply`), from the Dining layout. */
	const promos = $derived((page.data as { diningPromos?: Promo[] }).diningPromos ?? []);
	const promoTerms = (p: Promo) =>
		p.discountType === 'percentage' ? `${pct(p.discountBps ?? 0)} off` : `₱${((p.discountAmountCentavos ?? 0) / 100).toFixed(2)} off`;
	let promoCode = $state('');
	const promo = $derived(promos.find((p) => p.code === promoCode) ?? null);

	// svelte-ignore state_referenced_locally
	let picked = $state<'none' | 'sc_pwd' | 'staff'>((only as 'sc_pwd' | 'staff' | null) ?? 'none');
	type Claimant = { type: 'senior_citizen' | 'pwd'; name: string; idNumber: string };
	const blank = (): Claimant => ({ type: 'senior_citizen', name: '', idNumber: '' });
	let claimants = $state<Claimant[]>([blank()]);
	// svelte-ignore state_referenced_locally
	let diners = $state(defaultDiners ? String(defaultDiners) : '');

	// The toggle can be cleared to '', which means none. A room charge takes only a promo.
	const chosen = $derived(!picked || off ? 'none' : picked);
	const dinersN = $derived(Math.floor(Number(diners)) || 0);
	const scPwdOk = $derived(claimants.every((c) => c.name.trim() && c.idNumber.trim()) && dinersN >= claimants.length);

	/** Senior / PWD or staff, worked out per order then summed (null when none, or SC/PWD not filled in yet). */
	const kindPreview = $derived.by((): DiscountPreview | null => {
		if (chosen === 'none' || (chosen === 'sc_pwd' && dinersN < claimants.length)) return null;
		const bps = chosen === 'staff' ? rates.staffBps : rates.scPwdBps;
		const m = Math.max(dinersN, 1);
		const sum = { net: 0, less: 0, share: 0, vatRemoved: 0, discountOnly: 0 };
		for (const o of orders) {
			const r = computeDiningDiscount(o, chosen, bps, claimants.length, m);
			sum.less += r.discountCentavos + r.vatRemovedCentavos;
			sum.net += r.netCentavos;
			sum.share += r.shareCentavos;
			sum.vatRemoved += r.vatRemovedCentavos;
			sum.discountOnly += r.discountCentavos;
		}
		return { ...sum, label: chosen === 'sc_pwd' ? 'senior / PWD discount and VAT' : 'staff discount', guests: claimants.length, diners: m, bps };
	});

	/** The promo, worked out the same way the server does (a fixed amount split across the orders). */
	const promoPreview = $derived.by((): DiscountPreview | null => {
		if (!promo) return null;
		const shares = promoShares(promo, orders.map((o) => o.totalCentavos));
		const sum = { net: 0, less: 0 };
		orders.forEach((o, i) => {
			const r = computeDiningDiscount(o, 'promo', 0, 1, 1, shares[i] ?? 0);
			sum.less += r.discountCentavos;
			sum.net += r.netCentavos;
		});
		return { ...sum, share: 0, vatRemoved: 0, discountOnly: sum.less, label: `promo ${promo.code}`, guests: 0, diners: 1, bps: promo.discountBps ?? 0 };
	});
	// The server refuses a promo that leaves nothing to pay.
	const promoCoversAll = $derived(!!promo && promoShares(promo, orders.map((o) => o.totalCentavos)).some((sh, i) => orders[i]!.totalCentavos - sh <= 0));

	// One discount per order: when both are filled in, the one that takes more off is applied and the
	// other is shown as not applied. A tie goes to Senior / PWD or staff (it carries its own records).
	const winner = $derived.by((): 'none' | 'sc_pwd' | 'staff' | 'promo' => {
		const usablePromo = promoPreview && !promoCoversAll ? promoPreview : null;
		if (kindPreview && usablePromo) return usablePromo.less > kindPreview.less ? 'promo' : chosen;
		if (usablePromo) return 'promo';
		return kindPreview ? chosen : 'none';
	});

	$effect(() => {
		// Senior / PWD must be complete while it's picked, so the comparison is real; a promo that covers
		// the whole bill can't be submitted.
		ready = (chosen !== 'sc_pwd' || scPwdOk) && !(promoCoversAll && !kindPreview);
		discount = winner === 'promo' ? promoPreview : winner === 'none' ? null : kindPreview;
	});
</script>

<input type="hidden" name="discountKind" value={winner} />
{#if winner === 'promo'}<input type="hidden" name="promoCode" value={promoCode} />{/if}
{#if !only && !off && (rates.scPwdBps > 0 || rates.staffBps > 0)}
	<div>
		<Label class="text-xs">Discount</Label>
		<ToggleGroup.Root type="single" bind:value={picked} variant="outline" class="mt-1 w-full">
			<ToggleGroup.Item value="none" class="flex-1">None</ToggleGroup.Item>
			{#if rates.scPwdBps > 0}
				<ToggleGroup.Item value="sc_pwd" class="flex-1">Senior / PWD {pct(rates.scPwdBps)}</ToggleGroup.Item>
			{/if}
			{#if rates.staffBps > 0}
				<ToggleGroup.Item value="staff" class="flex-1">Staff {pct(rates.staffBps)}</ToggleGroup.Item>
			{/if}
		</ToggleGroup.Root>
		{#if kindPreview && winner === 'promo'}
			<p class="mt-1 text-xs text-ink-muted">Not applied: promo {promo?.code} takes more off this bill.</p>
		{/if}
	</div>
{/if}

{#if !only && promos.length > 0}
	<div>
		<Label for="discountPromoCode" class="text-xs">Promo</Label>
		<div class="mt-1 flex items-center gap-2">
			<Select.Root type="single" bind:value={promoCode}>
				<Select.Trigger id="discountPromoCode" class="w-full {promo && winner !== 'promo' ? 'text-ink-muted' : ''}">
					{promo ? `${promo.code} · ${promoTerms(promo)}` : 'No promo'}
				</Select.Trigger>
				<Select.Content>
					{#each promos as p (p.code)}
						<Select.Item value={p.code} label="{p.code} · {promoTerms(p)}">
							<span class="font-medium">{p.code}</span>
							<span class="text-ink-muted">· {promoTerms(p)}{p.description ? ` · ${p.description}` : ''}</span>
						</Select.Item>
					{/each}
				</Select.Content>
			</Select.Root>
			{#if promo}
				<Button type="button" variant="ghost" size="icon" class="size-9 shrink-0 text-ink-muted" aria-label="Remove promo" onclick={() => (promoCode = '')}>
					<XIcon class="size-4" />
				</Button>
			{/if}
		</div>
		{#if promoCoversAll}
			<p class="mt-1 text-xs text-danger">This promo would cover the whole bill. Choose a smaller one, or none.</p>
		{:else if promo && kindPreview && winner !== 'promo'}
			<p class="mt-1 text-xs text-ink-muted">Not applied: the {chosen === 'sc_pwd' ? 'senior / PWD' : 'staff'} discount takes more off. Only one discount per bill.</p>
		{:else if off}
			<p class="mt-1 text-xs text-ink-muted">Senior / PWD and staff discounts go on the room bill instead.</p>
		{/if}
	</div>
{/if}

{#if chosen === 'sc_pwd'}
	<fieldset class="space-y-1.5">
		<legend class="text-xs font-medium text-ink">Senior / PWD guests</legend>
		<input type="hidden" name="claimants" value={JSON.stringify(claimants)} />
		<div class="divide-y divide-border overflow-hidden rounded-lg border border-border">
			<!-- How many dined decides the share the discount covers, so it comes first. -->
			<div class="bg-surface-2/50 px-3 py-2.5">
				<div class="flex items-center justify-between gap-3">
					<Label for="discountDiners" class="text-sm">Diners at the table</Label>
					<Input id="discountDiners" name="diners" type="number" inputmode="numeric" min={claimants.length} step="1" bind:value={diners} class="h-8 w-20 text-right tabular-nums" />
				</div>
				<p class="mt-1 text-xs text-ink-muted" aria-live="polite">
					{#if dinersN >= claimants.length}
						{claimants.length} of {dinersN} share is VAT-exempt and gets {pct(rates.scPwdBps)} off.
					{:else}
						Enter how many dined, at least {claimants.length}. For one person eating alone, enter 1.
					{/if}
				</p>
			</div>

			{#each claimants as c, i (i)}
				<div class="space-y-2 px-3 py-2.5">
					<div class="flex items-center gap-2">
						<span class="text-sm font-medium text-ink">Guest {i + 1}</span>
						<ToggleGroup.Root type="single" value={c.type} onValueChange={(v) => v && (c.type = v as Claimant['type'])} variant="outline" size="sm" class="ml-auto w-36" aria-label="Guest {i + 1} is a">
							<ToggleGroup.Item value="senior_citizen" class="flex-1">Senior</ToggleGroup.Item>
							<ToggleGroup.Item value="pwd" class="flex-1">PWD</ToggleGroup.Item>
						</ToggleGroup.Root>
						{#if claimants.length > 1}
							<Button type="button" variant="ghost" size="icon" class="size-8 text-ink-muted" aria-label="Remove guest {i + 1}" onclick={() => (claimants = claimants.filter((_, j) => j !== i))}>
								<XIcon class="size-4" />
							</Button>
						{/if}
					</div>
					<div class="grid grid-cols-2 gap-2">
						<div class="min-w-0">
							<Label for="claimantName{i}" class="text-xs text-ink-muted">Name</Label>
							<Input id="claimantName{i}" bind:value={c.name} maxlength={160} autocomplete="off" class="mt-1 h-9" />
						</div>
						<div class="min-w-0">
							<Label for="claimantId{i}" class="text-xs text-ink-muted">{c.type === 'pwd' ? 'PWD ID no.' : 'OSCA ID no.'}</Label>
							<Input id="claimantId{i}" bind:value={c.idNumber} maxlength={60} autocomplete="off" class="mt-1 h-9" />
						</div>
					</div>
				</div>
			{/each}

			<button type="button" class="flex w-full items-center gap-1.5 px-3 py-2.5 text-sm text-brand hover:bg-surface-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand" onclick={() => (claimants = [...claimants, blank()])}>
				<PlusIcon class="size-4" aria-hidden="true" /> Add guest
			</button>
		</div>
	</fieldset>
{/if}
