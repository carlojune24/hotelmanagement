import { z } from 'zod';

/**
 * What a property runs, kept in `hotels.config.modules`: rooms (stays, front desk, housekeeping)
 * and/or dining (venues, kitchen, online orders). Hotel = rooms only or rooms + dining;
 * Restaurant = dining only. Missing key ⇒ both on, so every hotel made before this keeps working.
 */
export const modulesSchema = z
	.object({ rooms: z.boolean(), dining: z.boolean() })
	.refine((m) => m.rooms || m.dining, 'A property needs rooms, dining, or both.');

export type Modules = z.infer<typeof modulesSchema>;

export const ALL_MODULES: Modules = { rooms: true, dining: true };

export type PropertyKind = 'hotel' | 'hotel-dining' | 'restaurant';

export const KIND_MODULES: Record<PropertyKind, Modules> = {
	hotel: { rooms: true, dining: false },
	'hotel-dining': { rooms: true, dining: true },
	restaurant: { rooms: false, dining: true }
};

export const KIND_LABELS: Record<PropertyKind, string> = {
	hotel: 'Hotel (rooms only)',
	'hotel-dining': 'Hotel + dining',
	restaurant: 'Restaurant (dining only)'
};

export function kindOf(m: Modules): PropertyKind {
	return !m.rooms ? 'restaurant' : m.dining ? 'hotel-dining' : 'hotel';
}

/** Safely reads `hotels.config.modules` — never throws on missing/malformed data. */
export function parseModules(config: unknown): Modules {
	if (config == null || typeof config !== 'object') return ALL_MODULES;
	const parsed = modulesSchema.safeParse((config as Record<string, unknown>).modules);
	return parsed.success ? parsed.data : ALL_MODULES;
}

export function mergeModulesIntoConfig(config: unknown, modules: Modules): object {
	const base = config != null && typeof config === 'object' ? (config as object) : {};
	return { ...base, modules };
}

// Route-id prefixes (after `/[hotel]`) that only make sense with that module on.
const ROOM_ROUTES = [
	'/(guest)/dates',
	'/(guest)/details',
	'/(guest)/confirmation',
	'/(guest)/rooms',
	'/(guest)/manage',
	'/(guest)/review',
	'/(guest)/leave-review',
	'/(guest)/meetings-events',
	'/(guest)/api/hall-quote',
	'/management/front-desk',
	'/management/quick-sale',
	'/management/reservations',
	'/management/transactions',
	'/management/emails',
	'/management/finance/ota',
	'/management/finance/security-deposits',
	'/management/housekeeping',
	'/management/settings/rooms',
	'/management/settings/rates',
	'/management/settings/amenities',
	'/management/settings/amenity-items',
	'/management/settings/booking-rules',
	'/management/settings/check-in-out',
	'/management/settings/function-halls',
	'/management/settings/ota',
	'/print/registration',
	'/print/ota-voucher'
];
const DINING_ROUTES = [
	'/(guest)/dining',
	'/(table)/dining',
	'/management/dining',
	'/management/kitchen',
	'/management/settings/dining',
	'/print/dining-',
	'/print/table-qr'
];

/** False when `routeId` belongs to a module this property doesn't run (the hook 404s it). */
export function routeAllowed(routeId: string, m: Modules): boolean {
	const rest = routeId.replace(/^\/\[hotel\]/, '');
	const under = (prefixes: string[]) => prefixes.some((p) => rest.startsWith(p));
	if (!m.rooms && under(ROOM_ROUTES)) return false;
	if (!m.dining && under(DINING_ROUTES)) return false;
	return true;
}
