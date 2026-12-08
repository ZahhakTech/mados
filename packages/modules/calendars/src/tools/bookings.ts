// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { addPublicToken, databaseNow } from '@mados/db';
import {
  EXAMPLE_ID,
  PRINCIPALS,
  lockRecords,
  holdRecords,
  ownerPartnersOf,
  findRecords,
  RECORD_DATA,
  addOwnedFile,
  actingUser,
  dbOf,
  changed,
  forbidden,
  hiddenKeys,
  addLinks,
  linkSnapshot,
  linksToKind,
  removeLinks,
  requireKindRight,
  standardLinkLabel,
  standardValues,
  inputKey,
  jsonParam,
  filterEnv,
  queryRecords,
  readPosition,
  writeListPosition,
  holdsJson,
  invalid,
  loadFields,
  mayDo,
  notFound,
  placeOf,
  plural,
  recordTool,
  requireStaff,
  rows,
  kept,
  phoneCountry,
  placeLocale,
  visibleRecord,
  type FilePut,
  toCsv,
  type Place,
} from '@mados/record-core';
import { contactZone, examplePhone, normalisePhone } from '@mados/shared/phone';
import { daysThenHours } from '@mados/shared/local-time';
import { answerProblems } from '@mados/shared/form-fields';
import { addressAnswer, normaliseEmail, own, postalAddressOf } from '@mados/shared';
import { ToolError, VISITOR_SENDS, countVisitorSends, platformField, proofSecret, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import {
  LIVE,
  NOT_TRASHED,
  byHandTeam,
  calendarOpen,
  fits,
  narrowedBy,
  outsideBusy,
  occurrenceOf,
  occurrencesOf,
  occurrencesRead,
  SERIES_STATUSES,
  seriesStatusAt,
  onGrid,
  poolOf,
  roundRobinOrder,
  seriesOccurrences,
  settingFor,
  segmentAt,
  withSegment,
  slots,
  teamsOf,
  type Occurrence,
  type OccurrenceRead,
  type SeriesException,
  type Fit,
  type Refusal,
  type SeriesRule,
  type Setting,
  type Team,
} from '../availability.ts';
import { durationsOf, pageLink, type CalendarData, type CalendarObj } from '../calendar.ts';
import {
  BOOKING_COLUMNS,
  bookingTrashed,
  erasedAmong,
  COUNTED_START,
  FACTS_PER_OCCURRENCE,
  outsideChanged,
  occurrenceOut,
  BOOKING_KIND,
  bookingOutAt,
  type BookingOrigin,
  BOOKING_OPPORTUNITY_LABEL,
  OPPORTUNITY_KIND,
  keepReminderEvents,
  loadBookings,
  withOpportunities,
  type BookingSource,
  logBooking,
  manageLink,
  notesOf,
  occurrencesOut,
  remindersFor,
  dropPassed,
  keepLink,
  removeReminders,
  seriesEnd,
  seriesSpan,
  bookingsTaken,
  takeUnderContact,
  visibleBooking,
  visibleOnly,
  tellsChanges,
  tellsContact,
  visitManageLink,
  withNotices,
  type BookingRow,
} from '../booking.ts';
import {
  Booking,
  BookingToVisitor,
  BookingToVisitorWithOccurrences,
  BookingWithOccurrences,
  EmailAddress,
  Id,
  Instant,
  LocalDate,
  LocalStart,
  LocalTime,
  LocalWhen,
  HoursNarrowed,
  Person,
  Recurrence,
  SETTABLE_STATUSES,
  SeriesScope,
  Slot,
  TimeZone,
  TypedPhone,
  When,
  listParam,
  type KeptBookedAs,
  type BookingLine,
  type BookingLocation,
  Money,
  type PaymentState,
} from '../schemas.ts';
import { CALENDAR_TOKEN, KINDS, PAGE_TOKEN, getObject, insertObject, listObjects, lockKeys, logObject, saveObject, type Obj, sameValue } from '../store.ts';
import { unparkWhen } from '../sync.ts';
import { DAY, MINUTE, addDays, daysBetween, label, localOf, resolveLocal, ruleProblem, spoken } from '../time.ts';
import { CALENDARS } from './calendars.ts';
import { addOnsOf, findLink, isVisitor, linkProblem, selfService, menuOf, passOn, pickAddOns, startOf, toVisitor, type LinkData } from './common.ts';
import { recheckClashesElsewhere } from './elsewhere.ts';
import { FOLLOW_UP_DUE, planConfirmation } from './confirmations.ts';
import { cancelEvents, scheduleEvent } from '@mados/engine';

const VERIFY_USE = 'live-ai-agents.verify.use';
const CLOSE_CHECKOUT = 'payments.checkouts.close';
const PAYING_TOOLS = ['payments.checkouts.complete', 'payments.checkout-pages.checked', 'payments.events.receive', 'payments.orders.mark-paid', 'payments.orders.mark-unpaid'];
const LOOK_TOOL = 'payments.charges.look';
const PAID_RAISERS: readonly string[] = ['visitor', 'provider', 'system'];
const REFUND_LOOK_TOOL = 'payments.refunds.look';

async function requireVerified(context: ToolContext, booking: { contact_id: string | null; made_by_agent?: string | null; created_at?: Date }, code: string | undefined, action: { tool: string; input: Record<string, unknown> }): Promise<'placed-call' | null> {
  const { contactProven, talkingTo, principal } = context.tenant;
  if (contactProven !== undefined && talkingTo !== undefined && booking.contact_id === talkingTo) return contactProven === 'placed-call' ? 'placed-call' : null;
  const own = booking.made_by_agent === principal.id && talkingTo !== undefined && booking.contact_id === talkingTo && booking.created_at !== undefined && context.now() - booking.created_at.getTime() < 3_600_000;
  if (own) return null;
  const refused = 'A Live AI agent changes a booking only after the customer enters a one-time code sent to the number or email on file for this change.';
  if (code === undefined) throw new ToolError({ code: 'forbidden', message: refused });
  const used = await context.tools.call(VERIFY_USE, { code, action });
  if (!used.ok) throw new ToolError({ code: 'forbidden', message: `${refused} ${used.error.message}` });
  return null;
}
const AGENT_VISITORS = [...PRINCIPALS, 'visitor', 'live-ai-agent'] as const;

function visitorToken(input: { calendarId: string; linkToken?: string | undefined }) {
  return input.linkToken !== undefined ? { kind: PAGE_TOKEN, value: input.linkToken } : { kind: CALENDAR_TOKEN, value: input.calendarId };
}

export async function setting_(context: ToolContext, ...args: Parameters<typeof settingFor>): Promise<Setting> {
  const setting = await settingFor(...args);
  return { ...setting, window: selfService(context) };
}

export function byHandFor(context: ToolContext, setting: Setting): Setting {
  return selfService(context) ? setting : { ...setting, byHand: true };
}

function slotTeams(context: ToolContext, cal: CalendarObj, setting: Setting, teams: readonly Team[], times: readonly { start: number; end: number }[], seats: number, path: string, keeps = ''): Team[] {
  if (!selfService(context)) return [...teams];
  const offered = teams.filter((t) => times.every((o) => onGrid(setting, t, o.start)));
  if (offered.length > 0) return offered;
  const first = teams[0] ?? { userIds: [], resourceIds: [] };
  for (const o of times) {
    const fit = fits(setting, first, o.start, o.end, seats);
    if (fit.why === 'hours' || fit.why === 'notice' || fit.why === 'window') throw refused(setting, fit, o.start, o.end, path, keeps);
  }
  throw invalid(path, `That start is not one of this Calendar's slots, which start every ${plural(cal.data.slotIntervalMinutes, 'minute')}.${keeps}`);
}
const MAX_SLOT_DAYS = 62;

async function bookableCalendar(context: ToolContext, db: ClientBase, place: Place, id: string, options: { staffMayBookOff?: boolean; linked?: boolean } = {}): Promise<CalendarObj> {
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, id);
  const visitor = selfService(context);
  if ((!cal.data.active && (visitor || !options.staffMayBookOff)) || (visitor && !cal.data.published && options.linked !== true)) throw notFound();
  return cal;
}

async function recipientOf(context: ToolContext, contactId: string, typed: { firstName?: string; phone?: string } = {}): Promise<{ firstName: string; zone: string | null }> {
  if (isVisitor(context)) return { firstName: typed.firstName ?? '', zone: contactZone(typed, context.now()) };
  const read = await context.tools.call('contacts.get', { id: contactId });
  if (!read.ok) return { firstName: typed.firstName ?? '', zone: contactZone(typed, context.now()) };
  const contact = read.data as { firstName?: string | null; timeZone?: string | null; phone?: string | null };
  return { firstName: typed.firstName || (contact.firstName ?? ''), zone: contactZone(contact, context.now()) };
}

const guestSender = (context: ToolContext): string | undefined | null =>
  isVisitor(context) ? undefined : context.tenant.principal.kind === 'live-ai-agent' ? `contact:${context.tenant.talkingTo ?? context.tenant.principal.id}` : null;

async function guestsBesidesBooker(context: ToolContext, contactId: string | null, typed: string | undefined, guests: readonly { name: string; email: string }[]): Promise<{ name: string; email: string }[]> {
  if (guests.length === 0) return [];
  const address = (email: string) => email.trim().toLowerCase();
  const own = new Set<string>(typed === undefined ? [] : [address(typed)]);
  if (contactId !== null && !isVisitor(context)) {
    const read = await context.tools.call('contacts.get', { id: contactId });
    const email = read.ok ? (read.data as { email?: string | null }).email : null;
    if (email) own.add(address(email));
  }
  return guests.filter((g) => !own.has(address(g.email)));
}

async function ownZone(context: ToolContext): Promise<string> {
  if (actingUser(context.tenant) === null) return 'UTC';
  const read = await context.tools.call('users.preferences.get', {});
  return read.ok ? ((read.data as { timeZone?: string }).timeZone ?? 'UTC') : 'UTC';
}

async function usableLink(db: ClientBase, place: Place, token: string, calendarId: string, now: number, onProblem: (message: string) => ToolError): Promise<Obj<LinkData>> {
  const link = await findLink(db, place, token);
  if (!link || link.data.calendarId !== calendarId) throw onProblem('This link no longer works.');
  const problem = linkProblem(link, now);
  if (problem) throw onProblem(problem);
  return link;
}

function slotOut(cal: CalendarData, found: { start: number; end: number; team: Team; seatsLeft: number | null }, zone: string) {
  const local = localOf(found.start, zone);
  const decided = cal.assignment.mode !== 'round-robin' || found.team.userIds.length === 0 ? found.team.userIds : [];
  return {
    start: new Date(found.start).toISOString(),
    end: new Date(found.end).toISOString(),
    local: { date: local.date, time: local.time, offset: local.offset },
    label: label(found.start, zone),
    seatsLeft: found.seatsLeft,
    userIds: decided,
    resourceIds: found.team.resourceIds,
  };
}

const WHY: Record<Refusal, string> = {
  hours: 'That time is outside the hours this Calendar is open.',
  notice: 'That time is too soon: the Calendar needs more notice.',
  window: 'That time is too far ahead to book yet.',
  busy: 'That time is taken.',
  full: 'That time is full: no seats are left.',
  seats: 'Not enough seats are left then.',
  day: 'That day is fully booked: pick another day.',
};

const FIND_FREE = ' Find a free time with calendars.slots.list.';

const OUTCOME_STATUSES: readonly string[] = ['showed', 'no-show'];

function namedOccurrence(row: BookingRow, occurrenceDate: string): OccurrenceRead {
  if (!row.recurrence) throw invalid('occurrenceDate', 'Only a series has occurrences.');
  const found = occurrenceOf(row, occurrenceDate);
  if (!found) throw invalid('occurrenceDate', `The series has no occurrence on ${occurrenceDate}.`);
  return found;
}

const SeriesInput = Recurrence.extend({ count: z.number().int().positive().max(200).optional(), until: LocalDate.optional() });

function seriesRuleOf(r: z.output<typeof SeriesInput>, exceptDates: readonly string[] | undefined, start: number, end: number): SeriesRule {
  return {
    rule: r.rule,
    timeZone: r.timeZone,
    startsOn: r.startsOn,
    startsAt: r.startsAt ?? localOf(start, r.timeZone).time,
    count: r.count,
    until: r.until,
    exceptDates: [...(exceptDates ?? [])],
    durationMinutes: Math.round((end - start) / MINUTE),
  };
}

function clashes(loose: Setting, teams: readonly Team[], o: { start: number; end: number }, seats: number): boolean {
  return !teams.some((t) => fits(loose, t, o.start, o.end, seats).ok);
}

export function withEntry(
  row: Pick<BookingRow, 'exceptions'>,
  originalDate: string,
  change: { state?: SeriesException['state']; start?: string | null; end?: string | null; status?: string | null; reschedules?: number },
): SeriesException[] {
  const { status, ...placed } = change;
  const next: SeriesException = { originalDate, state: 'kept', start: null, end: null, ...row.exceptions.find((e) => e.originalDate === originalDate), ...placed };
  if (status === null) delete next.status;
  else if (status !== undefined) next.status = status;
  if (next.state === 'kept' && next.status === undefined && (next.reschedules ?? 0) === 0) return row.exceptions.filter((e) => e.originalDate !== originalDate);
  return row.exceptions.some((e) => e.originalDate === originalDate) ? row.exceptions.map((e) => (e.originalDate === originalDate ? next : e)) : [...row.exceptions, next];
}

function keepsTime(context: ToolContext, what: 'booking' | 'occurrence' | 'series' | 'visit'): string {
  const picks = !isVisitor(context) && context.tenant.principal.kind !== 'live-ai-agent';
  return ` The ${what} keeps its time.${picks ? FIND_FREE : ''}`;
}

const MEMBERS_OFF = 'That time is outside the weekly hours of who this Calendar books, though the Calendar is open then.';

export function refused(setting: Setting, fit: Fit, start: number, end: number, path: string, keeps = ''): ToolError {
  if (fit.why === 'seats' && fit.seatsLeft !== null) return invalid('seats', `Only ${plural(fit.seatsLeft, 'seat')} ${fit.seatsLeft === 1 ? 'is' : 'are'} left then.${keeps}`);
  const why = fit.why === 'hours' && calendarOpen(setting, start, end) ? MEMBERS_OFF : WHY[fit.why ?? 'busy'];
  return invalid(path, `${why}${keeps}`);
}

export function forService(name: string, error: ToolError): ToolError {
  const message = `${name}: ${error.body.message}`;
  return new ToolError({ ...error.body, message, ...(error.body.fields === undefined ? {} : { fields: error.body.fields.map((f) => ({ ...f, message })) }) });
}

const NO_ONE_FREE = 'No one who takes these bookings is free then.';

function refusal(setting: Setting, teams: readonly Team[], start: number, end: number, seats: number, path: string, roundRobin: boolean, keeps = ''): ToolError {
  const first = teams[0] ?? { userIds: [], resourceIds: [] };
  const fit = fits(setting, first, start, end, seats);
  if (roundRobin && teams.length > 1 && (fit.why === 'busy' || fit.why === null)) return invalid(path, `${NO_ONE_FREE}${keeps}`);
  return refused(setting, fit, start, end, path, keeps);
}

function takenRefusal(cal: CalendarObj, teams: readonly Team[], path: string, roundRobin: boolean): ToolError {
  if (roundRobin && teams.length > 1) return invalid(path, NO_ONE_FREE);
  return invalid(path, cal.data.seats > 1 ? WHY.full : WHY.busy);
}

function takenOnMove(context: ToolContext, cal: CalendarObj, path: string, keeps: string): (() => ToolError) | undefined {
  return isVisitor(context) ? () => invalid(path, `${cal.data.seats > 1 ? WHY.full : WHY.busy}${keeps}`) : undefined;
}

function narrowedOut(narrowed: Team): z.output<typeof HoursNarrowed> {
  const count = narrowed.userIds.length + narrowed.resourceIds.length;
  if (count === 0) return null;
  const who = [narrowed.userIds.length ? plural(narrowed.userIds.length, 'User') : '', narrowed.resourceIds.length ? plural(narrowed.resourceIds.length, 'Resource') : ''].filter(Boolean).join(' and ');
  return {
    userIds: narrowed.userIds,
    resourceIds: narrowed.resourceIds,
    note: `Part of the time this Calendar is open is outside the weekly hours of ${who} it books, so no slot is offered then.`,
  };
}

const money = (amountMicros: number, currency: string): Money => ({ amountMicros, currency });

function rentalLines(cal: CalendarData, start: number, end: number, zone: string): BookingLine[] {
  const rental = cal.rental;
  if (!rental) return [];
  const { days, hours: rest } = daysThenHours(start, end, zone, Boolean(rental.perDay));
  const amount = days * (rental.perDay?.amountMicros ?? 0) + rest * rental.perHour.amountMicros;
  const words = [days ? plural(days, 'day') : '', rest ? plural(rest, 'hour') : ''].filter(Boolean).join(' and ');
  return [{ kind: 'rental', name: `${cal.name}: ${words}`, amount: money(amount, rental.perHour.currency) }];
}

const LINE_PATH: Record<BookingLine['kind'], string> = { rental: 'calendarId', service: 'services', 'add-on': 'addOnIds', product: 'productIds', fee: 'calendarId' };

function totalOf(lines: readonly BookingLine[]): Money | null {
  const first = lines[0];
  if (!first) return null;
  const other = lines.find((line) => line.amount.currency !== first.amount.currency);
  if (other) throw invalid(LINE_PATH[other.kind], `${other.name} is priced in ${other.amount.currency}, but this booking is in ${first.amount.currency}; a booking's prices must all be in one currency.`);
  return money(
    lines.reduce((sum, line) => sum + line.amount.amountMicros, 0),
    first.amount.currency,
  );
}

export const NO_PAYMENT: PaymentState = { status: 'none', paymentAccountId: null, paymentIds: [], paid: null, due: null, refunded: null };

