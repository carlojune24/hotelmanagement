import { relations, sql } from 'drizzle-orm';
import {
	bigint,
	boolean,
	date,
	index,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid
} from 'drizzle-orm/pg-core';
import { createdAt, deletedAt, pk, updatedAt } from './_shared';
import { users } from './auth';
import { bookings, paymentMethod } from './bookings';
import { cashAccounts, cashierShifts } from './finance';
import { hotels } from './hotels';

/** One `{ url, tag }` photo in a dining venue's gallery — same shape as `RoomPhoto`
 *  (`schema/inventory.ts`), kept as its own local type rather than a cross-domain
 *  import since dining has no other dependency on the inventory schema. */
export interface DiningPhoto {
	url: string;
	tag: string;
}

/**
 * One dining venue/offering shown on the public Dining page — a restaurant, bar,
 * café, or similar. Deliberately simpler than a full bookable product like
 * `roomTypes`/`functionHalls` — no pricing, capacity, or availability. The sellable
 * menu hangs off a venue (see `diningMenuItems` below).
 */
export const diningItems = pgTable(
	'dining_items',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		title: text('title').notNull(),
		/** Short venue type shown as a tag on its card, e.g. "Restaurant", "Coffee Shop"
		 *  — free text (not an enum), since venue types vary too widely hotel to hotel. */
		category: text('category'),
		/** One-line pitch shown under the title on the venue's own section, e.g.
		 *  "Local & international cuisine, all day." Optional. */
		tagline: text('tagline'),
		description: text('description'),
		/** `string[]` — 2-4 short selling points shown as a checklist, e.g. "Live
		 *  coffee brewing bar". Empty array renders nothing, same as any other optional field here. */
		highlights: jsonb('highlights').notNull().default([]),
		/** `DiningPhoto[]` — a small gallery per venue. One `cover` shot (used on the
		 *  teaser card) plus optional `gallery` shots (used in the full section below it),
		 *  same cover/gallery convention `room_types.photos` already established. */
		photos: jsonb('photos').notNull().default([]),
		/** Free text, e.g. "6:00 AM – 10:00 PM". Optional — omitted entirely on the public page if unset. */
		operatingHours: text('operating_hours'),
		isActive: boolean('is_active').notNull().default(true),
		sortOrder: integer('sort_order').notNull().default(0),
		/** Online/staff table reservations for this venue. Off until the venue is set up
		 *  (tables added, seating hours chosen) so guests never see an empty booking form. */
		reservationsEnabled: boolean('reservations_enabled').notNull().default(false),
		/** Seating hours as `HH:MM` in the hotel's timezone: first and last seating start. */
		seatingOpen: text('seating_open'),
		lastSeating: text('last_seating'),
		/** Gap between offered start times (minutes). */
		slotMinutes: integer('slot_minutes').notNull().default(30),
		/** How long a party holds its table (minutes) — the turn time conflicts are checked against. */
		turnMinutes: integer('turn_minutes').notNull().default(90),
		/** Largest party a guest may book online. */
		maxPartySize: integer('max_party_size').notNull().default(8),
		/** How far ahead (days) and how late (minutes before the slot) a guest may book. */
		advanceDays: integer('advance_days').notNull().default(60),
		minNoticeMinutes: integer('min_notice_minutes').notNull().default(60),
		/** Guests may order takeaway online from this venue. Off until the venue is set up. */
		onlineOrdersEnabled: boolean('online_orders_enabled').notNull().default(false),
		/** 'online_only' (reaches the kitchen once PayMongo confirms) or 'online_or_venue'
		 *  (the guest may instead pay at the restaurant and the order goes straight to the kitchen). */
		onlinePayment: text('online_payment').notNull().default('online_only'),
		/** `HH:MM` in the hotel's timezone: earliest and latest pickup time offered. */
		orderOpen: text('order_open'),
		orderClose: text('order_close'),
		/** Minimum minutes between ordering and pickup. */
		prepMinutes: integer('prep_minutes').notNull().default(20),
		/** How many calendar days ahead a guest may order online: 0 = today only (a later day is a phone
		 *  call), up to 6. Defaults to 6, which is the full week the order page has always offered. */
		orderAheadDays: integer('order_ahead_days').notNull().default(6),
		/** Where and how to collect, shown on the guest's tracking page and email. */
		pickupNote: text('pickup_note'),
		/** The venue delivers online orders. Off until the venue is set up for it. */
		deliveryEnabled: boolean('delivery_enabled').notNull().default(false),
		/** Flat fee added to a delivered online order, VAT-inclusive like the menu. */
		deliveryFeeCentavos: integer('delivery_fee_centavos').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
		deletedAt: deletedAt()
	},
	(t) => [index('dining_items_hotel_idx').on(t.hotelId)]
);

