// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { uuidv7 } from '@mados/tools';
import { invalid, requireStaff, slug as slugFrom, type Place } from '@mados/record-core';
import { patternProblem } from '@mados/shared/form-fields';
import type { ClientBase } from 'pg';
import type { Assignment, BusinessHours, Form, Money, Payment, ResourceNeed, RentalOut } from './schemas.ts';
import { KINDS, type Obj } from './store.ts';
import { hoursProblem } from './time.ts';

export interface Confirmation {
  channel: string;
  channelAccountId?: string | undefined;
  from?: string | undefined;
  subject?: string | undefined;
  body: string;
}

export interface ReminderRule {
  minutesBefore: number;
  channel: string;
  channelAccountId?: string | undefined;
  body: string;
}

export interface CalendarData {
  name: string;
  timeZone: string;
  preset: 'class' | 'round-robin' | 'rental' | 'table' | null;
  durationMinutes: number;
  durations: number[];
  slotIntervalMinutes: number;
  seats: number;
  assignment: Assignment;
  resources: ResourceNeed | null;
  hours: BusinessHours | null;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  noticeMinutes: number;
  windowDays: number;
  payment: Payment | null;
  rental: RentalOut | null;
  locations: { kind: 'video' | 'phone' | 'address'; address?: string | undefined; provider?: string | undefined }[];
  selfServiceUntilHours: number | null;
  fixedTimeZone: boolean;
  form: Form;
  active: boolean;
  bindings: { key: string; kind: 'user' | 'payment-account' | 'resource'; value: string | null }[];
  published: boolean;
  confirmations: Confirmation[];
  notifyStaff: boolean;
  reminders: ReminderRule[];
  reminderWindow: { opens: string; closes: string } | null;
  cancellationMessages?: Confirmation[] | null;
  rescheduleMessages?: Confirmation[] | null;
  followUp?: { minutesAfter: number; messages: Confirmation[] } | null;
  outsideTitle?: 'calendar' | 'busy';
  maxPerDay?: number | null;
  allowGuests?: boolean;
  redirectUrl?: string | null;
  description?: string | null;
  color?: string | null;
  notifyEmails?: string[];
  product?: { id: string; name: string; price: Money } | null;
  customSlug?: string | null;
}

export type CalendarObj = Obj<CalendarData>;

export interface CalendarInput {
  name?: string | undefined;
  timeZone?: string | undefined;
  preset?: CalendarData['preset'] | undefined;
  durationMinutes?: number | undefined;
  durations?: number[] | undefined;
  slotIntervalMinutes?: number | undefined;
  seats?: number | undefined;
  assignment?: Assignment | undefined;
  resources?: ResourceNeed | null | undefined;
  hours?: BusinessHours | null | undefined;
  bufferBeforeMinutes?: number | undefined;
  bufferAfterMinutes?: number | undefined;
  noticeMinutes?: number | undefined;
  windowDays?: number | undefined;
  payment?: Payment | null | undefined;
  rental?: { perHour: Money; perDay: Money | null; addOns: { id?: string | undefined; name: string; price: Money; extraMinutes: number }[] } | null | undefined;
  locations?: CalendarData['locations'] | undefined;
  selfServiceUntilHours?: number | null | undefined;
  fixedTimeZone?: boolean | undefined;
  form?: Form | undefined;
  active?: boolean | undefined;
  outsideTitle?: 'calendar' | 'busy' | undefined;
  maxPerDay?: number | null | undefined;
  allowGuests?: boolean | undefined;
  redirectUrl?: string | null | undefined;
  description?: string | null | undefined;
  color?: string | null | undefined;
}

export const DEFAULT_CONFIRMATION: Confirmation = {
  channel: 'email',
  subject: 'Booked: {{booking.calendar}}',
  body: 'You are booked for {{booking.calendar}} on {{booking.start}}. To change the time or cancel, use this link: {{booking.manageLink}}',
};

export function defaults(name: string, timeZone: string): CalendarData {
  return {
    name,
    timeZone,
    preset: null,
    durationMinutes: 30,
    durations: [],
    slotIntervalMinutes: 30,
    seats: 1,
    assignment: { mode: 'one', userIds: [], bookerPicks: false },
    resources: null,
    hours: null,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    noticeMinutes: 0,
    windowDays: 60,
    payment: null,
    rental: null,
    locations: [],
    selfServiceUntilHours: null,
    fixedTimeZone: false,
    form: { fields: [], consent: null },
    active: true,
    bindings: [],
    published: true,
    confirmations: [{ ...DEFAULT_CONFIRMATION }],
    notifyStaff: true,
    reminders: [],
    reminderWindow: null,
  };
}

