// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  ACCOUNT_PLAN_LIMIT,
  CONFIGURATION,
  EXAMPLE_ID,
  actingUser,
  dbOf,
  derivedId,
  forbidden,
  invalid,
  mayDo,
  notFound,
  one,
  rows,
  placeOf,
  recordTool,
  requireAccountPlanRoom,
  requireStaff,
  kept,
  type Place,
  requireRight,
} from '@mados/record-core';
import { NeedsPerson, ToolError, notByAPerson, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { applyOptions, calendarOut, customSlugProblem, defaults, embedCode, pageLink, readableSlug, type CalendarData, type CalendarObj } from '../calendar.ts';
import type { BookingOrigin } from '../booking.ts';
import { BusinessHours, Calendar, CalendarOptions, Id, LocalTime, Schedule } from '../schemas.ts';
import { KINDS, claimPageSlug, findObject, getObject, insertObject, listObjects, logObject, newSlug, saveObject, type Obj, sameValue } from '../store.ts';
import { hoursProblem } from '../time.ts';

export const CALENDARS = 'calendars';
const MANAGE = { module: CALENDARS, action: 'manage-settings' } as const;

export async function liveCalendar(db: ClientBase, place: Place, id: string, options: { lock?: boolean } = {}): Promise<CalendarObj> {
  return getObject<CalendarData>(db, place, KINDS.calendar, id, options);
}

export async function saveCalendar(context: ToolContext, db: ClientBase, place: Place, current: CalendarObj, next: CalendarData, deletedAt: Date | null = current.deletedAt): Promise<CalendarObj> {
  if (sameValue(next, current.data) && deletedAt === current.deletedAt) return kept(context, current);
  const saved = await saveObject(db, place, current, next, deletedAt);
  logObject(context, current, saved);
  return saved;
}

const READABLE_CLAIMS = 5;

const variantOf = (slug: string, n: number): string => (n === 1 ? slug : `${slug.slice(0, 60 - String(n).length)}-${n}`);

async function heldByOthers(db: ClientBase, place: Place, calendarId: string, wanted: string): Promise<Set<string>> {
  const found = await rows<{ slug: string }>(
    db,
    'SELECT slug FROM calendar_page_slugs WHERE sub_account_id = $1 AND account_id = $2 AND calendar_id <> $3 AND starts_with(slug, $4)',
    [place.subAccountId, place.accountId, calendarId, wanted.slice(0, 50)],
  );
  return new Set(found.map((r) => r.slug));
}

async function withReadableLink(db: ClientBase, place: Place, made: CalendarObj): Promise<CalendarObj> {
  const wanted = readableSlug(made.data.name);
  if (wanted === null) return made;
  await db.query('SAVEPOINT calendar_readable_link');
  let named: string | null = null;
  try {
    const held = await heldByOthers(db, place, made.id, wanted);
    let claims = 0;
    for (let n = 1; n <= 999 && named === null && claims < READABLE_CLAIMS; ) {
      const slug = variantOf(wanted, n);
      if (held.has(slug) || customSlugProblem(slug) !== null) {
        n += 1;
        continue;
      }
      claims += 1;
      const claim = await claimPageSlug(db, made.id, slug);
      if (!claim.taken) {
        named = slug;
        break;
      }
      const offered = n === 1 && claim.suggestion !== null ? Number(/-(\d+)$/.exec(claim.suggestion)?.[1] ?? Number.NaN) : Number.NaN;
      n = Number.isInteger(offered) && offered > n ? offered : n + 1;
    }
    await db.query('RELEASE SAVEPOINT calendar_readable_link');
  } catch (error) {
    if ((error as { code?: unknown }).code !== '42501') throw error;
    await db.query('ROLLBACK TO SAVEPOINT calendar_readable_link');
    return made;
  }
  return named === null ? made : saveObject(db, place, made, { ...made.data, customSlug: named });
}

function requireCalendarRoom(context: ToolContext, db: ClientBase, place: Place, path: string): Promise<void> {
  return requireAccountPlanRoom(context, 'calendars', path, async () => {
    const found = await one<{ n: number }>(db, 'SELECT count(*)::int AS n FROM calendar_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      KINDS.calendar,
    ]);
    return found?.n ?? 0;
  });
}

async function checkPaymentAccount(context: ToolContext, place: Place, before: string | null, after: string | null): Promise<void> {
  if (after === null || after === before) return;
  await requireRight(context, place, 'payments', 'manage-settings', 'picking the Payment account a Calendar takes payments on');
  if (before !== null && notByAPerson(context) && context.approved !== true) {
    throw new NeedsPerson('keys-permissions-payments', 'Changing the Payment account a Calendar takes payments on needs a person to approve it.');
  }
}

