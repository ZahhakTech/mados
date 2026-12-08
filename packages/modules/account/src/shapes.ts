// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, RECORD_DATA, requireOwnBrand } from '@mados/record-core';
import { defineTool, type PrincipalKind, type ToolDefinition } from '@mados/tools';
import * as z from 'zod';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';

export const Id = z.uuid();
export const Instant = BoundedInstant;
export const LocalDate = BoundedLocalDate;
export const Currency = z.string().regex(/^[A-Z]{3}$/);
export const TimeZone = z.string().refine(isNamedTimeZone, 'Use a named time zone, such as Europe/London.');
export const CountryCode = z.string().regex(/^[A-Z]{2}$/);
export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });

export const BusinessAddress = z.object({
  lines: z.array(z.string().trim().min(1, 'An address line is empty: take it out.').max(200)).min(1).max(5),
  city: z.string().trim().min(1, 'Give the city.').max(200),
  region: z.string().trim().max(200).nullable().optional(),
  postalCode: z.string().trim().max(40).nullable().optional(),
  country: CountryCode,
});

export const StoredAddress = z.object({ lines: z.array(z.string()), city: z.string(), region: z.string().nullable().optional(), postalCode: z.string().nullable().optional(), country: CountryCode });

export const plainAddress = (a: z.output<typeof StoredAddress> | null): z.output<typeof StoredAddress> | null =>
  a === null ? null : { lines: a.lines, city: a.city, region: a.region?.trim() || null, postalCode: a.postalCode?.trim() || null, country: a.country };

export const CONTACT = {
  phone: z.string().regex(/^\+[1-9]\d{6,14}$/, 'Give the phone number in international form, such as +14155550123.'),
  website: z.url({ protocol: /^https?$/, error: 'Give the website as a web address, such as https://example.com.' }).max(2_000),
  email: z.email().max(254),
  contactName: z.string().trim().min(1).max(200),
};
export type Money = z.output<typeof Money>;

export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export function listParam<T extends z.ZodType>(item: T, min = 0) {
  return z.preprocess((value) => (value === undefined || Array.isArray(value) ? value : [value]), z.array(item).min(min));
}

export function jsonParam<T extends z.ZodType>(schema: T) {
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }, schema);
}

export const Client = z.object({
  id: Id,
  name: z.string(),
  brandId: Id,
  timeZone: z.string(),
  country: CountryCode.nullable(),
  currency: Currency,
  clientPlanId: Id.nullable(),
  tags: z.array(z.string()),
  pausedAt: Instant.nullable(),
  deletedAt: Instant.nullable(),
  createdAt: Instant,
});
export type ClientOut = z.output<typeof Client>;

export const RebillItem = z.enum(['texts', 'calls', 'email', 'ai', 'numbers']);
export type RebillItem = z.output<typeof RebillItem>;
export const REBILL_ITEMS = RebillItem.options;
export const RebillTarget = z.union([z.object({ subAccountId: Id }), z.object({ clientPlanId: Id }), z.object({ brandId: Id })]);
export type RebillTarget = z.output<typeof RebillTarget>;

export const OUR_PRICES: Readonly<Record<RebillItem, number>> = { texts: 8_300, calls: 14_000, email: 100, ai: 20_000, numbers: 1_150_000 };

export const LockableSetting = z.enum(['name', 'address', 'logo', 'timeZone', 'brand']);
export type LockableSetting = z.output<typeof LockableSetting>;

export const FeatureSwitch = z.object({
  module: z.string(),
  on: z.boolean(),
  setBy: z.enum(['account', 'client-plan', 'sub-account', 'default']),
  subAccountMayChange: z.boolean(),
});
export type FeatureSwitch = z.output<typeof FeatureSwitch>;

export const MODULES: readonly string[] = [
  'dashboard',
  'conversations',
  'calendars',
  'contacts',
  'companies',
  'opportunities',
  'tasks',
  'projects',
  'custom-objects',
  'payments',
  'phone',
  'email',
  'marketing',
  'workflows',
  'sites',
  'memberships',
  'reputation',
  'reporting',
  'ai',
  'media',
];

export const BulkChange = z.object({
  features: z.record(z.string(), z.boolean()).optional(),
  addTags: z.array(z.string().trim().min(1)).optional(),
  removeTags: z.array(z.string().trim().min(1)).optional(),
  rebilling: z.object({ item: RebillItem, rebill: z.boolean(), markupBps: z.number().int().optional() }).optional(),
});
export type BulkChange = z.output<typeof BulkChange>;

export const BulkItem = z.object({ subAccountId: Id, name: z.string(), status: z.enum(['pending', 'done', 'skipped', 'failed']), reason: z.string().nullable() });
export const BulkJob = z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), change: BulkChange, items: z.array(BulkItem) });

export const Interval = z.enum(['month', 'year']);
export const Coupon = z.object({ id: Id, code: z.string(), percentOff: z.number().int().nullable(), amountOff: Money.nullable(), months: z.number().int().nullable() });
export type Coupon = z.output<typeof Coupon>;

export const ClientPlan = z.object({
  id: Id,
  brandId: Id,
  name: z.string(),
  price: Money,
  interval: Interval,
  setupFee: Money.nullable(),
  trialDays: z.number().int(),
  perSeat: z.boolean(),
  seats: z.number().int().nullable(),
  limits: z.object({ contacts: z.number().int().nullable() }),
  modules: z.array(z.string()),
  snapshotId: Id.nullable(),
  approveSignups: z.boolean(),
  coupons: z.array(Coupon),
  createdAt: Instant,
});
export type ClientPlanOut = z.output<typeof ClientPlan>;

export const Subscription = z.object({
  id: Id,
  subAccountId: Id,
  clientPlanId: Id,
  status: z.enum(['awaiting-payment', 'trialing', 'active', 'past-due', 'cancelling', 'ended']),
  price: Money,
  seats: z.number().int().nullable(),
  paymentAccountId: Id,
  currentPeriodEnd: Instant.nullable(),
  cancelAt: Instant.nullable(),
  coupon: z.object({ code: z.string(), monthsLeft: z.number().int().nullable() }).nullable(),
});
export type SubscriptionOut = z.output<typeof Subscription>;

export const Handover = z.object({
  id: Id,
  subAccountId: Id,
  fromAccountId: Id,
  toAccountId: Id,
  kind: z.enum(['offer', 'request']),
  status: z.enum(['open', 'moving', 'accepted', 'cancelled']),
  preview: z.object({ moves: z.array(z.string()), stays: z.array(z.string()) }),
  createdAt: Instant,
});

export const AccountState = z.object({ id: Id, name: z.string(), closedAt: Instant.nullable(), purgeAt: Instant.nullable() });

export const STAFF: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'];

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'undo' | 'copy';

export function accountTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const undo =
    definition.undo ??
    (definition.actionClass === 'reversible'
      ? { tool: 'activity-log.undo' }
      : definition.actionClass === 'read'
        ? { none: 'Reads change nothing.' }
        : definition.actionClass === 'irreversible'
          ? { none: 'It cannot be taken back; it can only be done again the other way.' }
          : { none: 'Corrected by a new action, such as cancelling or changing it again, not undone.' });
  return defineTool({
    scope: 'account',
    caps: {},
    spends: false,
    principals: STAFF,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: RECORD_DATA,
    ...definition,
    undo,
    handler:
      definition.scope === 'either' && definition.actionClass === 'read'
        ? async (input, context) => {
            await requireOwnBrand(context, (input as { brandId?: unknown }).brandId);
            return definition.handler(input, context);
          }
        : definition.handler,
  });
}

export { CONFIGURATION };
