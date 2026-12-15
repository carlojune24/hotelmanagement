<script lang="ts">
	import { enhance } from '$app/forms';
	import { toast } from 'svelte-sonner';
	import { Button } from '$lib/components/ui/button/index.js';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import * as Table from '$lib/components/ui/table/index.js';
	import * as Select from '$lib/components/ui/select/index.js';
	import { KIND_LABELS, type PropertyKind } from '$lib/modules';
	import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
	import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();

	let kind = $state<PropertyKind>('hotel-dining');

	const badgeClass: Record<string, string> = {
		draft: 'border-border bg-surface text-ink-muted',
		published: 'border-transparent bg-ok/15 text-ok',
		archived: 'border-transparent bg-danger/10 text-danger'
	};

	$effect(() => {
		if (form?.error) toast.error(form.error);
	});
</script>

<div class="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6">
	<h1 class="mb-6 text-xl font-semibold tracking-tight text-ink">Hotels</h1>

	<div class="grid gap-6 md:grid-cols-[1fr_320px]">
		<section class="rounded-xl border border-border bg-surface-2 p-5 shadow-sm">
			{#if data.hotels.length === 0}
				<p class="text-sm text-ink-muted">No hotels yet. Create the first one.</p>
			{:else}
				<Table.Root>
					<Table.Header>
						<Table.Row>
							<Table.Head class="w-24">Order</Table.Head>
							<Table.Head>Name</Table.Head>
							<Table.Head>Slug</Table.Head>
							<Table.Head>Status</Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{#each data.hotels as h, i (h.id)}
							<Table.Row>
								<Table.Cell>
									<form method="POST" action="?/move" use:enhance class="flex items-center gap-1">
										<input type="hidden" name="id" value={h.id} />
										<Button type="submit" name="dir" value="up" variant="ghost" size="icon" class="size-8" disabled={i === 0} aria-label="Move {h.name} up">
											<ArrowUpIcon class="size-4" />
										</Button>
										<Button type="submit" name="dir" value="down" variant="ghost" size="icon" class="size-8" disabled={i === data.hotels.length - 1} aria-label="Move {h.name} down">
											<ArrowDownIcon class="size-4" />
										</Button>
									</form>
								</Table.Cell>
								<Table.Cell>
									<a class="font-medium text-brand hover:underline" href="/admin/hotels/{h.id}">
										{h.name}
									</a>
								</Table.Cell>
								<Table.Cell><code class="text-xs">/{h.slug}</code></Table.Cell>
								<Table.Cell>
									<Badge variant="outline" class={badgeClass[h.status]}>{h.status}</Badge>
								</Table.Cell>
							</Table.Row>
						{/each}
					</Table.Body>
				</Table.Root>
			{/if}
		</section>

		<section class="h-fit rounded-xl border border-border bg-surface-2 p-5 shadow-sm">
			<h2 class="text-sm font-semibold uppercase tracking-wide text-ink-muted">Add hotel</h2>
			<form method="POST" action="?/create" use:enhance class="mt-3 space-y-3">
				<div>
					<Label for="name">Name</Label>
					<Input id="name" name="name" required placeholder="Seaside Inn" class="mt-1" />
				</div>
				<div>
					<Label for="slug">URL slug</Label>
					<Input
						id="slug"
						name="slug"
						required
						placeholder="seaside-inn"
						pattern="[a-z0-9][a-z0-9-]&#123;1,38&#125;[a-z0-9]"
						class="mt-1"
					/>
					<p class="mt-1 text-xs text-ink-muted">Guests and staff reach it at /slug</p>
				</div>
				<div>
					<Label for="kind">Type</Label>
					<Select.Root type="single" name="kind" bind:value={kind}>
						<Select.Trigger id="kind" class="mt-1 w-full">{KIND_LABELS[kind]}</Select.Trigger>
						<Select.Content>
							{#each Object.entries(KIND_LABELS) as [value, label] (value)}
								<Select.Item {value} {label} />
							{/each}
						</Select.Content>
					</Select.Root>
				</div>
				<Button type="submit" class="w-full">Create draft</Button>
			</form>
		</section>
	</div>
</div>