export const diningItemsRelations = relations(diningItems, ({ one }) => ({
	hotel: one(hotels, { fields: [diningItems.hotelId], references: [hotels.id] })
}));

export type DiningItem = typeof diningItems.$inferSelect;
export type NewDiningItem = typeof diningItems.$inferInsert;

/**
 * A prep/production station — "Hot Section", "Bar", "Pastry": where a dish is made, and one
 * lane on the kitchen board. Hotel-wide (not per venue) so reports can compare stations across
 * venues. Every dish belongs to exactly one, so a station that still has dishes cannot be
 * deleted until they are moved (`deleteStationMovingDishes`).
 */
export const diningStations = pgTable(
	'dining_stations',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		/** Minutes a ticket may wait at this station before the kitchen board marks it late
		 *  (it warns at half of this). Null uses the board's default. */
		targetMinutes: integer('target_minutes'),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [uniqueIndex('dining_stations_hotel_name_uq').on(t.hotelId, t.name)]
);

/** A section of a venue's menu ("Mains", "Drinks"). Hard-deleting one leaves its items
 *  uncategorised (`category_id` set null) rather than deleting them. */
export const diningMenuCategories = pgTable(
	'dining_menu_categories',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [index('dining_menu_categories_venue_idx').on(t.hotelId, t.diningItemId)]
);

/**
 * One sellable dish/drink on a venue's menu. Money is integer centavos. `isAvailable` is
 * the quick "sold out today" switch staff flip during service; `isActive` hides an item
 * from the menu entirely. `stationId` is the prep station that makes the dish (required); the
 * kitchen board splits an order into one card per station and sales reports group by it. It is
 * a plain (NO ACTION) FK on purpose: deleting a station first moves its dishes, and RESTRICT
 * would break hotel-delete cascades.
 */
export const diningMenuItems = pgTable(
	'dining_menu_items',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		categoryId: uuid('category_id').references(() => diningMenuCategories.id, {
			onDelete: 'set null'
		}),
		stationId: uuid('station_id')
			.notNull()
			.references(() => diningStations.id),
		name: text('name').notNull(),
		description: text('description'),
		/** Served from the local uploads store (`/uploads/<hotelId>/<file>`). */
		imageUrl: text('image_url'),
		priceCentavos: integer('price_centavos').notNull(),
		taxable: boolean('taxable').notNull().default(true),
		isAvailable: boolean('is_available').notNull().default(true),
		isActive: boolean('is_active').notNull().default(true),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
		deletedAt: deletedAt()
	},
	(t) => [
		index('dining_menu_items_venue_idx').on(t.hotelId, t.diningItemId),
		index('dining_menu_items_category_idx').on(t.categoryId)
	]
);

/** A named set of optional extras ("Choose a sauce", "Extras") that can attach to many
 *  items. `minChoices`/`maxChoices` bound how many the guest picks: min 0 = optional,
 *  min 1 = required, max null = no cap. */
export const diningAddonGroups = pgTable(
	'dining_addon_groups',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		minChoices: integer('min_choices').notNull().default(0),
		maxChoices: integer('max_choices'),
		/** Sizes: the chosen option's price IS the item's price (not added on top). Always pick exactly 1. */
		setsPrice: boolean('sets_price').notNull().default(false),
		/** Set when this is one dish's own size list, typed on the dish form. Hidden from the Add-ons
		 *  page and from other dishes; goes when the dish does. */
		menuItemId: uuid('menu_item_id').references(() => diningMenuItems.id, { onDelete: 'cascade' }),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [index('dining_addon_groups_venue_idx').on(t.hotelId, t.diningItemId)]
);

