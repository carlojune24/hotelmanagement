<script lang="ts">
	import { page } from '$app/state';
	import { invalidate } from '$app/navigation';
	import { setContext } from 'svelte';
	import { SupportLive } from '$lib/support-live.svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { Badge } from '$lib/components/ui/badge/index.js';
	import * as Sidebar from '$lib/components/ui/sidebar/index.js';
	import * as Avatar from '$lib/components/ui/avatar/index.js';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js';
	import SidebarCollapseButton from '$lib/components/sidebar-collapse-button.svelte';
	import { isDiningOnly, isKitchenOnly, roleCan } from '$lib/authz';
	import { mode, toggleMode } from 'mode-watcher';
	import type { LayoutData } from './$types';
	import LayoutDashboardIcon from '@lucide/svelte/icons/layout-dashboard';
	import ConciergeBellIcon from '@lucide/svelte/icons/concierge-bell';
	import ShoppingCartIcon from '@lucide/svelte/icons/shopping-cart';
	import CalendarCheckIcon from '@lucide/svelte/icons/calendar-check';
	import ReceiptIcon from '@lucide/svelte/icons/receipt';
	import MailIcon from '@lucide/svelte/icons/mail';
	import MessageSquareIcon from '@lucide/svelte/icons/message-square';
	import HeadsetIcon from '@lucide/svelte/icons/headset';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import WalletIcon from '@lucide/svelte/icons/wallet';
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import LogOutIcon from '@lucide/svelte/icons/log-out';
	import ShieldIcon from '@lucide/svelte/icons/shield';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import SearchIcon from '@lucide/svelte/icons/search';
	import BuildingIcon from '@lucide/svelte/icons/building-2';
	import SunIcon from '@lucide/svelte/icons/sun';
	import MoonIcon from '@lucide/svelte/icons/moon';
	import StarIcon from '@lucide/svelte/icons/star';
	import UtensilsIcon from '@lucide/svelte/icons/utensils';
	import ChefHatIcon from '@lucide/svelte/icons/chef-hat';
	import PackageIcon from '@lucide/svelte/icons/package';
	import ClipboardListIcon from '@lucide/svelte/icons/clipboard-list';
	import TicketPercentIcon from '@lucide/svelte/icons/ticket-percent';
	import { routeAllowed } from '$lib/modules';

	let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

	let logoutForm: HTMLFormElement = $state()!;

	// Tablets (portrait and landscape) and landscape phones are too narrow to give a 16rem sidebar away, so
	// the sidebar folds to its icon rail by itself below 1280px and opens again on a wide screen. Staff can
	// still open or close it by hand in between; the next change of screen size sets it again. A phone
	// (under 768px) never shows this rail, it gets the slide-out menu instead.
	const compact = new MediaQuery('max-width: 1279px');
	let sidebarOpen = $state(true);
	$effect(() => {
		sidebarOpen = !compact.current;
	});

	// The login page renders standalone — no sidebar shell, since the visitor isn't
	// authenticated yet and `data.user`/`data.role` may be null.
	const isLoginRoute = $derived(page.route.id === '/[hotel]/management/login');

	const base = $derived(`/${data.hotel?.slug ?? ''}/management`);
	const isAdmin = $derived(data.user?.isPlatformAdmin ?? false);
	const role = $derived(data.role);
	const roleLabel = $derived(role?.name ?? (isAdmin ? 'Platform' : ''));

	const initials = $derived(
		(data.user?.name ?? '')
			.split(/\s+/)
			.filter(Boolean)
			.slice(0, 2)
			.map((part) => part[0]?.toUpperCase())
			.join('') || '?'
	);

	function can(cap: string): boolean {
		return isAdmin || (role ? roleCan(role.capabilities, cap) : false);
	}

	// One number for the Dining item: everything the Dining tabs would flag, added up.
	const diningBadge = $derived(data.badges.orders + data.badges.reservations + data.badges.floor);

	const modules = $derived(data.hotel?.modules);

	const kitchenOnly = $derived(!isAdmin && !!role && isKitchenOnly(role.capabilities));
	const diningOnly = $derived(!isAdmin && !!role && isDiningOnly(role.capabilities));

	const items = $derived(
		[
			{
				seg: 'dashboard',
				label: 'Dashboard',
				icon: LayoutDashboardIcon,
				// The dashboard is the room grid: a restaurant (no rooms) is sent to Dining instead.
				show: !kitchenOnly && !diningOnly && modules?.rooms !== false
			},
			{
				seg: 'front-desk',
				label: 'Front desk',
				icon: ConciergeBellIcon,
				show: can('booking:read')
			},
			{
				seg: 'quick-sale',
				label: 'Quick sale',
				icon: ShoppingCartIcon,
				show: can('payment:create')
			},
			{
				seg: 'reservations',
				label: 'Reservations',
				icon: CalendarCheckIcon,
				show: can('booking:read')
			},
			{
				seg: 'transactions',
				label: 'Booking transactions',
				icon: ReceiptIcon,
				show: can('booking:read')
			},
			{
				seg: 'lookup',
				label: 'Find by number',
				icon: SearchIcon,
				// A dining-only account can look up a DN-/TB- number too: the page only ever returns what
				// that account may open, and the dining trail behind it is `dining:read`.
				show: can('booking:read') || can('finance:read') || can('dining:read')
			},
			{ seg: 'emails', label: 'Emails', icon: MailIcon, show: can('booking:read') },
			{ seg: 'messages', label: 'Messages', icon: MessageSquareIcon, show: can('booking:read') },
			{ seg: 'support', label: 'Support', icon: HeadsetIcon, show: can('support:read') },
			{
				seg: 'housekeeping',
				label: 'Housekeeping',
				icon: SparklesIcon,
				show: can('housekeeping:read')
			},
			{ seg: 'dining', label: 'Dining', icon: UtensilsIcon, show: can('dining:read') },
			// A cook's account, or anyone who runs the Kitchen (`kitchen:manage` — the manager, a
			// platform admin). Front desk only has a read-only view of it, so it stays off their sidebar.
			{ seg: 'kitchen', label: 'Kitchen', icon: ChefHatIcon, show: kitchenOnly || can('kitchen:manage') },
			{ seg: 'inventory', label: 'Inventory', icon: PackageIcon, show: can('inventory:read') },
			{
				seg: 'purchase-orders',
				label: 'Purchase orders',
				icon: ClipboardListIcon,
				show: can('inventory:write') || can('expense:approve') || can('expense:pay')
			},
			{ seg: 'reviews', label: 'Reviews', icon: StarIcon, show: can('review:read') },
			{
				// An expense-only account (bookkeeper) lands straight on Expenses — the rest of Finance is closed to it.
				seg: can('finance:read') ? 'finance' : 'finance/expenses',
				label: can('finance:read') ? 'Finance' : 'Expenses',
				icon: WalletIcon,
				show: can('finance:read') || can('expense:read')
			},
			{
				seg: 'promos',
				label: 'Promos',
				icon: TicketPercentIcon,
				show: can('promo:manage') || can('hotel:admin') || isAdmin
			},
			{
				seg: 'settings/audit',
				label: 'Audit log',
				icon: ShieldCheckIcon,
				show: can('hotel:admin') || isAdmin
			},
			{
				seg: 'settings',
				label: 'Settings',
				icon: SettingsIcon,
				show: can('hotel:admin') || isAdmin
			}
		].filter((i) => i.show && (!modules || routeAllowed(`/[hotel]/management/${i.seg}`, modules)))
	);

	const active = (seg: string) => {
		const path = page.url.pathname;
		const target = `${base}/${seg}`;
		if (path === target) return true;
		// "Settings" would otherwise also read active on /settings/audit, since that
		// route nests under it — it now has its own top-level entry, so exclude it here.
		if (seg === 'settings') return path.startsWith(`${target}/`) && !path.startsWith(`${base}/settings/audit`);
		return path.startsWith(`${target}/`);
	};

	// Customer Support's live line (SSE). Open on every page for staff who may answer chats, so a new guest chat
	// is noticed anywhere and an "available" agent stays online while they work elsewhere (the server keeps the
	// heartbeat while this connection is up). The inbox page and the sidebar badge read from it.
	const supportLive = new SupportLive({
		base: () => base,
		userId: () => data.user?.id ?? ''
	});
	setContext('support-live', supportLive);
	const canSupport = $derived(
		!!data.user && !isLoginRoute && (isAdmin || (!!role && roleCan(role.capabilities, 'support:read')))
	);
	$effect(() => {
		if (!canSupport) return;
		return supportLive.start();
	});

	// Keep the unread badge live across the whole staff app — not just on the
	// Messages page itself — so a new cancellation request is noticed without
	// staff having to think to check, or stumble into it inside a booking.
	$effect(() => {
		const interval = setInterval(() => {
			invalidate('app:guest-messages');
			invalidate('app:staff-badges');
		}, 30_000);
		return () => clearInterval(interval);
	});
