<script lang="ts">
	import { page } from '$app/state';
	import type { Snippet } from 'svelte';
	import { routeAllowed } from '$lib/modules';
	import type { LayoutData } from './$types';

	let { data, children }: { data: LayoutData; children: Snippet } = $props();
	const base = $derived(`/${page.params.hotel}/management/finance`);

	type Tab = { seg: string; label: string; show?: boolean; href?: string };
	const tabs = $derived(
		([
			{ seg: '', label: 'Dashboard' },
			{ seg: '/cash', label: 'Cash' },
			{
				seg: '/expenses',
				label: 'Expenses',
				show: data.finance.canExpense || data.finance.canWrite
			},
			{
				seg: '/purchase-orders',
				label: 'Purchase orders',
				href: `/${page.params.hotel}/management/purchase-orders`,
				show: data.finance.canPo
			},
			{ seg: '/receivables', label: 'City ledger' },
			{ seg: '/ota', label: 'OTA payouts' },
			{ seg: '/security-deposits', label: 'Security deposits' },
			{ seg: '/shifts', label: 'Shifts' },
			{ seg: '/reports', label: 'Reports' },
			{ seg: '/accounts', label: 'Accounts' },
			{ seg: '/bir', label: 'BIR' },
			{ seg: '/paymongo', label: 'PayMongo' },
			{ seg: '/reconciliation', label: 'Reconciliation' },
			{ seg: '/settings', label: 'Settings', show: data.finance.canFinance && data.finance.canAdmin }
		] as Tab[]).filter(
			(t) =>
				(t.show === undefined ? data.finance.canFinance : t.show) &&
				(t.href || !page.data.hotel?.modules || routeAllowed(`/[hotel]/management/finance${t.seg}`, page.data.hotel.modules))
		)
	);

	const active = (seg: string) => {
		const path = page.url.pathname;
		return seg === '' ? path === base || path === `${base}/` : path.startsWith(base + seg);
	};
</script>

<div class="flex min-h-full flex-col">
	<nav
		class="sticky top-0 z-10 flex gap-1 overflow-x-auto border-b border-border bg-surface-2 px-4 py-2 sm:px-6 print:hidden"
	>
		{#each tabs as t (t.seg)}
			<a
				href={t.href ?? base + t.seg}
				class="rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap {!t.href && active(t.seg)
					? 'bg-surface text-ink shadow-sm'
					: 'text-ink-muted hover:text-ink'}"
			>
				{t.label}
			</a>
		{/each}
	</nav>
	<div class="flex-1">{@render children()}</div>
</div>
