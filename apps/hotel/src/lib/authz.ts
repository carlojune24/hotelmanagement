/** Pure authorization helpers — safe to import on client and server. */

export type MembershipRole =
	| 'hotel_admin'
	| 'front_desk'
	| 'housekeeping'
	| 'dining'
	| 'kitchen'
	| 'accountant'
	| 'read_only'
	| 'group_owner';

export const MEMBERSHIP_ROLES: MembershipRole[] = [
	'hotel_admin',
	'front_desk',
	'housekeeping',
	'dining',
	'kitchen',
	'accountant',
	'read_only',
	'group_owner'
];

/** Roles that can be assigned to a hotel member (excludes portfolio-level). */
export const ASSIGNABLE_HOTEL_ROLES: MembershipRole[] = [
	'hotel_admin',
	'front_desk',
	'housekeeping',
	'dining',
	'kitchen',
	'accountant',
	'read_only'
];

/** Assignable roles a hotel_admin can hand to staff from their own hotel's Team screen.
 *  `hotel_admin` itself is excluded — only a platform admin can grant that role. */
export const SELF_SERVICE_ASSIGNABLE_ROLES: MembershipRole[] = ASSIGNABLE_HOTEL_ROLES.filter(
	(r) => r !== 'hotel_admin'
);

/**
 * Legacy static capability bundles. No longer the live authorization source — roles are
 * now DB-backed (`roles`/`role_permissions`, see `db/schema/roles.ts`) so a hotel's role
 * capabilities can be inspected/changed without a code deploy. This table survives only as
 * **seed data**: `seedDefaultRoles` copies it into a new hotel's initial `roles` rows, and it
 * backs the one-off `role` enum → `role_id` backfill. Do not add new capability domains here
 * to gate new code — add them to `PERMISSION_CATALOG` below and grant them via the seeded
 * role rows instead.
 *
 * Capability grammar: `"<domain>:<action>"`. A grant may be `"*"` (everything),
 * `"<domain>:*"` (any action in a domain), or `"*:<action>"` (an action across every domain).
 * Only two segments are ever matched — do not introduce three-segment capability strings
 * (e.g. `finance:report:read`); use a distinct domain instead (e.g. `report:read`).
 *
 * Cash drawers follow a convention: a register's own drawer is `<domain>:shift` —
 * `dining:shift` today, `bar:shift` next — and the hotel-wide `shift:write` grants it too, so
 * finance and the front desk can run any drawer. Adding a register costs one `PERMISSION_CATALOG`
 * line plus one `requireAnyCap([<domain>:shift, shift:write])` call; nothing else changes.
 * Its off-menu till follows the same shape as `<domain>:sell`, kept apart from `<domain>:write`
 * so a waiter can take orders without being handed the register.
 */