</script>

{#if isLoginRoute}
	{@render children()}
{:else}
<form bind:this={logoutForm} method="POST" action="/auth/logout" class="hidden">
	<input type="hidden" name="redirectTo" value="{base}/login" />
</form>

<Sidebar.Provider bind:open={sidebarOpen}>
	<Sidebar.Root collapsible="icon" class="print:hidden">
		<Sidebar.Header>
			<Sidebar.Menu>
				<Sidebar.MenuItem>
					<Sidebar.MenuButton
						size="lg"
						tooltipContent={data.hotel?.name}
						class="group-data-[collapsible=icon]:justify-center"
					>
						{#snippet child({ props })}
							<a href="{base}/dashboard" {...props}>
								<BuildingIcon />
								<span class="truncate font-semibold group-data-[collapsible=icon]:hidden"
								>{data.hotel?.name}</span
							>
							</a>
						{/snippet}
					</Sidebar.MenuButton>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
		</Sidebar.Header>

		<Sidebar.Content>
			<Sidebar.Group>
				<Sidebar.Menu>
					{#each items as item (item.seg)}
						<Sidebar.MenuItem>
							<Sidebar.MenuButton isActive={active(item.seg)} tooltipContent={item.label}>
								{#snippet child({ props })}
									<a href="{base}/{item.seg}" {...props}>
										<item.icon />
										<span>{item.label}</span>
										{#if item.seg === 'messages' && data.unreadMessageCount > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-brand/15 px-1.5 text-brand"
											>
												{data.unreadMessageCount}
											</Badge>
										{/if}
										{#if item.seg === 'support' && data.supportBadge > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-brand/15 px-1.5 text-brand"
												title="Guest chats waiting or with unread messages"
											>
												{data.supportBadge}
											</Badge>
										{/if}
										{#if item.seg === 'reservations' && data.upcomingReservationCount > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-brand/15 px-1.5 text-brand"
												title="Upcoming reservations"
											>
												{data.upcomingReservationCount}
											</Badge>
										{/if}
										{#if item.seg === 'dining' && diningBadge > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-brand/15 px-1.5 text-brand"
												title="Dining: orders, reservations and tables waiting"
											>
												{diningBadge}
											</Badge>
										{/if}
										{#if item.seg === 'inventory' && data.lowStockCount > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-warning/20 px-1.5 text-ink"
												title="Stock items low or below zero"
											>
												{data.lowStockCount}
											</Badge>
										{/if}
										{#if item.seg === 'purchase-orders' && data.purchaseBadge > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-warning/20 px-1.5 text-ink"
												title="Purchase orders waiting for approval, or cash advances out 2+ days"
											>
												{data.purchaseBadge}
											</Badge>
										{/if}
										{#if item.seg === 'kitchen' && data.badges.kitchen > 0}
											<Badge
												variant="outline"
												class="ml-auto border-transparent bg-brand/15 px-1.5 text-brand"
												title="Kitchen tickets to start"
											>
												{data.badges.kitchen}
											</Badge>
										{/if}
									</a>
								{/snippet}
							</Sidebar.MenuButton>
						</Sidebar.MenuItem>
					{/each}
				</Sidebar.Menu>
			</Sidebar.Group>

			{#if isAdmin}
				<Sidebar.Group class="mt-auto">
					<Sidebar.Menu>
						<Sidebar.MenuItem>
							<Sidebar.MenuButton tooltipContent="Platform admin">
								{#snippet child({ props })}
									<a href="/admin" {...props}>
										<ShieldIcon />
										<span>Platform admin</span>
									</a>
								{/snippet}
							</Sidebar.MenuButton>
						</Sidebar.MenuItem>
					</Sidebar.Menu>
				</Sidebar.Group>
			{/if}
		</Sidebar.Content>

		<Sidebar.Footer>
			<Sidebar.Menu>
				<Sidebar.MenuItem>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger>
							{#snippet child({ props })}
								<Sidebar.MenuButton size="lg" {...props}>
									<Avatar.Root class="size-6">
										<Avatar.Fallback class="bg-brand text-xs text-brand-ink"
											>{initials}</Avatar.Fallback
										>
									</Avatar.Root>
									<span class="flex flex-col truncate text-left leading-tight">
										<span class="truncate font-medium">{data.user?.name}</span>
										<span class="truncate text-xs text-sidebar-foreground/70">{roleLabel}</span>
									</span>
								</Sidebar.MenuButton>
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content class="w-56" align="start" side="top">
							<DropdownMenu.Label>
								<span class="block font-medium text-ink">{data.user?.name}</span>
								<span class="block text-xs font-normal text-ink-muted">{roleLabel}</span>
							</DropdownMenu.Label>
							<DropdownMenu.Separator />
							<DropdownMenu.Item variant="destructive" onSelect={() => logoutForm.requestSubmit()}>
								<LogOutIcon />
								Sign out
							</DropdownMenu.Item>
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
			<Sidebar.Separator />
			<Sidebar.Menu>
				<SidebarCollapseButton />
				<Sidebar.MenuItem>
					<Sidebar.MenuButton onclick={toggleMode} tooltipContent="Toggle theme">
						{#if mode.current === 'dark'}
							<SunIcon />
						{:else}
							<MoonIcon />
						{/if}
						<span>Toggle theme</span>
					</Sidebar.MenuButton>
				</Sidebar.MenuItem>
			</Sidebar.Menu>
		</Sidebar.Footer>
		<Sidebar.Rail />
	</Sidebar.Root>

	<Sidebar.Inset>
		<div class="md:hidden print:hidden">
			<Sidebar.Trigger class="m-2" />
		</div>
		<main class="flex-1">{@render children()}</main>
	</Sidebar.Inset>
</Sidebar.Provider>
{/if}
