// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Id, listParam } from '@mados/record-core';
import { bearerText } from '@mados/tools';
import { BoundedInstant, BoundedLocalDate, isNamedTimeZone } from '@mados/shared/local-time';
import { fieldsFor } from '@mados/shared/form-fields';
import * as z from 'zod';

export { Id, listParam };

export const Instant = BoundedInstant;

const ZONE_MESSAGE = 'Use a named time zone, such as Europe/Berlin or America/New_York; offsets such as GMT+2 are not accepted.';

const COMMON_ZONES = [
  'UTC', 'Europe/London', 'Europe/Berlin', 'Europe/Madrid', 'Europe/Paris', 'America/New_York', 'America/Chicago', 'America/Denver',
  'America/Los_Angeles', 'America/Sao_Paulo', 'Asia/Kolkata', 'Asia/Dubai', 'Asia/Tokyo', 'Asia/Kathmandu', 'Australia/Sydney', 'Pacific/Auckland',
] as const;

export const TimeZone = z.union(
  [
    z.enum(COMMON_ZONES),
    z.string().refine(isNamedTimeZone, ZONE_MESSAGE),
  ],
  { error: ZONE_MESSAGE },
);

export const LocalDate = BoundedLocalDate;
export const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time of day as HH:MM, such as 09:30');
export const Offset = z.string().regex(/^[+-]\d{2}:\d{2}$/, 'a UTC offset such as -04:00');
export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export const OpenWindow = z.object({ opens: LocalTime, closes: z.union([LocalTime, z.literal('24:00')]) });

export const BusinessHours = z.object({
  timeZone: TimeZone,
  weekly: z.array(z.object({ day: Weekday, windows: z.array(OpenWindow).min(1) })),
  exceptions: z.array(z.object({ date: LocalDate, windows: z.array(OpenWindow) })).default([]),
});
export type BusinessHours = z.output<typeof BusinessHours>;

export const Recurrence = z.object({
  rule: z.string().regex(/^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;[A-Z]+=[^;]+)*$/),
  timeZone: TimeZone,
  startsOn: LocalDate,
  startsAt: LocalTime.optional(),
});

export const Money = z.object({ amountMicros: z.number().int(), currency: z.string().regex(/^[A-Z]{3}$/) });
export type Money = z.output<typeof Money>;

export const PhoneNumber = z.string().regex(/^\+[1-9]\d{6,14}$/, 'a phone number in E.164, such as +14155550100');
export const TypedPhone = z.string().trim().min(1, 'Give a phone number, or leave it out.').max(40, 'That phone number is too long.').describe("A phone number, with its country code or as written in the business's country; kept in E.164.");
export const EmailAddress = z.email().transform((value) => value.toLowerCase());

export const ChannelKind = z.union([
  z.enum(['sms', 'mms', 'email', 'call', 'whatsapp', 'facebook', 'instagram', 'telegram', 'tiktok', 'live-chat', 'social-comment']),
  z.string().length(45).regex(/^provider:[0-9a-f-]{36}$/),
]);

export const Preset = z.enum(['class', 'round-robin', 'rental', 'table']);

export const Assignment = z.object({
  mode: z.enum(['one', 'round-robin', 'collective']),
  userIds: z.array(Id),
  bookerPicks: z.boolean().default(false),
});
export type Assignment = z.output<typeof Assignment>;

export const ResourceNeed = z.object({ pick: z.enum(['all', 'one-of']), resourceIds: z.array(Id).min(1) });
export type ResourceNeed = z.output<typeof ResourceNeed>;

export const Payment = z.object({
  price: Money.nullable(),
  deposit: Money.nullable().default(null),
  paymentAccountId: Id,
  holdSeconds: z.number().int().positive(),
  refundFullHoursBefore: z.number().int().nonnegative().nullable().default(null),
  chargeRestHoursBefore: z.number().int().positive().nullable().default(null),
});
export type Payment = z.output<typeof Payment>;

export const AddOn = z.object({ id: Id.optional(), name: z.string().min(1), price: Money, extraMinutes: z.number().int().nonnegative().default(0) });
export const AddOnOut = AddOn.extend({ id: Id });
export type AddOnOut = z.output<typeof AddOnOut>;

export const Rental = z.object({ perHour: Money, perDay: Money.nullable().default(null), addOns: z.array(AddOn).default([]) });
export const RentalOut = z.object({ perHour: Money, perDay: Money.nullable(), addOns: z.array(AddOnOut) });
export type RentalOut = z.output<typeof RentalOut>;