export const ROLE_CAPS: Record<MembershipRole, string[]> = {
	hotel_admin: ['*'],
	group_owner: ['*:read', 'reports:*'],
	front_desk: [
		'booking:*',
		'folio:*',
		'guest:*',
		'room:read',
		'reports:read',
		'review:*',
		// A cashier takes payments, opens/closes their own drawer shift, and sees the
		// Finance dashboard + shift/daily-sales reports — but not expenses, transfers,
		// manual cash movements, receivable write-offs, or Finance settings.
		'payment:*',
		'shift:*',
		'finance:read',
		// Front desk answers the guest Customer Support chat (Support inbox).
		'support:*',
		// Front desk sees the Dining section and runs orders/reservations; editing the menu
		// itself (`dining:manage`) stays with hotel_admin. Starting/finishing dishes belongs to
		// the Kitchen module, so front desk only gets a read-only view of it.
		'dining:read',
		'dining:write',
		'kitchen:read',
		// Guest-amenity stock (soap, shampoo) — receive and write off; adding items stays with admin.
		'inventory:read',
		'inventory:write',
		'inventory:withdraw'
	],
	housekeeping: ['housekeeping:*', 'room:read', 'inventory:read', 'inventory:write', 'inventory:withdraw'],
	// A dining account runs the Dining section end to end: Floor, Orders, Reservations and the guest bill,
	// plus setting the floor up (areas, tables, QR codes), the menu and add-ons (`dining:manage`).
	// `dining:shift` is its own till, not the front desk's: the Orders toolbar can only ever open
	// and close the drawer Finance assigned to dining. No payments module, finance, bookings,
	// Kitchen or hotel admin.
	dining: ['dining:read', 'dining:write', 'dining:manage', 'dining:shift', 'dining:sell', 'inventory:read', 'inventory:write', 'inventory:withdraw'],
	// A cook sees only the Kitchen module: live board, prep list, sold-out list and history.
	// No Dining, payments or finance. Station setup (`kitchen:manage`) stays with hotel_admin.
	kitchen: ['kitchen:read', 'kitchen:write'],
	accountant: [
		'finance:*',
		'ledger:*',
		'reports:*',
		'payment:*',
		'shift:*',
		'expense:*',
		'receivable:*',
		'dayclose:*'
	],
	// People, scheduling, DTR and payroll moved to the separate HR app (docs/HR_PLAN.md); a
	// hotel only keeps the Team link to HR employees (`hr-link`).
	read_only: ['*:read']
};

export function roleCan(capabilities: string[], cap: string): boolean {
	if (capabilities.includes('*') || capabilities.includes(cap)) return true;
	const [domain, action] = cap.split(':');
	return capabilities.includes(`${domain}:*`) || capabilities.includes(`*:${action}`);
}

/** A grant that covers more than itself — `"<domain>:*"` or `"*:<action>"`. The role editor
 *  shows these apart from the single permissions they subsume. */
export function isWildcardCap(cap: string): boolean {
	return cap.endsWith(':*') || cap.startsWith('*:');
}

/** A cook's account: it can see the Kitchen and nothing else of the working hotel, so the
 *  Dashboard has nothing to show it and login should land on the Kitchen instead. */
export function isKitchenOnly(capabilities: string[]): boolean {
	return (
		roleCan(capabilities, 'kitchen:read') &&
		!['booking:read', 'room:read', 'dining:read', 'finance:read', 'reports:read', 'hotel:admin'].some(
			(cap) => roleCan(capabilities, cap)
		)
	);
}

/** A dining account: it can see Dining and nothing else of the working hotel, so the Dashboard
 *  has nothing for it and login should land on Dining. Front desk also has Dining, but with bookings
 *  and rooms too, so it is not "dining only". */
export function isDiningOnly(capabilities: string[]): boolean {
	return (
		roleCan(capabilities, 'dining:read') &&
		!['booking:read', 'room:read', 'finance:read', 'reports:read', 'hotel:admin'].some((cap) =>
			roleCan(capabilities, cap)
		)
	);
}

/**
 * Where a signed-in staff member lands when nothing else was asked for: a cook goes straight to the
 * Kitchen, a dining account to Dining, everyone else (and a platform admin looking in) to the
 * Dashboard. `base` is the management root, e.g. `/hotel1/management`.
 */
export function homePathFor(base: string, capabilities: string[] | null | undefined, isPlatformAdmin = false): string {
	if (!isPlatformAdmin && capabilities) {
		if (isKitchenOnly(capabilities)) return `${base}/kitchen`;
		if (isDiningOnly(capabilities)) return `${base}/dining`;
	}
	return `${base}/dashboard`;
}

/** A membership's role, resolved for the current request/session — the live authorization
 *  unit. `capabilities` is the flattened permission set for this role (see `roleCan`). */
export interface ResolvedRole {
	id: string;
	slug: string;
	name: string;
	isProtected: boolean;
	capabilities: string[];
}

export interface PermissionDef {
	/** `"<domain>:<action>"` or `"<domain>:*"` — matches `roleCan`'s wildcard grammar. */
	cap: string;
	label: string;
	section: string;
}