async function productOf(context: ToolContext, id: string | null): Promise<NonNullable<CalendarData['product']> | null> {
  if (id === null) return null;
  const read = await context.tools.call('payments.products.get', { id });
  if (!read.ok) throw new ToolError(read.error);
  const product = read.data as { id: string; name: string; prices: { amount: { amountMicros: number; currency: string }; recurring: unknown; active: boolean }[] };
  const price = product.prices.find((p) => p.active && p.recurring === null);
  if (!price) throw invalid('productId', `${product.name} has no one-time price, so a booking cannot sell it.`);
  return { id: product.id, name: product.name, price: price.amount };
}

export function calendarTools(deps: { origin: BookingOrigin }): AnyTool[] {
  const create = recordTool({
    name: 'calendars.create',
    title: 'Set up a Calendar',
    description:
      "Sets up a Calendar in a named time zone: who is booked (one User, round robin, everyone, Resources or a mix), seats, duration, slot interval, hours, buffers, notice, booking window, payment, location and form fields. A preset (class, round robin, rental, table booking) only fills in options; every option can change later. Its booking page gets a readable link from its name (customSlug: \"Signature Facial\" is /book/signature-facial; a name another Calendar of the Brand has gets the free variant, signature-facial-2), which calendars.update's customSlug changes; the page's own link (link) keeps working beside it. Past the Account's Plan's Calendar limit (Free: 1 in a Sub-account) it is refused, naming the limit and the Plan that allows more.",
    input: z.object(CalendarOptions),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ name: 'Intro call', timeZone: 'Europe/London', durationMinutes: 30 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const data = await applyOptions(db, place, defaults(input.name, input.timeZone), input);
      if (input.productId !== undefined) data.product = await productOf(context, input.productId);
      await checkPaymentAccount(context, place, null, data.payment?.paymentAccountId ?? null);
      await requireCalendarRoom(context, db, place, 'name');
      const made = await withReadableLink(db, place, await insertObject(db, place, KINDS.calendar, uuidv7(), data, newSlug(KINDS.calendar)));
      logObject(context, null, made);
      context.activity.event({ type: 'calendars.created', schemaVersion: 1, data: { calendarId: made.id } });
      return calendarOut(made);
    },
  });

  const update = recordTool({
    name: 'calendars.update',
    title: "Change a Calendar's options",
    description:
      "Changes any of a Calendar's options: who is booked and the round robin pool, seats, times, payment and its Payment account, rental prices, meeting location and its custom booking link. The Calendar keeps its id, link and appointments; appointments already made keep their User. Picking another Payment account needs manage settings in Payments, and an internal agent waits for a person.",
    input: z
      .object(CalendarOptions)
      .partial()
      .extend({
        id: Id,
        customSlug: z
          .string()
          .trim()
          .toLowerCase()
          .max(200)
          .nullable()
          .optional()
          .describe("Its custom booking link's name on the Brand's host, such as intro-call for /book/intro-call; null takes it away. Unique in the Brand: a name taken says a free one to try. Its earlier name keeps leading to the page."),
      }),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, durationMinutes: 45 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveCalendar(db, place, input.id, { lock: true });
      const { customSlug, ...options } = input;
      const next = await applyOptions(db, place, current.data, options);
      if (input.productId !== undefined && input.productId !== (current.data.product?.id ?? null)) next.product = await productOf(context, input.productId);
      await checkPaymentAccount(context, place, current.data.payment?.paymentAccountId ?? null, next.payment?.paymentAccountId ?? null);
      if (customSlug !== undefined && customSlug !== (current.data.customSlug ?? null)) {
        const problem = customSlug === null ? null : customSlugProblem(customSlug);
        if (problem) throw invalid('customSlug', problem);
        const claim = await claimPageSlug(db, current.id, customSlug);
        if (claim.taken) throw invalid('customSlug', claim.suggestion === null ? 'This link is taken. Pick another.' : `This link is taken. ${claim.suggestion} is free.`);
        next.customSlug = customSlug;
      }
      return calendarOut(await saveCalendar(context, db, place, current, next));
    },
  });

  const get = recordTool({
    name: 'calendars.get',
    title: 'Read a Calendar',
    description: "A Calendar and all its options, with its booking page's whole address on the Brand's app host (url, which never changes), its readable link's (customLink, the one to give people; null when it has none) and its embed code. A Calendar in the trash or in another Sub-account is not found.",
    input: z.object({ id: Id }),
    output: Calendar,
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const cal = await liveCalendar(dbOf(context), placeOf(context.tenant), input.id);
      const out = calendarOut(cal);
      const origin = await deps.origin(context);
      const whole = (link: string) => (origin === null ? link : `${origin}${link}`);
      const url = whole(out.link);
      return { ...out, url, embed: embedCode(url, cal.data.name), customLink: out.customSlug === null ? null : whole(pageLink(out.customSlug)) };
    },
  });

  const list = recordTool({
    name: 'calendars.list',
    title: 'List Calendars',
    mcp: { core: true },
    description: "Use this to see the Sub-account's Calendars, with each one's options and the id calendars_slots_list and calendars_bookings_create take. trash: true lists deleted ones instead.",
    input: z.object({ trash: z.preprocess((value) => (value === 'true' ? true : value === 'false' ? false : value), z.boolean()).optional() }),
    output: z.object({ calendars: z.array(Calendar) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}, { trash: true }],
    handler: async (input, context) => {
      const found = await listObjects<CalendarData>(dbOf(context), placeOf(context.tenant), KINDS.calendar, { trash: input.trash === true });
      return { calendars: found.map(calendarOut) };
    },
  });

  const duplicate = recordTool({
    name: 'calendars.duplicate',
    title: 'Copy a Calendar',
    description: "A new Calendar with the same options under a new id and link, and no appointments; its readable link comes from its own name, as calendars.create gives one, never the copied Calendar's. Past the Account's Plan's Calendar limit it is refused, as calendars.create is.",
    input: z.object({ id: Id, name: z.string().trim().min(1).max(200).optional() }),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const source = await liveCalendar(db, place, input.id);
      const data: CalendarData = { ...structuredClone(source.data), name: input.name ?? `${source.data.name} (copy)`, customSlug: null };
      await requireCalendarRoom(context, db, place, 'id');
      const made = await withReadableLink(db, place, await insertObject(db, place, KINDS.calendar, uuidv7(), data, newSlug(KINDS.calendar)));
      logObject(context, null, made);
      return calendarOut(made);
    },
  });

  const remove = recordTool({
    name: 'calendars.delete',
    title: 'Delete a Calendar',
    description:
      'Moves a Calendar to the trash, where it stays restorable for 30 days; its booking page then says it is not available. Its appointments stay as they are.',
    input: z.object({ id: Id }),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<CalendarData>(db, place, KINDS.calendar, input.id, { lock: true, trash: true });
      if (current.deletedAt !== null) return kept(context, calendarOut(current));
      return calendarOut(await saveCalendar(context, db, place, current, current.data, new Date(context.now())));
    },
  });

  const restore = recordTool({
    name: 'calendars.restore',
    title: 'Restore a Calendar',
    description: "Brings a Calendar back from the trash with the same link and options. Past the Account's Plan's Calendar limit it is refused, as calendars.create is.",
    input: z.object({ id: Id }),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await findObject<CalendarData>(db, place, KINDS.calendar, input.id, { lock: true, trash: true });
      if (!current) throw notFound();
      if (current.deletedAt !== null) await requireCalendarRoom(context, db, place, 'id');
      return calendarOut(await saveCalendar(context, db, place, current, current.data, null));
    },
  });

  const availability = recordTool({
    name: 'calendars.availability.set',
    title: "Set a Calendar's hours",
    description:
      "Sets a Calendar's own opening hours (weekly windows in a named zone, and dates with other hours or closed), its buffers before and after, minimum notice, how far ahead people may book, and its slot interval. The Calendar's hours narrow its Users' own.",
    input: z.object({
      calendarId: Id,
      hours: BusinessHours.nullable().optional(),
      bufferBeforeMinutes: z.number().int().nonnegative().max(1_440).optional(),
      bufferAfterMinutes: z.number().int().nonnegative().max(1_440).optional(),
      noticeMinutes: z.number().int().nonnegative().optional(),
      windowDays: z.number().int().positive().max(3_650).optional(),
      slotIntervalMinutes: z.number().int().positive().max(1_440).optional(),
    }),
    output: Calendar,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: MANAGE,
    copy: CONFIGURATION,
    examples: [{ calendarId: EXAMPLE_ID, noticeMinutes: 240 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await liveCalendar(db, place, input.calendarId, { lock: true });
      const next = await applyOptions(db, place, current.data, { ...input, calendarId: undefined } as Omit<typeof input, 'calendarId'>);
      return calendarOut(await saveCalendar(context, db, place, current, next));
    },
  });

  const schedules = recordTool({
    name: 'calendars.schedules.set',
    title: 'Set weekly hours',
    description:
      "Sets a User's weekly working hours in a named time zone, shared by every Calendar they are on (a User sets their own; manage settings in Calendars sets anyone's), or a Resource's opening hours.",
    input: z.object({ userId: Id.optional(), resourceId: Id.optional(), hours: BusinessHours }),
    output: Schedule,
    tables: ['calendar_objects'],
    actionClass: 'reversible',
    permission: { module: CALENDARS, action: 'edit' },
    needs: [{ action: 'manage-settings', for: "setting a Resource's hours", when: (input) => input.resourceId !== undefined }],
    copy: CONFIGURATION,
    examples: [
      {
        hours: { timeZone: 'Europe/London', weekly: [{ day: 'mon', windows: [{ opens: '09:00', closes: '17:00' }] }], exceptions: [] },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.userId !== undefined && input.resourceId !== undefined) throw invalid('resourceId', 'Set the hours of a User or of a Resource, not both at once.');
      const problem = hoursProblem(input.hours, 'hours');
      if (problem) throw invalid(problem.path, problem.message);
      if (input.resourceId !== undefined) {
        const current = await getObject<ResourceData>(db, place, KINDS.resource, input.resourceId, { lock: true });
        const next = { ...current.data, hours: input.hours };
        if (sameValue(next, current.data)) return kept(context, { ownerKind: 'resource' as const, ownerId: current.id, hours: current.data.hours });
        const saved = await saveObject(db, place, current, next);
        logObject(context, current, saved);
        return { ownerKind: 'resource' as const, ownerId: saved.id, hours: saved.data.hours };
      }
      const me = actingUser(context.tenant);
      const userId = input.userId ?? me;
      if (userId === null) throw invalid('userId', 'Name the User whose hours these are.');
      if (userId !== me && !(await mayDo(context, place, CALENDARS, 'manage-settings'))) {
        throw forbidden("Setting another User's weekly hours needs manage settings in Calendars.");
      }
      await requireStaff(db, place, userId, 'userId');
      const saved = await setSchedule(context, db, place, userId, input.hours);
      return { ownerKind: 'user' as const, ownerId: userId, hours: saved.data.hours };
    },
  });

  const scheduleList = recordTool({
    name: 'calendars.schedules.list',
    title: 'Read weekly hours',
    description: "The weekly hours Users have set in the Sub-account, each in its named time zone; a User without any works Monday to Friday, 09:00 to 17:00 in each Calendar's zone.",
    input: z.object({ userId: Id.optional() }),
    output: z.object({ schedules: z.array(Schedule) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CALENDARS, action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const found = await listObjects<ScheduleData>(dbOf(context), placeOf(context.tenant), KINDS.schedule, { trash: false });
      return {
        schedules: found
          .filter((s) => input.userId === undefined || s.data.ownerId === input.userId)
          .map((s) => ({ ownerKind: 'user' as const, ownerId: s.data.ownerId, hours: s.data.hours })),
      };
    },
  });

  return [create, update, get, list, duplicate, remove, restore, availability, schedules, scheduleList];
}

export interface ResourceData {
  name: string;
  timeZone: string;
  hours: z.output<typeof BusinessHours>;
}

interface ScheduleData {
  ownerKind: 'user';
  ownerId: string;
  hours: z.output<typeof BusinessHours>;
}

async function setSchedule(context: ToolContext, db: ClientBase, place: Place, userId: string, hours: z.output<typeof BusinessHours>): Promise<Obj<ScheduleData>> {
  const id = derivedId('calendar-schedule', place.accountId, place.subAccountId, userId);
  await db.query(
    `INSERT INTO calendar_objects (sub_account_id, account_id, kind, id, data, deleted_at) VALUES ($1, $2, $3, $4, $5::jsonb, now()) ON CONFLICT DO NOTHING`,
    [place.subAccountId, place.accountId, KINDS.schedule, id, JSON.stringify({ ownerKind: 'user', ownerId: userId, hours })],
  );
  const current = await getObject<ScheduleData>(db, place, KINDS.schedule, id, { lock: true, trash: true });
  const next: ScheduleData = { ownerKind: 'user', ownerId: userId, hours };
  if (current.deletedAt === null && sameValue(next, current.data)) {
    return kept(context, current);
  }
  const saved = await saveObject(db, place, current, next, null);
  logObject(context, current.deletedAt === null ? current : null, saved);
  return saved;
}

export { LocalTime };
