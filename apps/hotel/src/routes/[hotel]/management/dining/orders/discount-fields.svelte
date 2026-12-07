<script lang="ts" module>
	import type { HeldPromo } from '$lib/dining-discount';
	/** What the picker reports: the discounted amount and its parts, for a worked breakdown. */
	export type DiscountPreview = {
		/** Before any discount, and what is left to pay; `less` is the difference. */
		gross: number;
		net: number;
		less: number;
		label: string;
		/** The Senior / PWD or staff part. */
		share: number;
		vatRemoved: number;
		discountOnly: number;
		/** The promo part, taken off what was left. */
		promo: number;
		guests: number;
		diners: number;
		bps: number;
	};
	/** An order as the picker prices it: at its full price, with any promo it already holds. */
	export type PricedOrderInput = { totalCentavos: number; vatCentavos: number; held?: (HeldPromo & { code: string }) | null };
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
	import { priceDiningOrders, type DiningDiscountKind, type DiningKindTerms, type DiningPromoTerms } from '$lib/dining-discount';

	/**
	 * The discount picker shared by Take payment and Settle: None / Senior·PWD / Staff, and for SC/PWD
	 * each qualifying guest's name + OSCA/PWD ID and how many dined; below it a separate Promo row
	 * (`promo:apply`). They stack: Senior / PWD or staff first, then the promo off what is left
	 * (`priceDiningOrders`, as the server does). Posts `discountKind`, `promoCode`, `claimants`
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
		/** The orders being paid, at full price; the preview is worked out per order then summed, like the server. */
		orders: PricedOrderInput[];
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

	/** Promos the orders already hold (an online order placed with one): no second promo is offered. */
	const heldCodes = $derived([...new Set(orders.flatMap((o) => (o.held ? [o.held.code] : [])))]);
	const newPromo = $derived(heldCodes.length ? null : promo);
	const kind = $derived.by((): DiningKindTerms | null => {
		if (chosen === 'none' || (chosen === 'sc_pwd' && dinersN < claimants.length)) return null;
		return { kind: chosen, bps: chosen === 'staff' ? rates.staffBps : rates.scPwdBps, claimants: claimants.length, diners: Math.max(dinersN, 1) };
	});
	// Senior / PWD or staff on the full price first, then the promo off what is left.
	const priced = $derived(priceDiningOrders(orders, kind, newPromo));
	// The server refuses a promo that leaves nothing to pay.
	const promoCoversAll = $derived(!!newPromo && priced.some((r) => r.netCentavos <= 0));

	$effect(() => {
		ready = (chosen !== 'sc_pwd' || scPwdOk) && !promoCoversAll;
		const gross = orders.reduce((s, o) => s + o.totalCentavos, 0);
		const sum = { net: 0, share: 0, vatRemoved: 0, discountOnly: 0, promo: 0 };
		for (const r of priced) {
			sum.net += r.netCentavos;
			sum.promo += r.promoCentavos;
			sum.share += r.kind?.shareCentavos ?? 0;
			sum.vatRemoved += r.kind?.vatRemovedCentavos ?? 0;
			sum.discountOnly += r.kind?.discountCentavos ?? 0;
		}
		const parts = [
			kind ? (kind.kind === 'sc_pwd' ? 'senior / PWD discount and VAT' : 'staff discount') : null,
			sum.promo > 0 ? `promo ${newPromo?.code ?? heldCodes.join(', ')}` : null
		].filter(Boolean);
		discount = parts.length
			? { ...sum, gross, less: gross - sum.net, label: parts.join(', then '), guests: claimants.length, diners: kind?.diners ?? 1, bps: kind?.bps ?? 0 }
			: null;
	});
</script>

<input type="hidden" name="discountKind" value={chosen} />
{#if newPromo}<input type="hidden" name="promoCode" value={newPromo.code} />{/if}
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
	</div>
{/if}

{#if heldCodes.length}
	<p class="rounded-lg border border-border px-3 py-2 text-xs text-ink-muted">
		Promo <span class="font-medium text-ink">{heldCodes.join(', ')}</span> was applied when the guest ordered online.
		{#if !off}A Senior / PWD or staff discount comes off first, then the promo again on what is left.{/if}
	</p>
{:else if !only && promos.length > 0}
	<div>
		<Label for="discountPromoCode" class="text-xs">Promo</Label>
		<div class="mt-1 flex items-center gap-2">
			<Select.Root type="single" bind:value={promoCode}>
				<Select.Trigger id="discountPromoCode" class="w-full">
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
		{:else if promo && kind}
			<p class="mt-1 text-xs text-ink-muted">Taken off after the {kind.kind === 'sc_pwd' ? 'senior / PWD' : 'staff'} discount.</p>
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
