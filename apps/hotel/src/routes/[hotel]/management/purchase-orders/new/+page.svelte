<script lang="ts">
	import { page } from '$app/state';
	import { toast } from 'svelte-sonner';
	import PoDraftForm from '$lib/components/staff/po-draft-form.svelte';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form: ActionData } = $props();
	const back = $derived(`/${page.params.hotel}/management/purchase-orders`);

	$effect(() => {
		if (form?.error) toast.error(form.error);
	});
</script>

<svelte:head><title>New purchase order</title></svelte:head>

<div class="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6">
	<div class="max-w-4xl">
		<a href={back} class="text-sm text-ink-muted hover:text-ink">← Purchase orders</a>
		<h1 class="mt-2 text-base font-semibold text-ink">New purchase order</h1>
		<p class="mt-1 text-sm text-ink-muted">List what to buy and about how much it costs. Finance approves it and hands the buyer the cash.</p>
		<PoDraftForm
			items={data.items}
			vendors={data.vendors}
			shoppingIds={data.shoppingIds}
			action=""
			cancelHref={back}
			initial={{ vendor: data.vendor, estimate: '', note: '', rows: data.rows }}
		/>
	</div>
</div>