function bookedAsOf(input: Pick<CreateInput, 'contactId' | 'person'>, link: Obj<LinkData> | null): KeptBookedAs | null {
  if (link?.data.contactId || input.contactId !== undefined || input.person === undefined) return null;
  const lastName = input.person.lastName?.trim() ?? '';
  const email = input.person.email === undefined ? null : normaliseEmail(input.person.email);
  return { firstName: input.person.firstName.trim(), lastName: lastName === '' ? null : lastName, ...(email === null ? {} : { email }) };
}

interface CreateInput {
  calendarId: string;
  contactId?: string | undefined;
  person?: z.output<typeof Person> | undefined;
  start?: string | undefined;
  local?: { date: string; time: string; offset?: string | undefined } | undefined;
  timeZone?: string | undefined;
  durationMinutes?: number | undefined;
  end?: string | undefined;
  endLocal?: { date: string; time: string } | undefined;
  seats: number;
  guests: { name: string; email: string }[];
  userId?: string | undefined;
  recurrence?: (z.output<typeof Recurrence> & { count?: number | undefined; until?: string | undefined }) | undefined;
  exceptDates?: string[] | undefined;
  services?: { calendarId: string; addOnIds: string[] }[] | undefined;
  addOnIds?: string[] | undefined;
  productIds?: string[] | undefined;
  location?: { kind: 'video' | 'phone' | 'address'; phone?: string | undefined } | undefined;
  answers?: Record<string, unknown> | undefined;
  consent?: boolean | undefined;
  linkToken?: string | undefined;
  pay?: 'full' | 'deposit' | undefined;
  source?: 'booking-page' | 'embed' | undefined;
  opportunityId?: string | undefined;
  title?: string | undefined;
}

export function bookedFrom(context: ToolContext, asked: 'booking-page' | 'embed' | undefined): BookingSource {
  switch (context.tenant.principal.kind) {
    case 'visitor':
      return asked === 'embed' ? 'embed' : 'booking-page';
    case 'member':
      return 'client-portal';
    case 'live-ai-agent':
    case 'connected-assistant':
    case 'in-app-assistant':
    case 'routine':
      return 'ai-agent';
    case 'workflow':
      return 'workflow';
    case 'app':
      return 'app';
    default:
      return 'staff';
  }
}

export interface BookingDeps {
  files: FilePut;
  origin: BookingOrigin;
  now: () => number;
}

export const BOOKING_TOKEN = 'calendars.booking';

