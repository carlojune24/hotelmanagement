import { fail } from '@sveltejs/kit';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '$lib/server/db/index';
import { promoCodes, promoDiscountType, promoScope } from '$lib/server/db/schema/index';
import { requireAnyCap } from '$lib/server/auth/rbac';
import { writeAudit } from '$lib/server/audit';
import {
	MAX_PROMO_PERCENT,
	PROMO_MIN_CODE_LENGTH,
	RATE_MESSAGES,
	friendlyIssue,
	optMoneyPhp,
	optUsageLimit
} from '$lib/rate-validation';
import { countPromoUses, normalizePromoCode, MAX_PROMO_CODE_LENGTH } from '$lib/server/promo-codes';
import { zonedToUtc } from '$lib/dining-slots';
import type { Actions, PageServerLoad, RequestEvent } from './$types';

/** `promo:manage`, or `hotel:admin` (which managed promos when they lived under Rates & policies). */
const PROMO_MANAGE = ['promo:manage', 'hotel:admin'];
const guard = (event: Pick<RequestEvent, 'locals'>) =>
	requireAnyCap(event.locals.user, event.locals.role, PROMO_MANAGE);

export const load: PageServerLoad = async (event) => {
	guard(event);
	const hotelId = event.locals.hotel!.id;
	const promos = await db
		.select()
		.from(promoCodes)
		.where(and(eq(promoCodes.hotelId, hotelId), isNull(promoCodes.deletedAt)))
		.orderBy(asc(promoCodes.code));
	const uses = await countPromoUses(promos.map((p) => p.id));
	return {
		promoCodes: promos.map((p) => ({ ...p, uses: uses.get(p.id) ?? 0 })),
		/** The dates are typed and shown in the hotel's own clock. */
		timezone: event.locals.hotel!.timezone
	};
};

/** Empty form fields post `""`; treat that (and null) as "not provided" before coercion. */
const blankToUndef = (v: unknown) => (v === '' || v == null ? undefined : v);
/** A `<input type="datetime-local">` value ("YYYY-MM-DDTHH:MM"), in the hotel's own clock; turned into
 *  an instant with the hotel's timezone in `promoValues`. (It was UTC once, which staff read as local time.) */
const optLocalDateTime = z.preprocess(
	blankToUndef,
	z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Enter a full date and time.').optional()
);
const toInstant = (v: string | undefined, tz: string) => (v ? zonedToUtc(v.slice(0, 10), v.slice(11, 16), tz) : null);
const toCentavos = (php: number | undefined) => (php != null ? Math.round(php * 100) : null);

const promoCodeBaseSchema = z.object({
	code: z
		.string()
		.min(PROMO_MIN_CODE_LENGTH, RATE_MESSAGES.promoCodeShort)
		.max(MAX_PROMO_CODE_LENGTH),
	description: z.string().max(2000).optional(),
	discountType: z.enum(promoDiscountType.enumValues),
	/** Where the code can be redeemed: online room checkout, a dining check, or both. */
	appliesTo: z.enum(promoScope.enumValues).default('both'),
	/** Percent off (1–100), required when `discountType` is `percentage`. */
	discountPct: z.preprocess(
		blankToUndef,
		z.coerce
			.number()
			.min(0.01)
			.max(MAX_PROMO_PERCENT, RATE_MESSAGES.promoPercentTooHigh)
			.optional()
	),
	/** Flat ₱ off, required when `discountType` is `fixed_amount`. */
	discountAmountPhp: optMoneyPhp,
	validFrom: optLocalDateTime,
	validUntil: optLocalDateTime,
	/** Most uses ever (an online order, or a dining check); blank = unlimited. */
	maxRedemptions: optUsageLimit,
	/** Most online orders one guest email may redeem it on; blank = unlimited. */
	maxPerEmail: optUsageLimit
});
function hasMatchingDiscountValue(d: z.infer<typeof promoCodeBaseSchema>): boolean {
	return d.discountType === 'percentage' ? d.discountPct != null : d.discountAmountPhp != null;
}
const createPromoCodeSchema = promoCodeBaseSchema.refine(hasMatchingDiscountValue, {
	message: 'Set a discount value matching the chosen type.'
});
const updatePromoCodeSchema = promoCodeBaseSchema
	.extend({ id: z.string().uuid(), isActive: z.coerce.boolean().optional() })
	.refine(hasMatchingDiscountValue, { message: 'Set a discount value matching the chosen type.' });