export const Location = z.object({ kind: z.enum(['video', 'phone', 'address']), address: z.string().optional(), provider: z.string().trim().min(1).max(40).optional() });
export const FIELD_KINDS = ['text', 'email', 'phone', 'date', 'number', 'choice', 'checkbox', 'address', 'consent', 'content', 'hidden'] as const;
const Typed = fieldsFor(FIELD_KINDS);
export const FormField = Typed.extend({ type: z.enum(FIELD_KINDS).default('text') });
export const StoredFormField = FormField.extend({ key: z.string().min(1) });
export const Form = z.object({ fields: z.array(FormField), consent: z.object({ wording: z.string().min(1), purpose: z.string() }).nullable() });
export const StoredForm = z.object({ fields: z.array(StoredFormField), consent: z.object({ wording: z.string().min(1), purpose: z.string() }).nullable() });
export type Form = z.output<typeof Form>;

export const RedirectUrl = z
  .string()
  .trim()
  .max(2_000)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== '';
    } catch {
      return false;
    }
  }, 'Give a whole web address, such as https://example.com/thank-you.');

export const CalendarOptions = {
  name: z.string().trim().min(1).max(200),
  timeZone: TimeZone,
  preset: Preset.nullable().optional(),
  durationMinutes: z.number().int().positive().max(10_080).optional(),
  durations: z.array(z.number().int().positive().max(10_080)).optional(),
  slotIntervalMinutes: z.number().int().positive().max(1_440).optional(),
  seats: z.number().int().min(1).max(10_000).optional(),
  assignment: Assignment.optional(),
  resources: ResourceNeed.nullable().optional(),
  hours: BusinessHours.nullable().optional(),
  bufferBeforeMinutes: z.number().int().nonnegative().max(1_440).optional(),
  bufferAfterMinutes: z.number().int().nonnegative().max(1_440).optional(),
  noticeMinutes: z.number().int().nonnegative().optional(),
  windowDays: z.number().int().positive().max(3_650).optional(),
  payment: Payment.nullable().optional(),
  rental: Rental.nullable().optional(),
  locations: z.array(Location).optional(),
  selfServiceUntilHours: z.number().int().nonnegative().nullable().optional(),
  fixedTimeZone: z.boolean().optional(),
  form: Form.optional(),
  active: z.boolean().optional(),
  description: z.string().trim().max(2_000).nullable().optional(),
  productId: Id.nullable().optional().describe('A catalogue product (id from payments_products_list) whose one-time price a booking costs, kept as it is when chosen; null for none.'),
  color: z.string().trim().max(40).nullable().optional().describe('A colour the calendar grid shows its bookings in, such as #2563eb or teal.'),
  outsideTitle: z.enum(['calendar', 'busy']).optional().describe('How its bookings are titled in outside calendars: the Calendar\'s name, or "Busy" (private: no name of the Calendar or the person).'),
  allowGuests: z.boolean().optional().describe('Whether a person booking on its page may add guests by name and email (on unless switched off); staff may always add them.'),
  redirectUrl: RedirectUrl.nullable().optional().describe("Where its booking page sends a visitor once they have booked (a thank-you page of the business's own site, https or http); null shows the page's own confirmation."),
  maxPerDay: z.number().int().positive().max(1_000).nullable().optional().describe('The most bookings a booking page takes with one User on this Calendar in one day of its zone; null for no limit. Staff booking by hand are not held to it.'),
};

export const Binding = z.object({ key: z.string(), kind: z.enum(['user', 'payment-account', 'resource']), value: Id.nullable() });

const Message = z.object({ channel: z.string(), channelAccountId: Id.nullable(), from: z.string().nullable(), subject: z.string().nullable(), body: z.string() });

export const Calendar = z.object({
  id: Id,
  name: z.string(),
  link: z.string(),
  timeZone: z.string(),
  preset: Preset.nullable(),
  durationMinutes: z.number().int(),
  durations: z.array(z.number().int()),
  slotIntervalMinutes: z.number().int(),
  seats: z.number().int(),
  assignment: Assignment,
  resources: ResourceNeed.nullable(),
  hours: BusinessHours.nullable(),
  bufferBeforeMinutes: z.number().int(),
  bufferAfterMinutes: z.number().int(),
  noticeMinutes: z.number().int(),
  windowDays: z.number().int(),
  payment: Payment.nullable(),
  rental: RentalOut.nullable(),
  locations: z.array(Location),
  selfServiceUntilHours: z.number().int().nullable(),
  fixedTimeZone: z.boolean(),
  form: StoredForm,
  active: z.boolean(),
  bindings: z.array(Binding),
  confirmations: z.array(z.object({ channel: z.string(), channelAccountId: Id.nullable(), from: z.string().nullable(), subject: z.string().nullable(), body: z.string() })),
  notifyStaff: z.boolean(),
  reminders: z.array(z.object({ minutesBefore: z.number().int(), channel: z.string(), channelAccountId: Id.nullable(), body: z.string() })),
  reminderWindow: z.object({ opens: LocalTime, closes: LocalTime }).nullable(),
  cancellationMessages: z.array(Message).nullable(),
  rescheduleMessages: z.array(Message).nullable(),
  followUp: z.object({ minutesAfter: z.number().int(), messages: z.array(Message) }).nullable(),
  outsideTitle: z.enum(['calendar', 'busy']),
  maxPerDay: z.number().int().nullable(),
  allowGuests: z.boolean(),
  redirectUrl: z.string().nullable(),
  description: z.string().nullable(),
  color: z.string().nullable(),
  published: z.boolean(),
  notifyEmails: z.array(z.string()),
  product: z.object({ id: Id, name: z.string(), price: Money }).nullable(),
  url: z.string().optional(),
  embed: z.string().optional(),
  customSlug: z.string().nullable(),
  customLink: z.string().nullable().optional(),
  deletedAt: Instant.nullable(),
});

