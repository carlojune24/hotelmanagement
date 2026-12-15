<script lang="ts">
	import { guestBase } from '$lib/guest-base';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import StorefrontNav from '$lib/components/storefront/storefront-nav.svelte';
	import StorefrontFooter from '$lib/components/storefront/storefront-footer.svelte';
	import { Input } from '$lib/components/ui/input/index.js';
	import { Label } from '$lib/components/ui/label/index.js';
	import { Textarea } from '$lib/components/ui/textarea/index.js';
	import ClockIcon from '@lucide/svelte/icons/clock';
	import MinusIcon from '@lucide/svelte/icons/minus';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import PhoneIcon from '@lucide/svelte/icons/phone';
	import CalendarIcon from '@lucide/svelte/icons/calendar';
	import UsersIcon from '@lucide/svelte/icons/users';
	import type { ActionData, PageData } from './$types';
	const base = $derived(guestBase(page));

	let { data, form }: { data: PageData; form: ActionData } = $props();

	// The shared guest layout guarantees a hotel (it 404s otherwise); its type is just nullable.
	const hotel = $derived(page.data.hotel!);

	const prettyTime = (hhmm: string) =>
		new Intl.DateTimeFormat('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(
			new Date(`1970-01-01T${hhmm}:00Z`)
		);
	const dateLabel = $derived(
		data.date
			? new Intl.DateTimeFormat('en-PH', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' }).format(
					new Date(`${data.date}T00:00:00Z`)
				)
			: ''
	);

	let findForm: HTMLFormElement | undefined = $state();
	const v = $derived(form?.values);
	const anyFree = $derived(data.slots?.some((s) => s.available) ?? false);
	let submitting = $state(false);

	// A restaurant's menu lives on its home page; a hotel's on /dining.
	const isRestaurant = $derived(page.data.modules?.rooms === false);
	const phone = $derived(page.data.branding.contactPhone ?? null);

	/** Today plus the next days guests can book, as quick picks (the date field covers the rest). */
	const days = $derived.by(() => {
		const out: { date: string; top: string; bottom: string }[] = [];
		const n = Math.min(data.advanceDays, 13);
		for (let i = 0; i <= n; i++) {
			const d = new Date(`${data.today}T00:00:00Z`);
			d.setUTCDate(d.getUTCDate() + i);
			const iso = d.toISOString().slice(0, 10);
			const wd = new Intl.DateTimeFormat('en-PH', { weekday: 'short', timeZone: 'UTC' }).format(d);
			out.push({ date: iso, top: i === 0 ? 'Today' : i === 1 ? 'Tmrw' : wd, bottom: String(d.getUTCDate()) });
		}
		return out;
	});
	const dayHref = (date: string) => {
		const q = new URLSearchParams({ venue: data.venue.id, date, party: String(data.party) });
		if (data.dish) q.set('dish', data.dish.id);
		return `?${q}`;
	};

	/** Times grouped by part of the day, so a long list of seatings scans quickly. */
	const slotGroups = $derived.by(() => {
		const groups = [
			{ label: 'Morning', slots: [] as NonNullable<typeof data.slots> },
			{ label: 'Lunch', slots: [] as NonNullable<typeof data.slots> },
			{ label: 'Afternoon', slots: [] as NonNullable<typeof data.slots> },
			{ label: 'Dinner', slots: [] as NonNullable<typeof data.slots> }
		];
		for (const s of data.slots ?? []) groups[s.time < '11:00' ? 0 : s.time < '15:00' ? 1 : s.time < '17:00' ? 2 : 3]!.slots.push(s);
		return groups.filter((g) => g.slots.length > 0);
	});

	let pickedTime = $state<string | null>(null);
	$effect(() => {
		pickedTime = v?.time ?? null;
	});
	const step = $derived(!data.date || !data.slots ? 1 : !pickedTime ? 2 : 3);
	const STEPS = ['When', 'Time', 'Your details', 'Dishes & payment'];
