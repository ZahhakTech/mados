// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, actingUser, dbOf, forbidden, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, requireStaff, rows, standardValues, userInSubAccount, type Place, type RecordUndoTarget } from '@mados/record-core';
import { databaseNow } from '@mados/db';
import { DueEvent, cancelEvents, scheduleEvent, takeDue } from '@mados/engine';
import type { LiveRooms } from '@mados/rooms';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { isUuid } from '@mados/shared';
import { monthsAfter } from '@mados/shared/local-time';
import { memberHere, openedFor, opens } from '../access.ts';
import { groupMember, inGroup } from '../community.ts';
import { isMember, memberName, memberRow, shownKey, shownNames, type Shown } from '../members.ts';
import { PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, findObject, getObject, insertObject, listObjects, logObject, objectUndoTarget, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { sourceKey, type VideoStore } from '../video/storage.ts';
import { insertVideo } from '../video/videos.ts';
import { Id, Instant, MEMBER, TimeZone, actor, instantOf, nameOf } from './common.ts';
import { businessName, memberPart } from './portal.ts';

const DAY_MS = 86_400_000;

export const JOIN_EARLY_MS = 10 * 60_000;


const Repeat = z.object({ every: z.enum(['day', 'week', 'month']), until: Instant.nullable().default(null) });
const Location = z.discriminatedUnion('kind', [z.object({ kind: z.literal('live') }), z.object({ kind: z.literal('venue'), venue: z.string().min(1).max(500) })]);

interface EventData {
  description: string;
  communityId: string | null;
  offerId: string | null;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  repeat: z.output<typeof Repeat> | null;
  location: z.output<typeof Location>;
  recordingVideoIds: string[];
  cancelledOccurrences: string[];
}

const EventOut = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  status: z.enum(['scheduled', 'cancelled']),
  communityId: Id.nullable(),
  offerId: Id.nullable(),
  startsAt: Instant,
  endsAt: Instant,
  timeZone: z.string(),
  repeat: Repeat.nullable(),
  location: Location,
  recordingVideoIds: z.array(Id),
});

function eventOut(e: ObjectRow<Partial<EventData>>) {
  const d = e.data as EventData;
  return {
    id: e.id,
    name: e.name,
    description: d.description ?? '',
    status: e.status === 'cancelled' ? ('cancelled' as const) : ('scheduled' as const),
    communityId: d.communityId ?? null,
    offerId: d.offerId ?? null,
    startsAt: d.startsAt,
    endsAt: d.endsAt,
    timeZone: d.timeZone,
    repeat: d.repeat ?? null,
    location: d.location ?? { kind: 'live' as const },
    recordingVideoIds: d.recordingVideoIds ?? [],
  };
}

const KEEP_DUE = 'memberships.live.recording';
const KEEP_TOOL = 'memberships.live.recordings.keep';
const KEEP_EVERY_MS = 5 * 60_000;
const KEEP_TRIES = 12;

export function nextOccurrence(d: EventData, at: number): { startsAt: Date; endsAt: Date } | null {
  const start = new Date(d.startsAt);
  const length = new Date(d.endsAt).getTime() - start.getTime();
  const until = d.repeat?.until ? new Date(d.repeat.until).getTime() : Number.POSITIVE_INFINITY;
  const occurrence = (i: number): Date => {
    if (!d.repeat || i === 0) return start;
    if (d.repeat.every === 'day') return new Date(start.getTime() + i * DAY_MS);
    if (d.repeat.every === 'week') return new Date(start.getTime() + i * 7 * DAY_MS);
    return new Date(monthsAfter(start.getTime(), i));
  };
  for (let i = 0; i < 2000; i += 1) {
    const s = occurrence(i);
    if (s.getTime() > until) return null;
    if (s.getTime() + length > at && !d.cancelledOccurrences?.includes(s.toISOString())) return { startsAt: s, endsAt: new Date(s.getTime() + length) };
    if (!d.repeat) return null;
  }
  return null;
}

function localTime(at: Date, zone: string): string {
  return `${new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)} (${zone})`;
}

async function memberReaches(db: ClientBase, place: Place, contactId: string, event: ObjectRow<Partial<EventData>>, at: number): Promise<boolean> {
  const opened = await openedFor(db, place, contactId, at);
  if (opens(opened, 'event', event.id)) return true;
  const d = event.data;
  if (d.offerId && opened.offers.has(d.offerId)) return true;
  if (d.communityId) return inGroup(await groupMember(db, place, d.communityId, contactId), opened, d.communityId);
  return false;
}

const REMIND_DUE = 'memberships.event.reminder';
const REMIND_TOOL = 'memberships.events.remind';
const TELL_DUE = 'memberships.event.change';
const TELL_TOOL = 'memberships.events.tell';
const EVENTS_PURPOSE = 'informational:portal-events';

