// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { BusinessHours, ChannelKind, EmailAddress, Instant, LocalDate, LocalTime, Money, PageInput, PhoneNumber, Recurrence, TimeZone, page } from './shared-stage3.ts';
import { Id, contract, listParam, z } from './shared.ts';

export const Preset = z.enum(['class', 'round-robin', 'rental', 'table']);

export const Assignment = z.object({
  mode: z.enum(['one', 'round-robin', 'collective']),
  userIds: z.array(Id),
  bookerPicks: z.boolean().default(false),
});

export const ResourceNeed = z.object({
  pick: z.enum(['all', 'one-of']),
  resourceIds: z.array(Id).min(1),
});

export const Payment = z.object({
  price: Money.nullable(),
  deposit: Money.nullable().default(null),
  paymentAccountId: Id,
  holdSeconds: z.number().int().positive(),
  refundFullHoursBefore: z.number().int().nonnegative().nullable().default(null),
  chargeRestHoursBefore: z.number().int().positive().nullable().default(null),
});

export const AddOn = z.object({ id: Id.optional(), name: z.string().min(1), price: Money, extraMinutes: z.number().int().nonnegative().default(0) });

export const Rental = z.object({
  perHour: Money,
  perDay: Money.nullable().default(null),
  addOns: z.array(AddOn).default([]),
});

export const Location = z.object({
  kind: z.enum(['video', 'phone', 'address']),
  address: z.string().optional(),
});

export const FormField = z.object({ key: z.string().min(1), label: z.string().min(1), required: z.boolean().default(false) });

export const CalendarOptions = {
  name: z.string().trim().min(1),
  timeZone: TimeZone,
  preset: Preset.nullable().optional(),
  durationMinutes: z.number().int().positive().optional(),
  durations: z.array(z.number().int().positive()).optional(),
  slotIntervalMinutes: z.number().int().positive().optional(),
  seats: z.number().int().min(1).optional(),
  assignment: Assignment.optional(),
  resources: ResourceNeed.nullable().optional(),
  hours: BusinessHours.nullable().optional(),
  bufferBeforeMinutes: z.number().int().nonnegative().optional(),
  bufferAfterMinutes: z.number().int().nonnegative().optional(),
  noticeMinutes: z.number().int().nonnegative().optional(),
  windowDays: z.number().int().positive().optional(),
  payment: Payment.nullable().optional(),
  rental: Rental.nullable().optional(),
  locations: z.array(Location).optional(),
  selfServiceUntilHours: z.number().int().nonnegative().nullable().optional(),
  fixedTimeZone: z.boolean().optional(),
  form: z.object({ fields: z.array(FormField), consent: z.object({ wording: z.string().min(1), purpose: z.string() }).nullable() }).optional(),
  active: z.boolean().optional(),
};

export const Calendar = z.object({
  id: Id,
  name: z.string(),
  link: z.string(),
  timeZone: TimeZone,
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
  rental: Rental.nullable(),
  locations: z.array(Location),
  selfServiceUntilHours: z.number().int().nullable(),
  fixedTimeZone: z.boolean(),
  form: z.object({ fields: z.array(FormField), consent: z.object({ wording: z.string(), purpose: z.string() }).nullable() }),
  active: z.boolean(),
  bindings: z.array(z.object({ key: z.string(), kind: z.enum(['user', 'payment-account', 'resource']), value: Id.nullable() })),
  deletedAt: Instant.nullable(),
});

const MANAGE = 'no manage settings in Calendars';

export const CalendarCreate = contract({
  name: 'calendars.create',
  input: z.object(CalendarOptions),
  output: Calendar,
  errors: {
    forbidden: MANAGE,
    invalid_input:
      'fields[].path "seats": below 1; "timeZone": not a named zone (the message gives an example such as Europe/Berlin); "assignment.userIds.<n>": a User who cannot work in the Sub-account; "hours.weekly.<n>.windows.<m>": closes before it opens (the message names the day)',
  },
});

export const CalendarUpdate = contract({
  name: 'calendars.update',
  input: z.object(CalendarOptions).partial().extend({ id: Id }),
  output: Calendar,
  errors: {
    forbidden: `${MANAGE}; picking a Payment account without manage settings in Payments`,
    invalid_input: 'as calendars.create',
    approval_required: 'an internal agent changing the Payment account (a payment setting)',
  },
});