export const diningAddons = pgTable(
	'dining_addons',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		groupId: uuid('group_id')
			.notNull()
			.references(() => diningAddonGroups.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		priceCentavos: integer('price_centavos').notNull().default(0),
		isAvailable: boolean('is_available').notNull().default(true),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [index('dining_addons_group_idx').on(t.groupId)]
);

/** Which add-on groups a menu item offers. */
export const diningMenuItemAddonGroups = pgTable(
	'dining_menu_item_addon_groups',
	{
		menuItemId: uuid('menu_item_id')
			.notNull()
			.references(() => diningMenuItems.id, { onDelete: 'cascade' }),
		addonGroupId: uuid('addon_group_id')
			.notNull()
			.references(() => diningAddonGroups.id, { onDelete: 'cascade' })
	},
	(t) => [primaryKey({ columns: [t.menuItemId, t.addonGroupId] })]
);

export type DiningStation = typeof diningStations.$inferSelect;
export type DiningMenuCategory = typeof diningMenuCategories.$inferSelect;
export type DiningMenuItem = typeof diningMenuItems.$inferSelect;
export type DiningAddonGroup = typeof diningAddonGroups.$inferSelect;
export type DiningAddon = typeof diningAddons.$inferSelect;

/**
 * A zone of a venue's floor plan: "Public area", "VIP room", "2nd floor". Each area is its own
 * canvas on the Floor tab. Deleting an area is only allowed once it has no tables.
 */
export const diningAreas = pgTable(
	'dining_areas',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		sortOrder: integer('sort_order').notNull().default(0),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [uniqueIndex('dining_areas_venue_name_uq').on(t.diningItemId, t.name)]
);

/** A named table on a venue's floor plan. `x`/`y` are grid cells on the plan canvas. */
export const diningTables = pgTable(
	'dining_tables',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		seats: integer('seats').notNull(),
		/** Legacy free-text zone label from before areas existed. Migration 0074 turned each
		 *  distinct label into a `dining_areas` row and set `areaId`; nothing reads this now. */
		area: text('area'),
		areaId: uuid('area_id').references(() => diningAreas.id, { onDelete: 'set null' }),
		/** The secret in the table's QR code (`/{slug}/dining/t/{qrToken}`). Rotate to retire a printed code. */
		qrToken: uuid('qr_token').notNull().defaultRandom(),
		x: integer('x').notNull().default(0),
		y: integer('y').notNull().default(0),
		isActive: boolean('is_active').notNull().default(true),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [
		index('dining_tables_venue_idx').on(t.hotelId, t.diningItemId),
		uniqueIndex('dining_tables_qr_token_uq').on(t.qrToken),
		uniqueIndex('dining_tables_venue_name_uq').on(t.diningItemId, t.name)
	]
);

export const diningReservationStatus = pgEnum('dining_reservation_status', [
	'pending',
	'confirmed',
	'seated',
	'completed',
	'no_show',
	'cancelled'
]);

/**
 * A table reservation. `code` is the short reference the guest quotes (`TB-7K4Q`),
 * unique per hotel; `accessToken` guards the guest's own confirmation/tracking page.
 * `bookingId` links an in-house guest's stay (traceability: staff see booking code and
 * guest name). Times are absolute instants; the hotel's timezone only matters for display.
 */
export const diningReservations = pgTable(
	'dining_reservations',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		code: text('code').notNull(),
		accessToken: uuid('access_token').notNull().defaultRandom(),
		status: diningReservationStatus('status').notNull().default('pending'),
		guestName: text('guest_name').notNull(),
		guestPhone: text('guest_phone'),
		guestEmail: text('guest_email'),
		partySize: integer('party_size').notNull(),
		startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
		endsAt: timestamp('ends_at', { withTimezone: true }).notNull(),
		remarks: text('remarks'),
		/** 'online' (guest) or 'staff' (phone / walk-in). */
		source: text('source').notNull().default('online'),
		bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
		createdByUserId: uuid('created_by_user_id').references(() => users.id, {
			onDelete: 'set null'
		}),
		cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [
		uniqueIndex('dining_reservations_code_uq').on(t.hotelId, t.code),
		index('dining_reservations_venue_time_idx').on(t.hotelId, t.diningItemId, t.startsAt)
	]
);

/** The table(s) a reservation holds. Usually one; staff may join tables for a large party. */
export const diningReservationTables = pgTable(
	'dining_reservation_tables',
	{
		reservationId: uuid('reservation_id')
			.notNull()
			.references(() => diningReservations.id, { onDelete: 'cascade' }),
		tableId: uuid('table_id')
			.notNull()
			.references(() => diningTables.id, { onDelete: 'cascade' })
	},
	(t) => [primaryKey({ columns: [t.reservationId, t.tableId] }), index('dining_res_tables_table_idx').on(t.tableId)]
);

export type DiningTable = typeof diningTables.$inferSelect;
export type DiningArea = typeof diningAreas.$inferSelect;
export type DiningReservation = typeof diningReservations.$inferSelect;
export type DiningReservationStatus = (typeof diningReservationStatus.enumValues)[number];

// ---------------------------------------------------------------------------
// Table checks
// ---------------------------------------------------------------------------

export const diningCheckStatus = pgEnum('dining_check_status', ['open', 'closed']);

/**
 * The tab for one sitting at a table. Every dine-in order placed on a table joins the table's
 * open check, so the cashier settles the whole table at once; closing the check is what frees
 * the table. At most one check is open per table (partial unique index below).
 */
export const diningTableChecks = pgTable(
	'dining_table_checks',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		tableId: uuid('table_id')
			.notNull()
			.references(() => diningTables.id, { onDelete: 'cascade' }),
		/** The seated reservation this sitting belongs to, completed when the check closes. */
		reservationId: uuid('reservation_id').references(() => diningReservations.id, { onDelete: 'set null' }),
		status: diningCheckStatus('status').notNull().default('open'),
		openedAt: timestamp('opened_at', { withTimezone: true }).notNull().defaultNow(),
		/** The guest asked for the bill from their phone. */
		billRequestedAt: timestamp('bill_requested_at', { withTimezone: true }),
		closedAt: timestamp('closed_at', { withTimezone: true }),
		closedByUserId: uuid('closed_by_user_id').references(() => users.id, { onDelete: 'set null' }),
		/** Set when a manager cleared the table without the usual settle (audited). */
		forceClearedAt: timestamp('force_cleared_at', { withTimezone: true }),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [
		uniqueIndex('dining_table_checks_open_uq').on(t.tableId).where(sql`${t.status} = 'open'`),
		index('dining_table_checks_hotel_status_idx').on(t.hotelId, t.status)
	]
);

export type DiningTableCheck = typeof diningTableChecks.$inferSelect;

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/** Kitchen flow. Paid/unpaid is tracked separately (`dining_payment_status`).
 *  `pending_acceptance` is a table-QR order waiting for staff to accept it; like
 *  `pending_payment` it is invisible to the kitchen. */
export const diningOrderStatus = pgEnum('dining_order_status', [
	'pending_payment',
	'pending_acceptance',
	'new',
	'accepted',
	'preparing',
	'ready',
	'served',
	'cancelled'
]);

export const diningOrderType = pgEnum('dining_order_type', ['dine_in', 'takeaway', 'pre_order']);

/** `room_charged` is reserved for charge-to-room (a later phase); nothing sets it yet. */
export const diningPaymentStatus = pgEnum('dining_payment_status', ['unpaid', 'paid', 'room_charged', 'refunded']);

/**
 * One dining order. Money is integer centavos and VAT-inclusive: `totalCentavos` is what the
 * guest pays and `vatCentavos` is the VAT already inside it. Items are snapshotted so a later
 * menu edit never rewrites history. A cashier-paid order records its own payment here and posts
 * to the cash ledger as `dining_revenue` (via `recordCashMovement`); it never touches `payments`
 * (which is order/room-bound) or a room folio.
 */
export const diningOrders = pgTable(
	'dining_orders',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		diningItemId: uuid('dining_item_id')
			.notNull()
			.references(() => diningItems.id, { onDelete: 'cascade' }),
		/** Short reference the guest/staff quote (`DN-7K4Q`), unique per hotel. */
		code: text('code').notNull(),
		accessToken: uuid('access_token').notNull().defaultRandom(),
		status: diningOrderStatus('status').notNull().default('new'),
		orderType: diningOrderType('order_type').notNull().default('dine_in'),
		paymentStatus: diningPaymentStatus('payment_status').notNull().default('unpaid'),
		tableId: uuid('table_id').references(() => diningTables.id, { onDelete: 'set null' }),
		/** Snapshot of the table name so the ticket still reads right after a table is retired. */
		tableLabel: text('table_label'),
		/** The table check this order is part of (dine-in orders on a table). */
		checkId: uuid('check_id').references(() => diningTableChecks.id, { onDelete: 'set null' }),
		reservationId: uuid('reservation_id').references(() => diningReservations.id, { onDelete: 'set null' }),
		/** An in-house guest's stay, for traceability (booking code + guest name on staff screens). */
		bookingId: uuid('booking_id').references(() => bookings.id, { onDelete: 'set null' }),
		guestName: text('guest_name'),
		guestPhone: text('guest_phone'),
		guestEmail: text('guest_email'),
		remarks: text('remarks'),
		/** When a takeaway guest will collect. Null for dine-in. */
		pickupAt: timestamp('pickup_at', { withTimezone: true }),
		/** How an online takeaway order reaches the guest: `pickup` at the venue (the default and what
		 *  every earlier order is) or `delivery` to `deliveryAddress`. `orderType` stays `takeaway`. */
		fulfilment: text('fulfilment').notNull().default('pickup'),
		/** The delivery fee charged on this order, already inside `totalCentavos` (and its VAT inside
		 *  `vatCentavos`). Zero for pickup, dine-in and every order placed before delivery existed. */
		deliveryFeeCentavos: integer('delivery_fee_centavos').notNull().default(0),
		deliveryAddress: text('delivery_address'),
		/** Who is bringing a delivery order, set when staff send it out. The status stays `ready` until it
		 *  is marked served (delivered); `outForDeliveryAt` is what tells the two apart. */
		riderName: text('rider_name'),
		riderPhone: text('rider_phone'),
		outForDeliveryAt: timestamp('out_for_delivery_at', { withTimezone: true }),
		/** How an online order is being paid: 'online' (PayMongo) or 'venue' (at pickup). */
		payMode: text('pay_mode'),
		/** A guest asked to cancel an order they had already paid for; staff answer it. */
		cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
		cancelRequestNote: text('cancel_request_note'),
		/** 'staff' (taken at the venue/cashier), 'online' (guest ordered for pickup) or 'qr' (guest ordered from the table's QR code). */
		source: text('source').notNull().default('staff'),
		totalCentavos: bigint('total_centavos', { mode: 'number' }).notNull(),
		vatCentavos: bigint('vat_centavos', { mode: 'number' }).notNull().default(0),
		// --- payment (set when paid at the cashier) ---
		businessDate: date('business_date', { mode: 'string' }),
		paymentMethod: paymentMethod('payment_method'),
		/** Card approval no. or GCash/Maya reference no., typed by the cashier from the slip/wallet. */
		paymentReferenceNo: text('payment_reference_no'),
		tenderedCentavos: bigint('tendered_centavos', { mode: 'number' }),
		changeCentavos: bigint('change_centavos', { mode: 'number' }).notNull().default(0),
		cashAccountId: uuid('cash_account_id').references(() => cashAccounts.id, { onDelete: 'restrict' }),
		shiftId: uuid('shift_id').references(() => cashierShifts.id, { onDelete: 'set null' }),
		/** No FK, same generic-link convention as `cash_movements.sourceId`. */
		cashMovementId: uuid('cash_movement_id'),
		/** When `payment_status = 'room_charged'`: the folio line this order was posted as, and the
		 *  room number at that moment (a snapshot, so the card still reads right after the guest moves). */
		folioChargeId: uuid('folio_charge_id'),
		roomLabel: text('room_label'),
		// --- discount taken at settle (see `lib/dining-discount.ts`) ---
		// `totalCentavos` / `vatCentavos` above are already net of it (they stay "what the guest pays");
		// the pre-discount total is `total + discount + discountVatRemoved + promoDiscount`. Senior / PWD or
		// staff is taken first, on the full price; a promo comes off what is left (they stack).
		/** 'sc_pwd' or 'staff'. Null when none (a promo alone is only `discountPromoCode`). */
		discountKind: text('discount_kind'),
		/** The promo code redeemed (snapshot; `promo_redemptions` holds the audit row). Null when none. */
		discountPromoCode: text('discount_promo_code'),
		/** What the promo took off, after Senior / PWD or staff. */
		promoDiscountCentavos: bigint('promo_discount_centavos', { mode: 'number' }).notNull().default(0),
		/** The promo's % (basis points); null for a fixed amount, whose share is `promoDiscountCentavos`. */
		promoBps: integer('promo_bps'),
		/** The guest typed the promo when placing the online order: it is part of the order's price, so
		 *  voiding a later payment keeps it. False for a promo given at the till. */
		promoPlaced: boolean('promo_placed').notNull().default(false),
		/** Snapshot of the % used (basis points), so a later settings change never rewrites history. */
		discountBps: integer('discount_bps'),
		discountCentavos: bigint('discount_centavos', { mode: 'number' }).notNull().default(0),
		/** SC/PWD only: the VAT on the qualifying share, removed because that share is VAT-exempt. */
		discountVatRemovedCentavos: bigint('discount_vat_removed_centavos', { mode: 'number' }).notNull().default(0),
		/** SC/PWD only: each qualifying guest's name and OSCA/PWD ID, and how many dined in all. */
		discountClaimants: jsonb('discount_claimants').$type<{ type?: 'senior_citizen' | 'pwd'; name: string; idNumber: string }[]>(),
		discountDiners: integer('discount_diners'),
		/** `vatCentavos` before the discount, so voiding the payment restores it exactly. */
		discountVatBeforeCentavos: bigint('discount_vat_before_centavos', { mode: 'number' }),
		/** Set when the discount was given after the order was paid (and the difference refunded): the day it
		 *  was given, which reports and readings use instead of `business_date`. Null when given at payment. */
		discountBusinessDate: date('discount_business_date', { mode: 'string' }),
		paidAt: timestamp('paid_at', { withTimezone: true }),
		paidByUserId: uuid('paid_by_user_id').references(() => users.id, { onDelete: 'set null' }),
		createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
		acceptedAt: timestamp('accepted_at', { withTimezone: true }),
		readyAt: timestamp('ready_at', { withTimezone: true }),
		servedAt: timestamp('served_at', { withTimezone: true }),
		cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
		cancelReason: text('cancel_reason'),
		createdAt: createdAt(),
		updatedAt: updatedAt()
	},
	(t) => [
		uniqueIndex('dining_orders_code_uq').on(t.hotelId, t.code),
		index('dining_orders_hotel_status_idx').on(t.hotelId, t.status),
		index('dining_orders_check_idx').on(t.checkId),
		index('dining_orders_hotel_date_idx').on(t.hotelId, t.businessDate),
		index('dining_orders_venue_created_idx').on(t.hotelId, t.diningItemId, t.createdAt)
	]
);