export function bookingTools(deps: BookingDeps): AnyTool[] {
  const slotsList = recordTool({
    name: 'calendars.slots.list',
    title: 'List open slots',
    description:
      "Use this to find open times on a Calendar (id from calendars_list) between two dates, before booking with calendars_bookings_create. Returns each slot's start in the booker's time zone, the seats left and who would be booked.",
    input: z.object({
      calendarId: Id,
      from: LocalDate,
      to: LocalDate,
      timeZone: TimeZone.optional().describe("The booker's time zone, which slots are given in (the Calendar's when absent); a Calendar with a fixed zone always uses its own."),
      durationMinutes: z.coerce.number().int().positive().max(10_080).optional(),
      seats: z.coerce.number().int().positive().optional(),
      userId: Id.optional(),
      serviceIds: listParam(Id).optional().describe('Further Calendars booked back to back after this one (a visit): only starts where they all fit are listed.'),
      addOnIds: listParam(Id).optional().describe('Add-ons, which lengthen each slot.'),
      serviceAddOns: listParam(jsonParam(z.object({ calendarId: Id, addOnIds: z.array(Id).max(50) })))
        .optional()
        .describe("A visit's add-ons by service, as calendars_bookings_create's services take them: each lengthens its own service, so one add-on two services share counts once for each it is picked under."),
      linkToken: z.string().max(100).optional(),
    }),
    output: z.object({ timeZone: z.string(), slots: z.array(Slot), narrowedBy: HoursNarrowed }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: AGENT_VISITORS,
    visitor: { token: (input) => visitorToken(input) },
    examples: [{ calendarId: EXAMPLE_ID, from: '2027-06-15', to: '2027-06-15' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      const link = input.linkToken === undefined ? null : await usableLink(db, place, input.linkToken, input.calendarId, now, (message) => new ToolError({ code: 'not_found', message }));
      const cal = await bookableCalendar(context, db, place, input.calendarId, { linked: link !== null });
      const zone = cal.data.fixedTimeZone ? cal.data.timeZone : (input.timeZone ?? cal.data.timeZone);
      if (input.to < input.from) throw invalid('to', 'The range ends before it starts.');
      if (daysBetween(input.from, input.to) > MAX_SLOT_DAYS) throw invalid('to', `List at most ${MAX_SLOT_DAYS} days at a time.`);
      const from = resolveLocal(input.from, '00:00', zone).at;
      const to = resolveLocal(addDays(input.to, 1), '00:00', zone).at;
      const menu = input.addOnIds?.length || input.serviceIds?.length || input.serviceAddOns?.length ? await menuOf(db, place) : null;
      const services = (input.serviceIds ?? []).filter((id) => id !== cal.id);
      const own = addOnsOf(cal.data, cal.id, menu);
      const laterAddOns = new Map<string, number>();
      const ownIds: string[] = [];
      for (const [i, entry] of (input.serviceAddOns ?? []).entries()) {
        if (entry.calendarId === cal.id) {
          pickAddOns(own, entry.addOnIds, `serviceAddOns.${i}.addOnIds`);
          for (const id of entry.addOnIds) ownIds.push(id);
          continue;
        }
        if (!services.includes(entry.calendarId)) throw invalid(`serviceAddOns.${i}.calendarId`, 'That service is not part of this visit: name it in serviceIds too.');
        const theirs = menu?.data.categories.flatMap((c) => c.services).find((s) => s.calendarId === entry.calendarId)?.addOns ?? [];
        const picked = pickAddOns(theirs, entry.addOnIds, `serviceAddOns.${i}.addOnIds`);
        laterAddOns.set(entry.calendarId, (laterAddOns.get(entry.calendarId) ?? 0) + picked.reduce((n, a) => n + a.extraMinutes, 0));
      }
      for (const addOnId of input.addOnIds ?? []) {
        const later = own.some((a) => a.id === addOnId) ? undefined : services.find((id) => menu?.data.categories.some((c) => c.services.some((s) => s.calendarId === id && s.addOns.some((a) => a.id === addOnId))));
        if (later === undefined) ownIds.push(addOnId);
        else laterAddOns.set(later, (laterAddOns.get(later) ?? 0) + (menu?.data.categories.flatMap((c) => c.services).find((s) => s.calendarId === later)?.addOns.find((a) => a.id === addOnId)?.extraMinutes ?? 0));
      }
      const extra = pickAddOns(own, ownIds, 'addOnIds').reduce((n, a) => n + a.extraMinutes, 0);
      const minutes = (input.durationMinutes ?? cal.data.durationMinutes) + extra;
      if (input.userId !== undefined && !cal.data.assignment.userIds.includes(input.userId)) throw invalid('userId', 'That User does not take bookings on this Calendar.');
      const setting = await setting_(context, db, place, cal.id, cal.data, from, to, now);
      const teams = teamsOf(cal.data, input.userId ?? null);
      let found = slots(setting, teams, from, to, minutes, input.seats ?? 1);
      if (services.length) {
        const later: { cal: CalendarObj; setting: Setting; minutes: number }[] = [];
        for (const id of services) {
          const next = await bookableCalendar(context, db, place, id);
          later.push({ cal: next, setting: await setting_(context, db, place, next.id, next.data, from, to + DAY, now), minutes: next.data.durationMinutes + (laterAddOns.get(id) ?? 0) });
        }
        found = found.filter((slot) => {
          let at = slot.end;
          for (const s of later) {
            if (!teamsOf(s.cal.data, null).some((team) => fits(s.setting, team, at, at + s.minutes * MINUTE, 1).ok)) return false;
            at += s.minutes * MINUTE;
          }
          return true;
        });
      }
      return { timeZone: zone, slots: found.map((slot) => slotOut(cal.data, slot, zone)), narrowedBy: narrowedOut(narrowedBy(setting, teams, from, to)) };
    },
  });

  const create = recordTool({
    name: 'calendars.bookings.create',
    notShownOnce: ['selfService', 'visit.selfService'] ,
    title: 'Book',
    description:
      "Use this to book a Contact (id from contacts_list) on a Calendar at a start calendars_slots_list offers; a time no longer free is refused. The Contact gets the Calendar's confirmation, and on a paid Calendar the price is left due. A series' answer lists the reminders of its first 10 occurrences; calendars_bookings_get has them all.",
    input: z.object({
      calendarId: Id,
      contactId: Id.optional(),
      person: Person.optional(),
      ...When,
      durationMinutes: z.number().int().positive().max(10_080).optional(),
      end: Instant.optional(),
      endLocal: z.object({ date: LocalDate, time: LocalTime }).optional(),
      seats: z.number().int().positive().max(10_000).default(1),
      guests: z.array(z.object({ name: z.string().max(200), email: EmailAddress })).max(50).default([]),
      userId: Id.optional(),
      recurrence: SeriesInput.optional(),
      exceptDates: z.array(LocalDate).optional(),
      services: z.array(z.object({ calendarId: Id, addOnIds: z.array(Id).default([]) })).max(10).optional(),
      addOnIds: z.array(Id).optional(),
      productIds: z.array(Id).optional(),
      location: z.object({ kind: z.enum(['video', 'phone', 'address']), phone: TypedPhone.optional() }).optional(),
      answers: z.record(z.string(), z.unknown()).optional(),
      opportunityId: Id.optional().describe('The Opportunity (id from opportunities_list) this appointment is for: the two are linked, and the Opportunity lists it.'),
      title: z.string().trim().min(1).max(200).optional().describe("The appointment's own title; without one it reads as the Contact's name."),
      consent: platformField(z.boolean()).optional(),
      linkToken: platformField(z.string().max(100)).optional(),
      pay: platformField(z.enum(['full', 'deposit'])).optional(),
      source: platformField(z.enum(['booking-page', 'embed'])).optional(),
    }),
    output: BookingToVisitorWithOccurrences.extend({
      checkout: z.object({ id: Id, url: z.string(), expiresAt: Instant }).nullable(),
      visit: z.array(BookingToVisitor).default([]),
    }),
    tables: ['records', 'bookings', 'calendar_objects'],
    actionClass: 'irreversible',
    permission: { module: CALENDARS, action: 'create' },
    principals: AGENT_VISITORS,
    visitor: { token: (input) => visitorToken(input), mayCall: ['contacts.upsert', 'consent.record', 'payments.checkouts.create'] },
    attemptLimits: VISITOR_SENDS,
    spends: false,
    copy: RECORD_DATA,
    examples: [{ calendarId: EXAMPLE_ID, contactId: EXAMPLE_ID, start: '2027-06-15T13:00:00Z' }],
    mcp: { core: true },
    handler: async (raw, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const country = raw.person?.phone === undefined && raw.location?.phone === undefined ? null : await phoneCountry(db, place);
      const input = {
        ...raw,
        ...(raw.person?.phone === undefined ? {} : { person: { ...raw.person, phone: bookerPhone(raw.person.phone, country, 'person.phone') } }),
        ...(raw.location?.phone === undefined ? {} : { location: { ...raw.location, phone: bookerPhone(raw.location.phone, country, 'location.phone') } }),
      };
      const now = context.now();
      const visitor = isVisitor(context);
      if (visitor && (raw.recurrence !== undefined || raw.exceptDates !== undefined)) {
        throw invalid(raw.recurrence !== undefined ? 'recurrence' : 'exceptDates', 'A booking page books one appointment at a time, not a repeating one.');
      }
      const selfServe = selfService(context);
      const link = input.linkToken === undefined ? null : await usableLink(db, place, input.linkToken, input.calendarId, now, (message) => invalid('linkToken', message));
      const cal = await bookableCalendar(context, db, place, input.calendarId, { staffMayBookOff: true, linked: link !== null });
      const zone = input.timeZone ?? cal.data.timeZone;
      const { at: start, path } = startOf(input, zone);

      const answers = input.answers ?? {};
      requireAnswers(context, cal.data, answers);
      if (input.opportunityId !== undefined) await opportunityFor(context, db, place, input.opportunityId, null, { lock: false });
      const products = await productsOf(context, input.productIds ?? []);
      if (input.recurrence) {
        const problem = ruleProblem(input.recurrence);
        if (problem !== null) throw invalid('recurrence.rule', problem);
      }
      if (selfServe && input.guests.length > 0 && cal.data.allowGuests === false) throw invalid('guests', 'This Calendar takes no guests.');
      if (input.services?.length && input.guests.length > 0) throw invalid('guests', 'A visit of several services takes no guests.');
      const guests = await guestsBesidesBooker(context, link?.data.contactId ?? input.contactId ?? null, input.person?.email, input.guests);
      const sender = guestSender(context);
      if (sender !== null && guests.length > 10) throw invalid('guests', 'Name at most 10 guests.');
      const overSends = sender === null || guests.length === 0 ? null : await countVisitorSends(context, guests.map((g) => g.email), sender);
      if (overSends !== null) throw overSends;
      const seats = cal.data.seats > 1 ? Math.max(input.seats, 1 + guests.length) : input.seats;

      const menu = await menuOf(db, place);
      const addOns = pickAddOns(addOnsOf(cal.data, cal.id, menu), input.addOnIds ?? [], 'addOnIds');
      let end: number;
      if (input.end !== undefined || input.endLocal !== undefined) {
        if (!cal.data.rental) throw invalid('end', 'Only a rental ends when the booker says; give a duration instead.');
        end = input.end !== undefined ? Date.parse(input.end) : resolveLocal(input.endLocal?.date ?? '', input.endLocal?.time ?? '', zone).at;
        if (end <= start) throw invalid(input.end !== undefined ? 'end' : 'endLocal', 'The rental ends before it starts.');
      } else {
        const minutes = input.durationMinutes ?? cal.data.durationMinutes;
        if (selfServe && !cal.data.rental && !durationsOf(cal.data).includes(minutes)) throw invalid('durationMinutes', `Pick one of ${durationsOf(cal.data).join(', ')} minutes.`);
        end = start + (minutes + addOns.reduce((n, a) => n + a.extraMinutes, 0)) * MINUTE;
      }
      const lines: BookingLine[] = [];
      if (cal.data.rental) for (const item of rentalLines(cal.data, start, end, zone)) lines.push(item);
      else if (cal.data.product) lines.push({ kind: 'service', name: cal.data.product.name, amount: money(cal.data.product.price.amountMicros * seats, cal.data.product.price.currency) });
      else if (cal.data.payment?.price) lines.push({ kind: 'service', name: cal.data.name, amount: money(cal.data.payment.price.amountMicros * seats, cal.data.payment.price.currency) });
      for (const a of addOns) lines.push({ kind: 'add-on', name: a.name, amount: a.price });
      for (const item of products.map((p) => p.line)) lines.push(item);
      const total = totalOf(lines);

      let contactId: string;
      let firstName = input.person?.firstName ?? '';
      if (link?.data.contactId) {
        contactId = link.data.contactId;
        const postal = visitor ? postalAddressOf(givenAddress(cal.data, input.answers)) : null;
        if (postal !== null) await context.tools.call('contacts.upsert', { contactId, address: postal, city: postal.city, fillBlankName: true });
        await takeBooked(db, place, contactId, input.opportunityId);
        const record = (await findRecords(db, place, [contactId])).get(contactId);
        if (!record || record.kind !== 'contact' || record.deletedAt !== null) throw notFound();
      } else if (input.contactId !== undefined) {
        await takeBooked(db, place, input.contactId, input.opportunityId);
        const record = await visibleRecord(context, place, input.contactId);
        if (record.kind !== 'contact') throw notFound();
        contactId = record.id;
      } else if (input.person !== undefined) {
        const person = input.person;
        const named = input.opportunityId;
        const expected = named === undefined ? null : ((await standardValues(db, place, OPPORTUNITY_KIND, [named], ['contactId'])).get(named)?.['contactId'] ?? null);
        if (named !== undefined && typeof expected === 'string' && (await ownerPartnersOf(db, place, [expected])).has(named)) await lockRecords(db, place, [expected, named]);
        const postal = visitor ? postalAddressOf(givenAddress(cal.data, input.answers)) : null;
        const upsert = await context.tools.call('contacts.upsert', {
          firstName: person.firstName,
          ...(person.lastName === undefined ? {} : { lastName: person.lastName }),
          ...(person.email === undefined ? {} : { email: person.email }),
          ...(person.phone === undefined ? {} : { phone: person.phone }),
          ...(postal === null ? {} : { address: postal, city: postal.city }),
          ...(visitor ? { source: `Booking page: ${cal.data.name}`.slice(0, 200) } : {}),
          fillBlankName: true,
        });
        if (!upsert.ok) throw passOn(upsert.error);
        contactId = (upsert.data as { contact: { id: string } }).contact.id;
        await takeBooked(db, place, contactId, input.opportunityId);
        const record = (await findRecords(db, place, [contactId])).get(contactId);
        if (!record || record.kind !== 'contact' || record.deletedAt !== null) throw notFound();
      } else throw invalid('contactId', 'Name the Contact to book, or the person booking.');
      if (input.opportunityId !== undefined) await opportunityFor(context, db, place, input.opportunityId, contactId);
      const consent = cal.data.form.consent;
      if (input.consent === true && consent) {
        const page = pageLink(cal.slug ?? '');
        const typed = input.person?.phone !== undefined ? { phone: input.person.phone } : input.person?.email !== undefined ? { email: input.person.email } : null;
        const channel = input.person?.phone !== undefined ? 'sms' : 'email';
        const recorded =
          visitor && typed === null
            ? null
            : await context.tools.call(
                'consent.record',
                visitor && typed !== null
                  ? { kind: 'consent', destination: typed, channel, purpose: consent.purpose, source: 'web-form', wording: consent.wording, evidence: { pageUrl: page } }
                  : { contactId, kind: 'consent', channel, purpose: consent.purpose, source: `booking page ${page} (${cal.id})`, wording: consent.wording },
              );
        if (recorded && !recorded.ok) throw passOn(recorded.error);
      }
      let recipientZone: string | null = null;
      if (cal.data.reminders.length) {
        const who = await recipientOf(context, contactId, { firstName, ...(input.person?.phone === undefined ? {} : { phone: input.person.phone }) });
        firstName = who.firstName;
        recipientZone = who.zone;
      }

      if (input.userId !== undefined) {
        if (!cal.data.assignment.userIds.includes(input.userId) || (selfServe && !cal.data.assignment.bookerPicks)) throw invalid('userId', 'That User does not take bookings on this Calendar.');
      }
      if (input.services?.length) return bookVisit(context, db, place, cal, input, { start, path, zone, contactId, firstName, recipientZone, now, link, products });

      const pool = poolOf(cal.data);
      await lockKeys(db, [cal.id, ...pool.userIds, ...pool.resourceIds]);
      let occurrences: Occurrence[];
      let rule: SeriesRule | null = null;
      if (input.recurrence) {
        rule = seriesRuleOf(input.recurrence, input.exceptDates, start, end);
        occurrences = seriesOccurrences(rule, []);
        if (occurrences.length === 0) throw invalid('recurrence', 'The rule gives no dates.');
      } else occurrences = [{ originalDate: null, state: 'booked', start, end }];
      const first = occurrences[0] as Occurrence;
      const last = occurrences.at(-1) as Occurrence;
      const setting = await setting_(context, db, place, cal.id, cal.data, first.start, last.end, now);
      if (!visitor) await refuseDoubleBooking(context, db, place, cal.id, contactId, occurrences, [], path);
      const order = cal.data.assignment.mode === 'round-robin' && input.userId === undefined ? await roundRobinOrder(db, place, cal.id, cal.data.assignment.userIds) : null;
      const teams = teamsOf(cal.data, input.userId ?? null, order);
      const onSlots = slotTeams(context, cal, setting, teams, occurrences, seats, path);
      const loose = byHandFor(context, setting);
      const team =
        onSlots.find((t) => occurrences.every((o) => fits(setting, t, o.start, o.end, seats).ok)) ??
        (selfServe ? undefined : byHandTeam(setting, loose, teams, occurrences, seats, order !== null));
      if (!team) {
        if (rule) {
          const clashing = occurrences.filter((o) => clashes(loose, teams, o, seats)).map((o) => o.originalDate);
          throw invalid('recurrence', `These dates clash: ${clashing.join(', ')}. Send the series again with them in exceptDates.`);
        }
        throw refusal(loose, teams, start, end, seats, path, order !== null);
      }
      if (visitor) await refuseDoubleBooking(context, db, place, cal.id, contactId, occurrences, [], path, () => takenRefusal(cal, teams, path, order !== null));

      const id = uuidv7();
      const payment = paymentOf(cal.data, lines, input.pay);
      const held = payment.status === 'pending' && selfServe;
      const location = locationOf(cal.data, input.location);
      const token = await selfToken(context, db);
      const row = await insertBooking(db, place, {
        id,
        calendarId: cal.id,
        contactId,
        status: held ? 'held' : 'booked',
        start: first.start,
        end: first.end,
        zone,
        seats,
        guests,
        team,
        cal: cal.data,
        rule,
        seriesEnd: rule ? seriesEnd(occurrences) : null,
        holdExpiresAt: held ? new Date(now + (cal.data.payment?.holdSeconds ?? 600) * 1000) : null,
        payment,
        location,
        lines,
        total,
        reminders: remindersFor(cal.data, occurrences, zone, { firstName, recipientZone, location: location.kind, link: pageLink(cal.slug ?? ''), manageLink: manageLink({ id, public_token: token.value }), locale: await placeLocale(db, place), now }),
        answers,
        linkId: link?.id ?? null,
        visitId: null,
        token,
        source: bookedFrom(context, input.source),
        title: selfServe ? null : (input.title ?? null),
        bookedAs: bookedAsOf(input, link),
      }, deps.now());
      if (context.tenant.principal.kind === 'live-ai-agent') await db.query('UPDATE bookings SET made_by_agent = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, context.tenant.principal.id]);
      if (link) await useLink(context, db, place, link, now);
      const checkout = payment.status === 'pending' ? await startCheckout(context, row, input, { required: held, products }) : null;
      logBooking(context, null, { row, version: 1 });
      await linkOpportunity(context, db, place, row, input.opportunityId ?? null);
      created(context, row, cal.data, menu?.data.categories.some((c) => c.services.some((s) => s.calendarId === cal.id)) === true);
      const [out] = await withOpportunities(context, db, place, [row]);
      return { ...bookingOutAt(origin, out ?? row), reminders: firstReminders(row), occurrences: occurrencesOut(row), checkout, visit: [] };
    },
  });

  async function bookVisit(
    context: ToolContext,
    db: ClientBase,
    place: Place,
    lead: CalendarObj,
    input: CreateInput,
    when: { start: number; path: string; zone: string; contactId: string; firstName: string; recipientZone: string | null; now: number; link: Obj<LinkData> | null; products: readonly { priceId: string; line: BookingLine }[] },
  ) {
    const origin = await deps.origin(context);
    const menu = await menuOf(db, place);
    const services: { cal: CalendarObj; addOns: ReturnType<typeof pickAddOns>; price: Money | null }[] = [];
    for (const [i, service] of (input.services ?? []).entries()) {
      const cal = service.calendarId === lead.id ? lead : await bookableCalendar(context, db, place, service.calendarId);
      requireAnswers(context, cal.data, input.answers ?? {});
      const entry = menu?.data.categories.flatMap((c) => c.services).find((s) => s.calendarId === cal.id);
      services.push({ cal, addOns: pickAddOns(addOnsOf(cal.data, cal.id, menu), service.addOnIds, `services.${i}.addOnIds`), price: entry?.price ?? cal.data.payment?.price ?? null });
    }
    const keys = services.flatMap((s) => [s.cal.id, ...poolOf(s.cal.data).userIds, ...poolOf(s.cal.data).resourceIds]);
    await lockKeys(db, keys);
    let at = when.start;
    const plan: { cal: CalendarObj; start: number; end: number; team: Team; lines: BookingLine[] }[] = [];
    for (const s of services) {
      const end = at + (s.cal.data.durationMinutes + s.addOns.reduce((n, a) => n + a.extraMinutes, 0)) * MINUTE;
      const setting = await setting_(context, db, place, s.cal.id, s.cal.data, at, end, when.now);
      const roundRobin = s.cal.data.assignment.mode === 'round-robin';
      const teams = teamsOf(s.cal.data, null, roundRobin ? await roundRobinOrder(db, place, s.cal.id, s.cal.data.assignment.userIds) : null);
      for (const p of plan) setting.busy.push({ bookingId: null, calendarId: p.cal.id, userIds: p.team.userIds, resourceIds: p.team.resourceIds, start: p.start, end: p.end, seats: 1, bufferBefore: 0, bufferAfter: 0 });
      const onSlots = plan.length === 0 ? slotTeams(context, s.cal, setting, teams, [{ start: at, end }], 1, when.path) : teams;
      const loose = byHandFor(context, setting);
      const team = onSlots.find((t) => fits(setting, t, at, end, 1).ok) ?? (selfService(context) ? undefined : byHandTeam(setting, loose, teams, [{ start: at, end }], 1, roundRobin));
      if (!team) throw refusal(loose, teams, at, end, 1, when.path, teams.length > 1);
      const lines: BookingLine[] = [];
      if (s.price) lines.push({ kind: 'service', name: s.cal.data.name, amount: s.price });
      for (const a of s.addOns) lines.push({ kind: 'add-on', name: a.name, amount: a.price });
      plan.push({ cal: s.cal, start: at, end, team, lines });
      at = end;
    }
    const leadPlan = plan[0];
    if (!leadPlan) throw invalid('services', 'Pick at least one service.');
    for (const item of when.products.map((p) => p.line)) leadPlan.lines.push(item);
    const allLines = plan.flatMap((p) => p.lines);
    const payment = paymentOf(leadPlan.cal.data, allLines, input.pay);
    const held = payment.status === 'pending' && selfService(context);
    const visitId = uuidv7();
    const made: BookingRow[] = [];
    let visitLink = '';
    for (const [i, p] of plan.entries()) {
      const location = locationOf(p.cal.data, undefined);
      const id = i === 0 ? visitId : uuidv7();
      const token = await selfToken(context, db);
      if (i === 0) visitLink = manageLink({ id, public_token: token.value });
      made.push(
        await insertBooking(db, place, {
          id,
          calendarId: p.cal.id,
          contactId: when.contactId,
          status: held ? 'held' : 'booked',
          start: p.start,
          end: p.end,
          zone: when.zone,
          seats: 1,
          guests: [],
          team: p.team,
          cal: p.cal.data,
          rule: null,
          seriesEnd: null,
          holdExpiresAt: held ? new Date(when.now + (leadPlan.cal.data.payment?.holdSeconds ?? 600) * 1000) : null,
          payment: i === 0 ? payment : { ...payment, paid: null, due: null },
          location,
          lines: p.lines,
          total: totalOf(p.lines),
          reminders: remindersFor(p.cal.data, [{ originalDate: null, state: 'booked', start: p.start, end: p.end }], when.zone, {
            firstName: when.firstName,
            recipientZone: when.recipientZone,
            location: location.kind,
            link: pageLink(p.cal.slug ?? ''),
            manageLink: visitLink,
            locale: await placeLocale(db, place),
            now: when.now,
          }),
          answers: input.answers ?? {},
          linkId: when.link?.id ?? null,
          visitId,
          token,
          source: bookedFrom(context, input.source),
          bookedAs: bookedAsOf(input, when.link),
        }, deps.now()),
      );
    }
    if (when.link) await useLink(context, db, place, when.link, when.now);
    const leadRow = made[0] as BookingRow;
    const checkout = payment.status === 'pending' ? await startCheckout(context, leadRow, input, { required: held, total: totalOf(allLines), products: when.products }) : null;
    for (const row of made) {
      logBooking(context, null, { row, version: 1 });
      created(context, row, plan.find((p) => p.cal.id === row.calendar_id)?.cal.data ?? lead.data, true);
    }
    await linkOpportunity(context, db, place, leadRow, input.opportunityId ?? null);
    const [leadOut] = await withOpportunities(context, db, place, [leadRow]);
    return { ...bookingOutAt(origin, leadOut ?? leadRow), occurrences: [], checkout, visit: made.slice(1).map((row) => bookingOutAt(origin, row)) };
  }

  async function visitAnswer(context: ToolContext, db: ClientBase, place: Place, row: BookingRow) {
    const origin = await deps.origin(context);
    const notes = await notesOf(db, place, [row.id]);
    const [out] = await withOpportunities(context, db, place, [row]);
    return { ...bookingOutAt(origin, out ?? row, notes.get(row.id)), occurrences: occurrencesOut(row) };
  }

  async function visitCalendars(db: ClientBase, place: Place, visit: readonly BookingRow[]): Promise<Map<string, CalendarObj>> {
    const cals = new Map<string, CalendarObj>();
    for (const r of visit) if (!cals.has(r.calendar_id)) cals.set(r.calendar_id, await getObject<CalendarData>(db, place, KINDS.calendar, r.calendar_id, { trash: true }));
    return cals;
  }

  async function moveVisit(context: ToolContext, db: ClientBase, place: Place, row: BookingRow, visit: readonly BookingRow[], input: Parameters<typeof startOf>[0], provenBy: 'placed-call' | null) {
    const now = context.now();
    let answer = row;
    const ids = visit.map((r) => r.id);
    const versions = await lockRecords(db, place, ids);
    const cals = await visitCalendars(db, place, visit);
    await lockKeys(db, visit.flatMap((r) => [r.calendar_id, ...r.user_ids, ...r.resource_ids]));
    const anchor = visitAnchor(row, visit);
    const zone = input.timeZone ?? anchor.time_zone;
    const { at: start, path } = startOf(input, zone);
    const by = start - anchor.start_at.getTime();
    if (by === 0 && zone === anchor.time_zone) return kept(context, await visitAnswer(context, db, place, row));
    const keeps = keepsTime(context, 'visit');
    const plan: { was: BookingRow; cal: CalendarObj; start: number; end: number }[] = [];
    for (const [i, r] of visit.entries()) {
      const cal = cals.get(r.calendar_id);
      if (!cal) throw notFound();
      const s = r.start_at.getTime() + by;
      const e = r.end_at.getTime() + by;
      try {
        if (selfService(context)) refusePastCutOff(cal.data, r.start_at.getTime(), now, 'moved');
        const team: Team = { userIds: r.user_ids, resourceIds: r.resource_ids };
        const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, s, e, now, ids));
        if (i === 0) slotTeams(context, cal, setting, [team], [{ start: s, end: e }], r.seats, path, keeps);
        const fit = fits(setting, team, s, e, r.seats);
        if (!fit.ok) throw refused(setting, fit, s, e, path, keeps);
        await refuseDoubleBooking(context, db, place, cal.id, r.contact_id, [{ originalDate: null, state: 'booked', start: s, end: e }], ids, path, takenOnMove(context, cal, path, keeps));
      } catch (error) {
        throw error instanceof ToolError ? forService(cal.data.name, error) : error;
      }
      plan.push({ was: r, cal, start: s, end: e });
    }
    const link = await visitManageLink(db, place, row);
    const who = plan.some((p) => p.cal.data.reminders.length > 0) ? await recipientOf(context, row.contact_id) : { firstName: '', zone: null };
    const items = plan.map((p) => ({ date: null, start: new Date(p.start).toISOString(), previousStart: p.was.start_at.toISOString(), service: p.cal.data.name }));
    const teller = plan.find((p) => tellsContact(p.cal.data, 'moved'));
    for (const [i, p] of plan.entries()) {
      const item = items[i];
      const notice = p === teller ? [{ kind: 'moved' as const, items, visit: row.visit_id ?? row.id }] : tellsChanges(p.cal.data, 'moved') && item ? [{ kind: 'moved' as const, items: [item], staffOnly: true }] : [];
      const fresh = remindersFor(p.cal.data, [{ originalDate: null, state: 'booked', start: p.start, end: p.end }], zone, {
        firstName: who.firstName,
        recipientZone: who.zone,
        location: p.was.location.kind,
        link: pageLink(p.cal.slug ?? ''),
        manageLink: link,
        locale: await placeLocale(db, place),
        now,
      });
      const next: BookingRow = {
        ...p.was,
        start_at: new Date(p.start),
        end_at: new Date(p.end),
        time_zone: zone,
        reschedules: (p.was.reschedules ?? 0) + 1,
        reminders: [...removeReminders(p.was.reminders, null, 'The booking moved.'), ...fresh],
        notices: withNotices(p.was, notice, now),
      };
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, { row: p.was, version: versions.get(p.was.id) ?? 1 }, saved);
      await recheckClashesElsewhere(context, db, place, p.was, deps.now());
      movedEvent(context, p.was, saved.row, p.cal.data, { date: null, start: p.start, end: p.end, previousStart: p.was.start_at.getTime() }, provenBy, 1);
      if (p.was.id === row.id) answer = saved.row;
    }
    return visitAnswer(context, db, place, answer);
  }

  async function cancelPayments(context: ToolContext, db: ClientBase, place: Place, cancelling: readonly BookingRow[]): Promise<Map<string, PaymentState>> {
    const left = new Map(cancelling.map((r): [string, PaymentState] => [r.id, r.payment]));
    const [named] = cancelling;
    if (named === undefined) return left;
    const visitId = named.visit_id;
    if (visitId === null || named.recurrence) {
      for (const r of cancelling) left.set(r.id, await refundIfDue(context, db, place, r));
      return left;
    }
    const all = await rows<BookingRow>(db, `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND visit_id = $3 ORDER BY start_at, id`, [place.subAccountId, place.accountId, visitId]);
    const going = new Set(cancelling.map((r) => r.id));
    const payer = cancelling.find((r) => r.id === visitId) ?? all.find((r) => r.id === visitId);
    const attended = all.some((r) => r.status === 'showed' || r.status === 'no-show');
    const stillOn = all.some((r) => !going.has(r.id) && r.status !== 'cancelled');
    if (payer === undefined || attended || stillOn) return left;
    const paid = await refundIfDue(context, db, place, payer);
    if (paid === payer.payment) return left;
    const follows = (r: BookingRow): PaymentState => (r.id === payer.id ? paid : { ...r.payment, status: paid.status });
    for (const r of cancelling) left.set(r.id, follows(r));
    const others = all.filter((r) => !going.has(r.id));
    const versions = await lockRecords(db, place, others.map((r) => r.id));
    for (const r of others) {
      const saved = await updateBooking(db, place, { ...r, payment: follows(r) }, deps.now());
      logBooking(context, { row: r, version: versions.get(r.id) ?? 1 }, saved);
    }
    return left;
  }

  async function cancelVisit(context: ToolContext, db: ClientBase, place: Place, row: BookingRow, visit: readonly BookingRow[], reason: string | null, provenBy: 'placed-call' | null) {
    const now = context.now();
    let answer = row;
    const versions = await lockRecords(db, place, visit.map((r) => r.id));
    const cals = await visitCalendars(db, place, visit);
    const plan: { was: BookingRow; cal: CalendarObj }[] = [];
    for (const r of visit) {
      const cal = cals.get(r.calendar_id);
      if (!cal) throw notFound();
      if (selfService(context)) {
        try {
          refusePastCutOff(cal.data, r.start_at.getTime(), now, 'cancelled');
        } catch (error) {
          throw error instanceof ToolError ? forService(cal.data.name, error) : error;
        }
      }
      plan.push({ was: r, cal });
    }
    const payments = await cancelPayments(context, db, place, visit);
    if (visit.some((r) => r.status === 'held')) await closeCheckout(context, row.visit_id ?? row.id);
    const items = plan.map((p) => ({ date: null, start: null, previousStart: p.was.start_at.toISOString(), service: p.cal.data.name }));
    const teller = plan.find((p) => tellsContact(p.cal.data, 'cancelled'));
    for (const [i, p] of plan.entries()) {
      const item = items[i];
      const notice = p === teller ? [{ kind: 'cancelled' as const, items, visit: row.visit_id ?? row.id }] : tellsChanges(p.cal.data, 'cancelled') && item ? [{ kind: 'cancelled' as const, items: [item], staffOnly: true }] : [];
      const next: BookingRow = {
        ...p.was,
        status: 'cancelled',
        cancelled_at: new Date(now),
        hold_expires_at: null,
        reminders: removeReminders(p.was.reminders, null, 'The booking was cancelled.'),
        payment: payments.get(p.was.id) ?? p.was.payment,
        notices: withNotices(p.was, notice, now),
      };
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, { row: p.was, version: versions.get(p.was.id) ?? 1 }, saved);
      await recheckClashesElsewhere(context, db, place, p.was, deps.now());
      cancelledEvent(context, p.was, p.cal.data, { date: null, start: p.was.start_at.getTime() }, reason, provenBy, 1);
      if (p.was.id === row.id) answer = saved.row;
    }
    return visitAnswer(context, db, place, answer);
  }

  const get = recordTool({
    name: 'calendars.bookings.get',
    title: 'Read an appointment',
    description:
      'An appointment with its status, times in its zone, who and what is booked, payment, location, reminders, linked notes and, for a series, every occurrence with its own time and status. With occurrenceDate, the answer is that one occurrence of a series: its own start, end and status, and its place in the series (series.index of series.count). An appointment whose Contact the caller may not see is not found.',
    input: z.object({ id: Id, occurrenceDate: LocalDate.optional().describe('For a series: the original local date of the one occurrence to read (from its occurrences).') }),
    output: BookingWithOccurrences,
    tables: [],
    bearer: { paths: ['selfService'], right: 'edit' },
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { row } = await visibleBooking(context, db, place, input.id);
      if (await bookingTrashed(db, place, row.id)) throw notFound();
      const notes = await notesOf(db, place, [row.id]);
      const [out] = await withOpportunities(context, db, place, [row]);
      const whole = bookingOutAt(origin, out ?? row, notes.get(row.id));
      return { ...(input.occurrenceDate === undefined ? whole : occurrenceOut(whole, namedOccurrence(row, input.occurrenceDate))), occurrences: occurrencesOut(row) };
    },
  });

  const preview = recordTool({
    name: 'calendars.bookings.preview',
    title: 'Preview a repeating appointment',
    description:
      "Use this to see the dates a repeating appointment would take before booking it with calendars_bookings_create (the same calendarId, start, durationMinutes, userId, recurrence and exceptDates): each occurrence's start and end, and whether its time is taken. Nothing is booked; a date that clashes goes in exceptDates to book the rest.",
    input: z.object({
      calendarId: Id,
      start: Instant.optional(),
      local: jsonParam(LocalWhen).optional(),
      timeZone: TimeZone.optional(),
      durationMinutes: z.coerce.number().int().positive().max(10_080).optional(),
      seats: z.coerce.number().int().positive().max(10_000).default(1),
      userId: Id.optional(),
      recurrence: jsonParam(SeriesInput),
      exceptDates: listParam(LocalDate).optional(),
    }),
    output: z.object({ occurrences: z.array(z.object({ originalDate: LocalDate, start: Instant, end: Instant, clash: z.boolean() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'create' },
    principals: PRINCIPALS,
    examples: [{ calendarId: EXAMPLE_ID, start: '2027-06-15T13:00:00Z', recurrence: { rule: 'FREQ=WEEKLY', timeZone: 'UTC', startsOn: '2027-06-15', count: 6 } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const cal = await bookableCalendar(context, db, place, input.calendarId, { staffMayBookOff: true });
      const zone = input.timeZone ?? cal.data.timeZone;
      const { at: start } = startOf(input, zone);
      const end = start + (input.durationMinutes ?? cal.data.durationMinutes) * MINUTE;
      const problem = ruleProblem(input.recurrence);
      if (problem !== null) throw invalid('recurrence.rule', problem);
      if (input.userId !== undefined && !cal.data.assignment.userIds.includes(input.userId)) throw invalid('userId', 'That User does not take bookings on this Calendar.');
      const occurrences = seriesOccurrences(seriesRuleOf(input.recurrence, input.exceptDates, start, end), []);
      const first = occurrences[0];
      const last = occurrences.at(-1);
      if (!first || !last) throw invalid('recurrence', 'The rule gives no dates.');
      const seats = cal.data.seats > 1 ? input.seats : 1;
      const loose = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, first.start, last.end, context.now()));
      const order = cal.data.assignment.mode === 'round-robin' && input.userId === undefined ? await roundRobinOrder(db, place, cal.id, cal.data.assignment.userIds) : null;
      const teams = teamsOf(cal.data, input.userId ?? null, order);
      return {
        occurrences: occurrences.map((o) => ({ originalDate: o.originalDate ?? '', start: new Date(o.start).toISOString(), end: new Date(o.end).toISOString(), clash: clashes(loose, teams, o, seats) })),
      };
    },
  });

  const reschedule = recordTool({
    name: 'calendars.bookings.reschedule',
    mcp: { core: true },
    notShownOnce: ['selfService'],
    title: 'Move an appointment',
    description:
      "Use this to move an appointment (id from calendars_bookings_list) to a new start calendars_slots_list shows free; if that time is taken, the appointment keeps its time. For a series, occurrenceDate names the occurrence and scope how far the move reaches: 'this' occurrence alone (the default), 'following' (it and every later one keep their days apart and move by as much, at the new time of day), or 'all' (every occurrence that has not started); seriesStartsAt moves every occurrence that has not started to a new time of day. A Contact's own move is refused when any occurrence it would move is within the Calendar's cut-off. If any moved occurrence's time is taken, nothing moves and the dates are named. A service menu visit moves as one: each of its services still on by as much as the named appointment (or, when that one is no longer on, the first still on), back to back as booked; if one cannot move, none does and the service is named. Undo puts back what it moved, to where it was, checked as a staff move: a time taken since refuses the undo, naming it.",
    input: z.object({
      id: Id,
      ...When,
      occurrenceDate: LocalDate.optional().describe('For a series: the original local date of the occurrence to move (from calendars_bookings_get).'),
      scope: SeriesScope.optional().describe("For a series: 'this' occurrence (the default with occurrenceDate), 'following' (it and every later one) or 'all' (every occurrence that has not started, moved as the named one moves)."),
      seriesStartsAt: LocalTime.optional().describe('For a series: the new local start time of every occurrence, keeping its exceptions.'),
      code: proofSecret(z.string().max(20), VERIFY_USE).optional(),
      token: z.string().min(1).max(200).optional(),
    }),
    output: BookingToVisitorWithOccurrences,
    tables: ['records', 'bookings'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    principals: AGENT_VISITORS,
    includes: [VERIFY_USE],
    visitor: { token: (input) => (input.token === undefined ? null : { kind: BOOKING_TOKEN, value: input.token }), ownObject: true },
    attemptLimits: VISITOR_SENDS,
    copy: RECORD_DATA,
    examples: [{ id: EXAMPLE_ID, start: '2027-06-16T10:00:00Z' }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = context.now();
      await lockVisit(db, place, input.id);
      const found = isVisitor(context) ? await tokenBooking(db, place, input.id, input.token) : await visibleBooking(context, db, place, input.id, { lock: true });
      const visit = await visitRows(db, place, found.row);
      const before = visit === null ? await withinSelfService(context, db, place, found, now, 'moved', input.occurrenceDate) : found;
      const row = before.row;
      if (visit === null && row.status === 'cancelled') throw invalid('id', 'This booking is cancelled, so it cannot move.');
      let provenBy: 'placed-call' | null = null;
      if (context.tenant.principal.kind === 'live-ai-agent') {
        const asked = Object.fromEntries(Object.entries(input).filter(([key, value]) => key !== 'code' && key !== 'token' && value !== undefined));
        provenBy = await requireVerified(context, row, input.code, { tool: 'calendars.bookings.reschedule', input: asked });
      }
      const overSends = guestSender(context) === null || row.guests.length === 0 ? null : await countVisitorSends(context, row.guests.map((g) => g.email), null);
      if (overSends !== null) throw overSends;
      if (input.seriesStartsAt !== undefined && !row.recurrence) throw invalid('seriesStartsAt', 'Only a series has a start time for all its occurrences.');
      if (input.scope !== undefined && input.scope !== 'all' && !row.recurrence) throw invalid('scope', 'Only a series has occurrences to choose among.');
      if (input.scope !== undefined && input.scope !== 'all' && input.occurrenceDate === undefined) throw invalid('occurrenceDate', `Name the occurrence the move starts at with occurrenceDate.`);
      if (input.seriesStartsAt !== undefined && input.scope !== undefined && input.scope !== 'all') throw invalid('scope', 'seriesStartsAt moves every occurrence: leave scope out, or give "all".');
      if (visit !== null) {
        if (input.occurrenceDate !== undefined) namedOccurrence(row, input.occurrenceDate);
        return moveVisit(context, db, place, row, visit, input, provenBy);
      }
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      await lockKeys(db, [cal.id, ...row.user_ids, ...row.resource_ids]);
      const team: Team = { userIds: row.user_ids, resourceIds: row.resource_ids };
      const zone = input.timeZone ?? row.time_zone;
      const scope = input.seriesStartsAt !== undefined ? 'all' : (input.scope ?? (input.occurrenceDate === undefined ? 'all' : 'this'));
      let next: BookingRow;
      let moves: { was: OccurrenceRead; now: Occurrence }[];
      if (row.recurrence && (input.seriesStartsAt !== undefined || scope !== 'this')) {
        const rule = row.recurrence;
        let nextRule: SeriesRule;
        let exceptions = row.exceptions;
        let path: string;
        const time = input.seriesStartsAt;
        const all = occurrencesRead(row);
        const upcoming = all[all.findLastIndex((o) => o.state !== 'moved' && o.start <= now) + 1];
        if (time !== undefined) {
          path = 'seriesStartsAt';
          if (upcoming === undefined) nextRule = rule;
          else if (upcoming === all[0]) nextRule = { ...rule, startsAt: time, segments: rule.segments?.map((s) => ({ ...s, startsAt: time })) };
          else {
            const from = upcoming.originalDate ?? '';
            const segments = rule.segments ?? [];
            nextRule = {
              ...rule,
              segments: [
                ...segments.filter((s) => s.from < from),
                { from, startsAt: time, dayOffset: segmentAt(rule, from)?.dayOffset ?? 0 },
                ...segments.filter((s) => s.from > from).map((s) => ({ ...s, startsAt: time })),
              ],
            };
          }
        } else {
          if (input.occurrenceDate === undefined) throw invalid('occurrenceDate', 'Name the occurrence to move, or give seriesStartsAt to move the whole series.');
          const { at: start, path: startPath } = startOf(input, zone);
          path = startPath;
          const named = namedOccurrence(row, input.occurrenceDate);
          if (named.cancelled) throw invalid('occurrenceDate', `The occurrence on ${input.occurrenceDate} is cancelled.`);
          const from = scope === 'all' ? upcoming : named;
          const local = localOf(start, rule.timeZone);
          nextRule = from === undefined ? rule : { ...rule, segments: withSegment(rule, { from: from.originalDate ?? '', startsAt: local.time, dayOffset: daysBetween(named.originalDate ?? '', local.date) }) };
          if (named.state === 'moved' && from !== undefined && (named.originalDate ?? '') >= (from.originalDate ?? '')) exceptions = withEntry(row, named.originalDate ?? '', { state: 'kept', start: null, end: null });
        }
        if (nextRule.segments === undefined) delete nextRule.segments;
        const was = new Map(occurrencesRead(row).map((o) => [o.originalDate, o]));
        const placed = occurrencesOf({ ...row, recurrence: nextRule, exceptions });
        moves = placed.flatMap((o) => {
          const old = was.get(o.originalDate);
          return old && !old.cancelled && o.state !== 'cancelled' && (old.start !== o.start || old.end !== o.end) ? [{ was: old, now: o }] : [];
        });
        if (moves.length === 0) {
          const notes = await notesOf(db, place, [row.id]);
          const [out] = await withOpportunities(context, db, place, [row]);
          return kept(context, { ...bookingOutAt(origin, out ?? row, notes.get(row.id)), occurrences: occurrencesOut(row) });
        }
        if (selfService(context)) refusePastCutOff(cal.data, moves.reduce((m, o) => Math.min(m, o.was.start), Infinity), now, 'moved');
        const keeps = keepsTime(context, 'series');
        const times = moves.map((m) => m.now);
        const first = times.reduce((m, o) => Math.min(m, o.start), Infinity);
        const last = times.reduce((m, o) => Math.max(m, o.end), -Infinity);
        const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, first, last, now, [row.id]));
        slotTeams(context, cal, setting, [team], times, row.seats, path, keeps);
        const live = placed.filter((o) => o.state !== 'cancelled');
        const clashing = moves
          .filter((m) => !fits(setting, team, m.now.start, m.now.end, row.seats).ok || live.some((o) => o.originalDate !== m.now.originalDate && o.start < m.now.end && m.now.start < o.end))
          .map((m) => m.now.originalDate ?? '');
        if (clashing.length) throw invalid(path, `${input.seriesStartsAt !== undefined ? `These dates clash at ${input.seriesStartsAt}` : 'These dates clash at their new times'}: ${clashing.join(', ')}.${keeps}`);
        await refuseDoubleBooking(context, db, place, cal.id, row.contact_id, times, [row.id], path, takenOnMove(context, cal, path, keeps));
        next = { ...row, recurrence: nextRule, exceptions, ...seriesSpan(placed, row) };
      } else if (input.occurrenceDate !== undefined) {
        const { at: start, path } = startOf(input, zone);
        const old = namedOccurrence(row, input.occurrenceDate);
        if (old.state === 'cancelled') throw invalid('occurrenceDate', `The occurrence on ${input.occurrenceDate} is cancelled.`);
        const end = start + (old.end - old.start);
        const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, start, end, now, [row.id]));
        slotTeams(context, cal, setting, [team], [{ start, end }], row.seats, path, keepsTime(context, 'occurrence'));
        const fit = fits(setting, team, start, end, row.seats);
        if (!fit.ok) throw refused(setting, fit, start, end, path, keepsTime(context, 'occurrence'));
        const others = occurrencesOf(row).filter((o) => o.originalDate !== input.occurrenceDate && o.state !== 'cancelled');
        if (others.some((o) => o.start < end && start < o.end)) throw invalid(path, `That time is taken by another occurrence of this series.${keepsTime(context, 'occurrence')}`);
        await refuseDoubleBooking(context, db, place, cal.id, row.contact_id, [{ originalDate: null, state: 'booked', start, end }], [row.id], path, takenOnMove(context, cal, path, keepsTime(context, 'occurrence')));
        const exceptions = withEntry(row, input.occurrenceDate, { state: 'moved', start: new Date(start).toISOString(), end: new Date(end).toISOString(), reschedules: old.reschedules + 1 });
        const occurrences = occurrencesOf({ ...row, exceptions });
        moves = occurrences.filter((o) => o.originalDate === input.occurrenceDate).map((o) => ({ was: old, now: o }));
        next = { ...row, exceptions, ...seriesSpan(occurrences, row) };
      } else {
        const { at: start, path } = startOf(input, zone);
        const end = start + (row.end_at.getTime() - row.start_at.getTime());
        if (start === row.start_at.getTime() && zone === row.time_zone) {
          const notes = await notesOf(db, place, [row.id]);
          const [out] = await withOpportunities(context, db, place, [row]);
          return kept(context, { ...bookingOutAt(origin, out ?? row, notes.get(row.id)), occurrences: occurrencesOut(row) });
        }
        const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, start, end, now, [row.id]));
        slotTeams(context, cal, setting, [team], [{ start, end }], row.seats, path, keepsTime(context, 'booking'));
        const fit = fits(setting, team, start, end, row.seats);
        if (!fit.ok) throw refused(setting, fit, start, end, path, keepsTime(context, 'booking'));
        await refuseDoubleBooking(context, db, place, cal.id, row.contact_id, [{ originalDate: null, state: 'booked', start, end }], [row.id], path, takenOnMove(context, cal, path, keepsTime(context, 'booking')));
        const [was] = occurrencesRead(row);
        moves = was ? [{ was, now: { originalDate: null, state: 'booked', start, end } }] : [];
        next = { ...row, start_at: new Date(start), end_at: new Date(end), time_zone: zone };
      }
      next.reschedules = (row.reschedules ?? 0) + 1;
      const who = cal.data.reminders.length ? await recipientOf(context, row.contact_id) : { firstName: '', zone: null };
      const fresh = remindersFor(cal.data, moves.map((m) => m.now), next.time_zone, {
        firstName: who.firstName,
        recipientZone: who.zone,
        location: next.location.kind,
        link: pageLink(cal.slug ?? ''),
        manageLink: await visitManageLink(db, place, row),
        locale: await placeLocale(db, place),
        now,
      });
      next.reminders = [...removeReminders(row.reminders, row.recurrence ? moves.map((m) => m.was.start) : null, 'The booking moved.'), ...fresh];
      next.notices = withNotices(row, !tellsChanges(cal.data, 'moved') ? [] : [{ kind: 'moved', items: moves.map((m) => ({ date: m.now.originalDate, start: new Date(m.now.start).toISOString(), previousStart: new Date(m.was.start).toISOString() })), ...(row.recurrence && scope === 'all' ? { whole: true } : {}) }], now);
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, before, saved);
      await recheckClashesElsewhere(context, db, place, row, deps.now());
      const lead = moves.reduce<(typeof moves)[number] | undefined>((m, o) => (m === undefined || o.was.start < m.was.start ? o : m), undefined);
      const told =
        row.recurrence && scope === 'all'
          ? [{ date: null, start: lead?.now.start ?? saved.row.start_at.getTime(), end: lead?.now.end ?? saved.row.end_at.getTime(), previousStart: lead?.was.start ?? row.start_at.getTime() }]
          : moves.map((m) => ({ date: m.now.originalDate, start: m.now.start, end: m.now.end, previousStart: m.was.start }));
      told.forEach((t, i) => movedEvent(context, row, saved.row, cal.data, t, provenBy, i === 0 ? told.length : 0));
      const notes = await notesOf(db, place, [row.id]);
      const [out] = await withOpportunities(context, db, place, [saved.row]);
      return { ...bookingOutAt(origin, out ?? saved.row, notes.get(row.id)), occurrences: occurrencesOut(saved.row) };
    },
  });

  const cancel = recordTool({
    name: 'calendars.bookings.cancel',
    mcp: { core: true },
    notShownOnce: ['selfService'],
    title: 'Cancel an appointment',
    description:
      "Use this to cancel an appointment (id from calendars_bookings_list). For a series, occurrenceDate names an occurrence and scope how far the cancel reaches: 'this' occurrence alone (the default), 'following' (the series ends the day before it and no payment is refunded; from the first occurrence it is the whole series) or 'all' (the whole series, as with no occurrenceDate). Its time is freed, its reminders stop, and when the whole appointment is cancelled a payment is refunded if the Calendar's refund rule allows. A service menu visit is cancelled as one, whichever of its appointments is named: its services still on (not cancelled or attended); its payment is refunded only once nothing of it is left and none of it was attended. Undo brings back what it cancelled at its old times, checked as a staff appointment, with its reminders and the Calendar's confirmation: a time taken since refuses the undo, naming it. A cancel that refunded a payment cannot be undone; book again instead.",
    input: z.object({
      id: Id,
      occurrenceDate: LocalDate.optional().describe('For a series: the original local date of the occurrence to cancel (from calendars_bookings_get).'),
      scope: SeriesScope.optional().describe("For a series: 'this' occurrence (the default with occurrenceDate), 'following' (it and every later one) or 'all' (the whole series, the default without occurrenceDate)."),
      reason: z.string().max(1000).optional(),
      code: proofSecret(z.string().max(20), VERIFY_USE).optional(),
      token: z.string().min(1).max(200).optional(),
    }),
    output: BookingToVisitorWithOccurrences,
    tables: ['records', 'bookings'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    principals: AGENT_VISITORS,
    includes: [VERIFY_USE, CLOSE_CHECKOUT],
    visitor: { token: (input) => (input.token === undefined ? null : { kind: BOOKING_TOKEN, value: input.token }), ownObject: true },
    copy: RECORD_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const scope = input.scope ?? (input.occurrenceDate === undefined ? 'all' : 'this');
      await takeUnderContact(db, place, input.id, { visit: true });
      const found = isVisitor(context) ? await tokenBooking(db, place, input.id, input.token) : await visibleBooking(context, db, place, input.id, { lock: true });
      const visit = await visitRows(db, place, found.row);
      const on = scope === 'all' ? undefined : input.occurrenceDate;
      const before = visit === null ? await withinSelfService(context, db, place, found, context.now(), 'cancelled', on) : found;
      const row = before.row;
      const asked = { id: input.id, ...(input.occurrenceDate === undefined ? {} : { occurrenceDate: input.occurrenceDate }), ...(input.scope === undefined ? {} : { scope: input.scope }) };
      const provenBy = context.tenant.principal.kind === 'live-ai-agent' && (row.status !== 'cancelled' || visit !== null) ? await requireVerified(context, row, input.code, { tool: 'calendars.bookings.cancel', input: asked }) : null;
      const already = async () => {
        const notes = await notesOf(db, place, [row.id]);
        const [out] = await withOpportunities(context, db, place, [row]);
        return kept(context, { ...bookingOutAt(origin, out ?? row, notes.get(row.id)), occurrences: occurrencesOut(row) });
      };
      const named = input.occurrenceDate === undefined ? null : namedOccurrence(row, input.occurrenceDate);
      if (scope !== 'all' && !row.recurrence) throw invalid('scope', 'Only a series has occurrences to choose among.');
      if (scope !== 'all' && named === null) throw invalid('occurrenceDate', 'Name the occurrence the cancel starts at with occurrenceDate.');
      if (visit !== null) return cancelVisit(context, db, place, row, visit, input.reason ?? null, provenBy);
      if (row.status === 'cancelled' || (scope === 'this' && named?.cancelled === true)) return already();
      let next: BookingRow;
      let gone: OccurrenceRead[];
      const live = (o: OccurrenceRead) => !o.cancelled;
      if (scope === 'this' && named !== null) {
        const exceptions = withEntry(row, named.originalDate ?? '', { state: 'cancelled', start: null, end: null, status: null });
        gone = [named];
        next = { ...row, exceptions, reminders: removeReminders(row.reminders, [named.start], 'The occurrence was cancelled.') };
      } else if (scope === 'following' && named !== null && row.recurrence && named.index > 1) {
        const from = named.originalDate ?? '';
        gone = occurrencesRead(row).filter((o) => (o.originalDate ?? '') >= from && live(o));
        if (gone.length === 0) return already();
        next = { ...seriesCutBefore(row, row.recurrence, from), reminders: removeReminders(row.reminders, gone.map((o) => o.start), 'The occurrence was cancelled.') };
      } else {
        gone = occurrencesRead(row).filter((o) => live(o) && (row.recurrence === null || o.end > context.now()));
        if (row.status === 'held') await closeCheckout(context, row.visit_id ?? row.id);
        next = { ...row, status: 'cancelled', cancelled_at: new Date(context.now()), hold_expires_at: null, reminders: removeReminders(row.reminders, null, 'The booking was cancelled.') };
        next.payment = (await cancelPayments(context, db, place, [row])).get(row.id) ?? row.payment;
      }
      const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
      next.notices = withNotices(row, !tellsChanges(cal.data, 'cancelled') ? [] : [{ kind: 'cancelled', items: gone.map((o) => ({ date: o.originalDate, start: null, previousStart: new Date(o.start).toISOString() })), ...(row.recurrence && next.status === 'cancelled' ? { whole: true } : {}) }], context.now());
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, before, saved);
      await recheckClashesElsewhere(context, db, place, row, deps.now());
      const told = next.status === 'cancelled' ? [{ date: null, start: row.start_at.getTime() }] : gone.map((o) => ({ date: o.originalDate, start: o.start }));
      told.forEach((t, i) => cancelledEvent(context, row, cal.data, t, input.reason ?? null, provenBy, i === 0 ? told.length : 0));
      const notes = await notesOf(db, place, [row.id]);
      const [out] = await withOpportunities(context, db, place, [saved.row]);
      return { ...bookingOutAt(origin, out ?? saved.row, notes.get(row.id)), occurrences: occurrencesOut(saved.row) };
    },
  });

  const update = recordTool({
    name: 'calendars.bookings.update',
    notShownOnce: ['selfService'],
    title: "Change an appointment's status or answers",
    description:
      "Sets an appointment's status (booked, confirmed, showed, no-show or one of the Sub-account's own), its title, its form answers or the Opportunity it is for (null for none). Setting a cancelled appointment's status books it again, when its time is still free. For a series, occurrenceDate sets the status of one occurrence (showed and no-show only this way, once it has started) and scope widens it to that occurrence and every later one or to the whole series, which take booked or confirmed; the title, answers and Opportunity are the whole series'. To cancel, use calendars_bookings_cancel.",
    input: z.object({
      id: Id,
      status: z.string().trim().min(1).max(100).optional(),
      answers: z.record(z.string(), z.unknown()).optional(),
      opportunityId: Id.nullable().optional().describe('The Opportunity (id from opportunities_list) this appointment is for; null unlinks it.'),
      title: z.string().trim().min(1).max(200).nullable().optional().describe("The appointment's own title; null: it reads as the Contact's name."),
      occurrenceDate: LocalDate.optional().describe('For a series: the original local date of the occurrence whose status to set (from calendars_bookings_get). The answer is then that occurrence.'),
      scope: SeriesScope.optional().describe("For a series' status: 'this' occurrence (the default with occurrenceDate), 'following' (it and every later one) or 'all' (the whole series, the default without occurrenceDate). 'following' and 'all' take booked or confirmed only."),
    }),
    output: Booking,
    tables: ['records', 'bookings', 'record_links'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    copy: RECORD_DATA,
    examples: [{ id: EXAMPLE_ID, status: 'showed' }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const linking = typeof input.opportunityId === 'string' ? input.opportunityId : null;
      const partnerFirst = linking !== null && (await opportunityLockedFirst(db, place, input.id, linking));
      if (linking !== null && partnerFirst) await lockRecords(db, place, [linking]);
      const before = await visibleBooking(context, db, place, input.id, { lock: true });
      if (linking !== null && !partnerFirst) await lockRecords(db, place, [linking]);
      const row = before.row;
      const next: BookingRow = { ...row };
      const named = input.occurrenceDate === undefined ? null : namedOccurrence(row, input.occurrenceDate);
      const answer = (out: BookingRow, noteIds: readonly string[] | undefined) => {
        const whole = bookingOutAt(origin, out, noteIds);
        const occurrence = named === null ? null : occurrenceOf(out, named.originalDate);
        return occurrence === null ? whole : occurrenceOut(whole, occurrence);
      };
      const scope = input.scope ?? (named === null ? 'all' : 'this');
      if (row.recurrence && scope !== 'all' && named === null) throw invalid('occurrenceDate', 'Name the occurrence the change starts at with occurrenceDate, or use the scope "all" for the whole series.');
      let confirmHeld = false;
      const rebook = async (booked: readonly Occurrence[]) => {
        const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
        await lockKeys(db, [cal.id, ...row.user_ids, ...row.resource_ids]);
        const team: Team = { userIds: row.user_ids, resourceIds: row.resource_ids };
        if (booked.length) {
          const from = booked.map((o) => o.start).reduce((m, v) => Math.min(m, v), Infinity);
          const to = booked.map((o) => o.end).reduce((m, v) => Math.max(m, v), -Infinity);
          const setting = byHandFor(context, await setting_(context, db, place, cal.id, cal.data, from, to, context.now(), [row.id]));
          if (booked.some((o) => !fits(setting, team, o.start, o.end, row.seats).ok)) throw invalid('status', 'That time is taken now, so the booking cannot be booked again; book another time.');
          await refuseDoubleBooking(context, db, place, cal.id, row.contact_id, booked, [row.id], 'status');
        }
        const who = cal.data.reminders.length ? await recipientOf(context, row.contact_id) : { firstName: '', zone: null };
        return remindersFor(cal.data, booked, row.time_zone, {
          firstName: who.firstName,
          recipientZone: who.zone,
          location: row.location.kind,
          link: pageLink(cal.slug ?? ''),
          manageLink: await visitManageLink(db, place, row),
          locale: await placeLocale(db, place),
          now: context.now(),
        });
      };
      if (input.status !== undefined) {
        const custom = (await listObjects<{ name: string }>(db, place, KINDS.status, { trash: false })).map((s) => s.data.name);
        const allowed = [...SETTABLE_STATUSES, ...custom];
        const status = allowed.find((s) => s.toLowerCase() === input.status?.toLowerCase());
        if (!status) throw invalid('status', `"${input.status}" is not a status here. Use one of: ${allowed.join(', ')}.`);
        if (!row.recurrence || scope === 'all') {
          if (row.recurrence && !SERIES_STATUSES.includes(status)) {
            throw invalid('status', `A series takes "${status}" one appointment at a time: name the occurrence with occurrenceDate. The whole series takes ${SERIES_STATUSES.join(' or ')}.`);
          }
          next.status = status;
          if (row.recurrence) for (const e of row.exceptions) if (e.status !== undefined && SERIES_STATUSES.includes(e.status)) next.exceptions = withEntry(next, e.originalDate, { status: null });
          if (row.status === 'cancelled' && status.toLowerCase() !== 'cancelled') {
            next.cancelled_at = null;
            next.reminders = [...row.reminders, ...(await rebook(occurrencesOf(row).filter((o) => o.state === 'booked')))];
          } else if (row.status === 'held') {
            await rebook(occurrencesOf(row).filter((o) => o.state !== 'cancelled'));
            next.hold_expires_at = null;
            next.reminders = dropPassed(row.reminders, context.now(), 'Dropped: its time had passed when the appointment was booked.');
            confirmHeld = true;
          }
        } else if (named !== null) {
          if (row.status === 'cancelled') throw invalid('id', 'This series is cancelled: set its status without occurrenceDate to book it again.');
          if (row.status === 'held') throw invalid('id', 'This series is held until it is paid, so its occurrences have no status of their own yet.');
          const on = named.originalDate ?? '';
          let targets: OccurrenceRead[];
          if (scope === 'following') {
            if (!SERIES_STATUSES.includes(status)) throw invalid('status', `This and every later occurrence take ${SERIES_STATUSES.join(' or ')} only: set "${status}" on one occurrence at a time.`);
            targets = occurrencesRead(row).filter((o) => o.index >= named.index && SERIES_STATUSES.includes(o.status));
          } else {
            if (named.cancelled && !SERIES_STATUSES.includes(status)) throw invalid('occurrenceDate', `The occurrence on ${on} is cancelled: set it to booked to book it again.`);
            if (OUTCOME_STATUSES.includes(status) && named.start > context.now()) throw invalid('status', `The occurrence on ${on} has not started yet, so it cannot be marked ${status}.`);
            targets = [named];
          }
          for (const o of targets) {
            const own = status === seriesStatusAt(row.status, o.index) ? null : status;
            next.exceptions = withEntry(next, o.originalDate ?? '', o.cancelled ? { state: 'kept', start: null, end: null, status: own } : { status: own });
          }
          if (named.cancelled && scope === 'this') {
            const again = occurrencesOf(next).filter((o) => o.originalDate === named.originalDate);
            next.reminders = [...row.reminders, ...(await rebook(again))];
          }
        }
      }
      if (input.status !== undefined) {
        if (!row.recurrence) {
          if (next.status !== row.status && OUTCOME_STATUSES.includes(next.status)) next.reminders = removeReminders(next.reminders, null, `The appointment was marked ${next.status}.`);
        } else {
          const was = new Map(occurrencesRead(row).map((o) => [o.originalDate, o.status]));
          for (const o of occurrencesRead(next)) {
            if (was.get(o.originalDate) !== o.status && OUTCOME_STATUSES.includes(o.status)) next.reminders = removeReminders(next.reminders, [o.start], `The appointment was marked ${o.status}.`);
          }
          const notices = await keepOccurrenceFollowUps(db, place, row, next, deps.now());
          if (notices !== null) next.notices = notices;
        }
      }
      if (input.answers !== undefined) next.answers = { ...row.answers, ...input.answers };
      if (input.title !== undefined) next.title = input.title;
      const same = next.status === row.status && sameValue(next.exceptions, row.exceptions) && sameValue(next.answers, row.answers) && (next.title ?? null) === (row.title ?? null);
      const [linked] = await withOpportunities(context, db, place, [row]);
      const opportunityMoves = input.opportunityId !== undefined && input.opportunityId !== (linked?.opportunity_id ?? null);
      if (same && !opportunityMoves) {
        const notes = await notesOf(db, place, [row.id]);
        return kept(context, answer(linked ?? row, notes.get(row.id)));
      }
      if (opportunityMoves) await linkOpportunity(context, db, place, row, input.opportunityId ?? null, true);
      if (same) {
        const notes = await notesOf(db, place, [row.id]);
        const [out] = await withOpportunities(context, db, place, [row]);
        return answer(out ?? row, notes.get(row.id));
      }
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, before, saved);
      if (confirmHeld) await planConfirmation(db, row.id);
      if (next.status !== row.status) await keepFollowUp(db, place, saved.row, deps.now());
      const changed = (data: { from: string; to: string; occurrenceDate: string | null; start: number }) =>
        context.activity.event({
          type: 'calendars.booking.status-changed',
          schemaVersion: 1,
          recordKind: BOOKING_KIND,
          recordId: row.id,
          data: { bookingId: row.id, calendarId: row.calendar_id, contactId: row.contact_id, from: data.from, to: data.to, status: data.to, occurrenceDate: data.occurrenceDate, start: new Date(data.start).toISOString() },
        });
      if (next.status !== row.status) {
        changed({ from: row.status, to: next.status, occurrenceDate: null, start: saved.row.start_at.getTime() });
      } else {
        const was = new Map(occurrencesRead(row).map((o) => [o.originalDate, o.status]));
        for (const o of occurrencesRead(saved.row)) {
          const from = was.get(o.originalDate);
          if (from !== undefined && from !== o.status) changed({ from, to: o.status, occurrenceDate: o.originalDate, start: o.start });
        }
      }
      const notes = await notesOf(db, place, [row.id]);
      const [out] = await withOpportunities(context, db, place, [saved.row]);
      return answer(out ?? saved.row, notes.get(row.id));
    },
  });

  const list = recordTool({
    name: 'calendars.bookings.list',
    title: 'List appointments',
    mcp: { core: true },
    description:
      "Use this to find appointments, upcoming by default, by dates, Calendar, User, Contact or status, in start order. Returns each appointment's id, Calendar, Contact and start, for calendars_bookings_reschedule or calendars_bookings_cancel; pass cursor for the next page until it is null.",
    input: z.object({
      cursor: z.string().max(400).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      filter: z.enum(['upcoming', 'cancelled', 'all']).default('upcoming'),
      from: LocalDate.optional(),
      to: LocalDate.optional(),
      dateBy: z.enum(['appointment', 'booked']).default('appointment').describe('Whether from and to are days of the appointment (the day it starts in; a series in every day its occurrences still run in) or of when it was booked. The booking Metrics count a series once, at its first start.'),
      view: z
        .enum(['list', 'day', 'week', 'month'])
        .default('list')
        .describe('list answers what is on from..to: each booking in the day it starts, a series in every day its occurrences still run in. day, week or month takes every booking that overlaps those days.'),
      calendarIds: listParam(Id).optional(),
      userIds: listParam(Id).optional(),
      contactId: Id.optional().describe("One Contact's bookings only."),
      opportunityId: Id.optional().describe("One Opportunity's appointments only (those linked to it)."),
      status: z.string().max(100).optional(),
      search: z.string().trim().min(1).max(200).optional().describe("Words in the appointment's title or its Contact's name."),
      sort: z.enum(['start', '-start']).default('start').describe('By start: soonest first (start) or latest first (-start).'),
      timeZone: TimeZone.optional(),
      expand: z
        .enum(['occurrences'])
        .optional()
        .describe("occurrences: a series answers one item per occurrence instead of one for the series, each with occurrenceDate and its own start, end and status; status, filter and dates then apply to each occurrence. A single booking's occurrenceDate is null."),
    }),
    output: z.object({
      bookings: z.array(
        Booking.extend({
          display: z.object({ timeZone: z.string(), start: LocalStart }),
          occurrenceDate: LocalDate.nullable().optional(),
        }),
      ),
      cursor: z.string().nullable(),
      busy: z.array(z.object({ userId: Id, start: Instant, end: Instant, title: z.string().nullable() })),
    }),
    tables: [],
    actionClass: 'read',
    bearer: { paths: ['bookings.selfService'], right: 'edit' },
    permission: { module: CALENDARS, action: 'view' },
    principals: [...PRINCIPALS, 'live-ai-agent'],
    examples: [{}, { filter: 'all', view: 'week', from: '2027-06-14', to: '2027-06-20' }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.from !== undefined && input.to !== undefined && input.to < input.from) throw invalid('to', 'The range ends before it starts.');
      const zone = input.timeZone ?? (await ownZone(context));
      if (input.opportunityId !== undefined) {
        const opportunity = await visibleRecord(context, place, input.opportunityId);
        if (opportunity.kind !== OPPORTUNITY_KIND) throw notFound();
      }
      const key = inputKey('calendars.bookings.list', input);
      const position = readPosition(input.cursor, key);
      const limit = input.limit ?? 50;
      const matched = input.search === undefined ? undefined : await contactsNamed(context, db, place, input.search);
      const after = position.after ? { at: Date.parse(position.after.at), id: position.after.id, date: cursorDate(position.offset) } : null;
      const { items, more } = await listItems(context, db, place, { ...input, contactIds: matched }, zone, after, limit);
      const last = items.at(-1);
      const pageRows = items.map((item) => item.row);
      const notes = await notesOf(db, place, [...new Set(pageRows.map((r) => r.id))]);
      const withOpportunity = await withOpportunities(context, db, place, pageRows);
      const opportunityOf = new Map(withOpportunity.map((row) => [row.id, row]));
      return {
        bookings: items.map(({ row, occurrence, at }) => {
          const local = localOf(at, zone);
          const whole = bookingOutAt(origin, opportunityOf.get(row.id) ?? row, notes.get(row.id));
          return {
            ...(occurrence === null ? whole : occurrenceOut(whole, occurrence)),
            display: { timeZone: zone, start: { date: local.date, time: local.time, offset: local.offset } },
            ...(input.expand === 'occurrences' ? { occurrenceDate: occurrence?.originalDate ?? null } : {}),
          };
        }),
        cursor: more && last ? writeListPosition({ offset: cursorOffset(last.date), asOf: null, after: { at: new Date(last.at).toISOString(), id: last.row.id } }, key) : null,
        busy: input.userIds?.length
          ? (await outsideBusy(db, place, input.userIds, input.from === undefined ? context.now() - 86_400_000 : resolveLocal(input.from, '00:00', zone).at, input.to === undefined ? context.now() + 400 * 86_400_000 : resolveLocal(addDays(input.to, 1), '00:00', zone).at)).map((b) => ({
              userId: b.userIds[0] ?? '',
              start: new Date(b.start).toISOString(),
              end: new Date(b.end).toISOString(),
              title: null,
            }))
          : [],
      };
    },
  });

  const exportBookings = recordTool({
    name: 'calendars.bookings.export',
    title: 'Export appointments',
    description: 'Exports the appointments the caller may see as a CSV file, opened through records.files.link, filtered as calendars.bookings.list filters them. An internal agent waits for a person: every bulk export does.',
    input: z.object({
      filter: z.enum(['upcoming', 'cancelled', 'all']).default('all'),
      columns: z.array(z.string().max(50)).max(30).default([]),
      from: LocalDate.optional(),
      to: LocalDate.optional(),
      dateBy: z.enum(['appointment', 'booked']).default('appointment').describe('Whether from and to are days of the appointment (the day it starts in; a series in every day its occurrences still run in) or of when it was booked. The booking Metrics count a series once, at its first start.'),
      calendarIds: listParam(Id).optional(),
      userIds: listParam(Id).optional(),
      contactId: Id.optional(),
      opportunityId: Id.optional(),
      status: z.string().max(100).optional(),
      search: z.string().trim().min(1).max(200).optional(),
      timeZone: TimeZone.optional().describe('The zone from and to are days in; UTC when absent.'),
    }),
    output: z.object({ id: Id, status: z.enum(['queued', 'running', 'finished']), count: z.number().int(), fileId: Id.nullable() }),
    tables: ['calendar_objects', 'owned_files'],
    actionClass: 'irreversible',
    permission: { module: CALENDARS, action: 'export' },
    sensitive: { kind: 'bulk-export' },
    copy: RECORD_DATA,
    examples: [{ filter: 'all' }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.from !== undefined && input.to !== undefined && input.to < input.from) throw invalid('to', 'The range ends before it starts.');
      if (input.opportunityId !== undefined) {
        const opportunity = await visibleRecord(context, place, input.opportunityId);
        if (opportunity.kind !== OPPORTUNITY_KIND) throw notFound();
      }
      const contactIds = input.search === undefined ? undefined : await contactsNamed(context, db, place, input.search);
      const found = await visibleOnly(context, db, place, await listRows(db, place, { ...input, contactIds }, input.timeZone ?? 'UTC'));
      const hidden = hiddenKeys(await loadFields(db, place, BOOKING_KIND), context.visibility);
      const all = ['id', 'calendarId', 'contactId', 'title', 'status', 'start', 'end', 'timeZone', 'seats', 'userIds', 'resourceIds', 'source', 'reschedules', 'createdAt', 'cancelledAt'].filter((c) => !hidden.has(c));
      const columns = input.columns.length ? input.columns : all;
      for (const [i, column] of columns.entries()) if (!all.includes(column)) throw invalid(`columns.${i}`, `Unknown column ${column}. Use: ${all.join(', ')}.`);
      const holds = holdsJson({ fields: { [BOOKING_KIND]: columns } });
      const csv = toCsv([columns, ...found.map((row) => columns.map((c) => (bookingOutAt(origin, row) as Record<string, unknown>)[c]))]);
      const id = uuidv7();
      const made = await insertObject<ExportData>(db, place, KINDS.export, id, { status: 'finished', count: found.length, fileId: null, by: actingUser(context.tenant), holds });
      const file = await addOwnedFile(db, place, deps.files, {
        ownerKind: KINDS.export,
        ownerId: id,
        name: `appointments-${new Date(context.now()).toISOString().slice(0, 10)}.csv`,
        contentType: 'text/csv',
        content: Buffer.from(csv),
        createdBy: { kind: context.tenant.principal.kind, id: context.tenant.principal.id },
      });
      const saved = await saveObject(db, place, made, { status: 'finished', count: found.length, fileId: file.id, by: actingUser(context.tenant), holds });
      logObject(context, null, saved);
      return { id, status: 'finished' as const, count: found.length, fileId: file.id };
    },
  });

  const paymentReport = recordTool({
    name: 'calendars.bookings.payment.report',
    notShownOnce: ['selfService'],
    title: "Apply an appointment's payment",
    description:
      "Payments reports a paid, failed or refunded checkout for an appointment, inside its own paying calls only: as the payer on the hosted page, the provider's signed event, or staff marking an order paid or unpaid by hand. A paid appointment is booked (or, if its hold ran out and the time was taken meanwhile, cancelled, and the answer asks Payments to refund the payment in full); a failed payment lets the hold run out; a refund shows on the booking.",
    input: z.object({
      bookingId: Id,
      checkoutId: Id,
      paymentId: Id.optional(),
      status: z.enum(['paid', 'failed', 'refunded']),
      amount: Money,
    }),
    output: Booking.extend({ refund: z.object({ reason: z.string() }).nullable() }),
    tables: ['records', 'bookings'],
    actionClass: 'compensatable',
    permission: { module: CALENDARS, action: 'create' },
    principals: [...PRINCIPALS, 'visitor', 'provider'],
    nestedIn: PAYING_TOOLS,
    copy: RECORD_DATA,
    examples: [{ bookingId: EXAMPLE_ID, checkoutId: EXAMPLE_ID, paymentId: EXAMPLE_ID, status: 'paid', amount: { amountMicros: 60_000_000, currency: 'GBP' } }],
    handler: async (input, context) => {
      const origin = await deps.origin(context);
      if ((context.via?.length ?? 0) === 0) throw forbidden("Only Payments reports a booking's payment, inside its own call.");
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await takeUnderContact(db, place, input.bookingId, { visit: true });
      const versions = await lockRecords(db, place, [input.bookingId]);
      const [row] = await loadBookings(db, place, [input.bookingId]);
      if (!row) throw notFound();
      const before = { row, version: versions.get(row.id) ?? 1 };
      const currency = row.total?.currency ?? row.payment.due?.currency;
      if (currency !== undefined && currency !== input.amount.currency) throw invalid('amount', `The booking is paid in ${currency}, not ${input.amount.currency}.`);
      const event = (type: string, booked = false) =>
        context.activity.event({ type, schemaVersion: 1, recordKind: BOOKING_KIND, recordId: row.id, data: { bookingId: row.id, checkoutId: input.checkoutId, paymentId: input.paymentId ?? null, status: input.status, booked } });
      if (input.status === 'failed' || (input.status === 'paid' && input.paymentId !== undefined && row.payment.paymentIds.includes(input.paymentId))) {
        return kept(context, { ...bookingOutAt(origin, row), refund: null });
      }
      const next: BookingRow = { ...row, payment: { ...row.payment } };
      const others = await rows<BookingRow>(db, `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND visit_id = $3 AND id <> $3`, [
        place.subAccountId,
        place.accountId,
        row.id,
      ]);
      let refund: { reason: string } | null = null;
      let paidAfterCancel = false;
      let free = true;
      if (input.status === 'refunded') {
        next.payment = { ...next.payment, status: 'refunded', refunded: input.amount };
      } else {
        const paid = (row.payment.paid?.amountMicros ?? 0) + input.amount.amountMicros;
        const total = row.total?.amountMicros ?? paid;
        const ids = input.paymentId === undefined ? row.payment.paymentIds : [...row.payment.paymentIds, input.paymentId];
        next.payment = {
          ...next.payment,
          status: paid >= total ? 'paid' : 'part-paid',
          paymentIds: ids,
          paid: { amountMicros: paid, currency: input.amount.currency },
          due: paid >= total ? null : { amountMicros: total - paid, currency: input.amount.currency },
        };
        const lapsed = [row, ...others].filter((r) => r.status === 'held' && (r.hold_expires_at === null || r.hold_expires_at.getTime() <= context.now()));
        if (lapsed.length > 0) await lockKeys(db, [row, ...others].flatMap((r) => [r.calendar_id, ...r.user_ids, ...r.resource_ids]));
        for (const r of lapsed) if (free) free = await stillFree(db, place, r, context.now());
        if (!free) {
          refund = {
            reason: others.length > 0 ? 'A time you picked for your visit was taken before your payment arrived, so the visit was not booked.' : 'The time you picked was taken before your payment arrived, so it was not booked.',
          };
        }
        if (row.status === 'held') {
          if (free) {
            next.status = 'booked';
            next.hold_expires_at = null;
          } else {
            next.status = 'cancelled';
            next.cancelled_at = new Date(context.now());
            next.hold_expires_at = null;
            next.reminders = removeReminders(row.reminders, null, 'The time was taken before the payment arrived.');
          }
        } else if (row.status === 'cancelled') paidAfterCancel = true;
      }
      const saved = await updateBooking(db, place, next, deps.now());
      logBooking(context, before, saved);
      const booked = row.status === 'held' && saved.row.status === 'booked';
      if (input.status !== 'paid' || PAID_RAISERS.includes(context.tenant.principal.kind)) event(`calendars.booking.payment-${input.status}`, booked);
      else if (booked) await planConfirmation(db, row.id);
      if (paidAfterCancel && input.paymentId !== undefined) {
        const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
        refundDue(context, saved.row, cal.data, { by: 'paid-after-cancel', paymentId: input.paymentId });
      }
      for (const other of others) {
        const otherVersions = await lockRecords(db, place, [other.id]);
        const follows: BookingRow = { ...other, payment: { ...other.payment, status: saved.row.payment.status, paymentIds: saved.row.payment.paymentIds } };
        if (other.status === 'held' && input.status === 'paid' && free && saved.row.status === 'booked') Object.assign(follows, { status: 'booked', hold_expires_at: null });
        if (other.status === 'held' && !free) Object.assign(follows, { status: 'cancelled', cancelled_at: new Date(context.now()), hold_expires_at: null, reminders: removeReminders(other.reminders, null, 'The time was taken before the payment arrived.') });
        const changed = await updateBooking(db, place, follows, deps.now());
        logBooking(context, { row: other, version: otherVersions.get(other.id) ?? 1 }, changed);
      }
      return { ...bookingOutAt(origin, saved.row), refund };
    },
  });

  const paymentFound: typeof paymentReport = {
    ...paymentReport,
    name: 'calendars.bookings.payment.found',
    title: "Apply an appointment's payment the platform found",
    description:
      "For the platform's look at pending payments only (payments.charges.look): an appointment's checkout payment whose provider never sent word of it, read from the provider since, applied as the provider's event would apply it: paid, the appointment is booked (or cancelled and refunded in full when its time was taken meanwhile); failed, its hold runs out.",
    principals: ['system'],
    settles: true,
  };
  delete paymentFound.nestedIn;

  const paymentTakes = recordTool({
    name: 'calendars.bookings.payment.takes',
    title: "Name what an appointment's payment report locks",
    description:
      "For Payments only, inside its own paying calls: the Records calendars.bookings.payment.report locks for an appointment, as ids: the appointment and every other appointment of its service menu visit, and their Contact. The paying call takes them before any Payments row. An id that names no appointment names nothing.",
    input: z.object({ bookingId: Id }),
    output: z.object({ bookingIds: z.array(Id), contactIds: z.array(Id) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    principals: [...PRINCIPALS, 'visitor', 'provider'],
    nestedIn: PAYING_TOOLS,
    examples: [{ bookingId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const taken = await bookingsTaken(dbOf(context), placeOf(context.tenant), input.bookingId, true);
      return { bookingIds: taken.map((b) => b.id), contactIds: [...new Set(taken.map((b) => b.contact_id))].sort() };
    },
  });

  const paymentFoundTakes: typeof paymentTakes = {
    ...paymentTakes,
    name: 'calendars.bookings.payment.found-takes',
    title: "Name what reporting a found appointment payment locks",
    description:
      "For the platform's looks at pending payments and refunds only (payments.charges.look, payments.refunds.look): the Records calendars.bookings.payment.found locks for an appointment, as ids, as calendars.bookings.payment.takes names them for Payments' other paying calls.",
    principals: ['system'],
    nestedIn: [LOOK_TOOL, REFUND_LOOK_TOOL],
    settles: true,
  };

  return [slotsList, toVisitor(create), get, preview, toVisitor(reschedule), toVisitor(cancel), update, list, exportBookings, paymentReport, paymentFound, paymentTakes, paymentFoundTakes];
}

interface ExportData {
  status: 'finished';
  count: number;
  fileId: string | null;
  by: string | null;
  holds?: ReturnType<typeof holdsJson>;
}

async function stillFree(db: ClientBase, place: Place, row: BookingRow, now: number): Promise<boolean> {
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
  await lockKeys(db, [cal.id, ...row.user_ids, ...row.resource_ids]);
  const setting = await settingFor(db, place, cal.id, cal.data, row.start_at.getTime(), row.end_at.getTime(), now, [row.id]);
  return fits(setting, { userIds: row.user_ids, resourceIds: row.resource_ids }, row.start_at.getTime(), row.end_at.getTime(), row.seats, { skipRules: true }).ok;
}

function changeStart(row: BookingRow, occurrenceDate: string | undefined, now: number): number {
  if (!row.recurrence) return row.start_at.getTime();
  const named = occurrenceDate === undefined ? null : occurrenceOf(row, occurrenceDate);
  if (named) return named.start;
  const next = occurrencesRead(row)
    .filter((o) => !o.cancelled && o.end > now)
    .sort((a, b) => a.start - b.start)[0];
  return next?.start ?? row.start_at.getTime();
}

export function cutOffWords(hours: number): string {
  if (hours === 24) return 'a day';
  if (hours > 24 && hours % 24 === 0) return `${hours / 24} days`;
  return hours === 1 ? 'an hour' : `${hours} hours`;
}

async function cutOff<T extends { row: BookingRow }>(db: ClientBase, place: Place, found: T, now: number, what: 'moved' | 'cancelled', occurrenceDate?: string): Promise<T> {
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, found.row.calendar_id, { trash: true });
  try {
    refusePastCutOff(cal.data, changeStart(found.row, occurrenceDate, now), now, what);
  } catch (error) {
    throw found.row.visit_id !== null && error instanceof ToolError ? forService(cal.data.name, error) : error;
  }
  return found;
}

function refusePastCutOff(cal: CalendarData, start: number, now: number, what: 'moved' | 'cancelled'): void {
  const hours = cal.selfServiceUntilHours;
  if (hours !== null && start - now < hours * 3_600_000) {
    throw forbidden(`This booking can no longer be ${what} online: changes are taken up to ${cutOffWords(hours)} before it starts. Please contact the business to change it.`);
  }
}

async function withinSelfService<T extends { row: BookingRow }>(context: ToolContext, db: ClientBase, place: Place, found: T, now: number, what: 'moved' | 'cancelled', occurrenceDate?: string): Promise<T> {
  return selfService(context) ? cutOff(db, place, found, now, what, occurrenceDate) : found;
}

async function tokenBooking(db: ClientBase, place: Place, id: string, token: string | undefined): Promise<{ row: BookingRow; version: number }> {
  const found = await rows<{ public_token: string | null }>(db, 'SELECT public_token FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  if (token === undefined || found[0]?.public_token !== token) throw new ToolError({ code: 'unauthenticated', message: 'This link does not open that booking.' });
  const versions = await lockRecords(db, place, [id]);
  if ((await bookingTrashed(db, place, id)) || (await erasedAmong(db, place, [id])).has(id)) throw new ToolError({ code: 'unauthenticated', message: 'This link does not open that booking.' });
  const [row] = await loadBookings(db, place, [id]);
  if (!row) throw notFound();
  return { row, version: versions.get(id) ?? 1 };
}

interface ListFilters {
  filter: string;
  from?: string | undefined;
  to?: string | undefined;
  dateBy?: 'appointment' | 'booked' | undefined;
  calendarIds?: string[] | undefined;
  userIds?: string[] | undefined;
  contactId?: string | undefined;
  opportunityId?: string | undefined;
  status?: string | undefined;
  search?: string | undefined;
}

async function contactsNamed(context: ToolContext, db: ClientBase, place: Place, words: string): Promise<string[]> {
  if (isVisitor(context)) return [];
  try {
    const env = await filterEnv(db, place, 'contact', context);
    const found = await queryRecords(db, env, context.visibility, {
      filter: { any: [{ field: 'firstName', op: 'contains', value: words }, { field: 'lastName', op: 'contains', value: words }] },
      limit: 1000,
      uncounted: true,
    });
    return found.ids;
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'invalid_input') return [];
    throw error;
  }
}

interface ListItem {
  row: BookingRow;
  occurrence: OccurrenceRead | null;
  at: number;
  date: string | null;
}

function cursorOffset(date: string | null): number {
  return date === null ? 0 : Number(date.replace(/-/g, ''));
}

function cursorDate(offset: number): string | null {
  const digits = String(offset);
  if (offset === 0 || !/^\d{8}$/.test(digits)) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

function compareItems(a: { at: number; id: string; date: string | null }, b: { at: number; id: string; date: string | null }): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  const x = a.date ?? '';
  const y = b.date ?? '';
  return x === y ? 0 : x < y ? -1 : 1;
}

async function listItems(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  input: ListFilters & { view?: string; contactIds?: string[] | undefined; expand?: 'occurrences' | undefined; sort: 'start' | '-start' },
  zone: string,
  after: { at: number; id: string; date: string | null } | null,
  limit: number,
): Promise<{ items: ListItem[]; more: boolean }> {
  const desc = input.sort === '-start';
  const perOccurrence = input.expand === 'occurrences' || input.filter === 'upcoming';
  const batch = Math.min(500, Math.max(200, limit * 2));
  const whole: ListItem[] = [];
  let keyset = after ? { at: new Date(after.at), id: after.id } : null;
  for (;;) {
    const found = await listRows(db, place, { ...input, kind: perOccurrence ? 'single' : 'any' }, zone, { after: keyset, limit: batch, sort: input.sort });
    for (const row of await visibleOnly(context, db, place, found)) {
      if (whole.length > limit) break;
      whole.push({ row, occurrence: null, at: row.start_at.getTime(), date: null });
    }
    const last = found.at(-1);
    if (whole.length > limit || found.length < batch || !last) break;
    keyset = { at: last.start_at, id: last.id };
  }
  if (!perOccurrence) return { items: whole.slice(0, limit), more: whole.length > limit };

  const now = context.now();
  const since = input.from === undefined ? undefined : resolveLocal(input.from, '00:00', zone).at;
  const until = input.to === undefined ? undefined : resolveLocal(addDays(input.to, 1), '00:00', zone).at;
  const grid = input.dateBy !== 'booked' && input.view !== undefined && input.view !== 'list';
  const inDays = (o: OccurrenceRead) => {
    if (input.dateBy === 'booked') return true;
    if (grid) return (since === undefined || o.end > since) && (until === undefined || o.start < until);
    return (since === undefined || o.start >= since) && (until === undefined || o.start < until);
  };
  const passes = (o: OccurrenceRead) =>
    inDays(o) &&
    (input.filter !== 'upcoming' || (!o.cancelled && o.end > now)) &&
    (input.filter !== 'cancelled' || o.cancelled) &&
    (input.status === undefined || o.status.toLowerCase() === input.status.toLowerCase());
  const series: ListItem[] = [];
  const seriesRows = await visibleOnly(context, db, place, await listRows(db, place, { ...input, kind: 'series' }, zone));
  for (const row of seriesRows) {
    const shown = occurrencesRead(row).filter(passes).sort((a, b) => a.start - b.start);
    const picked = input.filter === 'upcoming' && input.expand !== 'occurrences' ? shown.slice(0, 1) : shown;
    for (const o of picked) series.push({ row, occurrence: o, at: o.start, date: o.originalDate });
  }
  const keyOf = (item: ListItem) => ({ at: item.at, id: item.row.id, date: item.date });
  const sign = desc ? -1 : 1;
  const afterCursor = (item: ListItem) => after === null || sign * compareItems(keyOf(item), after) > 0;
  const merged = [...whole, ...series.filter(afterCursor)].sort((a, b) => sign * compareItems(keyOf(a), keyOf(b)));
  return { items: merged.slice(0, limit), more: merged.length > limit };
}

async function listRows(
  db: ClientBase,
  place: Place,
  input: ListFilters & { view?: string; contactIds?: string[] | undefined; kind?: 'any' | 'single' | 'series' },
  zone: string,
  page: { after: { at: Date; id: string } | null; limit: number; sort?: 'start' | '-start' } | null = null,
): Promise<BookingRow[]> {
  const where = ['sub_account_id = $1', 'account_id = $2', NOT_TRASHED];
  const values: unknown[] = [place.subAccountId, place.accountId];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    where.push(sql.replace('$?', `$${values.length}`));
  };
  const lastEnd = `coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END)`;
  const series = input.kind === 'series';
  if (input.kind === 'single') where.push('recurrence IS NULL');
  if (series) where.push('recurrence IS NOT NULL');
  if (input.filter === 'upcoming') where.push(`status <> 'cancelled'`, `${lastEnd} > now()`);
  if (input.filter === 'cancelled' && !series) where.push(`status = 'cancelled'`);
  const since = input.from === undefined ? undefined : new Date(resolveLocal(input.from, '00:00', zone).at);
  const until = input.to === undefined ? undefined : new Date(resolveLocal(addDays(input.to, 1), '00:00', zone).at);
  if (input.dateBy !== 'booked' && input.view !== undefined && input.view !== 'list') {
    if (since !== undefined) add(`${lastEnd} > $?`, since);
    if (until !== undefined) add('start_at < $?', until);
  } else {
    const column = input.dateBy === 'booked' ? 'created_at' : COUNTED_START;
    if (since !== undefined && column === 'created_at') add('created_at >= $?', since);
    if (since !== undefined && column === COUNTED_START) {
      values.push(since);
      where.push(`(${COUNTED_START} >= $${values.length} OR (recurrence IS NOT NULL AND ${lastEnd} > $${values.length}))`);
    }
    if (until !== undefined) add(`${column} < $?`, until);
  }
  if (input.calendarIds?.length) add('calendar_id = ANY ($?::uuid[])', input.calendarIds);
  if (input.userIds?.length) add('user_ids && $?::uuid[]', input.userIds);
  if (input.contactId !== undefined) add('contact_id = $?', input.contactId);
  if (input.opportunityId !== undefined) {
    values.push(input.opportunityId);
    const at = `$${values.length}::uuid`;
    where.push(
      `EXISTS (SELECT 1 FROM record_links l WHERE l.sub_account_id = bookings.sub_account_id AND l.account_id = bookings.account_id AND l.deleted_at IS NULL
         AND ((l.from_id = bookings.id AND l.to_id = ${at}) OR (l.to_id = bookings.id AND l.from_id = ${at})))`,
    );
  }
  if (input.status !== undefined && !series) add('lower(status) = lower($?)', input.status);
  if (input.search !== undefined) {
    values.push(`%${input.search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, input.contactIds ?? []);
    where.push(`(title ILIKE $${values.length - 1} OR contact_id = ANY ($${values.length}::uuid[]))`);
  }
  const desc = page?.sort === '-start';
  if (page?.after) {
    values.push(page.after.at, page.after.id);
    where.push(`(start_at, id) ${desc ? '<' : '>'} ($${values.length - 1}, $${values.length}::uuid)`);
  }
  const order = desc ? 'start_at DESC, id DESC' : 'start_at, id';
  return rows<BookingRow>(db, `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${page?.limit ?? 5000}`, values);
}

export interface NewBooking {
  id: string;
  calendarId: string;
  contactId: string;
  status: string;
  start: number;
  end: number;
  zone: string;
  seats: number;
  guests: { name: string; email: string }[];
  team: Team;
  cal: CalendarData;
  rule: SeriesRule | null;
  seriesEnd: Date | null;
  holdExpiresAt: Date | null;
  payment: PaymentState;
  location: BookingLocation;
  lines: BookingLine[];
  total: Money | null;
  reminders: BookingRow['reminders'];
  answers: Record<string, unknown>;
  linkId: string | null;
  visitId: string | null;
  token: { value: string; expiresAt: Date | null };
  importKey?: string;
  source?: BookingSource;
  title?: string | null;
  bookedAs?: KeptBookedAs | null;
}

export async function insertBooking(db: ClientBase, place: Place, b: NewBooking, now: number): Promise<BookingRow> {
  await db.query(`INSERT INTO records (sub_account_id, account_id, kind, id) VALUES ($1, $2, '${BOOKING_KIND}', $3)`, [place.subAccountId, place.accountId, b.id]);
  const token = b.token.value;
  await db.query(
    `INSERT INTO bookings (sub_account_id, account_id, id, calendar_id, contact_id, status, start_at, end_at, time_zone, seats, guests, user_ids, resource_ids,
       buffer_before, buffer_after, recurrence, series_end_at, hold_expires_at, payment, location, lines, total, reminders, answers, link_id, visit_id, public_token,
       imported, import_key, source, title, occurrence_facts, booked_as)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::uuid[], $13::uuid[], $14, $15, $16::jsonb, $17, $18, $19::jsonb, $20::jsonb, $21::jsonb,
       $22::jsonb, $23::jsonb, $24::jsonb, $25, $26, $27, $28, $29, $30, $31, $16::jsonb IS NOT NULL, $32::jsonb)`,
    [
      place.subAccountId,
      place.accountId,
      b.id,
      b.calendarId,
      b.contactId,
      b.status,
      new Date(b.start),
      new Date(b.end),
      b.zone,
      b.seats,
      JSON.stringify(b.guests),
      b.team.userIds,
      b.team.resourceIds,
      b.cal.bufferBeforeMinutes,
      b.cal.bufferAfterMinutes,
      b.rule === null ? null : JSON.stringify(b.rule),
      b.seriesEnd,
      b.holdExpiresAt,
      JSON.stringify(b.payment),
      JSON.stringify(b.location),
      JSON.stringify(b.lines),
      b.total === null ? null : JSON.stringify(b.total),
      JSON.stringify(b.reminders),
      JSON.stringify(b.answers),
      b.linkId,
      b.visitId,
      token,
      b.importKey !== undefined,
      b.importKey ?? null,
      b.source ?? (b.importKey !== undefined ? 'import' : null),
      b.title ?? null,
      b.bookedAs ? JSON.stringify(b.bookedAs) : null,
    ],
  );
  await addPublicToken(db, { kind: BOOKING_TOKEN, value: token, expiresAt: b.token.expiresAt ?? undefined });
  await keepLink(db, b.id);
  const [row] = await loadBookings(db, place, [b.id]);
  if (!row) throw new Error('a new booking came back empty');
  await keepReminderEvents(db, row, now);
  return row;
}

export async function updateBooking(db: ClientBase, place: Place, row: BookingRow, now: number): Promise<{ row: BookingRow; version: number }> {
  const changed = outsideChanged({ status: '$4', start: '$5', end: '$6', recurrence: '$8::jsonb', exceptions: '$9::jsonb' });
  const written = await db.query(
    `UPDATE bookings SET status = $4, start_at = $5, end_at = $6, time_zone = $7, recurrence = $8::jsonb, exceptions = $9::jsonb, series_end_at = $10,
       hold_expires_at = $11, payment = $12::jsonb, reminders = $13::jsonb, answers = $14::jsonb, cancelled_at = $15, reschedules = coalesce($16, reschedules), title = $17,
       notices = coalesce($18::jsonb, notices), ${FACTS_PER_OCCURRENCE},
       -- Moved or cancelled, or one of its occurrences: its copies in the outside calendar follow (the sync takes it again).
       synced_at = CASE WHEN ${changed} THEN NULL ELSE synced_at END,
       sync_attempts = CASE WHEN ${changed} THEN 0 ELSE sync_attempts END,
       -- Parked for a broken connection: taken again now it changed, and parked again if that still waits.
       ${unparkWhen(changed)}
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND ($19::boolean OR erased_at IS NULL)`,
    [
      place.subAccountId,
      place.accountId,
      row.id,
      row.status,
      row.start_at,
      row.end_at,
      row.time_zone,
      row.recurrence === null ? null : JSON.stringify(row.recurrence),
      JSON.stringify(row.exceptions),
      row.series_end_at,
      row.hold_expires_at,
      JSON.stringify(row.payment),
      JSON.stringify(row.reminders),
      JSON.stringify(row.answers),
      row.cancelled_at,
      row.reschedules ?? null,
      row.title ?? null,
      row.notices ? JSON.stringify(row.notices) : null,
      row.erased_at !== null && row.erased_at !== undefined,
    ],
  );
  if (written.rowCount === 0) throw notFound();
  if (row.public_token !== null) await keepLink(db, row.id);
  const { rows: bumped } = await db.query<{ version: string }>('UPDATE records SET version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [
    place.subAccountId,
    place.accountId,
    row.id,
  ]);
  const [saved] = await loadBookings(db, place, [row.id]);
  if (!saved) throw notFound();
  await keepReminderEvents(db, saved, now);
  return { row: saved, version: Number(bumped[0]?.version ?? 1) };
}

export async function refuseDoubleBooking(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  calendarId: string,
  contactId: string,
  occurrences: readonly Occurrence[],
  except: readonly string[],
  path: string,
  taken?: () => ToolError,
): Promise<void> {
  const first = occurrences.map((o) => o.start).reduce((m, v) => Math.min(m, v), Infinity);
  const last = occurrences.map((o) => o.end).reduce((m, v) => Math.max(m, v), -Infinity);
  const found = await rows<BookingRow>(
    db,
    `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND calendar_id = $3 AND contact_id = $4 AND ${LIVE}
       AND start_at < $6 AND coalesce(series_end_at, CASE WHEN recurrence IS NULL THEN end_at ELSE 'infinity'::timestamptz END) > $5 AND NOT (id = ANY ($7::uuid[]))`,
    [place.subAccountId, place.accountId, calendarId, contactId, new Date(first), new Date(last), [...except]],
  );
  for (const row of found) {
    for (const theirs of occurrencesOf(row)) {
      if (theirs.state === 'cancelled') continue;
      if (occurrences.some((o) => o.start < theirs.end && theirs.start < o.end)) {
        if (taken !== undefined) throw taken();
        throw invalid(path, selfService(context) ? WHY.busy : 'This Contact already has a booking on this Calendar then.');
      }
    }
  }
}

async function opportunityLockedFirst(db: ClientBase, place: Place, bookingId: string, opportunityId: string): Promise<boolean> {
  const booked = await rows<{ contact_id: string }>(db, 'SELECT contact_id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, bookingId]);
  const contactId = booked[0]?.contact_id;
  return contactId !== undefined && (await ownerPartnersOf(db, place, [contactId])).has(opportunityId);
}

async function takeBooked(db: ClientBase, place: Place, contactId: string, opportunityId: string | undefined): Promise<void> {
  if (opportunityId !== undefined && (await ownerPartnersOf(db, place, [contactId])).has(opportunityId)) {
    await lockRecords(db, place, [contactId, opportunityId]);
    return;
  }
  await holdRecords(db, place, [contactId]);
  if (opportunityId !== undefined) await lockRecords(db, place, [opportunityId]);
}

async function opportunityFor(context: ToolContext, db: ClientBase, place: Place, id: string, contactId: string | null, options: { lock: boolean } = { lock: true }): Promise<string> {
  if (selfService(context)) throw invalid('opportunityId', 'A booking page links no Opportunity; staff link one to the appointment.');
  const message = 'The selected Opportunity could not be found.';
  const missing = () => new ToolError({ code: 'not_found', message, fields: [{ path: 'opportunityId', message }] });
  const record = await visibleRecord(context, place, id, { lock: options.lock }).catch((error: unknown) => {
    if (error instanceof ToolError && error.body.code === 'not_found') throw missing();
    throw error;
  });
  if (record.kind !== OPPORTUNITY_KIND) throw missing();
  await requireKindRight(context, place, OPPORTUNITY_KIND, 'edit');
  if (contactId !== null) {
    const owner = (await standardValues(db, place, OPPORTUNITY_KIND, [record.id], ['contactId'])).get(record.id)?.['contactId'] ?? null;
    if (owner !== contactId) throw invalid('opportunityId', "That Opportunity is another Contact's: an appointment links only an Opportunity of the Contact it books.");
  }
  return record.id;
}

async function linkOpportunity(context: ToolContext, db: ClientBase, place: Place, booking: { id: string; contact_id: string }, opportunityId: string | null, replace = false): Promise<void> {
  if (opportunityId === null && !replace) return;
  const bookingId = booking.id;
  const target = opportunityId === null ? null : await opportunityFor(context, db, place, opportunityId, booking.contact_id);
  const existing = replace ? await linksToKind(db, place, bookingId, OPPORTUNITY_KIND) : [];
  const stale = existing.filter((l) => l.otherId !== target);
  for (const gone of await removeLinks(db, place, stale.map((l) => l.id))) {
    const was = stale.find((l) => l.id === gone.id);
    changed(context, 'link', gone.id, was ? { value: linkSnapshot(was), version: was.version } : null, { value: linkSnapshot(gone), version: gone.version });
  }
  if (target === null || existing.some((l) => l.otherId === target)) return;
  const label = await standardLinkLabel(context, db, place, BOOKING_OPPORTUNITY_LABEL);
  const pair = label.fromKind === OPPORTUNITY_KIND ? { fromId: target, toId: bookingId, labelId: label.id } : { fromId: bookingId, toId: target, labelId: label.id };
  for (const made of await addLinks(db, place, [pair])) changed(context, 'link', made.id, null, { value: linkSnapshot(made), version: made.version });
}

async function keepFollowUp(db: ClientBase, place: Place, row: BookingRow, now: number): Promise<void> {
  const key = `calendar-follow-up:${row.id}`;
  await cancelEvents(db, key);
  if (row.status !== 'showed') return;
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
  const follow = cal.data.followUp;
  if (!follow || follow.messages.length === 0) return;
  await scheduleEvent(db, { key, type: FOLLOW_UP_DUE, recordKind: BOOKING_KIND, recordId: row.id, data: {}, at: new Date(now + follow.minutesAfter * MINUTE).toISOString(), now });
}

async function keepOccurrenceFollowUps(db: ClientBase, place: Place, row: BookingRow, next: BookingRow, now: number): Promise<NonNullable<BookingRow['notices']> | null> {
  const was = new Map(occurrencesRead(row).map((o) => [o.originalDate, o.status]));
  let notices: NonNullable<BookingRow['notices']> | null = next.notices ?? row.notices ?? null;
  let follow: CalendarData['followUp'] | null = null;
  let read = false;
  for (const o of occurrencesRead(next)) {
    const from = was.get(o.originalDate);
    const date = o.originalDate;
    if (from === undefined || from === o.status || date === null) continue;
    const key = `calendar-follow-up:${row.id}:${date}`;
    if (from === 'showed') {
      await cancelEvents(db, key);
      notices = (notices ?? []).map((n) => (n.kind === 'follow-up' && n.status === 'queued' && n.items[0]?.date === date ? { ...n, status: 'dropped' as const } : n));
    }
    if (o.status !== 'showed') continue;
    if (!read) {
      follow = (await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true })).data.followUp ?? null;
      read = true;
    }
    if (!follow || follow.messages.length === 0) continue;
    const dueAt = new Date(now + follow.minutesAfter * MINUTE).toISOString();
    notices = withNotices({ notices }, [{ kind: 'follow-up', items: [{ date, start: new Date(o.start).toISOString(), previousStart: null }], dueAt }], now);
    await scheduleEvent(db, { key, type: FOLLOW_UP_DUE, recordKind: BOOKING_KIND, recordId: row.id, data: {}, at: dueAt, now });
  }
  return notices;
}

function requireAnswers(context: ToolContext, cal: CalendarData, answers: Record<string, unknown>): void {
  const [problem] = answerProblems(cal.form.fields, answers, { required: selfService(context) });
  if (problem) throw invalid(`answers.${problem.key}`, problem.message);
}

function paymentOf(cal: CalendarData, lines: readonly BookingLine[], pay: 'full' | 'deposit' | undefined): PaymentState {
  const total = totalOf(lines);
  if (!cal.payment || !total || total.amountMicros <= 0) return NO_PAYMENT;
  const deposit = pay === 'deposit' && cal.payment.deposit ? cal.payment.deposit : null;
  const products = lines.filter((l) => l.kind === 'product').reduce((n, l) => n + l.amount.amountMicros, 0);
  return {
    status: 'pending',
    paymentAccountId: cal.payment.paymentAccountId,
    paymentIds: [],
    paid: null,
    due: deposit ? money(deposit.amountMicros + products, deposit.currency) : total,
    refunded: null,
    ...(deposit && cal.payment.chargeRestHoursBefore !== null ? { restHoursBefore: cal.payment.chargeRestHoursBefore } : {}),
  };
}

function givenAddress(cal: CalendarData, answers: Record<string, unknown> | undefined): unknown {
  for (const field of cal.form.fields) {
    const answer = field.type === 'address' && answers ? own(answers, field.key) : undefined;
    if (addressAnswer(answer) !== null) return answer;
  }
  return null;
}

function locationOf(cal: CalendarData, asked: CreateInput['location']): BookingLocation {
  const offered = cal.locations;
  if (asked !== undefined) {
    const match = offered.find((l) => l.kind === asked.kind);
    if (offered.length && !match) throw invalid('location.kind', `This Calendar meets by ${offered.map((l) => l.kind).join(' or ')}.`);
    if (asked.kind === 'phone' && asked.phone === undefined) throw invalid('location.phone', 'Give the number to call.');
    return { kind: asked.kind, ...(match?.provider === undefined ? {} : { provider: match.provider }), videoUrl: null, phone: asked.phone ?? null, address: match?.address ?? null };
  }
  const first = offered[0];
  if (!first) return { kind: 'none', videoUrl: null, phone: null, address: null };
  return { kind: first.kind, ...(first.provider === undefined ? {} : { provider: first.provider }), videoUrl: null, phone: null, address: first.address ?? null };
}

async function useLink(context: ToolContext, db: ClientBase, place: Place, link: Obj<LinkData>, now: number): Promise<void> {
  const locked = await getObject<LinkData>(db, place, KINDS.link, link.id, { lock: true });
  if (locked.data.usedAt !== null) throw invalid('linkToken', 'This link was used and no longer works.');
  const saved = await saveObject(db, place, locked, { ...locked.data, usedAt: new Date(now).toISOString() });
  logObject(context, locked, saved);
}

async function selfToken(context: ToolContext, db: ClientBase): Promise<{ value: string; expiresAt: Date | null }> {
  const value = randomBytes(24).toString('base64url');
  if (!isVisitor(context)) return { value, expiresAt: null };
  return { value, expiresAt: new Date(Math.min(context.now(), (await databaseNow(db)).getTime()) + 29 * DAY) };
}

async function productsOf(context: ToolContext, ids: readonly string[]): Promise<{ priceId: string; line: BookingLine }[]> {
  const out: { priceId: string; line: BookingLine }[] = [];
  for (const [i, id] of ids.entries()) {
    if (selfService(context)) throw invalid('productIds', 'A booking page sells no products with a booking yet; staff add them when they book.');
    const read = await context.tools.call('payments.products.get', { id });
    if (!read.ok) throw passOn(read.error);
    const product = read.data as { name: string; prices: { id: string; amount: Money; recurring: unknown; active: boolean }[] };
    const price = product.prices.find((p) => p.active && p.recurring === null);
    if (!price) throw invalid(`productIds.${i}`, `${product.name} has no one-time price, so it cannot be sold with a booking.`);
    out.push({ priceId: price.id, line: { kind: 'product', name: product.name, amount: price.amount } });
  }
  return out;
}

function bookerPhone(typed: string, country: string | null, path: string): string {
  const phone = normalisePhone(typed, country);
  if (phone === null) throw invalid(path, `That doesn't look like a phone number. Check the digits, or write it with its country code, such as ${examplePhone(country)}.`);
  return phone;
}

export async function closeCheckout(context: ToolContext, bookingId: string, tool = CLOSE_CHECKOUT): Promise<void> {
  const closed = await context.tools.call(tool, { reference: { kind: BOOKING_TOKEN, id: bookingId } });
  if (!closed.ok) throw passOn(closed.error);
}

async function startCheckout(context: ToolContext, row: BookingRow, input: CreateInput, options: { required: boolean; total?: Money | null; products?: readonly { priceId: string; line: BookingLine }[] }) {
  const products = options.products ?? [];
  const due = row.payment.due ?? options.total ?? row.total;
  const sold = products.reduce((n, p) => n + p.line.amount.amountMicros, 0);
  const own = due === null ? null : money(due.amountMicros - sold, due.currency);
  const person = input.person;
  const result = await context.tools.call('payments.checkouts.create', {
    items: [
      ...(own !== null && own.amountMicros > 0 ? [{ amount: own, name: row.lines[0]?.name ?? 'Appointment', reference: { kind: BOOKING_TOKEN, id: row.id }, quantity: 1 }] : []),
      ...products.map((p) => ({ priceId: p.priceId, quantity: 1 })),
    ],
    ...(row.payment.paymentAccountId === null ? {} : { paymentAccountId: row.payment.paymentAccountId }),
    contactId: row.contact_id,
    ...(person
      ? {
          customer: {
            firstName: person.firstName,
            ...(person.lastName === undefined ? {} : { lastName: person.lastName }),
            ...(person.email === undefined ? {} : { email: person.email }),
            ...(person.phone === undefined ? {} : { phone: person.phone }),
          },
        }
      : {}),
  });
  if (!result.ok) {
    if (options.required || result.error.code === 'approval_required') throw passOn(result.error);
    return null;
  }
  const checkout = result.data as { id: string; payUrl: string; expiresAt?: string };
  return { id: checkout.id, url: checkout.payUrl, expiresAt: checkout.expiresAt ?? (row.hold_expires_at ?? new Date(context.now())).toISOString() };
}



const ANSWERED_REMINDER_OCCURRENCES = 10;

function firstReminders(row: BookingRow): BookingRow['reminders'] {
  if (!row.recurrence) return row.reminders;
  const first = new Set(occurrencesOf(row).slice(0, ANSWERED_REMINDER_OCCURRENCES).map((o) => o.start));
  return row.reminders.filter((r) => first.has(Date.parse(r.dueAt) + r.offsetMinutes * MINUTE));
}

export function seriesCutRule(rule: SeriesRule, from: string): SeriesRule {
  const segments = rule.segments?.filter((s) => s.from < from);
  const nextRule: SeriesRule = {
    ...rule,
    rule: rule.rule.split(';').filter((part) => !part.startsWith('COUNT=') && !part.startsWith('UNTIL=')).join(';'),
    count: undefined,
    until: addDays(from, -1),
    exceptDates: rule.exceptDates.filter((d) => d < from),
    segments: segments?.length ? segments : undefined,
  };
  if (nextRule.segments === undefined) delete nextRule.segments;
  if (nextRule.count === undefined) delete nextRule.count;
  return nextRule;
}

export function seriesCutBefore(row: BookingRow, rule: SeriesRule, from: string): BookingRow {
  const nextRule = seriesCutRule(rule, from);
  const exceptions = row.exceptions.filter((e) => e.originalDate < from);
  return { ...row, recurrence: nextRule, exceptions, ...seriesSpan(seriesOccurrences(nextRule, exceptions), row) };
}

export type RefundDueCause = { by: 'contact'; hours: number } | { by: 'paid-after-cancel'; paymentId: string } | { by: 'erased' };

export function refundDue(context: ToolContext, row: BookingRow, cal: CalendarData, cause: RefundDueCause): void {
  const paymentId = cause.by === 'paid-after-cancel' ? cause.paymentId : row.payment.paymentIds[0];
  context.activity.event({
    type: 'calendars.booking.refund-due',
    schemaVersion: 1,
    recordKind: BOOKING_KIND,
    recordId: row.id,
    data: {
      bookingId: row.id,
      attention: {
        key: `booking-refund-due:${row.id}`,
        kind: 'refund-due',
        title:
          cause.by === 'paid-after-cancel'
            ? `A refund may be due: ${cal.name} was paid after it was cancelled`
            : cause.by === 'erased'
              ? `A refund may be due: ${cal.name} was cancelled when its Contact was erased`
              : `A refund is due: ${cal.name} was cancelled by its Contact`,
        detail:
          cause.by === 'paid-after-cancel'
            ? 'A payment arrived for the appointment after it was cancelled, so it books nothing; nothing was refunded. Decide whether to refund the payment.'
            : cause.by === 'erased'
              ? 'The appointment was paid for and was still to come when its Contact was erased, so it was cancelled; nothing was refunded. Decide whether to refund the payment.'
              : `The appointment was cancelled from its self-service link more than ${cause.hours} hours ahead, so the Calendar refunds it in full. Refund the payment.`,
        about: { kind: 'booking', id: row.id },
        fix: { label: 'Refund the payment', tool: paymentId === undefined ? null : 'payments.refunds.create', input: paymentId === undefined ? null : { paymentId }, url: null },
        deadline: null,
        right: { module: 'payments', action: 'refund' },
      },
    },
  });
}

async function refundIfDue(context: ToolContext, db: ClientBase, place: Place, row: BookingRow): Promise<PaymentState> {
  if (row.payment.status !== 'paid' && row.payment.status !== 'part-paid') return row.payment;
  const cal = await getObject<CalendarData>(db, place, KINDS.calendar, row.calendar_id, { trash: true });
  const hours = cal.data.payment?.refundFullHoursBefore;
  if (hours === null || hours === undefined || row.start_at.getTime() - context.now() < hours * 3_600_000) return row.payment;
  if (isVisitor(context)) {
    refundDue(context, row, cal.data, { by: 'contact', hours });
    return row.payment;
  }
  for (const [i, paymentId] of row.payment.paymentIds.entries()) {
    const result = await context.tools.call('payments.refunds.create', { paymentId, reason: 'The appointment was cancelled.' }, { key: `refund-${i}` });
    if (!result.ok) {
      context.activity.event({ type: 'calendars.booking.refund-failed', schemaVersion: 1, recordKind: BOOKING_KIND, recordId: row.id, data: { bookingId: row.id, paymentId, error: result.error.message } });
      return row.payment;
    }
  }
  return { ...row.payment, status: 'refunded', refunded: row.payment.paid };
}

export function movedEvent(context: ToolContext, row: BookingRow, saved: BookingRow, cal: CalendarData, t: { date: string | null; start: number; end: number; previousStart: number }, provenBy: 'placed-call' | null, notify: number): void {
  context.activity.event({
    type: 'calendars.booking.rescheduled',
    schemaVersion: 1,
    recordKind: BOOKING_KIND,
    recordId: row.id,
    data: {
      bookingId: row.id,
      calendarId: row.calendar_id,
      contactId: row.contact_id,
      start: new Date(t.start).toISOString(),
      end: new Date(t.end).toISOString(),
      previousStart: new Date(t.previousStart).toISOString(),
      occurrenceDate: t.date,
      ...(provenBy === null ? {} : { provenBy }),
      ...(notify > 0 && cal.notifyStaff && saved.user_ids.length > 0
        ? {
            notify: {
              userIds: saved.user_ids,
              kind: 'booking.new',
              title: notify > 1 ? `Appointments moved: ${cal.name}` : `Appointment moved: ${cal.name}`,
              body: notify > 1 ? `${notify} appointments, from ${spoken(t.start, saved.time_zone)}.` : `Now ${spoken(t.start, saved.time_zone)}.`,
              body24h: notify > 1 ? `${notify} appointments, from ${spoken(t.start, saved.time_zone, true, '24h')}.` : `Now ${spoken(t.start, saved.time_zone, true, '24h')}.`,
              recordId: row.id,
            },
          }
        : {}),
    },
  });
}

export function cancelledEvent(context: ToolContext, row: BookingRow, cal: CalendarData, t: { date: string | null; start: number }, reason: string | null, provenBy: 'placed-call' | null, notify: number): void {
  context.activity.event({
    type: 'calendars.booking.cancelled',
    schemaVersion: 1,
    recordKind: BOOKING_KIND,
    recordId: row.id,
    data: {
      bookingId: row.id,
      calendarId: row.calendar_id,
      contactId: row.contact_id,
      occurrenceDate: t.date,
      start: new Date(t.start).toISOString(),
      reason,
      ...(provenBy === null ? {} : { provenBy }),
      ...(notify > 0 && cal.notifyStaff && row.user_ids.length > 0
        ? {
            notify: {
              userIds: row.user_ids,
              kind: 'booking.new',
              title: notify > 1 ? `Appointments cancelled: ${cal.name}` : `Appointment cancelled: ${cal.name}`,
              body: notify > 1 ? `${notify} appointments, from ${spoken(t.start, row.time_zone)}.` : `It was ${spoken(t.start, row.time_zone)}.`,
              body24h: notify > 1 ? `${notify} appointments, from ${spoken(t.start, row.time_zone, true, '24h')}.` : `It was ${spoken(t.start, row.time_zone, true, '24h')}.`,
              recordId: row.id,
            },
          }
        : {}),
    },
  });
}

async function lockVisit(db: ClientBase, place: Place, id: string): Promise<void> {
  const found = await rows<{ id: string }>(
    db,
    `SELECT v.id FROM bookings b JOIN bookings v ON v.sub_account_id = b.sub_account_id AND v.account_id = b.account_id AND v.visit_id = b.visit_id
      WHERE b.sub_account_id = $1 AND b.account_id = $2 AND b.id = $3`,
    [place.subAccountId, place.accountId, id],
  );
  if (found.length > 1) await lockRecords(db, place, found.map((r) => r.id));
}

export async function visitRows(db: ClientBase, place: Place, row: BookingRow): Promise<BookingRow[] | null> {
  if (row.visit_id === null || row.recurrence) return null;
  const on = await rows<BookingRow>(
    db,
    `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND visit_id = $3 AND status NOT IN ('cancelled', 'showed', 'no-show') ORDER BY start_at, id`,
    [place.subAccountId, place.accountId, row.visit_id],
  );
  if (on.length === 0 || (on.length === 1 && on[0]?.id === row.id)) return null;
  return on.map((r) => (r.id === row.id ? row : r));
}

export function visitAnchor(row: BookingRow, visit: readonly BookingRow[]): BookingRow {
  return visit.find((r) => r.id === row.id) ?? visit[0] ?? row;
}

export const atPlace = (row: Pick<BookingRow, 'location'>): string => (row.location.kind === 'address' && row.location.address ? `, at ${row.location.address}` : '');

function created(context: ToolContext, row: BookingRow, cal: CalendarData, onMenu: boolean): void {
  context.activity.event({
    type: 'calendars.booking.created',
    schemaVersion: 1,
    recordKind: BOOKING_KIND,
    recordId: row.id,
    data: {
      bookingId: row.id,
      calendarId: row.calendar_id,
      contactId: row.contact_id,
      userIds: row.user_ids,
      start: row.start_at.toISOString(),
      end: row.end_at.toISOString(),
      itemKind: cal.rental ? 'rental' : onMenu ? 'service' : 'appointment',
      status: row.status,
      notifyStaff: cal.notifyStaff,
      confirmations: cal.confirmations.map((c) => ({ channel: c.channel, channelAccountId: c.channelAccountId ?? null, subject: c.subject ?? null })),
      ...(cal.notifyStaff && row.user_ids.length > 0
        ? { notify: { userIds: row.user_ids, kind: 'booking.new', title: `New appointment: ${cal.name}`, body: `${spoken(row.start_at.getTime(), row.time_zone)}${atPlace(row)}.`, body24h: `${spoken(row.start_at.getTime(), row.time_zone, true, '24h')}${atPlace(row)}.`, recordId: row.id } }
        : {}),
    },
  });
}

export { requireStaff, forbidden, mayDo };
