<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from 'svelte-sonner';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import * as Dialog from '$lib/components/ui/dialog/index.js';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import { MAX_PROMO_PERCENT, PROMO_MIN_CODE_LENGTH } from '$lib/rate-validation';
	import { localParts } from '$lib/dining-slots';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	type Promo = PageData['promoCodes'][number];
	type Scope = 'rooms' | 'dining' | 'both';
	type DiscountType = 'percentage' | 'fixed_amount';

	const peso = (centavos: number) => `₱${(centavos / 100).toFixed(2)}`;
	// Dates are typed and shown in the hotel's own clock.
	const fmt = (v: string | Date) =>
		new Date(v).toLocaleString('en-US', { timeZone: data.timezone, dateStyle: 'medium', timeStyle: 'short' });
	function windowLabel(from: string | Date | null, until: string | Date | null): string | null {
		if (from && until) return `${fmt(from)} – ${fmt(until)}`;
		if (from) return `From ${fmt(from)}`;
		if (until) return `Until ${fmt(until)}`;
		return null;
	}
	/** Not running yet, or over: shown beside Active so "why can't I use it?" has an answer. */
	function timing(p: { validFrom: string | Date | null; validUntil: string | Date | null }): string | null {
		const now = Date.now();
		if (p.validFrom && new Date(p.validFrom).getTime() > now) return 'Not started';
		if (p.validUntil && new Date(p.validUntil).getTime() < now) return 'Ended';
		return null;
	}
	const discountLabel = (p: Promo) =>
		p.discountType === 'percentage' ? `${(p.discountBps ?? 0) / 100}% off` : `${peso(p.discountAmountCentavos ?? 0)} off`;
	const SCOPE_LABEL: Record<Scope, string> = { both: 'Rooms and dining', rooms: 'Rooms only', dining: 'Dining only' };
	const scopeAreas = (s: Scope) => (s === 'both' ? ['Rooms', 'Dining'] : s === 'rooms' ? ['Rooms'] : ['Dining']);
	const usedUp = (p: Promo) => p.maxRedemptions != null && p.uses >= p.maxRedemptions;
	/** Stored instant → `<input type="datetime-local">`'s "YYYY-MM-DDTHH:MM", in the hotel's clock. */
	const toDatetimeLocal = (d: Date | string | null) => {
		if (!d) return '';
		const p = localParts(new Date(d), data.timezone);
		return `${p.date}T${p.time}`;
	};

	// Running codes first, turned-off ones greyed at the bottom.
	const promos = $derived([...data.promoCodes].sort((a, b) => Number(b.isActive) - Number(a.isActive)));

	let createOpen = $state(false);
	let createType = $state<DiscountType>('percentage');
	let createScope = $state<Scope>('both');

	let editOpen = $state(false);
	let edit = $state({
		id: '',
		code: '',
		description: '',
		discountType: 'percentage' as DiscountType,
		appliesTo: 'both' as Scope,
		percent: '',
		fixedPhp: '',
		validFrom: '',
		validUntil: '',
		maxRedemptions: '',
		maxPerEmail: '',
		isActive: true
	});

	function openEdit(p: Promo) {
		edit = {
			id: p.id,
			code: p.code,
			description: p.description ?? '',
			discountType: p.discountType,
			appliesTo: p.appliesTo,
			percent: p.discountBps != null ? String(p.discountBps / 100) : '',
			fixedPhp: p.discountAmountCentavos != null ? (p.discountAmountCentavos / 100).toFixed(2) : '',
			validFrom: toDatetimeLocal(p.validFrom),
			validUntil: toDatetimeLocal(p.validUntil),
			maxRedemptions: p.maxRedemptions != null ? String(p.maxRedemptions) : '',
			maxPerEmail: p.maxPerEmail != null ? String(p.maxPerEmail) : '',
			isActive: p.isActive
		};
		editOpen = true;
	}

	$effect(() => {
		if (form?.error) toast.error(form.error);
		if (form?.ok) {
			toast.success(form.ok);
			createOpen = false;
			createType = 'percentage';
			createScope = 'both';
			editOpen = false;
		}
	});