export const Schedule = z.object({ ownerKind: z.enum(['user', 'resource']), ownerId: Id, hours: BusinessHours });
export const Resource = z.object({ id: Id, name: z.string(), timeZone: z.string(), hours: BusinessHours, deletedAt: Instant.nullable() });

export const LocalStart = z.object({ date: LocalDate, time: LocalTime, offset: Offset });

export const Slot = z.object({
  start: Instant,
  end: Instant,
  local: LocalStart,
  label: z.string(),
  seatsLeft: z.number().int().nullable(),
  userIds: z.array(Id),
  resourceIds: z.array(Id),
});

export const HoursNarrowed = z.object({ userIds: z.array(Id), resourceIds: z.array(Id), note: z.string() }).nullable();

export const BOOKING_SOURCES = ['booking-page', 'embed', 'staff', 'ai-agent', 'workflow', 'client-portal', 'app', 'import'] as const;
export const BookingSource = z.enum(BOOKING_SOURCES);
export type BookingSource = z.output<typeof BookingSource>;

export const BUILT_IN_STATUSES = ['held', 'booked', 'confirmed', 'showed', 'no-show', 'cancelled'] as const;
export const SETTABLE_STATUSES = ['booked', 'confirmed', 'showed', 'no-show'] as const;

export const Reminder = z.object({
  id: Id,
  offsetMinutes: z.number().int(),
  channel: ChannelKind,
  dueAt: Instant,
  runsAt: Instant.nullable(),
  status: z.enum(['queued', 'sending', 'sent', 'dropped', 'removed', 'blocked']),
  detail: z.string().nullable(),
  text: z.string(),
});
export type Reminder = z.output<typeof Reminder>;

export const BookingLine = z.object({ kind: z.enum(['service', 'add-on', 'product', 'rental', 'fee']), name: z.string(), amount: Money });
export type BookingLine = z.output<typeof BookingLine>;

export const PaymentState = z.object({
  status: z.enum(['none', 'pending', 'paid', 'part-paid', 'refunded']),
  paymentAccountId: Id.nullable(),
  paymentIds: z.array(Id),
  paid: Money.nullable(),
  due: Money.nullable(),
  refunded: Money.nullable(),
  restHoursBefore: z.number().int().positive().nullable().optional(),
  restInvoiceId: Id.nullable().optional(),
  restFailedAt: Instant.nullable().optional(),
});
export type PaymentState = z.output<typeof PaymentState>;

export const BookingLocation = z.object({
  kind: z.enum(['video', 'phone', 'address', 'none']),
  provider: z.string().nullable().optional(),
  videoUrl: z.string().nullable(),
  phone: z.string().nullable(),
  address: z.string().nullable(),
});
export type BookingLocation = z.output<typeof BookingLocation>;

export const BookedAs = z.object({ firstName: z.string(), lastName: z.string().nullable() });
export type BookedAs = z.output<typeof BookedAs>;
export type KeptBookedAs = BookedAs & { email?: string };

export const Booking = z.object({
  id: Id,
  calendarId: Id,
  contactId: Id,
  title: z.string().nullable(),
  bookedAs: BookedAs.nullable(),
  status: z.string(),
  start: Instant,
  end: Instant,
  timeZone: z.string(),
  seats: z.number().int(),
  guests: z.array(z.object({ name: z.string(), email: z.string() })),
  userIds: z.array(Id),
  resourceIds: z.array(Id),
  series: z.object({ id: Id, originalDate: LocalDate.nullable(), index: z.number().int().optional(), count: z.number().int().optional() }).nullable(),
  holdExpiresAt: Instant.nullable(),
  payment: PaymentState,
  location: BookingLocation,
  lines: z.array(BookingLine),
  total: Money.nullable(),
  reminders: z.array(Reminder),
  noteIds: z.array(Id),
  answers: z.record(z.string(), z.unknown()),
  imported: z.boolean(),
  outsideEventId: z.string().nullable(),
  source: BookingSource.nullable(),
  reschedules: z.number().int(),
  opportunityId: Id.nullable(),
  selfService: z.object({ token: bearerText(), link: bearerText() }).nullable(),
  createdAt: Instant,
  cancelledAt: Instant.nullable(),
});