export const CalendarGet = contract({
  name: 'calendars.get',
  input: z.object({ id: Id }),
  output: Calendar,
  errors: { not_found: 'missing, in another Sub-account, or in the trash' },
});

export const CalendarList = contract({
  name: 'calendars.list',
  input: z.object({ trash: z.boolean().optional() }),
  output: z.object({ calendars: z.array(Calendar) }),
  errors: {},
});

export const CalendarDuplicate = contract({
  name: 'calendars.duplicate',
  input: z.object({ id: Id, name: z.string().optional() }),
  output: Calendar,
  errors: { forbidden: MANAGE },
});

export const CalendarDelete = contract({
  name: 'calendars.delete',
  input: z.object({ id: Id }),
  output: Calendar,
  errors: {
    forbidden: MANAGE,
  },
});

export const CalendarRestore = contract({
  name: 'calendars.restore',
  input: z.object({ id: Id }),
  output: Calendar,
  errors: { forbidden: MANAGE, not_found: 'not in this Sub-account\'s trash' },
});

export const AvailabilitySet = contract({
  name: 'calendars.availability.set',
  input: z.object({
    calendarId: Id,
    hours: BusinessHours.nullable().optional(),
    bufferBeforeMinutes: z.number().int().nonnegative().optional(),
    bufferAfterMinutes: z.number().int().nonnegative().optional(),
    noticeMinutes: z.number().int().nonnegative().optional(),
    windowDays: z.number().int().positive().optional(),
    slotIntervalMinutes: z.number().int().positive().optional(),
  }),
  output: Calendar,
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "hours.weekly.<n>.windows.<m>.closes": before it opens (the message names the day, such as Monday)' },
});

export const Schedule = z.object({ ownerKind: z.enum(['user', 'resource']), ownerId: Id, hours: BusinessHours });

export const ScheduleSet = contract({
  name: 'calendars.schedules.set',
  input: z.object({ userId: Id.optional(), resourceId: Id.optional(), hours: BusinessHours }),
  output: Schedule,
  errors: { forbidden: 'another User\'s hours without manage settings in Calendars', invalid_input: 'fields[].path "hours.weekly.<n>.windows.<m>.closes": before it opens' },
});

export const Resource = z.object({ id: Id, name: z.string(), timeZone: TimeZone, hours: BusinessHours, deletedAt: Instant.nullable() });

export const ResourceCreate = contract({
  name: 'calendars.resources.create',
  input: z.object({ name: z.string().trim().min(1), timeZone: TimeZone, hours: BusinessHours }),
  output: Resource,
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "name": empty' },
});

export const ResourceUpdate = contract({
  name: 'calendars.resources.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), timeZone: TimeZone.optional(), hours: BusinessHours.optional() }),
  output: Resource,
  errors: { forbidden: MANAGE, not_found: 'missing or in another Sub-account' },
});

export const ResourceDelete = contract({
  name: 'calendars.resources.delete',
  input: z.object({ id: Id }),
  output: Resource,
  errors: { forbidden: MANAGE },
});

export const ResourceGet = contract({
  name: 'calendars.resources.get',
  input: z.object({ id: Id }),
  output: Resource,
  errors: { not_found: 'missing, deleted, or in another Sub-account, all answered alike' },
});

export const ResourceList = contract({ name: 'calendars.resources.list', input: z.object({}), output: z.object({ resources: z.array(Resource) }), errors: {} });

export const LocalStart = z.object({ date: LocalDate, time: LocalTime, offset: z.string().regex(/^[+-]\d{2}:\d{2}$/) });

export const Slot = z.object({
  start: Instant,
  end: Instant,
  local: LocalStart,
  label: z.string(),
  seatsLeft: z.number().int().nullable(),
  userIds: z.array(Id),
  resourceIds: z.array(Id),
});

export const SlotsList = contract({
  name: 'calendars.slots.list',
  input: z.object({
    calendarId: Id,
    from: LocalDate,
    to: LocalDate,
    timeZone: TimeZone.optional(),
    durationMinutes: z.coerce.number().int().positive().optional(),
    seats: z.coerce.number().int().positive().optional(),
    userId: Id.optional(),
    serviceIds: listParam(Id).optional(),
    addOnIds: listParam(Id).optional(),
    linkToken: z.string().optional(),
  }),
  output: z.object({ timeZone: TimeZone, slots: z.array(Slot) }),
  errors: {
    invalid_input: 'fields[].path "timeZone": not a named zone; "to": before "from"',
    not_found: 'a Calendar in another Sub-account, out of a Grant\'s reach, deleted, or switched off; a used or expired link (the message says it no longer works)',
  },
});

