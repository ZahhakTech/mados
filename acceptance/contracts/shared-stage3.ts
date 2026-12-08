// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Filter, Id, RecordKind, Sort, z } from './shared.ts';

export { Filter, Id, RecordKind, Sort };

export const Instant = z.iso.datetime();

export const TimeZone = z.string().refine((zone) => {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, 'a named IANA time zone, such as Europe/London');

export const LocalDate = z.iso.date();

export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

export const ZonedInstant = z.object({ at: Instant, timeZone: TimeZone });

export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);

export const OpenWindow = z.object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) });

export const BusinessHours = z.object({
  timeZone: TimeZone,
  weekly: z.array(z.object({ day: Weekday, windows: z.array(OpenWindow).min(1) })),
  exceptions: z.array(z.object({ date: LocalDate, windows: z.array(OpenWindow) })).default([]),
});

export const Recurrence = z.object({
  rule: z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[^;]+)*$/),
  timeZone: TimeZone,
  startsOn: LocalDate,
  startsAt: LocalTime.optional(),
});

export const Currency = z.string().regex(/^[A-Z]{3}$/);

export const Money = z.object({ amountMicros: z.number().int(), currency: Currency });

export const CostEstimate = z.object({ amountMicros: z.number().int().nonnegative(), currency: Currency, description: z.string() });

export const PhoneNumber = z.string().regex(/^\+[1-9]\d{6,14}$/, 'a phone number in E.164, such as +14155550100');

export const EmailAddress = z.email().transform((value) => value.toLowerCase());

export const Destination = z.union([z.object({ phone: PhoneNumber }), z.object({ email: EmailAddress })]);

export const CountryCode = z.string().regex(/^[A-Z]{2}$/);

export const Locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);

export const PostalAddress = z.object({
  lines: z.array(z.string()).min(1),
  city: z.string(),
  region: z.string().nullable(),
  postalCode: z.string().nullable(),
  country: CountryCode,
});

export const PageInput = z.object({ cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() });

export function page<K extends string, T extends z.ZodType>(key: K, item: T) {
  return z.object({ [key]: z.array(item), cursor: z.string().nullable() } as Record<K, z.ZodArray<T>> & { cursor: z.ZodNullable<z.ZodString> });
}

export const RecordRef = z.object({ kind: RecordKind, id: Id });

export const ItemResult = z.object({
  id: Id,
  ok: z.boolean(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

export const ChannelKind = z.union([
  z.enum(['sms', 'mms', 'email', 'call', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat', 'social-comment']),
  z.string().regex(/^provider:[0-9a-f-]{36}$/),
]);

export const ChannelAccountRef = z.object({ channel: ChannelKind, channelAccountId: Id });

export const DndChannel = z.enum(['sms', 'email', 'calls', 'whatsapp', 'social']);

export const Purpose = z.union([z.literal('marketing'), z.string().regex(/^informational:[a-z0-9-]+$/)]);

export const CallType = z.enum(['live', 'autodialled', 'prerecorded', 'ai']);

export const ConsentStatus = z.enum(['granted', 'not-given', 'withdrawn']);

export const ConsentState = z.object({
  contactId: Id.nullable(),
  destination: Destination,
  channel: ChannelKind,
  purpose: Purpose,
  sendingBusinessId: Id,
  status: ConsentStatus,
  since: Instant,
  source: z.string(),
});

export const ConsentRefusal = z.enum(['dnd', 'withdrawn', 'no-destination']);

export const ConsentDecision = z.object({
  allowed: z.boolean(),
  refusal: ConsentRefusal.nullable(),
  message: z.string(),
});