async function planReminder(db: ClientBase, event: ObjectRow<Partial<EventData>>, now: number): Promise<void> {
  const key = `${REMIND_DUE}:${event.id}`;
  const d = event.data as EventData;
  let next = event.status === 'scheduled' && event.deleted_at === null ? nextOccurrence(d, now) : null;
  while (next !== null && next.startsAt.getTime() - DAY_MS <= now) next = nextOccurrence(d, next.endsAt.getTime());
  if (next === null) {
    await cancelEvents(db, key);
    return;
  }
  await scheduleEvent(db, { key, type: REMIND_DUE, recordKind: 'membership-event', recordId: event.id, data: { occurrence: next.startsAt.toISOString() }, at: new Date(next.startsAt.getTime() - DAY_MS), now, tool: REMIND_TOOL });
}

async function planTell(db: ClientBase, eventId: string, change: 'cancelled' | 'back-on', occurrence: string | null, now: number): Promise<void> {
  await scheduleEvent(db, { key: `${TELL_DUE}:${eventId}:${uuidv7()}`, type: TELL_DUE, recordKind: 'membership-event', recordId: eventId, data: { change, occurrence }, at: new Date(now), now, tool: TELL_TOOL });
}

const eventObjects = objectUndoTarget('event');
export const eventUndoTarget: RecordUndoTarget = {
  ...eventObjects,
  async restore(db, place, id, state) {
    const before = await findObject<Partial<EventData>>(db, place, 'event', id, { trash: true });
    const done = await eventObjects.restore(db, place, id, state);
    const after = await findObject<Partial<EventData>>(db, place, 'event', id, { trash: true });
    if (before && after) {
      const now = (await databaseNow(db)).getTime();
      const live = after.status === 'scheduled' && after.deleted_at === null;
      if (live && before.status === 'cancelled') await planTell(db, id, 'back-on', null, now);
      else if (live) {
        const still = new Set((after.data as EventData).cancelledOccurrences ?? []);
        for (const at of (before.data as EventData).cancelledOccurrences ?? []) if (!still.has(at)) await planTell(db, id, 'back-on', at, now);
      }
      await planReminder(db, after, now);
    }
    return done;
  },
};

async function attending(db: ClientBase, place: Place, eventId: string, remindersOnly: boolean): Promise<string[]> {
  const answers = await rows<{ contact_id: string }>(
    db,
    `SELECT contact_id FROM membership_rsvps
      WHERE sub_account_id = $1 AND account_id = $2 AND event_id = $3 AND answer IN ('going', 'maybe')
        AND (NOT $4::boolean OR (answer = 'going' AND reminders))
      ORDER BY contact_id`,
    [place.subAccountId, place.accountId, eventId, remindersOnly],
  );
  return answers.map(row => row.contact_id);
}

async function holdAttendees(db: ClientBase, place: Place, eventId: string | null, remindersOnly: boolean): Promise<Set<string>> {
  const ids = eventId === null ? [] : await attending(db, place, eventId, remindersOnly);
  await holdRecords(db, place, ids);
  return new Set(ids);
}

async function goingTo(db: ClientBase, place: Place, event: ObjectRow<Partial<EventData>>, at: number, remindersOnly: boolean, held: ReadonlySet<string>): Promise<string[]> {
  if (held.size === 0) return [];
  const out: string[] = [];
  for (const id of await attending(db, place, event.id, remindersOnly)) {
    if (!held.has(id) || !isMember(await memberRow(db, place, id))) continue;
    if (await memberReaches(db, place, id, event, at)) out.push(id);
  }
  return out;
}

async function emailMembers(context: ToolContext, db: ClientBase, place: Place, event: ObjectRow<Partial<EventData>>, contactIds: readonly string[], key: string, words: (when: string) => { subject: string; lead: string }, startsAt: Date): Promise<number> {
  const portal = await memberPart(db, place, 'events').catch(() => null);
  if (portal === null || contactIds.length === 0) return 0;
  const business = await businessName(context, portal);
  const base = ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '');
  const emails = await standardValues(db, place, 'contact', contactIds, ['email']);
  let sent = 0;
  for (const contactId of contactIds) {
    const email = emails.get(contactId)?.['email'];
    if (typeof email !== 'string' || email === '') continue;
    const zone = (await memberRow(db, place, contactId))?.profile['timeZone'];
    const when = localTime(startsAt, typeof zone === 'string' ? zone : (event.data as EventData).timeZone);
    const { subject, lead } = words(when);
    const first = (await memberName(db, place, contactId))?.split(' ')[0] ?? '';
    const body = `${first ? `Hi ${first},\n\n` : ''}${lead}\n\n${event.name}, ${when}, from ${business}.\n\nOpen your portal:\n\n${base}`;
    const out = await context.tools.call('conversations.send', { contactId, channel: 'email', subject, body, purpose: EVENTS_PURPOSE, system: {} }, { key: `${key}-${contactId}` });
    if (out.ok) sent += 1;
  }
  return sent;
}

function checkTimes(startsAt: string, endsAt: string): void {
  const s = instantOf(startsAt, 'startsAt');
  const e = instantOf(endsAt, 'endsAt');
  if (s !== null && e !== null && e.getTime() <= s.getTime()) throw invalid('endsAt', `The event would end (${e.toISOString()}) before it starts (${s.toISOString()}); it must end after it starts.`);
}

export const LiveNow = z.object({ id: Id, title: z.string(), recording: z.boolean(), startedAt: Instant });