export const BUILT_IN_STATUSES = ['held', 'booked', 'confirmed', 'showed', 'no-show', 'cancelled'] as const;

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

export const BookingLine = z.object({ kind: z.enum(['service', 'add-on', 'product', 'rental', 'fee']), name: z.string(), amount: Money });

export const Booking = z.object({
  id: Id,
  calendarId: Id,
  contactId: Id,
  status: z.string(),
  start: Instant,
  end: Instant,
  timeZone: TimeZone,
  seats: z.number().int(),
  guests: z.array(z.object({ name: z.string(), email: z.string() })),
  userIds: z.array(Id),
  resourceIds: z.array(Id),
  series: z.object({ id: Id, originalDate: LocalDate.nullable() }).nullable(),
  holdExpiresAt: Instant.nullable(),
  payment: z.object({
    status: z.enum(['none', 'pending', 'paid', 'part-paid', 'refunded']),
    paymentAccountId: Id.nullable(),
    paymentIds: z.array(Id),
    paid: Money.nullable(),
    due: Money.nullable(),
    refunded: Money.nullable(),
  }),
  location: z.object({ kind: z.enum(['video', 'phone', 'address', 'none']), videoUrl: z.string().nullable(), phone: z.string().nullable(), address: z.string().nullable() }),
  lines: z.array(BookingLine),
  total: Money.nullable(),
  reminders: z.array(Reminder),
  noteIds: z.array(Id),
  answers: z.record(z.string(), z.unknown()),
  imported: z.boolean(),
  outsideEventId: z.string().nullable(),
  selfService: z.object({ token: z.string(), link: z.string() }).nullable(),
  createdAt: Instant,
  cancelledAt: Instant.nullable(),
});

export const Occurrence = z.object({ originalDate: LocalDate, state: z.enum(['booked', 'moved', 'cancelled']), start: Instant.nullable(), end: Instant.nullable() });

export const Person = z.object({ firstName: z.string().min(1), lastName: z.string().optional(), email: EmailAddress.optional(), phone: PhoneNumber.optional() });

const When = {
  start: Instant.optional(),
  local: z.object({ date: LocalDate, time: LocalTime, offset: z.string().regex(/^[+-]\d{2}:\d{2}$/).optional() }).optional(),
  timeZone: TimeZone.optional(),
};

const BookingToVisitor = Booking.extend({ contactId: Id.nullable() });

export const BookingCreate = contract({
  name: 'calendars.bookings.create',
  input: z.object({
    calendarId: Id,
    contactId: Id.optional(),
    person: Person.optional(),
    ...When,
    durationMinutes: z.number().int().positive().optional(),
    end: Instant.optional(),
    endLocal: z.object({ date: LocalDate, time: LocalTime }).optional(),
    seats: z.number().int().positive().default(1),
    guests: z.array(z.object({ name: z.string(), email: EmailAddress })).default([]),
    userId: Id.optional(),
    recurrence: Recurrence.extend({ count: z.number().int().positive().optional(), until: LocalDate.optional() }).optional(),
    exceptDates: z.array(LocalDate).optional(),
    services: z.array(z.object({ calendarId: Id, addOnIds: z.array(Id).default([]) })).optional(),
    addOnIds: z.array(Id).optional(),
    productIds: z.array(Id).optional(),
    location: z.object({ kind: z.enum(['video', 'phone', 'address']), phone: PhoneNumber.optional() }).optional(),
    answers: z.record(z.string(), z.unknown()).optional(),
    consent: z.boolean().optional(),
    linkToken: z.string().optional(),
    pay: z.enum(['full', 'deposit']).optional(),
  }),
  output: BookingToVisitor.extend({
    occurrences: z.array(Occurrence),
    checkout: z.object({ id: Id, url: z.string(), expiresAt: Instant }).nullable(),
    visit: z.array(BookingToVisitor).default([]),
  }),
  errors: {
    forbidden: 'no create in Calendars',
    invalid_input:
      'fields[].path "start" or "local": the slot is taken, no pool User is free, a needed User or Resource is busy, the Contact already has a booking then on this Calendar, outside the hours, notice or window (the message says why); "local.time": a local time that does not exist on that date; "seats": more than are left (the message gives how many are left); "recurrence": occurrences clash (the message lists the dates); "answers.<key>": a required form field is empty (the message names it); "linkToken": used or expired',
    not_found: 'the Calendar or Contact is missing, in another Sub-account, or out of reach',
    operation_conflict: 'the operation id was used with different input',
  },
});