export const diningOrderItems = pgTable(
	'dining_order_items',
	{
		id: pk(),
		orderId: uuid('order_id')
			.notNull()
			.references(() => diningOrders.id, { onDelete: 'cascade' }),
		/** Null once the menu item is deleted; the snapshot below keeps the line readable. */
		menuItemId: uuid('menu_item_id').references(() => diningMenuItems.id, { onDelete: 'set null' }),
		name: text('name').notNull(),
		/** Snapshotted so sales can be reported by station even if a dish is later re-tagged. */
		stationId: uuid('station_id').references(() => diningStations.id, { onDelete: 'set null' }),
		stationName: text('station_name'),
		/** Snapshotted VAT status, so a receipt can split VATable from VAT-exempt sales
		 *  correctly even when a taxable line's VAT rounds to zero centavos. */
		taxable: boolean('taxable').notNull().default(true),
		quantity: integer('quantity').notNull(),
		unitPriceCentavos: bigint('unit_price_centavos', { mode: 'number' }).notNull(),
		/** Sum of this line's add-on prices, per unit. */
		addonsCentavos: bigint('addons_centavos', { mode: 'number' }).notNull().default(0),
		lineTotalCentavos: bigint('line_total_centavos', { mode: 'number' }).notNull(),
		vatCentavos: bigint('vat_centavos', { mode: 'number' }).notNull().default(0),
		remarks: text('remarks'),
		sortOrder: integer('sort_order').notNull().default(0),
		/** Per-station cooking: when this line's station started it and when it was done. */
		startedAt: timestamp('started_at', { withTimezone: true }),
		readyAt: timestamp('ready_at', { withTimezone: true }),
		/** Who pressed Start / Ready, for the kitchen's per-cook history. */
		startedByUserId: uuid('started_by_user_id').references(() => users.id, { onDelete: 'set null' }),
		readyByUserId: uuid('ready_by_user_id').references(() => users.id, { onDelete: 'set null' })
	},
	(t) => [index('dining_order_items_order_idx').on(t.orderId), index('dining_order_items_menu_idx').on(t.menuItemId)]
);

