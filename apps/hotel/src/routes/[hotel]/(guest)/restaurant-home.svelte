<script lang="ts">
	import DishOrderChoice, { type DishChoice } from '$lib/components/storefront/dish-order-choice.svelte';
	import ClockIcon from '@lucide/svelte/icons/clock';
	import MapPinIcon from '@lucide/svelte/icons/map-pin';
	import PhoneIcon from '@lucide/svelte/icons/phone';
	import MailIcon from '@lucide/svelte/icons/mail';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import SearchIcon from '@lucide/svelte/icons/search';
	import XIcon from '@lucide/svelte/icons/x';
	import { DEFAULT_DISPLAY_FONT, DISPLAY_FONTS } from '$lib/branding';
	import type { PageData } from './$types';

	/**
	 * A restaurant's home page body (dining-only property): signature dishes, the whole menu as a
	 * ruled price list, and how to visit. Restaurant homes only; `/dining` and hotel homes don't use it.
	 */
	let { data, base }: { data: PageData; base: string } = $props();

	type Dish = PageData['diningMenus'][string]['items'][number];

	const price = (c: number) =>
		`₱${(c / 100).toLocaleString('en-PH', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

	const multiVenue = $derived(data.diningItems.length > 1);

	/** Each venue's menu, grouped by category in menu order; uncategorised dishes last. */
	const venues = $derived(
		data.diningItems.map((v) => {
			const menu = data.diningMenus[v.id] ?? { categories: [], items: [] };
			const sections = menu.categories.map((c) => ({
				id: c.id,
				name: c.name,
				items: menu.items.filter((i) => i.categoryId === c.id)
			}));
			const loose = menu.items.filter((i) => !menu.categories.some((c) => c.id === i.categoryId));
			if (loose.length) sections.push({ id: `${v.id}-other`, name: sections.length ? 'More' : 'Menu', items: loose });
			return {
				venue: v,
				canOrder: data.orderableVenueIds.includes(v.id),
				canReserve: v.reservationsEnabled,
				sections: sections.filter((s) => s.items.length > 0)
			};
		})
	);

	/** Up to 8 photographed, available dishes, one per category first, so the strip shows range. */
	const signature = $derived.by(() => {
		const picked: { dish: Dish; v: (typeof venues)[number] }[] = [];
		const seen = new Set<string>();
		for (const pass of [0, 1]) {
			for (const v of venues) {
				for (const s of v.sections) {
					for (const dish of s.items) {
						if (picked.length >= 8) return picked;
						if (!dish.imageUrl || !dish.isAvailable || seen.has(dish.id)) continue;
						picked.push({ dish, v });
						seen.add(dish.id);
						if (pass === 0) break; // one per category on the first pass
					}
				}
			}
		}
		return picked;
	});

	let choice = $state<DishChoice | null>(null);
	function pick(dish: Dish, v: (typeof venues)[number]) {
		if (!dish.isAvailable || !(v.canOrder || v.canReserve)) return;
		choice = { venueId: v.venue.id, dish, canOrder: v.canOrder, canReserve: v.canReserve };
	}

	// The dish dialog portals out of `.woven-ledger`, so it carries the theme inline.
	const themeStyle = $derived(
		`--hotel-accent: ${data.theme.accent}; --hotel-accent-light: ${data.theme.accentLight}; ` +
			`--hotel-accent-deep: ${data.theme.accentDeep}; --hotel-woven-pattern: url("${data.theme.patternUri}"); ` +
			`--ledger-paper: ${data.theme.paper}; --ledger-paper-2: ${data.theme.paperDeep}; ` +
			`--ledger-font-display: ${DISPLAY_FONTS[data.branding.fontDisplay ?? DEFAULT_DISPLAY_FONT].family};`
	);

	const hidePhoto = (e: Event) => ((e.currentTarget as HTMLImageElement).style.visibility = 'hidden');
	const hasContact = $derived(Boolean(data.branding.contactAddress || data.branding.contactPhone || data.branding.contactEmail));
	const anyReserve = $derived(venues.some((v) => v.canReserve));

	// ---- One category at a time (a 200-dish menu fully open is an endless scroll), plus search across all.
	const tabs = $derived(
		venues.flatMap((v) =>
			v.sections.map((s) => ({ key: s.id, label: multiVenue ? `${v.venue.title} · ${s.name}` : s.name, s, v }))
		)
	);
	let activeKey = $state<string | null>(null);
	let query = $state('');
	const activeTab = $derived(tabs.find((t) => t.key === activeKey) ?? tabs[0] ?? null);
	const q = $derived(query.trim().toLowerCase());
	/** Search results, grouped under their category; null when not searching. */
	const results = $derived(
		q
			? tabs
					.map((t) => ({
						...t,
						items: t.s.items.filter((d) => `${d.name} ${d.description ?? ''}`.toLowerCase().includes(q))
					}))
					.filter((t) => t.items.length > 0)
			: null
	);
	const resultCount = $derived(results?.reduce((n, t) => n + t.items.length, 0) ?? 0);

	let panel = $state<HTMLElement>();
	let bar = $state<HTMLElement>();
	function selectTab(key: string, tabEl?: HTMLElement) {
		activeKey = key;
		query = '';
		tabEl?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
		// Deep in a long category: bring the new one's top back under the sticky bar.
		if (panel && bar && panel.getBoundingClientRect().top < bar.getBoundingClientRect().bottom) {
			panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
		}
	}
	/** A signature dish nobody can order or reserve: open its category in the menu instead. */
	function showInMenu(dishId: string) {
		const t = tabs.find((t) => t.s.items.some((d) => d.id === dishId));
		if (t) activeKey = t.key;
		query = '';
		document.getElementById('menu')?.scrollIntoView({ behavior: 'smooth' });
	}
</script>

{#snippet dishRow(dish: Dish, v: (typeof venues)[number])}
	{@const tappable = dish.isAvailable && (v.canOrder || v.canReserve)}
	<li>
		<svelte:element
			this={tappable ? 'button' : 'div'}
			type={tappable ? 'button' : undefined}
			class="rh-dish"
			class:is-out={!dish.isAvailable}
			aria-label={tappable ? `${dish.name}, ${price(dish.priceCentavos)}` : undefined}
			onclick={tappable ? () => pick(dish, v) : undefined}
			role={tappable ? undefined : 'group'}
		>
			{#if dish.imageUrl}
				<span class="rh-thumb"><img src={dish.imageUrl} alt="" loading="lazy" onerror={hidePhoto} /></span>
			{/if}
			<span class="rh-dish-body">
				<span class="rh-dish-line">
					<span class="rh-dish-name">{dish.name}</span>
					<span class="rh-leader" aria-hidden="true"></span>
					<span class="rh-price">{price(dish.priceCentavos)}</span>
				</span>
				{#if dish.description}<span class="rh-dish-desc">{dish.description}</span>{/if}
				{#if !dish.isAvailable}<span class="rh-flag">Sold out today</span>{/if}
			</span>
		</svelte:element>
	</li>
{/snippet}

{#if signature.length >= 3}
	<section class="sf-section rh-signature" aria-labelledby="rh-signature-title">
		<div class="sf-wrap">
			<div class="sf-head">
				<h2 id="rh-signature-title" class="sf-h2">From our kitchen</h2>
				<a href="#menu" class="sf-link">Full menu <ArrowRightIcon class="size-4" aria-hidden="true" /></a>
			</div>
			<ul class="rh-rail">
				{#each signature as { dish, v } (dish.id)}
					<li>
						<a
							href="#menu"
							class="rh-sig"
							onclick={(e) => {
								e.preventDefault();
								if (v.canOrder || v.canReserve) pick(dish, v);
								else showInMenu(dish.id);
							}}
						>
							<span class="rh-sig-photo"><img src={dish.imageUrl} alt="" loading="lazy" onerror={hidePhoto} /></span>
							<span class="rh-sig-name">{dish.name}</span>
							<span class="rh-price">{price(dish.priceCentavos)}</span>
						</a>
					</li>
				{/each}
			</ul>
		</div>
	</section>
{/if}

<section id="menu" class="rh-menu" aria-labelledby="rh-menu-title">
	<div class="sf-wrap rh-menu-head">
		<h2 id="rh-menu-title" class="sf-h2">{data.dining.introHeading ?? 'Menu'}</h2>
		{#if data.dining.introBody}<p class="sf-lede">{data.dining.introBody}</p>{/if}
	</div>

	{#if tabs.length === 0}
		<div class="sf-wrap"><p class="sf-lede">The menu is coming soon.</p></div>
	{:else}
		<div class="rh-bar" bind:this={bar}>
			<div class="sf-wrap">
				<label class="rh-search">
					<SearchIcon class="size-4" aria-hidden="true" />
					<span class="sr-only">Search the menu</span>
					<input type="search" bind:value={query} placeholder="Search the menu" autocomplete="off" />
					{#if query}
						<button type="button" class="rh-search-clear" onclick={() => (query = '')} aria-label="Clear search">
							<XIcon class="size-4" aria-hidden="true" />
						</button>
					{/if}
				</label>
				<div class="rh-tabs" role="tablist" aria-label="Menu categories">
					{#each tabs as t (t.key)}
						<button
							type="button"
							role="tab"
							id="tab-{t.key}"
							aria-selected={!results && activeTab?.key === t.key}
							aria-controls="rh-panel"
							class="rh-tab"
							onclick={(e) => selectTab(t.key, e.currentTarget)}
						>
							{t.label}<span class="rh-tab-count">{t.s.items.length}</span>
						</button>
					{/each}
				</div>
			</div>
		</div>

		<div
			class="sf-wrap rh-panel"
			id="rh-panel"
			role="tabpanel"
			aria-labelledby={results ? undefined : `tab-${activeTab?.key}`}
			aria-label={results ? 'Search results' : undefined}
			bind:this={panel}
		>
			{#if results}
				<p class="rh-result-note" aria-live="polite">
					{#if resultCount > 0}
						<span class="rh-mono">{resultCount}</span> {resultCount === 1 ? 'dish matches' : 'dishes match'} “{query.trim()}”
					{:else}
						No dish matches “{query.trim()}”.
						<button type="button" class="sf-link" onclick={() => (query = '')}>Clear search</button>
					{/if}
				</p>
				{#each results as t (t.key)}
					<section class="rh-cat" aria-label={t.label}>
						<header class="rh-cat-head">
							<h3>{t.label}</h3>
							<span class="rh-count">{t.items.length}</span>
						</header>
						<ul class="rh-list">
							{#each t.items as dish (dish.id)}{@render dishRow(dish, t.v)}{/each}
						</ul>
					</section>
				{/each}
			{:else if activeTab}
				<section class="rh-cat">
					<header class="rh-cat-head">
						<h3>{activeTab.label}</h3>
						<span class="rh-count">{activeTab.s.items.length}</span>
					</header>
					<ul class="rh-list">
						{#each activeTab.s.items as dish (dish.id)}{@render dishRow(dish, activeTab.v)}{/each}
					</ul>
				</section>
			{/if}
		</div>
	{/if}
</section>

<section id="visit" class="sf-section sf-section--tint" aria-labelledby="rh-visit-title">
	<div class="sf-wrap rh-visit">
		<div>
			<h2 id="rh-visit-title" class="sf-h2">Visit us</h2>
			{#if data.hotel.city}<p class="sf-lede">{data.hotel.city}, Philippines</p>{/if}
			<div class="sf-feature-actions">
				{#if anyReserve}<a href="{base}/dining/reserve" class="sf-btn">Reserve a table</a>{/if}
				<a href="{base}/contact" class="sf-btn sf-btn--outline">Map &amp; directions</a>
			</div>
		</div>
		<dl class="rh-facts">
			{#each venues.filter((v) => v.venue.operatingHours) as v (v.venue.id)}
				<div>
					<dt><ClockIcon class="size-4" aria-hidden="true" /> {multiVenue ? v.venue.title : 'Hours'}</dt>
					<dd class="rh-mono">{v.venue.operatingHours}</dd>
				</div>
			{/each}
			{#if data.branding.contactAddress}
				<div>
					<dt><MapPinIcon class="size-4" aria-hidden="true" /> Address</dt>
					<dd>{data.branding.contactAddress}</dd>
				</div>
			{/if}
			{#if data.branding.contactPhone}
				<div>
					<dt><PhoneIcon class="size-4" aria-hidden="true" /> Phone</dt>
					<dd><a href="tel:{data.branding.contactPhone}" class="rh-mono">{data.branding.contactPhone}</a></dd>
				</div>
			{/if}
			{#if data.branding.contactEmail}
				<div>
					<dt><MailIcon class="size-4" aria-hidden="true" /> Email</dt>
					<dd><a href="mailto:{data.branding.contactEmail}">{data.branding.contactEmail}</a></dd>
				</div>
			{/if}
			{#if !hasContact && !venues.some((v) => v.venue.operatingHours)}
				<div><dd><a href="{base}/contact">Contact us</a></dd></div>
			{/if}
		</dl>
	</div>
</section>

<DishOrderChoice bind:choice {base} {themeStyle} />

<style>
	/* ---- Signature strip: square photos, name, price. Scroll rail on phones, 4-up grid on desktop. */
	.rh-rail {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: minmax(10.5rem, 42%);
		gap: 1rem;
		margin: 0;
		padding: 0 0 0.5rem;
		list-style: none;
		overflow-x: auto;
		scroll-snap-type: x mandatory;
		scrollbar-width: none;
	}
	@media (min-width: 48rem) {
		.rh-rail {
			grid-auto-flow: row;
			grid-template-columns: repeat(4, 1fr);
			overflow: visible;
		}
	}
	.rh-rail li {
		scroll-snap-align: start;
	}
	.rh-sig {
		display: grid;
		gap: 0.35rem;
		color: var(--ledger-ink);
		text-decoration: none;
	}
	.rh-sig-photo {
		display: block;
		aspect-ratio: 1;
		overflow: hidden;
		border-radius: var(--sf-radius);
		background: var(--ledger-paper-2);
	}
	.rh-sig-photo img {
		width: 100%;
		height: 100%;
		object-fit: cover;
		transition: transform 0.6s var(--sf-ease);
	}
	.rh-sig:hover .rh-sig-photo img {
		transform: scale(1.04);
	}
	.rh-sig:focus-visible {
		outline: 2px solid var(--hotel-accent);
		outline-offset: 4px;
		border-radius: var(--sf-radius);
	}
	.rh-sig-name {
		margin-top: 0.4rem;
		font-family: var(--ledger-font-display);
		font-size: 1.0625rem;
		line-height: 1.25;
		text-wrap: balance;
	}

	/* ---- The menu: a ruled price list, like the printed one on the table. */
	.rh-menu {
		padding-top: clamp(3rem, 7vw, 5.5rem);
		padding-bottom: clamp(2rem, 5vw, 4rem);
	}
	.rh-menu-head {
		margin-bottom: 1.5rem;
	}
	.rh-menu-head .sf-lede {
		max-width: 60ch;
	}
	/* Sticky search + category tabs, under the site nav. */
	.rh-bar {
		position: sticky;
		top: var(--sf-nav-h);
		z-index: 30;
		padding-block: 0.75rem;
		background: var(--ledger-paper);
		border-bottom: 1px solid var(--ledger-rule);
	}
	.rh-search {
		display: flex;
		align-items: center;
		gap: 0.6rem;
		max-width: 28rem;
		height: 2.75rem;
		padding-inline: 1rem;
		color: var(--ledger-ink-muted);
		border: 1px solid var(--ledger-rule);
		border-radius: 999px;
		background: var(--ledger-paper);
		transition: border-color 0.2s var(--sf-ease);
	}
	.rh-search:focus-within {
		border-color: var(--hotel-accent);
		box-shadow: 0 0 0 3px color-mix(in oklch, var(--hotel-accent) 18%, transparent);
	}
	.rh-search input {
		flex: 1;
		min-width: 0;
		height: 100%;
		font: inherit;
		font-size: 1rem; /* 16px: no zoom-on-focus on iOS */
		color: var(--ledger-ink);
		background: none;
		border: 0;
		outline: none;
	}
	.rh-search input::placeholder {
		color: var(--ledger-ink-muted);
	}
	.rh-search input::-webkit-search-cancel-button {
		display: none;
	}
	.rh-search-clear {
		display: grid;
		place-items: center;
		width: 1.75rem;
		height: 1.75rem;
		color: var(--ledger-ink-muted);
		background: none;
		border: 0;
		border-radius: 999px;
		cursor: pointer;
	}
	.rh-search-clear:hover {
		color: var(--ledger-ink);
		background: var(--ledger-paper-2);
	}
	.rh-tabs {
		display: flex;
		gap: 0.5rem;
		margin-top: 0.75rem;
		overflow-x: auto;
		scrollbar-width: none;
		scroll-padding-inline: 1rem;
	}
	.rh-tabs::-webkit-scrollbar {
		display: none;
	}
	/* Desktop: categories wrap (a mouse can't drag a scroll row), and one short category needs no sticky bar. */
	@media (min-width: 48rem) {
		.rh-tabs {
			flex-wrap: wrap;
			overflow: visible;
		}
		.rh-bar {
			position: static;
		}
	}
	.rh-tab {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 0.45rem;
		min-height: 2.5rem;
		padding: 0.4rem 1rem;
		font: inherit;
		font-size: 0.875rem;
		font-weight: 500;
		white-space: nowrap;
		color: var(--ledger-ink);
		background: none;
		border: 1px solid var(--ledger-rule);
		border-radius: 999px;
		cursor: pointer;
		transition: background-color 0.2s var(--sf-ease), border-color 0.2s var(--sf-ease), color 0.2s var(--sf-ease);
	}
	.rh-tab:hover {
		border-color: var(--hotel-accent);
	}
	.rh-tab[aria-selected='true'] {
		color: var(--ledger-paper);
		background: var(--hotel-accent);
		border-color: var(--hotel-accent);
	}
	.rh-tab:focus-visible,
	.rh-search-clear:focus-visible {
		outline: 2px solid var(--hotel-accent);
		outline-offset: 2px;
	}
	.rh-tab-count {
		font-family: 'JetBrains Mono Variable', ui-monospace, monospace;
		font-size: 0.75rem;
		opacity: 0.7;
	}
	.rh-panel {
		min-height: 24rem; /* a short category doesn't make the page jump up under the bar */
		scroll-margin-top: calc(var(--sf-nav-h) + 7.5rem);
	}
	.rh-result-note {
		padding-top: 1.75rem;
		font-size: 0.9375rem;
		color: var(--ledger-ink-muted);
	}
	.rh-cat {
		padding-top: 1.75rem;
	}
	.rh-cat-head {
		display: flex;
		align-items: baseline;
		gap: 0.75rem;
		padding-bottom: 0.6rem;
		border-bottom: 2px solid var(--ledger-ink);
	}
	.rh-cat-head h3 {
		font-family: var(--ledger-font-display);
		font-weight: 500;
		font-size: clamp(1.375rem, 2.6vw, 1.75rem);
		line-height: 1.15;
		color: var(--ledger-ink);
	}
	.rh-count,
	.rh-price,
	.rh-mono {
		font-family: 'JetBrains Mono Variable', ui-monospace, monospace;
		font-variant-numeric: tabular-nums;
	}
	.rh-count {
		font-size: 0.8125rem;
		color: var(--ledger-ink-muted);
	}
	.rh-list {
		display: grid;
		margin: 0;
		padding: 0;
		list-style: none;
		column-gap: clamp(2rem, 5vw, 4rem);
	}
	@media (min-width: 56rem) {
		.rh-list {
			grid-template-columns: 1fr 1fr;
		}
	}
	.rh-list li {
		border-bottom: 1px solid var(--ledger-rule);
	}
	.rh-dish {
		display: flex;
		align-items: flex-start;
		gap: 0.9rem;
		width: 100%;
		padding: 0.9rem 0;
		font: inherit;
		text-align: left;
		color: var(--ledger-ink);
		background: none;
		border: 0;
	}
	button.rh-dish {
		cursor: pointer;
	}
	button.rh-dish:hover .rh-dish-name {
		color: var(--hotel-accent-deep);
	}
	button.rh-dish:focus-visible {
		outline: 2px solid var(--hotel-accent);
		outline-offset: 2px;
		border-radius: 4px;
	}
	.rh-dish.is-out {
		opacity: 0.55;
	}
	.rh-thumb {
		flex: none;
		width: 3.5rem;
		height: 3.5rem;
		overflow: hidden;
		border-radius: 6px;
		background: var(--ledger-paper-2);
	}
	.rh-thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.rh-dish-body {
		display: grid;
		gap: 0.25rem;
		flex: 1;
		min-width: 0;
	}
	.rh-dish-line {
		display: flex;
		align-items: baseline;
		gap: 0.5rem;
	}
	.rh-dish-name {
		font-weight: 600;
		font-size: 0.9375rem;
		line-height: 1.35;
		transition: color 0.2s var(--sf-ease);
	}
	.rh-leader {
		flex: 1;
		min-width: 1rem;
		border-bottom: 1px dotted var(--ledger-rule);
		transform: translateY(-0.3em);
	}
	.rh-price {
		font-size: 0.9375rem;
		font-weight: 500;
		white-space: nowrap;
	}
	.rh-dish-desc {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--ledger-ink-muted);
	}
	.rh-flag {
		font-size: 0.75rem;
		font-weight: 600;
		color: var(--ledger-ink-muted);
	}

	/* ---- Visit us */
	.rh-visit {
		display: grid;
		gap: 2.5rem;
	}
	@media (min-width: 48rem) {
		.rh-visit {
			grid-template-columns: 1fr 1fr;
			align-items: start;
		}
	}
	.rh-facts {
		display: grid;
		margin: 0;
	}
	.rh-facts > div {
		display: grid;
		gap: 0.25rem;
		padding: 1rem 0;
		border-bottom: 1px solid var(--ledger-rule);
	}
	.rh-facts > div:first-child {
		border-top: 1px solid var(--ledger-rule);
	}
	.rh-facts dt {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--ledger-ink-muted);
	}
	.rh-facts dd {
		margin: 0;
		font-size: 1rem;
		color: var(--ledger-ink);
	}
	.rh-facts a {
		color: inherit;
		text-underline-offset: 3px;
	}
</style>