export const BookingGet = contract({
  name: 'calendars.bookings.get',
  input: z.object({ id: Id }),
  output: Booking.extend({ occurrences: z.array(Occurrence) }),
  errors: { not_found: 'missing, in another Sub-account, or with a Contact the caller may not see' },
});

export const BookingReschedule = contract({
  name: 'calendars.bookings.reschedule',
  input: z.object({
    id: Id,
    ...When,
    occurrenceDate: LocalDate.optional(),
    seriesStartsAt: LocalTime.optional(),
    code: z.string().optional(),
    token: z.string().min(1).optional(),
  }),
  output: BookingToVisitor.extend({ occurrences: z.array(Occurrence) }),
  errors: {
    forbidden: 'no edit in Calendars; a Contact\'s self-service move inside the Calendar\'s cut-off (the message says how to reach the business); a Live AI agent without a verified one-time code',
    unauthenticated: 'a visitor whose token names no booking, or another booking than `id`',
    invalid_input: 'fields[].path "start" or "local": the slot is taken (the booking keeps its time)',
    not_found: 'as for calendars.bookings.get',
  },
});

export const BookingPaymentReport = contract({
  name: 'calendars.bookings.payment.report',
  input: z.object({
    bookingId: Id,
    checkoutId: Id,
    paymentId: Id.optional(),
    status: z.enum(['paid', 'failed', 'refunded']),
    amount: Money,
  }),
  output: Booking,
  errors: {
    forbidden: 'any principal but Payments\' nested call',
    not_found: 'no such booking in the Sub-account',
    invalid_input: 'fields[].path "amount": in another currency than the booking\'s total',
  },
});

export const BookingCancel = contract({
  name: 'calendars.bookings.cancel',
  input: z.object({ id: Id, occurrenceDate: LocalDate.optional(), reason: z.string().optional(), code: z.string().optional() }),
  output: BookingToVisitor.extend({ occurrences: z.array(Occurrence) }),
  errors: {
    forbidden: 'no edit in Calendars; a Live AI agent without a verified one-time code',
    invalid_input: 'fields[].path "id": already cancelled (the message says so)',
    not_found: 'as for calendars.bookings.get',
  },
});

export const BookingUpdate = contract({
  name: 'calendars.bookings.update',
  input: z.object({ id: Id, status: z.string().optional(), answers: z.record(z.string(), z.unknown()).optional() }),
  output: Booking,
  errors: { forbidden: 'no edit in Calendars', invalid_input: 'fields[].path "status": not a status of this Sub-account (the message lists the allowed ones)' },
});

export const BookingRow = Booking.extend({
  display: z.object({ timeZone: TimeZone, start: LocalStart }),
});

export const BookingList = contract({
  name: 'calendars.bookings.list',
  input: PageInput.extend({
    filter: z.enum(['upcoming', 'cancelled', 'all']).default('upcoming'),
    from: LocalDate.optional(),
    to: LocalDate.optional(),
    view: z.enum(['list', 'day', 'week', 'month']).default('list'),
    calendarIds: listParam(Id).optional(),
    userIds: listParam(Id).optional(),
    status: z.string().optional(),
    timeZone: TimeZone.optional(),
  }),
  output: page('bookings', BookingRow).extend({
    busy: z.array(z.object({ userId: Id, start: Instant, end: Instant, title: z.string().nullable() })),
  }),
  errors: { invalid_input: 'fields[].path "to": before "from" (the message says the range ends before it starts)' },
});

export const BookingExport = contract({
  name: 'calendars.bookings.export',
  input: z.object({ filter: z.enum(['upcoming', 'cancelled', 'all']).default('all'), columns: z.array(z.string()).default([]) }),
  output: z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() }),
  errors: { forbidden: 'no export in Calendars', approval_required: 'a Connected assistant: every bulk export' },
});

export const Status = z.object({ id: Id, name: z.string(), color: z.string().nullable(), builtIn: z.boolean() });