</script>

{#snippet scopeSelect(id: string, value: Scope, set: (v: Scope) => void)}
	<div>
		<Label for={id}>Applies to</Label>
		<Select.Root type="single" name="appliesTo" {value} onValueChange={(v) => v && set(v as Scope)}>
			<Select.Trigger {id} class="mt-1 w-full">{SCOPE_LABEL[value]}</Select.Trigger>
			<Select.Content>
				<Select.Item value="both" label={SCOPE_LABEL.both} />
				<Select.Item value="rooms" label={SCOPE_LABEL.rooms} />
				<Select.Item value="dining" label={SCOPE_LABEL.dining} />
			</Select.Content>
		</Select.Root>
		<p class="mt-1 text-xs text-ink-muted">
			Rooms: guests type it at online checkout. Dining: a cashier with the promo permission picks it at
			settle, paid or charged to a room.
		</p>
	</div>
{/snippet}

{#snippet typeSelect(id: string, value: DiscountType, set: (v: DiscountType) => void)}
	<div>
		<Label for={id}>Discount</Label>
		<Select.Root type="single" name="discountType" {value} onValueChange={(v) => v && set(v as DiscountType)}>
			<Select.Trigger {id} class="mt-1 w-full">
				{value === 'percentage' ? 'Percentage off' : 'Fixed amount off'}
			</Select.Trigger>
			<Select.Content>
				<Select.Item value="percentage" label="Percentage off" />
				<Select.Item value="fixed_amount" label="Fixed amount off" />
			</Select.Content>
		</Select.Root>
	</div>
{/snippet}

<div class="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
	<div class="mb-6 flex items-start justify-between gap-4">
		<div>
			<h1 class="text-xl font-semibold tracking-tight text-ink">Promos</h1>
			<p class="text-sm text-ink-muted">Discount codes for online room bookings and dining checks.</p>
		</div>
		<Button onclick={() => (createOpen = true)}>
			<PlusIcon class="size-4" /> New promo code
		</Button>
	</div>

	<div class="overflow-hidden rounded-xl border border-border">
		{#if promos.length === 0}
			<div class="flex flex-col items-center gap-3 p-10 text-center">
				<p class="text-sm text-ink-muted">No promo codes yet.</p>
				<Button variant="outline" onclick={() => (createOpen = true)}>
					<PlusIcon class="size-4" /> New promo code
				</Button>
			</div>
		{:else}
			<Table.Root>
				<Table.Header>
					<Table.Row>
						<Table.Head>Code</Table.Head>
						<Table.Head class="hidden sm:table-cell">Applies to</Table.Head>
						<Table.Head class="hidden text-right sm:table-cell">Used</Table.Head>
						<Table.Head class="hidden sm:table-cell">Status</Table.Head>
						<Table.Head class="w-12"><span class="sr-only">Edit</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each promos as p (p.id)}
						<Table.Row class={p.isActive ? '' : 'opacity-60'}>
							<Table.Cell class="align-top">
								<div class="font-mono font-medium text-ink">{p.code}</div>
								<div class="text-xs text-ink-muted">
									{discountLabel(p)}{#if p.description}&nbsp;· {p.description}{/if}
								</div>
								{#if windowLabel(p.validFrom, p.validUntil)}
									<div class="text-[11px] text-ink-muted/80">{windowLabel(p.validFrom, p.validUntil)}</div>
								{/if}
								{#if p.maxPerEmail != null}
									<div class="text-[11px] text-ink-muted/80">
										{p.maxPerEmail} per guest email (online rooms)
									</div>
								{/if}
								<!-- On a phone the other columns fold in here. -->
								<div class="mt-1.5 flex flex-wrap items-center gap-1.5 sm:hidden">
									{#each scopeAreas(p.appliesTo) as a (a)}
										<Badge variant="outline">{a}</Badge>
									{/each}
									<span class="text-xs tabular-nums {usedUp(p) ? 'text-warning' : 'text-ink-muted'}">
										Used {p.uses}{p.maxRedemptions != null ? ` / ${p.maxRedemptions}` : ''}
									</span>
									<span class="text-xs text-ink-muted">· {p.isActive ? 'Active' : 'Inactive'}</span>
									{#if p.isActive && timing(p)}<span class="text-xs text-warning">· {timing(p)}</span>{/if}
								</div>
							</Table.Cell>
							<Table.Cell class="hidden align-top sm:table-cell">
								<div class="flex flex-wrap gap-1.5">
									{#each scopeAreas(p.appliesTo) as a (a)}
										<Badge variant="outline">{a}</Badge>
									{/each}
								</div>
							</Table.Cell>
							<Table.Cell class="hidden text-right align-top tabular-nums sm:table-cell">
								<span class={usedUp(p) ? 'font-medium text-warning' : 'text-ink'}>
									{p.uses}{#if p.maxRedemptions != null}<span class="text-ink-muted"> / {p.maxRedemptions}</span>{/if}
								</span>
								{#if usedUp(p)}<div class="text-[11px] text-warning">Limit reached</div>{/if}
							</Table.Cell>
							<Table.Cell class="hidden align-top sm:table-cell">
								<Badge
									variant="outline"
									class={p.isActive ? 'border-transparent bg-ok/15 text-ok' : 'border-border bg-surface-2 text-ink-muted'}
								>
									{p.isActive ? 'Active' : 'Inactive'}
								</Badge>
								{#if p.isActive && timing(p)}<div class="mt-1 text-[11px] text-warning">{timing(p)}</div>{/if}
							</Table.Cell>
							<Table.Cell class="text-right align-top">
								<Button variant="ghost" size="icon" aria-label="Edit {p.code}" onclick={() => openEdit(p)}>
									<PencilIcon class="size-4" />
								</Button>
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</div>
	<p class="mt-3 text-xs text-ink-muted">
		A use is one online booking or one dining table. Only one discount goes on a dining check, so a
		promo never stacks with Senior / PWD or staff discounts.
	</p>
</div>

<Dialog.Root bind:open={createOpen}>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>New promo code</Dialog.Title>
			<Dialog.Description>A real discount off what the guest pays.</Dialog.Description>
		</Dialog.Header>
		<form id="createPromoForm" method="POST" action="?/createPromoCode" use:enhance class="space-y-3">
			<div>
				<Label for="promoCode">Code</Label>
				<Input
					id="promoCode"
					name="code"
					required
					minlength={PROMO_MIN_CODE_LENGTH}
					maxlength={40}
					placeholder="WELCOME10"
					class="mt-1 uppercase"
				/>
			</div>
			<div>
				<Label for="promoDescription">Description</Label>
				<Input id="promoDescription" name="description" class="mt-1" />
			</div>
			{@render scopeSelect('promoAppliesTo', createScope, (v) => (createScope = v))}
			{@render typeSelect('promoDiscountType', createType, (v) => (createType = v))}
			{#if createType === 'percentage'}
				<div>
					<Label for="promoDiscountPct">Percent off (%)</Label>
					<Input id="promoDiscountPct" name="discountPct" type="number" min="0.01" max={MAX_PROMO_PERCENT} step="0.01" required class="mt-1" />
				</div>
			{:else}
				<div>
					<Label for="promoDiscountAmountPhp">Amount off (₱)</Label>
					<Input id="promoDiscountAmountPhp" name="discountAmountPhp" type="number" min="0.01" step="0.01" required class="mt-1" />
				</div>
			{/if}
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Label for="promoValidFrom">Valid from</Label>
					<Input id="promoValidFrom" name="validFrom" type="datetime-local" class="mt-1" />
				</div>
				<div>
					<Label for="promoValidUntil">Valid until</Label>
					<Input id="promoValidUntil" name="validUntil" type="datetime-local" class="mt-1" />
				</div>
			</div>
			<p class="text-xs text-ink-muted">Hotel time. Leave both blank for no time limit.</p>
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Label for="promoMaxRedemptions">Max total uses</Label>
					<Input id="promoMaxRedemptions" name="maxRedemptions" type="number" min="1" step="1" placeholder="Unlimited" class="mt-1" />
				</div>
				<div>
					<Label for="promoMaxPerEmail">Max uses per guest email</Label>
					<Input id="promoMaxPerEmail" name="maxPerEmail" type="number" min="1" step="1" placeholder="Unlimited" class="mt-1" />
				</div>
			</div>
			<p class="text-xs text-ink-muted">
				A use is one online booking or one dining table. The per-email limit is for online room
				bookings only; dining has no guest email. Codes are at least {PROMO_MIN_CODE_LENGTH} characters,
				and percentage discounts can be at most {MAX_PROMO_PERCENT}%.
			</p>
		</form>
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (createOpen = false)}>Cancel</Button>
			<Button type="submit" form="createPromoForm">Create promo code</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={editOpen}>
	<Dialog.Content>
		<Dialog.Header>
			<Dialog.Title>Edit promo code</Dialog.Title>
			<Dialog.Description>Changes apply the next time the code is used.</Dialog.Description>
		</Dialog.Header>
		<form id="updatePromoForm" method="POST" action="?/updatePromoCode" use:enhance class="space-y-3">
			<input type="hidden" name="id" value={edit.id} />
			<div>
				<Label for="editPromoCode">Code</Label>
				<Input id="editPromoCode" name="code" required minlength={PROMO_MIN_CODE_LENGTH} maxlength={40} bind:value={edit.code} class="mt-1 uppercase" />
			</div>
			<div>
				<Label for="editPromoDescription">Description</Label>
				<Input id="editPromoDescription" name="description" bind:value={edit.description} class="mt-1" />
			</div>
			{@render scopeSelect('editPromoAppliesTo', edit.appliesTo, (v) => (edit.appliesTo = v))}
			{@render typeSelect('editPromoDiscountType', edit.discountType, (v) => (edit.discountType = v))}
			{#if edit.discountType === 'percentage'}
				<div>
					<Label for="editPromoDiscountPct">Percent off (%)</Label>
					<Input id="editPromoDiscountPct" name="discountPct" type="number" min="0.01" max={MAX_PROMO_PERCENT} step="0.01" required bind:value={edit.percent} class="mt-1" />
				</div>
			{:else}
				<div>
					<Label for="editPromoDiscountAmountPhp">Amount off (₱)</Label>
					<Input id="editPromoDiscountAmountPhp" name="discountAmountPhp" type="number" min="0.01" step="0.01" required bind:value={edit.fixedPhp} class="mt-1" />
				</div>
			{/if}
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Label for="editPromoValidFrom">Valid from</Label>
					<Input id="editPromoValidFrom" name="validFrom" type="datetime-local" bind:value={edit.validFrom} class="mt-1" />
				</div>
				<div>
					<Label for="editPromoValidUntil">Valid until</Label>
					<Input id="editPromoValidUntil" name="validUntil" type="datetime-local" bind:value={edit.validUntil} class="mt-1" />
				</div>
			</div>
			<div class="grid grid-cols-2 gap-3">
				<div>
					<Label for="editPromoMaxRedemptions">Max total uses</Label>
					<Input id="editPromoMaxRedemptions" name="maxRedemptions" type="number" min="1" step="1" placeholder="Unlimited" bind:value={edit.maxRedemptions} class="mt-1" />
				</div>
				<div>
					<Label for="editPromoMaxPerEmail">Max uses per guest email</Label>
					<Input id="editPromoMaxPerEmail" name="maxPerEmail" type="number" min="1" step="1" placeholder="Unlimited" bind:value={edit.maxPerEmail} class="mt-1" />
				</div>
			</div>
			<div class="flex items-center gap-2">
				<input id="editPromoActive" name="isActive" type="checkbox" bind:checked={edit.isActive} class="size-4 rounded border-border" />
				<Label for="editPromoActive">Active</Label>
			</div>
		</form>
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (editOpen = false)}>Cancel</Button>
			<Button type="submit" form="updatePromoForm">Save changes</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