export const diningOrderItemAddons = pgTable(
	'dining_order_item_addons',
	{
		id: pk(),
		orderItemId: uuid('order_item_id')
			.notNull()
			.references(() => diningOrderItems.id, { onDelete: 'cascade' }),
		addonId: uuid('addon_id').references(() => diningAddons.id, { onDelete: 'set null' }),
		name: text('name').notNull(),
		priceCentavos: bigint('price_centavos', { mode: 'number' }).notNull().default(0)
	},
	(t) => [index('dining_order_item_addons_item_idx').on(t.orderItemId)]
);

export type DiningOrder = typeof diningOrders.$inferSelect;
export type DiningOrderItem = typeof diningOrderItems.$inferSelect;
export type DiningOrderStatus = (typeof diningOrderStatus.enumValues)[number];
export type DiningOrderType = (typeof diningOrderType.enumValues)[number];

/**
 * Money movements on a dining order that did not happen at the cashier: the guest's online
 * (PayMongo) payment attempts, and manual refunds recorded by staff. Amounts are positive;
 * `kind` says which way the money went. A paid online `payment` row has a `cash_movement_id`
 * (cash-in to Undeposited Funds, `dining_revenue`); a `refund` row has the cash-out (`refund`).
 * Kept apart from `payments`, which is bound to room orders.
 */