export const PERMISSION_SECTIONS = [
	'Front Desk & Bookings',
	'Folio & Payments',
	'Reviews',
	'Reports',
	'Housekeeping',
	'Finance',
	'Team & Access',
	'Dining',
	'Kitchen',
	'Customer Support',
	'Inventory',
	'Promos',
	'Settings',
	'Across the app'
] as const;

/** The capabilities the role editor can grant: every one real code checks (via
 *  `requireCap`/`roleCan`), plus the domain-wide `"<domain>:*"` grants the seeded roles in
 *  `ROLE_CAPS` hold. Both kinds must be here — a grant the editor can't represent is a grant
 *  it silently drops on save, since `updateCustomRole` rewrites a role's whole permission set.
 *  Keep the single permissions in sync with the call sites: one of those only means something
 *  if code somewhere gates on it. */
export const PERMISSION_CATALOG: PermissionDef[] = [
	{ cap: 'booking:*', label: 'Everything with bookings', section: 'Front Desk & Bookings' },
	{ cap: 'booking:create', label: 'Create bookings', section: 'Front Desk & Bookings' },
	{ cap: 'booking:read', label: 'View bookings', section: 'Front Desk & Bookings' },
	{
		cap: 'booking:write',
		label: 'Modify bookings (dates, status, quotes)',
		section: 'Front Desk & Bookings'
	},
	{ cap: 'guest:*', label: 'Manage the guest directory', section: 'Front Desk & Bookings' },

	{ cap: 'folio:*', label: 'Everything with guest folios', section: 'Folio & Payments' },
	{ cap: 'payment:*', label: 'Everything with payments', section: 'Folio & Payments' },
	{ cap: 'shift:*', label: 'Everything with cash-drawer shifts', section: 'Folio & Payments' },
	{ cap: 'folio:read', label: 'View guest folios', section: 'Folio & Payments' },
	{ cap: 'folio:write', label: 'Post charges/adjustments to folios', section: 'Folio & Payments' },
	{ cap: 'payment:create', label: 'Walk-in quick sale (front desk register)', section: 'Folio & Payments' },
	{ cap: 'payment:record', label: 'Record payments', section: 'Folio & Payments' },
	{ cap: 'shift:open', label: 'Open a cash-drawer shift', section: 'Folio & Payments' },
	{ cap: 'shift:close', label: 'Close a cash-drawer shift', section: 'Folio & Payments' },
	{ cap: 'shift:write', label: 'Open and close a cash drawer', section: 'Folio & Payments' },

	{ cap: 'review:*', label: 'Everything with guest reviews', section: 'Reviews' },
	{ cap: 'review:read', label: 'View guest reviews', section: 'Reviews' },
	{ cap: 'review:approve', label: 'Approve reviews', section: 'Reviews' },
	{ cap: 'review:reject', label: 'Reject reviews', section: 'Reviews' },

	{ cap: 'reports:read', label: 'View reports', section: 'Reports' },
	{ cap: 'reports:*', label: 'View and export all reports', section: 'Reports' },

	{ cap: 'housekeeping:*', label: 'Everything in housekeeping', section: 'Housekeeping' },
	{ cap: 'housekeeping:read', label: 'View the housekeeping board', section: 'Housekeeping' },
	{
		cap: 'housekeeping:write',
		label: 'Update room/hall cleanliness and report damage',
		section: 'Housekeeping'
	},
	{ cap: 'room:read', label: 'View room status', section: 'Housekeeping' },

	{ cap: 'finance:*', label: 'Everything in Finance', section: 'Finance' },
	{ cap: 'expense:*', label: 'Everything with expenses', section: 'Finance' },
	{ cap: 'receivable:*', label: 'Everything with receivables', section: 'Finance' },
	{ cap: 'dayclose:*', label: 'Everything with day-close', section: 'Finance' },
	{ cap: 'finance:read', label: 'View the Finance dashboard', section: 'Finance' },
	{ cap: 'finance:write', label: 'Post finance transactions', section: 'Finance' },
	{ cap: 'finance:post', label: 'Post ledger entries', section: 'Finance' },
	{ cap: 'ledger:*', label: 'Manage the general ledger', section: 'Finance' },
	{ cap: 'expense:read', label: 'See Expenses only (no rest of Finance) — e.g. a bookkeeper', section: 'Finance' },
	{ cap: 'expense:create', label: 'Create expenses', section: 'Finance' },
	{ cap: 'expense:approve', label: 'Approve expenses', section: 'Finance' },
	{ cap: 'expense:pay', label: 'Pay expenses', section: 'Finance' },
	{ cap: 'expense:void', label: 'Void expenses', section: 'Finance' },
	{ cap: 'receivable:write', label: 'Manage receivables', section: 'Finance' },
	{ cap: 'receivable:write_off', label: 'Write off receivables', section: 'Finance' },
	{ cap: 'dayclose:run', label: 'Run day-close', section: 'Finance' },

	{ cap: 'team:*', label: 'Invite and manage staff accounts', section: 'Team & Access' },



	{ cap: 'dining:*', label: 'Everything in Dining', section: 'Dining' },
	{ cap: 'dining:read', label: 'See the Dining section (menu, orders, reservations)', section: 'Dining' },
	{ cap: 'dining:write', label: 'Take and update dining orders, reservations and payments (the dining register)', section: 'Dining' },
	{ cap: 'dining:manage', label: 'Edit the dining menu, add-ons, and the floor', section: 'Dining' },
	{ cap: 'dining:shift', label: 'Open and close the dining drawer', section: 'Dining' },
	{ cap: 'dining:sell', label: 'Use the dining Quick sale till', section: 'Dining' },
	{ cap: 'dining:void', label: 'Void a food order from the Kitchen board, with a reason (reverses its payment)', section: 'Dining' },

	{ cap: 'kitchen:*', label: 'Everything in the Kitchen', section: 'Kitchen' },
	{ cap: 'kitchen:read', label: 'See the Kitchen section (board, prep, sold-out, history)', section: 'Kitchen' },
	{ cap: 'kitchen:write', label: 'Start and finish dishes, mark dishes sold out', section: 'Kitchen' },
	{ cap: 'kitchen:manage', label: 'Set up kitchen stations and their timing targets', section: 'Kitchen' },

	{ cap: 'support:*', label: 'Everything in Customer Support', section: 'Customer Support' },
	{ cap: 'support:read', label: 'Answer guest chats in the Support inbox', section: 'Customer Support' },
	{ cap: 'support:manage', label: 'Edit the support FAQ and close any chat', section: 'Customer Support' },

	{ cap: 'inventory:*', label: 'Everything in Inventory', section: 'Inventory' },
	{ cap: 'inventory:read', label: 'See stock on hand and the stock movements', section: 'Inventory' },
	{ cap: 'inventory:write', label: 'Receive stock, record waste and stock corrections', section: 'Inventory' },
	{ cap: 'inventory:withdraw', label: 'Withdraw supplies for use (pens, tape, ink…)', section: 'Inventory' },
	{ cap: 'inventory:manage', label: 'Add and edit stock items (name, department, unit, reorder level)', section: 'Inventory' },

	{ cap: 'promo:manage', label: 'Create, edit and turn off promo codes (the Promos page)', section: 'Promos' },
	{ cap: 'promo:apply', label: 'Apply a promo code on a dining check (paid or charged to a room)', section: 'Promos' },

	{
		cap: 'hotel:admin',
		label: 'Manage hotel settings (rooms, rates, amenities, branding, automation)',
		section: 'Settings'
	},

	// Cross-domain: the grant the seeded Read Only role is built on.
	{ cap: '*:read', label: 'View everything, change nothing', section: 'Across the app' }
];