</script>

<svelte:head>
	<title>Reserve a table — {hotel.name}</title>
</svelte:head>

<StorefrontNav
	hotelSlug={hotel.slug}
	hotelName={hotel.name}
	logoUrl={page.data.branding.logoUrl}
	showAmenities={page.data.hotelAmenities.length > 0}
	showFunctionHall={page.data.functionHalls.length > 0}
	showDining={true}
	showReviews={page.data.reviews.length > 0}
	accent={page.data.theme.accent}
	accentDeep={page.data.theme.accentDeep}
	paper={page.data.theme.paper}
	paperDeep={page.data.theme.paperDeep}
/>

<section class="storefront-section">
	<div class="rv-shell">
		<a href={isRestaurant ? `${base || '/'}#menu` : `${base}/dining`} class="storefront-step-back">
			← {isRestaurant ? 'Back to menu' : 'Back to dining'}
		</a>
		<h1 class="storefront-section-title ink-heading ledger-display mt-3 text-3xl sm:text-4xl">Reserve a table</h1>

		{#if !data.bookable}
			<!-- Nothing to fill in: no table online can seat a guest, or online payment isn't connected. -->
			<div class="rv-closed">
				<h2>Online booking isn’t open yet</h2>
				<p>
					{#if data.venue.operatingHours}
						{data.venue.title} is open <span class="rv-mono">{data.venue.operatingHours}</span>.
					{/if}
					To reserve a table, please call or message us and we’ll hold one for you.
				</p>
				<div class="rv-closed-actions">
					{#if phone}
						<a href="tel:{phone}" class="ledger-btn-primary rv-btn"><PhoneIcon class="size-4" aria-hidden="true" /> Call {phone}</a>
					{/if}
					<a href="{base}/contact" class="rv-btn rv-btn--outline">Contact us</a>
					<a href={isRestaurant ? `${base || '/'}#menu` : `${base}/dining`} class="rv-btn rv-btn--outline">See the menu</a>
				</div>
			</div>
		{:else}
			<ol class="rv-steps" aria-label="Booking steps">
				{#each STEPS as label, i (label)}
					<li class:is-done={i + 1 < step} class:is-current={i + 1 === step} aria-current={i + 1 === step ? 'step' : undefined}>
						<span class="rv-step-n">{i + 1}</span>{label}
					</li>
				{/each}
			</ol>

			{#if data.dish}
				<p class="reserve-dish-note mt-4">
					<b>{data.dish.name}</b> is waiting in your pre-order. You can add more dishes after you pick a time.
				</p>
			{/if}

			<div class="rv-grid">
				<div class="rv-main">
					<!-- When: a plain GET, so the page works without scripts and times are shareable -->
					<form bind:this={findForm} method="GET" data-sveltekit-keepfocus data-sveltekit-noscroll class="rv-block">
						<h2 class="rv-h2"><CalendarIcon class="size-4" aria-hidden="true" /> When</h2>

						{#if data.venues.length > 1}
							<div class="mt-4">
								<Label for="rvVenue" class="ledger-label">Where</Label>
								<select id="rvVenue" name="venue" class="ledger-field mt-1 w-full" onchange={() => findForm?.requestSubmit()}>
									{#each data.venues as venue (venue.id)}
										<option value={venue.id} selected={venue.id === data.venue.id}>{venue.title}</option>
									{/each}
								</select>
							</div>
						{:else}
							<input type="hidden" name="venue" value={data.venue.id} />
						{/if}
						{#if data.dish}<input type="hidden" name="dish" value={data.dish.id} />{/if}

						<ul class="rv-days" aria-label="Pick a day">
							{#each days as d (d.date)}
								<li>
									<a
										href={dayHref(d.date)}
										class="rv-day"
										aria-current={d.date === data.date ? 'date' : undefined}
										data-sveltekit-noscroll
										data-sveltekit-keepfocus
									>
										<span>{d.top}</span><b class="rv-mono">{d.bottom}</b>
									</a>
								</li>
							{/each}
						</ul>

						<div class="rv-when-row">
							<div>
								<Label for="rvDate" class="ledger-label">Or pick a date</Label>
								<Input
									id="rvDate"
									name="date"
									type="date"
									min={data.today}
									max={data.maxDate}
									value={data.date ?? ''}
									required
									class="ledger-field mt-1"
									onchange={() => findForm?.requestSubmit()}
								/>
							</div>
							<div>
								<span class="ledger-label" id="rvPartyLabel">Guests</span>
								<!-- Stepper buttons submit their own party value; they sit before the hidden field, so theirs is read first. -->
								<div class="rv-stepper" role="group" aria-labelledby="rvPartyLabel">
									<button type="submit" name="party" value={data.party - 1} disabled={data.party <= 1} aria-label="One guest fewer">
										<MinusIcon class="size-4" aria-hidden="true" />
									</button>
									<output class="rv-mono" aria-live="polite">{data.party}</output>
									<button type="submit" name="party" value={data.party + 1} disabled={data.party >= data.partyCap} aria-label="One guest more">
										<PlusIcon class="size-4" aria-hidden="true" />
									</button>
								</div>
								<input type="hidden" id="rvParty" name="party" value={data.party} />
							</div>
							<button type="submit" class="rv-btn rv-btn--outline rv-show">Show times</button>
						</div>
						<p class="rv-hint">Up to {data.partyCap} guests online. For a bigger group, please call us.</p>
					</form>

					{#if data.date && data.slots}
						<form
							method="POST"
							action="?/reserve"
							class="rv-block"
							use:enhance={() => {
								submitting = true;
								return async ({ update }) => {
									await update({ reset: false });
									submitting = false;
								};
							}}
						>
							<input type="hidden" name="venue" value={data.venue.id} />
							<input type="hidden" name="date" value={data.date} />
							<input type="hidden" name="party" value={data.party} />
							{#if data.dish}<input type="hidden" name="dish" value={data.dish.id} />{/if}
							<!-- honeypot: real visitors never see this -->
							<div class="absolute -left-[9999px]" aria-hidden="true">
								<label>Website <input type="text" name="website" tabindex="-1" autocomplete="off" /></label>
							</div>

							<fieldset>
								<legend class="rv-h2"><ClockIcon class="size-4" aria-hidden="true" /> Choose a time</legend>
								<p class="rv-hint">{dateLabel} · {data.party} {data.party === 1 ? 'guest' : 'guests'}</p>
								{#if data.slots.length === 0}
									<p class="rv-empty">There are no times on this date. Seatings run <span class="rv-mono">{data.hoursNote}</span>; try another day.</p>
								{:else}
									{#each slotGroups as g (g.label)}
										<div class="rv-slot-group">
											<p class="rv-slot-label">{g.label}</p>
											<div class="dining-slot-grid" role="radiogroup" aria-label="{g.label} times">
												{#each g.slots as s (s.time)}
													<label class="dining-slot">
														<input
															type="radio"
															name="time"
															value={s.time}
															disabled={!s.available}
															required
															checked={v?.time === s.time}
															onchange={() => (pickedTime = s.time)}
														/>
														<span class="ledger-data">{prettyTime(s.time)}</span>
													</label>
												{/each}
											</div>
										</div>
									{/each}
									{#if !anyFree}
										<p class="rv-empty">
											We are fully booked for {data.party} {data.party === 1 ? 'guest' : 'guests'} on this date. Try another day or a smaller party.
										</p>
									{/if}
								{/if}
							</fieldset>

							{#if anyFree}
								<fieldset class="mt-10 space-y-5">
									<legend class="rv-h2"><UsersIcon class="size-4" aria-hidden="true" /> Your details</legend>
									<div>
										<Label for="rvName" class="ledger-label">Name</Label>
										<Input id="rvName" name="guestName" required autocomplete="name" value={v?.guestName ?? ''} class="ledger-field mt-1" />
									</div>
									<div class="grid grid-cols-1 gap-5 sm:grid-cols-2">
										<div>
											<Label for="rvPhone" class="ledger-label">Mobile number</Label>
											<Input id="rvPhone" name="guestPhone" type="tel" required autocomplete="tel" inputmode="tel" value={v?.guestPhone ?? ''} class="ledger-field mt-1" />
											<p class="rv-hint">In case we need to reach you about your table.</p>
										</div>
										<div>
											<Label for="rvEmail" class="ledger-label">Email (optional)</Label>
											<Input id="rvEmail" name="guestEmail" type="email" autocomplete="email" inputmode="email" value={v?.guestEmail ?? ''} class="ledger-field mt-1" />
											<p class="rv-hint">We send your reservation code here.</p>
										</div>
									</div>
									<div>
										<Label for="rvRemarks" class="ledger-label">Anything we should know (optional)</Label>
										<Textarea id="rvRemarks" name="remarks" rows={2} maxlength={500} placeholder="Allergies, a celebration, a high chair…" value={v?.remarks ?? ''} class="ledger-field mt-1" />
									</div>
								</fieldset>

								{#if form?.error}
									<p role="alert" class="mt-6 border-t border-[var(--ledger-danger)] pt-3 text-sm text-[var(--ledger-danger)]">{form.error}</p>
								{/if}

								<div class="rv-submit">
									<button type="submit" class="ledger-btn-primary min-h-12 w-full sm:w-auto" disabled={submitting}>
										{submitting ? 'Reserving…' : 'Reserve and choose dishes'}
									</button>
									<p class="rv-hint">Next you choose your dishes and pay for them online. Your table is confirmed once payment goes through.</p>
								</div>
							{/if}
						</form>
					{/if}
				</div>

				<aside class="rv-summary" aria-label="Your booking">
					{#if data.venue.cover}<img src={data.venue.cover} alt="" class="rv-summary-photo" />{/if}
					<div class="rv-summary-body">
						<p class="rv-summary-name">{data.venue.title}</p>
						{#if data.venue.operatingHours}<p class="rv-hint">Open <span class="rv-mono">{data.venue.operatingHours}</span></p>{/if}
						<dl class="rv-facts">
							<div><dt>Date</dt><dd>{data.date ? dateLabel : '—'}</dd></div>
							<div><dt>Guests</dt><dd class="rv-mono">{data.party}</dd></div>
							<div><dt>Time</dt><dd class="rv-mono">{pickedTime ? prettyTime(pickedTime) : '—'}</dd></div>
						</dl>
						<p class="rv-hint flex items-center gap-1.5"><ClockIcon class="size-3.5" aria-hidden="true" /> Paid in full online. Your food is ready when you sit down.</p>
					</div>
				</aside>
			</div>
		{/if}
	</div>
</section>

<StorefrontFooter
	hotelSlug={hotel.slug}
	hotelName={hotel.name}
	city={hotel.city}
	showAmenities={page.data.hotelAmenities.length > 0}
	showFunctionHall={page.data.functionHalls.length > 0}
	showDining={true}
	showReviews={page.data.reviews.length > 0}
	facebookUrl={page.data.branding.facebookUrl}
	instagramUrl={page.data.branding.instagramUrl}
	tiktokUrl={page.data.branding.tiktokUrl}
/>

<style>
	.rv-shell {
		max-width: 68rem;
		margin-inline: auto;
	}
	.rv-mono {
		font-family: 'JetBrains Mono Variable', ui-monospace, monospace;
		font-variant-numeric: tabular-nums;
	}
	.rv-hint {
		margin-top: 0.4rem;
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--ledger-ink-muted);
	}
	.rv-empty {
		margin-top: 1rem;
		font-size: 0.9375rem;
		color: var(--ledger-ink-muted);
	}

	/* Unavailable */
	.rv-closed {
		max-width: 40rem;
		margin-top: 2rem;
		padding: 1.75rem;
		border: 1px solid var(--ledger-rule);
		border-radius: 6px;
		background: var(--ledger-paper-2);
	}
	.rv-closed h2 {
		font-family: var(--ledger-font-display);
		font-size: 1.5rem;
		line-height: 1.2;
		color: var(--ledger-ink);
	}
	.rv-closed p {
		margin-top: 0.6rem;
		line-height: 1.6;
		color: var(--ledger-ink-muted);
	}
	.rv-closed-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.75rem;
		margin-top: 1.5rem;
	}
	.rv-btn {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		min-height: 2.75rem;
		padding: 0 1.25rem;
		font-size: 0.9375rem;
		font-weight: 600;
		text-decoration: none;
	}
	.rv-btn--outline {
		color: var(--ledger-ink);
		background: transparent;
		border: 1px solid var(--ledger-rule);
		border-radius: 2px;
		cursor: pointer;
	}
	.rv-btn--outline:hover {
		border-color: var(--hotel-accent);
	}

	/* Step rail */
	.rv-steps {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem 1.5rem;
		margin: 1.5rem 0 0;
		padding: 0 0 1rem;
		list-style: none;
		border-bottom: 1px solid var(--ledger-rule);
		font-size: 0.875rem;
		color: var(--ledger-ink-muted);
	}
	.rv-steps li {
		display: flex;
		align-items: center;
		gap: 0.5rem;
	}
	.rv-step-n {
		display: grid;
		place-items: center;
		width: 1.5rem;
		height: 1.5rem;
		font-family: 'JetBrains Mono Variable', ui-monospace, monospace;
		font-size: 0.75rem;
		border: 1px solid var(--ledger-rule);
		border-radius: 999px;
	}
	.rv-steps li.is-current {
		font-weight: 600;
		color: var(--ledger-ink);
	}
	.rv-steps li.is-current .rv-step-n,
	.rv-steps li.is-done .rv-step-n {
		color: var(--ledger-paper);
		background: var(--hotel-accent);
		border-color: var(--hotel-accent);
	}

	/* Layout: steps left, booking summary right */
	.rv-grid {
		display: grid;
		gap: 2rem;
		margin-top: 2rem;
	}
	@media (min-width: 56rem) {
		.rv-grid {
			grid-template-columns: minmax(0, 1fr) 20rem;
			gap: 3rem;
			align-items: start;
		}
	}
	.rv-main {
		display: grid;
		gap: 2.5rem;
		min-width: 0;
	}
	/* Grid items default to their content's width; the day and time rows must scroll/wrap instead. */
	.rv-main > * {
		min-width: 0;
	}
	.rv-h2 {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		width: 100%;
		padding-bottom: 0.6rem;
		font-family: var(--ledger-font-display);
		font-size: 1.375rem;
		font-weight: 500;
		color: var(--ledger-ink);
		border-bottom: 2px solid var(--ledger-ink);
	}

	/* Day chips */
	/* Two weeks as a 7-column grid: every day visible at once, nothing to drag or scroll. */
	.rv-days {
		display: grid;
		grid-template-columns: repeat(7, minmax(0, 1fr));
		gap: 0.4rem;
		margin: 1.25rem 0 0;
		padding: 0;
		list-style: none;
	}
	.rv-day {
		display: grid;
		justify-items: center;
		gap: 0.15rem;
		min-width: 0;
		padding: 0.55rem 0.25rem;
		font-size: 0.75rem;
		color: var(--ledger-ink-muted);
		text-decoration: none;
		border: 1px solid var(--ledger-rule);
		border-radius: 6px;
		transition: border-color 0.15s, background-color 0.15s, color 0.15s;
	}
	.rv-day b {
		font-size: 1.125rem;
		font-weight: 500;
		color: var(--ledger-ink);
	}
	.rv-day:hover {
		border-color: var(--hotel-accent);
	}
	.rv-day[aria-current='date'] {
		color: var(--ledger-paper);
		background: var(--hotel-accent);
		border-color: var(--hotel-accent);
	}
	.rv-day[aria-current='date'] b {
		color: var(--ledger-paper);
	}
	.rv-day:focus-visible {
		outline: 2px solid var(--hotel-accent);
		outline-offset: 2px;
	}

	.rv-when-row {
		display: grid;
		gap: 1.25rem;
		margin-top: 1.25rem;
	}
	@media (min-width: 40rem) {
		.rv-when-row {
			grid-template-columns: 1fr auto auto;
			align-items: end;
		}
	}
	.rv-stepper {
		display: flex;
		align-items: center;
		margin-top: 0.25rem;
		border: 1px solid var(--ledger-rule);
		border-radius: 2px;
		width: fit-content;
	}
	.rv-stepper button {
		display: grid;
		place-items: center;
		width: 2.75rem;
		height: 2.75rem;
		color: var(--ledger-ink);
		background: none;
		border: 0;
		cursor: pointer;
	}
	.rv-stepper button:hover:not(:disabled) {
		color: var(--hotel-accent-deep);
		background: var(--ledger-paper-2);
	}
	.rv-stepper button:disabled {
		color: var(--ledger-rule);
		cursor: not-allowed;
	}
	.rv-stepper button:focus-visible {
		outline: 2px solid var(--hotel-accent);
		outline-offset: -2px;
	}
	.rv-stepper output {
		min-width: 2.5rem;
		text-align: center;
		font-size: 1.0625rem;
		color: var(--ledger-ink);
	}

	/* Times */
	.rv-slot-group {
		margin-top: 1.25rem;
	}
	.rv-slot-label {
		margin-bottom: 0.5rem;
		font-size: 0.8125rem;
		font-weight: 600;
		color: var(--ledger-ink-muted);
	}
	.rv-submit {
		display: grid;
		gap: 0.25rem;
		margin-top: 2rem;
		padding-top: 1.5rem;
		border-top: 1px solid var(--ledger-rule);
	}

	/* Summary card */
	.rv-summary {
		overflow: hidden;
		border: 1px solid var(--ledger-rule);
		border-radius: 6px;
		background: var(--ledger-paper);
	}
	@media (min-width: 56rem) {
		.rv-summary {
			position: sticky;
			top: calc(var(--sf-nav-h, 4.5rem) + 1.5rem);
		}
	}
	.rv-summary-photo {
		display: block;
		width: 100%;
		aspect-ratio: 16 / 10;
		object-fit: cover;
	}
	@media (max-width: 55.99rem) {
		/* Phones and tablets: a compact summary above the steps, not a tall card */
		.rv-summary {
			order: -1;
		}
		.rv-summary-photo {
			display: none;
		}
	}
	.rv-summary-body {
		padding: 1.25rem;
	}
	.rv-summary-name {
		font-family: var(--ledger-font-display);
		font-size: 1.25rem;
		color: var(--ledger-ink);
	}
	.rv-facts {
		display: grid;
		margin: 1rem 0 0.75rem;
		border-top: 1px solid var(--ledger-rule);
	}
	.rv-facts > div {
		display: flex;
		justify-content: space-between;
		gap: 1rem;
		padding: 0.6rem 0;
		font-size: 0.9375rem;
		border-bottom: 1px solid var(--ledger-rule);
	}
	.rv-facts dt {
		color: var(--ledger-ink-muted);
	}
	.rv-facts dd {
		margin: 0;
		text-align: right;
		color: var(--ledger-ink);
	}
</style>