export const StatusCreate = contract({
  name: 'calendars.statuses.create',
  input: z.object({ name: z.string().trim().min(1), color: z.string().optional() }),
  output: Status,
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "name": taken' },
});

export const StatusDelete = contract({
  name: 'calendars.statuses.delete',
  input: z.object({ id: Id }),
  output: Status,
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "id": a built-in status' },
});

export const NotificationsUpdate = contract({
  name: 'calendars.notifications.update',
  input: z.object({
    calendarId: Id,
    confirmations: z.array(z.object({ channel: ChannelKind, channelAccountId: Id.optional(), from: z.string().optional(), subject: z.string().optional(), body: z.string().min(1) })),
    notifyStaff: z.boolean().default(true),
  }),
  output: z.object({ calendarId: Id, confirmations: z.array(z.object({ channel: ChannelKind, body: z.string() })), notifyStaff: z.boolean() }),
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "confirmations.<n>.body": an unknown merge field such as {{booking.colour_of_hat}} (the message names it)' },
});

export const BOOKING_FIELDS = ['{{contact.firstName}}', '{{booking.start}}', '{{booking.calendar}}', '{{booking.location}}', '{{booking.link}}'] as const;

export const RemindersSet = contract({
  name: 'calendars.reminders.set',
  input: z.object({
    calendarId: Id,
    reminders: z.array(z.object({ minutesBefore: z.number().int(), channel: ChannelKind, channelAccountId: Id.optional(), body: z.string().min(1) })),
    window: z.object({ opens: LocalTime, closes: LocalTime }).nullable(),
  }),
  output: z.object({ calendarId: Id, reminders: z.array(z.object({ minutesBefore: z.number().int(), channel: ChannelKind })), window: z.object({ opens: LocalTime, closes: LocalTime }).nullable() }),
  errors: { forbidden: MANAGE, invalid_input: 'fields[].path "reminders.<n>.minutesBefore": not before the start (the message says a reminder must come before the start)' },
});

export const Connection = z.object({
  id: Id,
  userId: Id,
  provider: z.string(),
  kind: z.enum(['calendar', 'video']),
  status: z.enum(['connected', 'broken', 'disconnected']),
  calendars: z.array(z.object({ id: z.string(), name: z.string(), blocks: z.boolean(), receivesBookings: z.boolean() })),
  lastSyncedAt: Instant.nullable(),
});

export const ConnectionApproval = contract({
  name: 'calendars.connections.approval',
  input: z.object({ provider: z.string(), kind: z.enum(['calendar', 'video']) }),
  output: z.object({ provider: z.string(), url: z.string(), state: z.string(), callbackOrigin: z.string() }),
  errors: { forbidden: 'no edit in Calendars', invalid_input: 'fields[].path "provider": no such provider of that kind, or it has no approval screen' },
});

export const ConnectionConnect = contract({
  name: 'calendars.connections.connect',
  input: z.object({ provider: z.string(), kind: z.enum(['calendar', 'video']), code: z.string(), state: z.string(), userId: Id.optional() }),
  output: Connection,
  errors: {
    forbidden: 'connecting for another User (only they can connect their own)',
    approval_required: 'an internal agent (keys and permissions)',
    invalid_input: 'fields[].path "state": a state made for another Sub-account, provider or User, or expired',
  },
});

export const ConnectionUpdate = contract({
  name: 'calendars.connections.update',
  input: z.object({ id: Id, calendars: z.array(z.object({ id: z.string(), blocks: z.boolean(), receivesBookings: z.boolean() })) }),
  output: Connection,
  errors: { forbidden: 'another User\'s connection', invalid_input: 'fields[].path "calendars": more than one receives bookings' },
});

export const ConnectionDisconnect = contract({ name: 'calendars.connections.disconnect', input: z.object({ id: Id }), output: Connection, errors: { forbidden: 'another User\'s connection' } });

export const Clash = z.object({
  id: Id,
  userId: Id,
  bookingId: Id,
  outsideEventId: z.string(),
  message: z.string(),
  fixes: z.array(z.enum(['reschedule', 'cancel', 'keep-both'])),
  status: z.enum(['open', 'resolved']),
});

export const ClashList = contract({ name: 'calendars.clashes.list', input: z.object({ status: z.enum(['open', 'resolved']).optional() }), output: z.object({ clashes: z.array(Clash) }), errors: {} });