export const Occurrence = z.object({ originalDate: LocalDate, state: z.enum(['booked', 'moved', 'cancelled']), start: Instant.nullable(), end: Instant.nullable(), status: z.string() });
export const SeriesScope = z.enum(['this', 'following', 'all']);
export const BookingWithOccurrences = Booking.extend({ occurrences: z.array(Occurrence) });

export const BookingToVisitor = Booking.extend({ contactId: Id.nullable().describe('The Contact booked; null in the answer to a visitor (a booking page), whom it never names.') });
export const BookingToVisitorWithOccurrences = BookingToVisitor.extend({ occurrences: z.array(Occurrence) });

export const Person = z.object({
  firstName: z.string().trim().min(1).max(200),
  lastName: z.string().max(200).optional(),
  email: EmailAddress.optional(),
  phone: TypedPhone.optional(),
});

export const LocalWhen = z.object({ date: LocalDate, time: LocalTime, offset: Offset.optional() });

export const When = {
  start: Instant.optional(),
  local: LocalWhen.optional(),
  timeZone: TimeZone.optional(),
};

export const Status = z.object({ id: Id, name: z.string(), color: z.string().nullable(), builtIn: z.boolean() });

export const BOOKING_FIELDS = ['{{contact.first_name}}', '{{booking.start}}', '{{booking.calendar}}', '{{booking.location}}', '{{booking.link}}', '{{booking.manageLink}}'] as const;

export const Connection = z.object({
  id: Id,
  userId: Id,
  provider: z.string(),
  kind: z.enum(['calendar', 'video']),
  status: z.enum(['connected', 'broken', 'disconnected']),
  calendars: z.array(z.object({ id: z.string(), name: z.string(), blocks: z.boolean(), receivesBookings: z.boolean() })),
  lastSyncedAt: Instant.nullable(),
  refusedCalendar: z.string().nullable(),
  withoutLink: z.array(z.object({ bookingId: Id, calendar: z.string(), start: Instant })),
});

export const Clash = z.object({
  id: Id,
  userId: Id,
  bookingId: Id,
  outsideEventId: z.string(),
  message: z.string(),
  fixes: z.array(z.enum(['reschedule', 'cancel', 'keep-both'])),
  status: z.enum(['open', 'resolved']),
});

export const PageView = z.object({
  available: z.boolean(),
  message: z.string().nullable(),
  kind: z.enum(['calendar', 'group', 'link', 'menu']),
  timeZone: z.string(),
  fixedTimeZone: z.boolean(),
  contact: z.object({ firstName: z.string() }).nullable().optional(),
  calendars: z.array(
    z.object({
      id: Id,
      name: z.string(),
      durations: z.array(z.number().int()),
      seatsLeft: z.number().int().nullable().optional(),
      form: z.object({ fields: z.array(StoredFormField), consent: z.object({ wording: z.string() }).nullable() }),
      payment: z.object({ price: Money.nullable(), deposit: Money.nullable() }).nullable(),
      redirectUrl: z.string().nullable().optional(),
      guests: z.boolean().optional(),
      rental: RentalOut.nullable().optional(),
      description: z.string().nullable().optional(),
    }),
  ),
  menu: z.object({ categories: z.array(z.object({ name: z.string(), services: z.array(z.object({ calendarId: Id, price: Money, addOns: z.array(AddOnOut) })) })) }).nullable().optional(),
  form: z.object({ fields: z.array(StoredFormField), consent: z.object({ wording: z.string() }).nullable() }),
  country: z.string().nullable(),
  brand: z.string(),
  business: z.string(),
});

export const Group = z.object({ id: Id, name: z.string(), link: z.string(), calendarIds: z.array(Id), active: z.boolean() });

export const Menu = z.object({
  id: Id,
  link: z.string(),
  categories: z.array(z.object({ name: z.string(), services: z.array(z.object({ calendarId: Id, price: Money, addOns: z.array(AddOnOut) })) })),
});

export const OneTimeLink = z.object({ id: Id, url: z.string(), token: z.string(), contactId: Id.nullable(), expiresAt: Instant.nullable(), usedAt: Instant.nullable() });