export async function liveNow(db: ClientBase, place: Place, ids: { eventIds?: readonly string[]; communityIds?: readonly string[] }): Promise<Map<string, z.output<typeof LiveNow>>> {
  const eventIds = [...(ids.eventIds ?? [])];
  const communityIds = [...(ids.communityIds ?? [])];
  const out = new Map<string, z.output<typeof LiveNow>>();
  if (eventIds.length === 0 && communityIds.length === 0) return out;
  const live = await rows<{ id: string; title: string; recording: boolean; event_id: string | null; community_id: string | null; started_at: Date }>(
    db,
    `SELECT id, title, recording, event_id, community_id, started_at FROM membership_live_sessions
      WHERE sub_account_id = $1 AND account_id = $2 AND status = 'live' AND (event_id = ANY ($3::uuid[]) OR community_id = ANY ($4::uuid[]))
      ORDER BY started_at DESC, id DESC`,
    [place.subAccountId, place.accountId, eventIds, communityIds],
  );
  for (const s of live) {
    const session = { id: s.id, title: s.title, recording: s.recording, startedAt: s.started_at.toISOString() };
    if (s.event_id !== null && eventIds.includes(s.event_id) && !out.has(s.event_id)) out.set(s.event_id, session);
    if (s.community_id !== null && communityIds.includes(s.community_id) && !out.has(s.community_id)) out.set(s.community_id, session);
  }
  return out;
}