export const ClashResolve = contract({
  name: 'calendars.clashes.resolve',
  input: z.object({ id: Id, fix: z.enum(['reschedule', 'cancel', 'keep-both']), start: Instant.optional(), local: When.local }),
  output: Clash,
  errors: { not_found: 'another User\'s clash', invalid_input: 'fields[].path "start" or "local": the new slot is taken (the clash stays open)' },
});

export const PageView = z.object({
  available: z.boolean(),
  message: z.string().nullable(),
  kind: z.enum(['calendar', 'group', 'link', 'menu']),
  timeZone: TimeZone,
  fixedTimeZone: z.boolean(),
  calendars: z.array(z.object({ id: Id, name: z.string(), durations: z.array(z.number().int()), seatsLeft: z.number().int().nullable().optional() })),
  form: z.object({ fields: z.array(FormField), consent: z.object({ wording: z.string() }).nullable() }),
  brand: z.string(),
});

export const PageGet = contract({
  name: 'calendars.pages.get',
  input: z.object({ link: z.string() }),
  output: PageView,
  errors: { not_found: 'no such page in this Brand' },
});

export const PageUpdate = contract({
  name: 'calendars.pages.update',
  input: z.object({
    calendarId: Id,
    form: z.object({ fields: z.array(FormField), consent: z.object({ wording: z.string().min(1), purpose: z.string() }).nullable() }).optional(),
    fixedTimeZone: z.boolean().optional(),
    published: z.boolean().optional(),
  }),
  output: z.object({ calendarId: Id, link: z.string(), embed: z.string(), published: z.boolean() }),
  errors: { forbidden: MANAGE },
});

export const LinkCreate = contract({
  name: 'calendars.links.create',
  input: z.object({ calendarId: Id, contactId: Id.optional(), expiresAt: Instant.optional() }),
  output: z.object({ id: Id, url: z.string(), token: z.string(), contactId: Id.nullable(), expiresAt: Instant.nullable(), usedAt: Instant.nullable() }),
  errors: { forbidden: 'no create in Calendars' },
});

export const Group = z.object({ id: Id, name: z.string(), link: z.string(), calendarIds: z.array(Id), active: z.boolean() });

export const GroupCreate = contract({
  name: 'calendars.groups.create',
  input: z.object({ name: z.string().trim().min(1), calendarIds: z.array(Id).min(1) }),
  output: Group,
  errors: { forbidden: MANAGE, not_found: 'a Calendar in another Sub-account' },
});

export const GroupUpdate = contract({
  name: 'calendars.groups.update',
  input: z.object({ id: Id, name: z.string().trim().min(1).optional(), calendarIds: z.array(Id).optional(), active: z.boolean().optional() }),
  output: Group,
  errors: { forbidden: MANAGE, not_found: 'a Calendar in another Sub-account; the group unchanged' },
});

export const Menu = z.object({
  id: Id,
  link: z.string(),
  categories: z.array(z.object({ name: z.string(), services: z.array(z.object({ calendarId: Id, price: Money, addOns: z.array(AddOn.extend({ id: Id })) })) })),
});

export const MenuUpdate = contract({
  name: 'calendars.menus.update',
  input: z.object({ categories: z.array(z.object({ name: z.string().min(1), services: z.array(z.object({ calendarId: Id, price: Money, addOns: z.array(AddOn).default([]) })) })) }),
  output: Menu,
  errors: { forbidden: MANAGE, not_found: 'a Calendar in another Sub-account' },
});

export const CALENDARS_CONTRACTS = [
  CalendarCreate, CalendarUpdate, CalendarGet, CalendarList, CalendarDuplicate, CalendarDelete, CalendarRestore, AvailabilitySet, ScheduleSet,
  ResourceCreate, ResourceUpdate, ResourceDelete, ResourceGet, ResourceList, BookingPaymentReport, SlotsList, BookingCreate, BookingGet, BookingReschedule, BookingCancel,
  BookingUpdate, BookingList, BookingExport, StatusCreate, StatusDelete, NotificationsUpdate, RemindersSet, ConnectionApproval, ConnectionConnect, ConnectionUpdate,
  ConnectionDisconnect, ClashList, ClashResolve, PageGet, PageUpdate, LinkCreate, GroupCreate, GroupUpdate, MenuUpdate,
];