function presetOptions(preset: CalendarData['preset'], current: CalendarData): Partial<CalendarData> {
  switch (preset) {
    case 'class':
      return { seats: current.seats > 1 ? current.seats : 10 };
    case 'round-robin':
      return { assignment: { ...current.assignment, mode: 'round-robin' } };
    case 'rental':
      return { durationMinutes: 60, slotIntervalMinutes: 60 };
    case 'table':
      return { seats: current.seats > 1 ? current.seats : 4, durationMinutes: 90 };
    default:
      return {};
  }
}

export async function applyOptions(db: ClientBase, place: Place, current: CalendarData, input: CalendarInput): Promise<CalendarData> {
  let next: CalendarData = { ...current };
  if (input.preset !== undefined && input.preset !== current.preset) next = { ...next, ...presetOptions(input.preset, next), preset: input.preset };
  const set = <K extends keyof CalendarData>(key: K, value: CalendarData[K] | undefined) => {
    if (value !== undefined) next[key] = value;
  };
  set('name', input.name?.trim());
  set('timeZone', input.timeZone);
  set('durationMinutes', input.durationMinutes);
  if (input.durationMinutes !== undefined && input.slotIntervalMinutes === undefined && current.slotIntervalMinutes === current.durationMinutes) {
    next.slotIntervalMinutes = input.durationMinutes;
  }
  set('durations', input.durations);
  set('slotIntervalMinutes', input.slotIntervalMinutes);
  set('seats', input.seats);
  if (input.assignment !== undefined) next.assignment = { mode: input.assignment.mode, userIds: [...new Set(input.assignment.userIds)], bookerPicks: input.assignment.bookerPicks };
  set('resources', input.resources);
  set('hours', input.hours);
  set('bufferBeforeMinutes', input.bufferBeforeMinutes);
  set('bufferAfterMinutes', input.bufferAfterMinutes);
  set('noticeMinutes', input.noticeMinutes);
  set('windowDays', input.windowDays);
  set('payment', input.payment);
  if (input.rental !== undefined) {
    next.rental =
      input.rental === null
        ? null
        : {
            perHour: input.rental.perHour,
            perDay: input.rental.perDay,
            addOns: input.rental.addOns.map((a) => ({ id: a.id ?? current.rental?.addOns.find((o) => o.name === a.name)?.id ?? uuidv7(), name: a.name, price: a.price, extraMinutes: a.extraMinutes })),
          };
  }
  set('locations', input.locations);
  set('selfServiceUntilHours', input.selfServiceUntilHours);
  set('fixedTimeZone', input.fixedTimeZone);
  set('form', input.form);
  set('active', input.active);
  set('outsideTitle', input.outsideTitle);
  if (input.maxPerDay !== undefined) next.maxPerDay = input.maxPerDay;
  if (input.allowGuests !== undefined && input.allowGuests !== (current.allowGuests ?? true)) next.allowGuests = input.allowGuests;
  if (input.redirectUrl !== undefined && input.redirectUrl !== (current.redirectUrl ?? null)) next.redirectUrl = input.redirectUrl;
  if (input.description !== undefined) next.description = input.description === null || input.description === '' ? null : input.description;
  if (input.color !== undefined) next.color = input.color === null || input.color === '' ? null : input.color;
  await check(db, place, next);
  return next;
}

async function check(db: ClientBase, place: Place, data: CalendarData): Promise<void> {
  if (data.hours) {
    const problem = hoursProblem(data.hours, 'hours');
    if (problem) throw invalid(problem.path, problem.message);
  }
  for (const [i, userId] of data.assignment.userIds.entries()) await requireStaff(db, place, userId, `assignment.userIds.${i}`);
  if (data.resources) {
    for (const [i, id] of data.resources.resourceIds.entries()) {
      const found = await db.query(
        `SELECT 1 FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = $4 AND deleted_at IS NULL`,
        [place.subAccountId, place.accountId, KINDS.resource, id],
      );
      if (found.rowCount === 0) throw invalid(`resources.resourceIds.${i}`, 'No such Resource in this Sub-account.');
    }
  }
  if (data.payment?.deposit && data.payment.price && data.payment.deposit.currency !== data.payment.price.currency) {
    throw invalid('payment.deposit', 'The deposit must be in the same currency as the price.');
  }
  if (data.rental) {
    if (data.rental.perDay && data.rental.perDay.currency !== data.rental.perHour.currency) throw invalid('rental.perDay', 'The day price must be in the same currency as the hour price.');
    checkAddOnCurrency(data.rental.addOns, data.rental.perHour.currency, 'rental.addOns');
  }
  for (const [i, location] of data.locations.entries()) {
    if (location.kind === 'address' && !location.address?.trim()) throw invalid(`locations.${i}.address`, 'Give the address people meet at.');
  }
  checkForm(data.form);
}