/** The stored columns for a parsed form (create and update share them). */
function promoValues(d: z.infer<typeof promoCodeBaseSchema>, tz: string) {
	return {
		code: normalizePromoCode(d.code),
		description: d.description?.trim() || null,
		discountType: d.discountType,
		appliesTo: d.appliesTo,
		discountBps: d.discountType === 'percentage' ? Math.round(d.discountPct! * 100) : null,
		discountAmountCentavos: d.discountType === 'fixed_amount' ? toCentavos(d.discountAmountPhp) : null,
		validFrom: toInstant(d.validFrom, tz),
		validUntil: toInstant(d.validUntil, tz),
		maxRedemptions: d.maxRedemptions ?? null,
		maxPerEmail: d.maxPerEmail ?? null
	};
}

const isDuplicate = (e: unknown) =>
	e instanceof Error && 'code' in e && (e as { code: string }).code === '23505';

export const actions: Actions = {
	createPromoCode: async (event) => {
		guard(event);
		const hotelId = event.locals.hotel!.id;

		const parsed = createPromoCodeSchema.safeParse(Object.fromEntries(await event.request.formData()));
		if (!parsed.success)
			return fail(400, {
				error: friendlyIssue(parsed.error, 'Check the promo code details and try again.')
			});
		if (parsed.data.validFrom && parsed.data.validUntil && parsed.data.validUntil < parsed.data.validFrom) {
			return fail(400, { error: 'Valid-until must not be before valid-from.' });
		}

		const values = promoValues(parsed.data, event.locals.hotel!.timezone);
		try {
			const [row] = await db
				.insert(promoCodes)
				.values({ hotelId, ...values })
				.returning({ id: promoCodes.id });
			await writeAudit({
				hotelId,
				actor: event.locals.user,
				action: 'promo_code.create',
				entityType: 'promo_code',
				entityId: row!.id,
				after: { ...parsed.data, code: values.code }
			});
		} catch (e) {
			if (isDuplicate(e)) return fail(400, { error: `Promo code "${values.code}" already exists.` });
			throw e;
		}
		return { ok: `Created promo code "${values.code}".` };
	},

	updatePromoCode: async (event) => {
		guard(event);
		const hotelId = event.locals.hotel!.id;

		const raw = Object.fromEntries(await event.request.formData());
		const parsed = updatePromoCodeSchema.safeParse({ ...raw, isActive: raw.isActive === 'on' });
		if (!parsed.success)
			return fail(400, {
				error: friendlyIssue(parsed.error, 'Check the promo code details and try again.')
			});
		if (parsed.data.validFrom && parsed.data.validUntil && parsed.data.validUntil < parsed.data.validFrom) {
			return fail(400, { error: 'Valid-until must not be before valid-from.' });
		}

		const [existing] = await db
			.select({ id: promoCodes.id })
			.from(promoCodes)
			.where(and(eq(promoCodes.id, parsed.data.id), eq(promoCodes.hotelId, hotelId)))
			.limit(1);
		if (!existing) return fail(404, { error: 'Promo code not found.' });

		const values = promoValues(parsed.data, event.locals.hotel!.timezone);
		try {
			await db
				.update(promoCodes)
				.set({ ...values, isActive: parsed.data.isActive ?? false, updatedAt: new Date() })
				.where(eq(promoCodes.id, parsed.data.id));
			await writeAudit({
				hotelId,
				actor: event.locals.user,
				action: 'promo_code.update',
				entityType: 'promo_code',
				entityId: parsed.data.id,
				after: { ...parsed.data, code: values.code }
			});
		} catch (e) {
			if (isDuplicate(e)) return fail(400, { error: `Promo code "${values.code}" already exists.` });
			throw e;
		}
		return { ok: `Updated promo code "${values.code}".` };
	}
};