export const diningPayments = pgTable(
	'dining_payments',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		orderId: uuid('order_id')
			.notNull()
			.references(() => diningOrders.id, { onDelete: 'cascade' }),
		kind: text('kind').notNull(),
		/** 'pending' (checkout started), 'paid', or 'failed'. A refund row is 'paid' once recorded. */
		status: text('status').notNull().default('pending'),
		provider: text('provider').notNull(),
		/** For a manual refund: how the money went back (cash, gcash, bank_transfer, paymongo_dashboard, other). */
		method: text('method'),
		amountCentavos: bigint('amount_centavos', { mode: 'number' }).notNull(),
		paymongoCheckoutSessionId: text('paymongo_checkout_session_id'),
		paymongoPaymentId: text('paymongo_payment_id'),
		/** The webhook event that created this row: makes a redelivered event a no-op. */
		paymongoEventId: text('paymongo_event_id'),
		referenceNo: text('reference_no'),
		/** An uploaded photo of the refund receipt or transfer screenshot. */
		proofUrl: text('proof_url'),
		note: text('note'),
		cashMovementId: uuid('cash_movement_id'),
		rawPayload: jsonb('raw_payload'),
		createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
		paidAt: timestamp('paid_at', { withTimezone: true }),
		createdAt: createdAt()
	},
	(t) => [
		index('dining_payments_order_idx').on(t.orderId),
		uniqueIndex('dining_payments_event_uq').on(t.paymongoEventId).where(sql`paymongo_event_id is not null`),
		uniqueIndex('dining_payments_payment_paid_uq')
			.on(t.paymongoPaymentId)
			.where(sql`status = 'paid' and kind = 'payment' and paymongo_payment_id is not null`)
	]
);

/** A short thread between the guest and the restaurant about one order. */
export const diningOrderMessages = pgTable(
	'dining_order_messages',
	{
		id: pk(),
		hotelId: uuid('hotel_id')
			.notNull()
			.references(() => hotels.id, { onDelete: 'cascade' }),
		orderId: uuid('order_id')
			.notNull()
			.references(() => diningOrders.id, { onDelete: 'cascade' }),
		/** 'guest' or 'staff'. */
		direction: text('direction').notNull(),
		body: text('body').notNull(),
		authorUserId: uuid('author_user_id').references(() => users.id, { onDelete: 'set null' }),
		/** Staff have seen a guest message. Null on staff messages. */
		readAt: timestamp('read_at', { withTimezone: true }),
		createdAt: createdAt()
	},
	(t) => [index('dining_order_messages_order_idx').on(t.orderId, t.createdAt)]
);

export type DiningPayment = typeof diningPayments.$inferSelect;
export type DiningOrderMessage = typeof diningOrderMessages.$inferSelect;