export function eventTools(deps: { rooms: LiveRooms | null; roomsUrl: string | null; store: VideoStore }): AnyTool[] {
  const create = recordTool({
    name: 'memberships.events.create',
    title: 'Schedule an event',
    description: "Schedules an event for a group or an Offer's holders, once or repeating, online in the live room or in person at a venue, at a time in a named time zone. Members see it at their own local time.",
    input: z.object({
      name: z.string().max(200),
      description: z.string().max(10_000).optional(),
      communityId: Id.optional(),
      offerId: Id.optional(),
      startsAt: Instant,
      endsAt: Instant,
      timeZone: TimeZone,
      repeat: Repeat.optional(),
      location: Location.optional(),
    }),
    output: EventOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    examples: [{ name: 'Q&A', startsAt: '2026-11-12T18:00:00Z', endsAt: '2026-11-12T19:00:00Z', timeZone: 'Europe/London', repeat: { every: 'week' } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      checkTimes(input.startsAt, input.endsAt);
      if (input.communityId) await getObject(db, place, 'community', input.communityId);
      if (input.offerId) await getObject(db, place, 'offer', input.offerId);
      const data: EventData = {
        description: input.description ?? '',
        communityId: input.communityId ?? null,
        offerId: input.offerId ?? null,
        startsAt: new Date(input.startsAt).toISOString(),
        endsAt: new Date(input.endsAt).toISOString(),
        timeZone: input.timeZone,
        repeat: input.repeat ?? null,
        location: input.location ?? { kind: 'live' },
        recordingVideoIds: [],
        cancelledOccurrences: [],
      };
      const made = await insertObject(db, place, context.now(), { kind: 'event', name: nameOf(input.name), status: 'scheduled', data });
      logObject(context, null, made);
      await planReminder(db, made, context.now());
      return eventOut(made);
    },
  });

  const update = recordTool({
    name: 'memberships.events.update',
    title: 'Change an event',
    description: "Changes an event's name, description, times, time zone, repeat or place.",
    input: z.object({ id: Id, name: z.string().max(200).optional(), description: z.string().max(10_000).optional(), startsAt: Instant.optional(), endsAt: Instant.optional(), timeZone: TimeZone.optional(), repeat: Repeat.nullable().optional(), location: Location.optional() }),
    output: EventOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, name: 'Weekly Q&A' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<EventData>>(db, place, 'event', input.id, { lock: true });
      const d = before.data as EventData;
      const next: EventData = {
        ...d,
        description: input.description ?? d.description,
        startsAt: input.startsAt === undefined ? d.startsAt : new Date(input.startsAt).toISOString(),
        endsAt: input.endsAt === undefined ? d.endsAt : new Date(input.endsAt).toISOString(),
        timeZone: input.timeZone ?? d.timeZone,
        repeat: input.repeat === undefined ? d.repeat : input.repeat,
        location: input.location ?? d.location,
      };
      checkTimes(next.startsAt, next.endsAt);
      const patch: ObjectPatch<Partial<EventData>> = { data: next };
      if (input.name !== undefined) patch.name = nameOf(input.name);
      if (patchHolds(before, patch)) return kept(context, eventOut(before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      await planReminder(db, after, context.now());
      return eventOut(after);
    },
  });

  const cancel = recordTool({
    name: 'memberships.events.cancel',
    title: 'Cancel an event',
    description: 'Cancels an event (or one occurrence of a repeating one, by its start), and Members who would attend are told. Undo puts it back, and those Members are told it is on again.',
    input: z.object({ id: Id, occurrence: Instant.optional() }),
    output: EventOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<EventData>>(db, place, 'event', input.id, { lock: true });
      const d = before.data as EventData;
      let patch: ObjectPatch<Partial<EventData>>;
      if (input.occurrence !== undefined) {
        const at = new Date(input.occurrence).toISOString();
        if ((d.cancelledOccurrences ?? []).includes(at) || before.status === 'cancelled') return kept(context, eventOut(before));
        patch = { data: { ...d, cancelledOccurrences: [...(d.cancelledOccurrences ?? []), at] } };
      } else {
        if (before.status === 'cancelled') return kept(context, eventOut(before));
        patch = { status: 'cancelled' };
      }
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      context.activity.event({ type: 'memberships.event.cancelled', schemaVersion: 1, data: { eventId: before.id, occurrence: input.occurrence ?? null } });
      await planTell(db, before.id, 'cancelled', input.occurrence === undefined ? null : new Date(input.occurrence).toISOString(), context.now());
      await planReminder(db, after, context.now());
      return eventOut(after);
    },
  });

  const rsvp = recordTool({
    name: 'memberships.events.rsvp',
    title: 'Answer an event',
    description: 'A Member says whether they are going to an event they may reach, and whether they want its reminders.',
    input: z.object({ id: Id, answer: z.enum(['going', 'maybe', 'not-going']), reminders: z.boolean().optional() }),
    output: z.object({ eventId: Id, answer: z.enum(['going', 'maybe', 'not-going']), reminders: z.boolean() }),
    tables: ['membership_rsvps'],
    actionClass: 'compensatable',
    undo: { none: 'Answer again to change it.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, answer: 'going' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'events');
      const me = await memberHere(context, db, place);
      const event = await getObject<Partial<EventData>>(db, place, 'event', input.id);
      if (!(await memberReaches(db, place, me, event, context.now()))) throw notFound();
      const was = await one<{ answer: string; reminders: boolean }>(db, 'SELECT answer, reminders FROM membership_rsvps WHERE sub_account_id = $1 AND account_id = $2 AND event_id = $3 AND contact_id = $4', [
        place.subAccountId,
        place.accountId,
        event.id,
        me,
      ]);
      const reminders = input.reminders ?? was?.reminders ?? true;
      if (was && was.answer === input.answer && was.reminders === reminders) return kept(context, { eventId: event.id, answer: input.answer, reminders });
      await db.query(
        `INSERT INTO membership_rsvps (sub_account_id, account_id, event_id, contact_id, answer, reminders, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (sub_account_id, account_id, event_id, contact_id) DO UPDATE SET answer = EXCLUDED.answer, reminders = EXCLUDED.reminders, updated_at = EXCLUDED.updated_at, version = membership_rsvps.version + 1`,
        [place.subAccountId, place.accountId, event.id, me, input.answer, reminders, new Date(context.now())],
      );
      context.activity.change({ recordKind: 'membership-rsvp', recordId: event.id, before: was ? { answer: was.answer, reminders: was.reminders } : null, after: { answer: input.answer, reminders }, versionBefore: was ? 1 : null, versionAfter: 1 });
      return { eventId: event.id, answer: input.answer, reminders };
    },
  });

  const list = recordTool({
    name: 'memberships.events.list',
    title: 'List events',
    description:
      "Upcoming events: for a Member, those of their groups and Offers, each at its next start in the Member's own time zone (named), whether they may join now (an online one from 10 minutes before its start), its past recordings, and the live session running for it now (join it with memberships.live.join); for staff, every event.",
    input: z.object({ communityId: Id.optional(), includeCancelled: z.boolean().optional() }),
    output: z.object({ events: z.array(EventOut.extend({ next: z.object({ startsAt: Instant, endsAt: Instant, local: z.string(), joinable: z.boolean() }).nullable(), liveSession: LiveNow.nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const at = context.now();
      let events = await listObjects<Partial<EventData>>(db, place, 'event');
      if (input.communityId !== undefined) events = events.filter((e) => e.data.communityId === input.communityId);
      let zone: string | null = null;
      if (context.tenant.principal.kind === 'member') {
        await memberPart(db, place, 'events');
        const me = await memberHere(context, db, place);
        const reach = [];
        for (const e of events) if (e.status === 'scheduled' && (await memberReaches(db, place, me, e, at))) reach.push(e);
        events = reach;
        const profileZone = (await memberRow(db, place, me))?.profile['timeZone'];
        zone = typeof profileZone === 'string' ? profileZone : null;
      } else if (input.includeCancelled !== true) events = events.filter((e) => e.status === 'scheduled');
      const live = await liveNow(db, place, { eventIds: events.map((e) => e.id) });
      return {
        events: events.map((e) => {
          const d = e.data as EventData;
          const next = nextOccurrence(d, at);
          return {
            ...eventOut(e),
            next:
              next === null
                ? null
                : { startsAt: next.startsAt.toISOString(), endsAt: next.endsAt.toISOString(), local: localTime(next.startsAt, zone ?? d.timeZone), joinable: d.location.kind === 'live' && at >= next.startsAt.getTime() - JOIN_EARLY_MS && at < next.endsAt.getTime() },
            liveSession: live.get(e.id) ?? null,
          };
        }),
      };
    },
  });

  interface SessionRow {
    id: string;
    community_id: string | null;
    event_id: string | null;
    room: string;
    title: string;
    status: 'live' | 'ended';
    host_user_id: string;
    recording: boolean;
    recording_started_at: Date | null;
    recording_video_id: string | null;
    started_at: Date;
    ended_at: Date | null;
    version: string;
  }
  const SESSION_COLUMNS = 'id, community_id, event_id, room, title, status, host_user_id, recording, recording_started_at, recording_video_id, started_at, ended_at, version';
  const RoomUrl = z.string().nullable();
  const SessionOut = z.object({ id: Id, title: z.string(), status: z.enum(['live', 'ended']), communityId: Id.nullable(), eventId: Id.nullable(), recording: z.boolean(), recordingVideoId: Id.nullable(), startedAt: Instant, endedAt: Instant.nullable() });
  const sessionOut = (s: SessionRow) => ({ id: s.id, title: s.title, status: s.status, communityId: s.community_id, eventId: s.event_id, recording: s.recording, recordingVideoId: s.recording_video_id, startedAt: s.started_at.toISOString(), endedAt: s.ended_at?.toISOString() ?? null });
  const sessionRow = async (db: ClientBase, place: Place, id: string, lock = false) =>
    (await one<SessionRow>(db, `SELECT ${SESSION_COLUMNS} FROM membership_live_sessions WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id])) ?? null;
  const logSession = (context: ToolContext, before: SessionRow | null, after: SessionRow) =>
    context.activity.change({
      recordKind: 'membership-live-session',
      recordId: after.id,
      before: before === null ? null : { status: before.status, recording: before.recording },
      after: { status: after.status, recording: after.recording, room: after.room },
      versionBefore: before === null ? null : Number(before.version),
      versionAfter: Number(after.version),
    });
  const planKeep = (context: ToolContext, db: ClientBase, sessionId: string, tries: number, at: number) =>
    scheduleEvent(db, { key: `${KEEP_DUE}:${sessionId}`, type: KEEP_DUE, data: { sessionId, tries }, at: new Date(at), now: context.now(), tool: KEEP_TOOL });
  const admits = async (db: ClientBase, place: Place, session: SessionRow, contactId: string, at: number): Promise<boolean> => {
    if (session.community_id) {
      const opened = await openedFor(db, place, contactId, at);
      if (inGroup(await groupMember(db, place, session.community_id, contactId), opened, session.community_id)) return true;
    }
    return session.event_id ? memberReaches(db, place, contactId, await getObject<Partial<EventData>>(db, place, 'event', session.event_id), at) : false;
  };
  const roomFor = async (context: ToolContext, db: ClientBase, place: Place, id: string): Promise<{ session: SessionRow; identity: string }> => {
    const session = await sessionRow(db, place, id);
    if (!session || session.status !== 'live') throw notFound();
    if (context.tenant.principal.kind === 'member') {
      const me = await memberHere(context, db, place);
      if (!(await admits(db, place, session, me, context.now()))) throw forbidden('This room admits only the people its session allows.');
      return { session, identity: shownKey({ kind: 'member', id: me }) };
    }
    const user = actingUser(context.tenant);
    if (user === null) throw forbidden('This room admits only the people its session allows.');
    return { session, identity: shownKey({ kind: 'user', id: user }) };
  };
  const roomsOrFail = (): LiveRooms => {
    if (deps.rooms === null) throw invalid('communityId', 'The live room service is not connected here, so a session cannot start.');
    return deps.rooms;
  };

  const fetchRecording = async (place: Place, room: string): Promise<{ id: string; sizeBytes: number } | null> => {
    const rooms = roomsOrFail();
    const file = rooms.recordingFile ? await rooms.recordingFile(room) : null;
    if (file === null || file.length === 0) return null;
    const id = uuidv7();
    await deps.store.put(sourceKey(place.subAccountId, id), file, 'video/mp4');
    return { id, sizeBytes: file.length };
  };

  const recordingVideo = async (context: ToolContext, db: ClientBase, place: Place, stored: { id: string; sizeBytes: number }, name: string) => {
    const video = await insertVideo(db, place, context.now(), { id: stored.id, name: `${name} (recording)`, contentType: 'video/mp4', sizeBytes: stored.sizeBytes, uploadedBy: actor(context) });
    context.activity.change({ recordKind: 'membership-video', recordId: video.id, before: null, after: { name: video.name, captions: [], deletedAt: null }, versionBefore: null, versionAfter: Number(video.version) });
    return video;
  };

  const start = recordTool({
    name: 'memberships.live.start',
    title: 'Go live',
    description:
      "A host starts a live session for a group's Members or an event's, in the live room service, recording it or not. Only the people the session admits can join. A start the room service refuses fails with a plain error and tells nobody the session began.",
    input: z.object({ title: z.string().max(200), communityId: Id.optional(), eventId: Id.optional(), record: z.boolean().optional() }),
    output: SessionOut.extend({ joinToken: z.string(), roomUrl: RoomUrl }),
    tables: ['membership_live_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'End the session with memberships.live.end.' },
    notShownOnce: ['joinToken'],
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ title: 'Studio live', communityId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const host = actingUser(context.tenant);
      if (host === null) throw forbidden('A live session needs a host: a User, or an assistant acting for one.');
      await requireStaff(db, place, host, 'communityId');
      if (input.communityId === undefined && input.eventId === undefined) throw invalid('communityId', 'Name the group or the event the session is for.');
      if (input.communityId) await getObject(db, place, 'community', input.communityId);
      if (input.eventId) await getObject(db, place, 'event', input.eventId);
      const rooms = roomsOrFail();
      const room = `live-${uuidv7()}`;
      try {
        await rooms.createRoom(room, { subAccountId: place.subAccountId, kind: 'memberships-live' });
        if (input.record === true) await rooms.recording(room, true);
      } catch {
        throw invalid('communityId', 'The live room service could not start the session; try again in a moment. Nobody was told it began.');
      }
      const at = new Date(context.now());
      const row = await one<SessionRow>(
        db,
        `INSERT INTO membership_live_sessions (sub_account_id, account_id, id, community_id, event_id, room, title, status, host_user_id, recording, recording_started_at, started_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', $8, $9, $10, $11) RETURNING ${SESSION_COLUMNS}`,
        [place.subAccountId, place.accountId, uuidv7(), input.communityId ?? null, input.eventId ?? null, room, nameOf(input.title, 'title'), host, input.record === true, input.record === true ? at : null, at],
      );
      if (!row) throw new Error('a new live session came back empty');
      logSession(context, null, row);
      context.activity.event({ type: 'memberships.live.started', schemaVersion: 1, data: { sessionId: row.id, communityId: row.community_id, eventId: row.event_id } });
      return { ...sessionOut(row), joinToken: await rooms.token(room, `user:${host}`), roomUrl: deps.roomsUrl };
    },
  });

  const join = recordTool({
    name: 'memberships.live.join',
    title: 'Join a live session',
    description: "A Member joins a live session the session admits (they are in its group, or may reach its event), and gets the room's address and a token for it; while it records, the answer says so, so the recording notice shows as they join. At an event, the host can present and attendees can watch and chat. In a community-only session everyone can participate. Staff join as themselves. Anyone else is refused.",
    input: z.object({ id: Id }),
    output: SessionOut.extend({ joinToken: z.string(), roomUrl: RoomUrl, recordingNotice: z.boolean(), watchOnly: z.boolean() }),
    tables: [],
    answersCredential: 'a token that joins the live room as the caller',
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { session, identity } = await roomFor(context, db, place, input.id);
      const watchOnly = session.event_id !== null && identity !== shownKey({ kind: 'user', id: session.host_user_id });
      const joinToken = await roomsOrFail().token(session.room, identity, watchOnly ? 'watch' : 'full');
      return { ...sessionOut(session), joinToken, roomUrl: deps.roomsUrl, recordingNotice: session.recording, watchOnly };
    },
  });

  const names = recordTool({
    name: 'memberships.live.names',
    title: 'Name the people in a live room',
    description:
      "The names a live session's room shows for the people in it, by their identity in the room (member:<Contact id> or user:<User id>, as memberships.live.join gives them): a Member's first and last name, a User's name, never an email, phone or other Contact field. Only people the session admits are named (its Members, and staff of the Sub-account); anyone else, or an identity of another form, answers null. Asked by whoever may join the room.",
    input: z.object({ id: Id, identities: z.array(z.string().max(100)).max(100) }),
    output: z.object({ people: z.array(z.object({ identity: z.string(), name: z.string().nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, identities: [`member:${EXAMPLE_ID}`, `user:${EXAMPLE_ID}`] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const { session } = await roomFor(context, db, place, input.id);
      const identities = [...new Set(input.identities)];
      const shown: Shown[] = [];
      for (const identity of identities) {
        const [kind, id = ''] = identity.split(':', 2);
        if (!isUuid(id)) continue;
        if (kind === 'member' && isMember(await memberRow(db, place, id)) && (await admits(db, place, session, id, context.now()))) shown.push({ kind, id });
        if (kind === 'user' && (id === session.host_user_id || (await userInSubAccount(db, place, id)).ok)) shown.push({ kind, id });
      }
      const named = await shownNames(db, place, shown);
      return { people: identities.map((identity) => ({ identity, name: named.get(identity) ?? null })) };
    },
  });

  const get = recordTool({
    name: 'memberships.live.get',
    title: 'Read a live session',
    description: 'A live session as staff see it: whether it is live, whether it records, and the video its recording became.',
    input: z.object({ id: Id }),
    output: SessionOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const session = await sessionRow(dbOf(context), placeOf(context.tenant), input.id);
      if (!session) throw notFound();
      return sessionOut(session);
    },
  });

  const end = recordTool({
    name: 'memberships.live.end',
    title: 'End a live session',
    description:
      "Ends a live session and closes its room. A recorded session's recording becomes a video in the one video service once the room service has written it (memberships.live.recordings.keep, moments later), processed like an upload, and is added to its event's recordings.",
    input: z.object({ id: Id }),
    output: SessionOut,
    tables: ['membership_live_sessions', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A session that ended cannot be resumed; start another.' },
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await sessionRow(db, place, input.id, true);
      if (!before) throw notFound();
      if (before.status === 'ended') return kept(context, sessionOut(before));
      const rooms = roomsOrFail();
      if (before.recording) await rooms.recording(before.room, false).catch(() => {});
      await rooms.close(before.room);
      const row = await one<SessionRow>(
        db,
        `UPDATE membership_live_sessions SET status = 'ended', ended_at = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${SESSION_COLUMNS}`,
        [place.subAccountId, place.accountId, before.id, new Date(context.now())],
      );
      if (!row) throw notFound();
      logSession(context, before, row);
      if (before.recording && rooms.recordingFile) await planKeep(context, db, before.id, 0, context.now());
      return sessionOut(row);
    },
  });

  const keepLive = recordTool({
    name: KEEP_TOOL,
    title: "Keep a live session's recording",
    description:
      "The platform's own job, once a recorded live session ended: fetches its recording from the room service, holding no database connection while it waits for the file, and keeps it as a video processed like an upload, added to the session and its event's recordings. A file not written yet is asked for again, a few minutes apart, for about an hour.",
    input: DueEvent,
    output: z.object({ videoId: Id.nullable(), skipped: z.string().nullable() }),
    tables: ['membership_live_sessions', 'membership_videos', 'membership_objects', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'The video stays; send it to the trash with memberships.videos.delete.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ eventId: EXAMPLE_ID, type: KEEP_DUE, recordKind: null, recordId: null, data: { sessionId: EXAMPLE_ID, tries: 0 }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      let db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { videoId: null, skipped });
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      const sessionId = typeof input.data['sessionId'] === 'string' ? input.data['sessionId'] : null;
      const tries = typeof input.data['tries'] === 'number' ? input.data['tries'] : 0;
      if (sessionId === null) return nothing('The event names no session.');
      const session = await sessionRow(db, place, sessionId);
      if (!session || session.status !== 'ended' || !session.recording) return nothing('The session is not a recorded one that ended.');
      if (session.recording_video_id !== null) return nothing('Its recording is kept already.');
      const last = tries + 1 >= KEEP_TRIES;
      if (!last) await planKeep(context, db, session.id, tries + 1, context.now() + KEEP_EVERY_MS);
      const stored = await context.outside(() => fetchRecording(place, session.room).catch(() => null), { again: 'reads' });
      db = dbOf(context);
      if (stored === null) return nothing(last ? 'The room service wrote no recording; asked for the last time.' : 'The recording is not written yet; asked again in a few minutes.');
      const locked = await sessionRow(db, place, session.id, true);
      if (!locked || locked.recording_video_id !== null) return nothing('Its recording is kept already.');
      const video = await recordingVideo(context, db, place, stored, locked.title);
      if (locked.event_id) {
        const event = await getObject<Partial<EventData>>(db, place, 'event', locked.event_id, { lock: true });
        const after = await updateObject(db, place, event, context.now(), { data: { ...event.data, recordingVideoIds: [...(event.data.recordingVideoIds ?? []), video.id] } });
        logObject(context, event, after);
      }
      const row = await one<SessionRow>(
        db,
        `UPDATE membership_live_sessions SET recording_video_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${SESSION_COLUMNS}`,
        [place.subAccountId, place.accountId, locked.id, video.id],
      );
      if (!row) throw notFound();
      logSession(context, locked, row);
      if (!last) await cancelEvents(db, `${KEEP_DUE}:${locked.id}`);
      return { videoId: video.id, skipped: null };
    },
  });

  const importRecording = recordTool({
    name: 'memberships.videos.import-recording',
    title: "Keep a live room's recording as a video",
    description:
      "For the platform's job that keeps a closed webinar room's recording (and the tools that include it): the room's recording becomes a video of the Sub-account, processed like an upload (several stream qualities and a thumbnail by the sandboxed job), for lessons, posts and replays. It waits for the room service's file holding no database connection; a recording not written yet (or none) makes no video (video null), so the job asks again later.",
    input: z.object({ room: z.string().min(1).max(200), name: z.string().max(200) }),
    output: z.object({ video: z.object({ id: Id, name: z.string(), status: z.enum(['uploading', 'processing', 'ready', 'failed']) }).nullable() }),
    tables: ['membership_videos'],
    actionClass: 'irreversible',
    undo: { none: 'The video stays; send it to the trash with memberships.videos.delete.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: MEMBER_DATA,
    examples: [{ room: 'webinar-0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b', name: 'Spring webinar' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const stored = await context.outside(() => fetchRecording(place, input.room).catch(() => null), { again: 'reads' });
      if (stored === null) return kept(context, { video: null });
      const video = await recordingVideo(context, dbOf(context), place, stored, nameOf(input.name));
      return { video: { id: video.id, name: video.name, status: video.status } };
    },
  });

  const remind = recordTool({
    name: REMIND_TOOL,
    title: "Remind an event's Members",
    description:
      "The platform's own job, a day before an event's occurrence: emails each Member going who kept its reminders on, at their own local time, in its own informational category (portal events) they can turn off; then plans the next occurrence's. A cancelled event or occurrence, or a Member who no longer reaches it, gets none.",
    input: DueEvent,
    output: z.object({ sent: z.number().int(), skipped: z.string().nullable() }),
    tables: ['messages', 'engine.scheduled_event'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: REMIND_DUE, recordKind: 'membership-event', recordId: EXAMPLE_ID, data: { occurrence: '2026-11-12T18:00:00.000Z' }, activityId: null, occurredAt: '2026-11-11T18:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: 0, skipped });
      const held = await holdAttendees(db, place, input.recordId, true);
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      const event = input.recordId === null ? null : await findObject<Partial<EventData>>(db, place, 'event', input.recordId);
      const occurrence = typeof input.data['occurrence'] === 'string' ? input.data['occurrence'] : null;
      if (event === null || occurrence === null) return nothing('The event is gone.');
      await planReminder(db, event, Date.parse(occurrence));
      const d = event.data as EventData;
      const next = nextOccurrence(d, Date.parse(occurrence) - 1);
      if (event.status !== 'scheduled' || next === null || next.startsAt.toISOString() !== occurrence) return nothing('The occurrence is cancelled or moved.');
      const going = await goingTo(db, place, event, context.now(), true, held);
      const sent = await emailMembers(context, db, place, event, going, `event-reminder-${input.eventId}`, (when) => ({ subject: `Reminder: ${event.name} is tomorrow`, lead: `A reminder that you are going to ${event.name}, ${when}.` }), next.startsAt);
      return sent === 0 ? nothing('No Member going wants a reminder.') : { sent, skipped: null };
    },
  });

  const tell = recordTool({
    name: TELL_TOOL,
    title: "Tell an event's Members it changed",
    description:
      "The platform's own job, once an event or one of its occurrences is cancelled, or put back by undo: emails each Member going (or who may go) that it is cancelled, or on again, at their own local time. Nothing when it changed back meanwhile.",
    input: DueEvent,
    output: z.object({ sent: z.number().int(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: TELL_DUE, recordKind: 'membership-event', recordId: EXAMPLE_ID, data: { change: 'cancelled', occurrence: null }, activityId: null, occurredAt: '2026-11-11T18:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: 0, skipped });
      const held = await holdAttendees(db, place, input.recordId, false);
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      const event = input.recordId === null ? null : await findObject<Partial<EventData>>(db, place, 'event', input.recordId);
      const change = input.data['change'] === 'back-on' ? 'back-on' : input.data['change'] === 'cancelled' ? 'cancelled' : null;
      const occurrence = typeof input.data['occurrence'] === 'string' ? input.data['occurrence'] : null;
      if (event === null || change === null) return nothing('The event is gone.');
      const d = event.data as EventData;
      const cancelledNow = event.status === 'cancelled' || (occurrence !== null && (d.cancelledOccurrences ?? []).includes(occurrence));
      if ((change === 'cancelled') !== cancelledNow) return nothing('It changed back meanwhile.');
      const startsAt = occurrence !== null ? new Date(occurrence) : (nextOccurrence({ ...d, cancelledOccurrences: [] }, context.now())?.startsAt ?? new Date(d.startsAt));
      const going = await goingTo(db, place, event, context.now(), false, held);
      const words =
        change === 'cancelled'
          ? (when: string) => ({ subject: `Cancelled: ${event.name}`, lead: occurrence === null ? `${event.name} is cancelled.` : `${event.name} on ${when} is cancelled.` })
          : (when: string) => ({ subject: `On again: ${event.name}`, lead: occurrence === null ? `${event.name} is on again.` : `${event.name} on ${when} is on again.` });
      const sent = await emailMembers(context, db, place, event, going, `event-${change}-${input.eventId}`, words, startsAt);
      return sent === 0 ? nothing('No Member is going.') : { sent, skipped: null };
    },
  });

  const liveList = recordTool({
    name: 'memberships.live.list',
    title: 'List live sessions',
    description: 'Live sessions as staff see them, newest first: those live now unless includeEnded, for one group or event when named, each with whether it records and the video its recording became.',
    input: z.object({ communityId: Id.optional(), eventId: Id.optional(), includeEnded: z.boolean().optional() }),
    output: z.object({ sessions: z.array(SessionOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{}, { includeEnded: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const values: unknown[] = [place.subAccountId, place.accountId];
      let where = input.includeEnded === true ? '' : "AND status = 'live'";
      if (input.communityId !== undefined) {
        await getObject(db, place, 'community', input.communityId);
        values.push(input.communityId);
        where += ` AND community_id = $${values.length}`;
      }
      if (input.eventId !== undefined) {
        await getObject(db, place, 'event', input.eventId);
        values.push(input.eventId);
        where += ` AND event_id = $${values.length}`;
      }
      const found = await rows<SessionRow>(db, `SELECT ${SESSION_COLUMNS} FROM membership_live_sessions WHERE sub_account_id = $1 AND account_id = $2 ${where} ORDER BY started_at DESC, id LIMIT 200`, values);
      return { sessions: found.map(sessionOut) };
    },
  });

  return [create, update, cancel, rsvp, list, start, get, liveList, join, names, end, keepLive, importRecording, remind, tell];
}