export function checkAddOnCurrency(addOns: readonly { price: { currency: string } }[], currency: string, path: string): void {
  for (const [i, a] of addOns.entries()) {
    if (a.price.currency !== currency) throw invalid(`${path}.${i}.price`, `Each add-on must be in the same currency as the price it adds to (${currency}).`);
  }
}

export function checkForm(form: Form): void {
  const keys = new Set<string>();
  for (const [i, field] of form.fields.entries()) {
    if (keys.has(field.key)) throw invalid(`form.fields.${i}.key`, `The form already has a field with the key ${field.key}.`);
    keys.add(field.key);
    const badPattern = field.pattern === undefined ? null : patternProblem(field.pattern);
    if (badPattern !== null) throw invalid(`form.fields.${i}.pattern`, badPattern);
  }
}

export function calendarOut(obj: CalendarObj) {
  const d = obj.data;
  return {
    id: obj.id,
    name: d.name,
    link: pageLink(obj.slug ?? ''),
    timeZone: d.timeZone,
    preset: d.preset,
    durationMinutes: d.durationMinutes,
    durations: durationsOf(d),
    slotIntervalMinutes: d.slotIntervalMinutes,
    seats: d.seats,
    assignment: d.assignment,
    resources: d.resources,
    hours: d.hours,
    bufferBeforeMinutes: d.bufferBeforeMinutes,
    bufferAfterMinutes: d.bufferAfterMinutes,
    noticeMinutes: d.noticeMinutes,
    windowDays: d.windowDays,
    payment: d.payment,
    rental: d.rental,
    locations: d.locations,
    selfServiceUntilHours: d.selfServiceUntilHours,
    fixedTimeZone: d.fixedTimeZone,
    form: d.form,
    active: d.active,
    bindings: d.bindings,
    confirmations: d.confirmations.map((c) => ({ channel: c.channel, channelAccountId: c.channelAccountId ?? null, from: c.from ?? null, subject: c.subject ?? null, body: c.body })),
    notifyStaff: d.notifyStaff,
    reminders: d.reminders.map((r) => ({ minutesBefore: r.minutesBefore, channel: r.channel, channelAccountId: r.channelAccountId ?? null, body: r.body })),
    reminderWindow: d.reminderWindow,
    cancellationMessages: d.cancellationMessages ? d.cancellationMessages.map(messageOut) : null,
    rescheduleMessages: d.rescheduleMessages ? d.rescheduleMessages.map(messageOut) : null,
    followUp: d.followUp ? { minutesAfter: d.followUp.minutesAfter, messages: d.followUp.messages.map(messageOut) } : null,
    outsideTitle: d.outsideTitle ?? 'calendar',
    maxPerDay: d.maxPerDay ?? null,
    allowGuests: d.allowGuests ?? true,
    redirectUrl: d.redirectUrl ?? null,
    description: d.description ?? null,
    color: d.color ?? null,
    published: d.published,
    notifyEmails: d.notifyEmails ?? [],
    product: d.product ?? null,
    customSlug: d.customSlug ?? null,
    deletedAt: obj.deletedAt === null ? null : obj.deletedAt.toISOString(),
  };
}

export function messageOut(c: Confirmation) {
  return { channel: c.channel, channelAccountId: c.channelAccountId ?? null, from: c.from ?? null, subject: c.subject ?? null, body: c.body };
}

export function durationsOf(d: Pick<CalendarData, 'durationMinutes' | 'durations'>): number[] {
  return [...new Set([d.durationMinutes, ...d.durations])];
}

export function embedCode(url: string, name: string): string {
  const title = name.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<iframe src="${url}?embed=1" title="${title}" style="width:100%;min-height:640px;border:0"></iframe>`;
}

export function pageLink(slug: string): string {
  return `/book/${slug}`;
}

export function customSlugProblem(slug: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug)) return 'A custom link is 3 to 61 lower-case letters, digits and dashes, starting with a letter or digit.';
  if (slug === 'details' || slug === 'manage' || isPageToken(slug)) return 'This name is kept for the booking pages themselves. Pick another.';
  return null;
}

export function readableSlug(name: string): string | null {
  const wanted = slugFrom(name).slice(0, 60).replace(/-+$/, '');
  return customSlugProblem(wanted) === null ? wanted : null;
}

export function isPageToken(slug: string): boolean {
  return /^[a-z]-[a-z0-9]{8,40}$/.test(slug);
}

export function slugOf(link: string): string {
  const path = link.split(/[?#]/)[0] ?? '';
  return path.split('/').filter(Boolean).at(-1) ?? '';
}
