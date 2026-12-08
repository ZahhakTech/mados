// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { CONFIGURATION, EXAMPLE_ID, actingUser, dbOf, forbidden, invalid, json, kept, notFound, placeOf, recordNames, recordTool, unseenIds, type Place, type RecordUndoTarget } from '@mados/record-core';
import { releaseLater } from '@mados/engine';
import { RelayRefusal, RelayUncertain, handleOf } from '@mados/relay';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { Clash, Connection, Id, Instant, LocalWhen, TimeZone } from '../schemas.ts';
import { KINDS, findObject, getObject, insertObject, listObjects, logObject, saveObject, type Obj, sameValue } from '../store.ts';
import { passOn, startOf, type StartInput } from './common.ts';

import { freedBusy, unpark, unparkUncopied, type CalendarSignIn, type OutsideProvider, type OutsideProviders } from '../sync.ts';
import { recheckElsewhere } from './elsewhere.ts';

export type { OutsideProvider, OutsideProviders };

interface ConnectionData {
  userId: string;
  provider: string;
  kind: 'calendar' | 'video';
  account: string;
  status: 'connected' | 'broken' | 'disconnected';
  calendars: { id: string; name: string; blocks: boolean; receivesBookings: boolean }[];
  lastSyncedAt: string | null;
  choicesVersion?: number;
  writeRefused?: true;
  busy?: { id: string; calendarId: string; start: string; end: string }[];
  withoutLink?: { bookingId: string; calendar: string; start: string }[];
}

async function movedTo(context: ToolContext, clash: Pick<ClashData, 'bookingId' | 'occurrenceDate'>, input: StartInput): Promise<boolean> {
  if (input.start === undefined && input.local === undefined) return false;
  const read = await context.tools.call('calendars.bookings.get', { id: clash.bookingId, ...(clash.occurrenceDate === undefined ? {} : { occurrenceDate: clash.occurrenceDate }) });
  if (!read.ok) return false;
  const booking = read.data as { start: string; timeZone: string };
  return startOf(input, input.timeZone ?? booking.timeZone).at === Date.parse(booking.start);
}

interface ClashData {
  userId: string;
  bookingId: string;
  occurrenceDate?: string;
  outsideEventId: string;
  kind?: 'moved' | 'deleted';
  at?: string;
  calendar?: string;
  when?: string;
  message: string;
  status: 'open' | 'resolved';
  fix: 'reschedule' | 'cancel' | 'keep-both' | null;
}

const occurrenceOf = (clash: Pick<ClashData, 'occurrenceDate'>) => (clash.occurrenceDate === undefined ? {} : { occurrenceDate: clash.occurrenceDate, scope: 'this' as const });

const connectionOut = (obj: Obj<ConnectionData>) => ({
  id: obj.id,
  userId: obj.data.userId,
  provider: obj.data.provider,
  kind: obj.data.kind,
  status: obj.data.status,
  calendars: obj.data.calendars,
  refusedCalendar: obj.data.writeRefused ? obj.data.calendars.find(c => c.receivesBookings)?.name ?? null : null,
  lastSyncedAt: obj.data.lastSyncedAt,
  withoutLink: obj.data.withoutLink ?? [],
});

export const CONNECTION_CHOICES = 'calendar-connection-choices';
type Choice = Pick<ConnectionData['calendars'][number], 'id' | 'blocks' | 'receivesBookings'>;

const choices = (data: ConnectionData) => ({ calendars: data.calendars.map(({ id, blocks, receivesBookings }) => ({ id, blocks, receivesBookings })) });

const receives = (data: ConnectionData) => data.calendars.find((c) => c.receivesBookings)?.id ?? null;

function setChoices(data: ConnectionData, requested: readonly Choice[]): ConnectionData {
  const calendars = data.calendars.map(calendar => {
    const given = requested.find(choice => choice.id === calendar.id);
    return given ? { ...calendar, blocks: given.blocks, receivesBookings: given.receivesBookings } : calendar;
  });
  const next = { ...data, calendars };
  if (receives(next) !== receives(data)) delete next.writeRefused;
  return next;
}

function saveConnection(db: ClientBase, place: Place, current: Obj<ConnectionData>, next: ConnectionData) {
  return saveObject(db, place, current, { ...next, choicesVersion: current.version + 1 });
}

export const connectionChoicesUndoTarget: RecordUndoTarget = {
  historyKinds: [KINDS.connection],
  async lockVersion(db, place, id) {
    const current = await findObject<ConnectionData>(db, place, KINDS.connection, id, { lock: true });
    return current?.data.choicesVersion ?? null;
  },
  async restore(db, place, id, state) {
    const current = await getObject<ConnectionData>(db, place, KINDS.connection, id, { lock: true });
    const next = setChoices(current.data, (state as { calendars: Choice[] }).calendars);
    const saved = await saveConnection(db, place, current, next);
    if (receives(next) !== receives(current.data)) await unparkUncopied(db, place.subAccountId, current.data.userId);
    return { version: saved.version };
  },
};

const FIXES: ('reschedule' | 'cancel' | 'keep-both')[] = ['reschedule', 'cancel', 'keep-both'];
const DELETED_FIXES: ('reschedule' | 'cancel' | 'keep-both')[] = ['cancel', 'keep-both'];

const clashOut = (obj: Obj<ClashData>, named?: string) => ({
  id: obj.id,
  userId: obj.data.userId,
  bookingId: obj.data.bookingId,
  outsideEventId: obj.data.outsideEventId,
  message:
    obj.data.kind === 'deleted' && named !== undefined && obj.data.calendar !== undefined && obj.data.when !== undefined
      ? `Your ${obj.data.calendar} event for ${named} ${obj.data.when} was deleted; the appointment still stands.`
      : obj.data.message,
  fixes: obj.data.kind === 'deleted' ? DELETED_FIXES : FIXES,
  status: obj.data.status,
});

function me(context: ToolContext): string {
  const user = actingUser(context.tenant);
  if (user === null) throw forbidden('Only a User, or an agent acting for one, connects their own outside accounts.');
  return user;
}

async function ownConnection(context: ToolContext, id: string): Promise<Obj<ConnectionData>> {
  const db = dbOf(context);
  const conn = await getObject<ConnectionData>(db, placeOf(context.tenant), KINDS.connection, id, { lock: true });
  if (conn.data.userId !== me(context)) throw forbidden("Only the User who connected an outside account changes it.");
  return conn;
}

type ConnectedAccount = Awaited<ReturnType<OutsideProvider['connect']>>;

function sameAccount(data: ConnectionData, answer: ConnectedAccount): boolean {
  if (data.account === answer.account) return true;
  if (handleOf(data.account) === null || handleOf(answer.account) === null) return false;
  const own = data.calendars[0]?.id;
  if (own !== undefined && own === answer.calendars[0]?.id) return true;
  const held = new Set(data.calendars.map((c) => c.id));
  const given = new Set(answer.calendars.map((c) => c.id));
  if (held.size === 0 || given.size === 0) return false;
  const within = (a: Set<string>, b: Set<string>) => [...a].every((id) => b.has(id));
  return within(held, given) || within(given, held);
}

const usedElsewhere = (held: readonly Obj<ConnectionData>[], conn: Obj<ConnectionData>): boolean =>
  held.some((c) => c.id !== conn.id && c.data.provider === conn.data.provider && c.data.account === conn.data.account && c.data.status !== 'disconnected');

interface Released {
  account: string;
  told: boolean;
}

async function released(provider: OutsideProvider, account: string): Promise<Released | null> {
  if (!provider.release) return null;
  const told = await provider.release(account).then(() => true, () => false);
  return { account, told };
}

async function releaseUntold(context: ToolContext, provider: string, given: Released | null): Promise<void> {
  const handle = given === null || given.told ? null : handleOf(given.account);
  if (handle !== null) await releaseLater(dbOf(context), { handle, name: provider, now: context.now() });
}

function directionRecorded(context: ToolContext, connectionId: string, provider: string, direction: NonNullable<ConnectedAccount['direction']>, by: string): void {
  context.activity.event({ type: 'calendars.connection.direction.recorded', schemaVersion: 1, data: { connectionId, provider, version: direction.version, givenAt: direction.givenAt, by } });
}

export function connectionTools(providers: OutsideProviders, signIn: CalendarSignIn | null): AnyTool[] {
  const approval = recordTool({
    name: 'calendars.connections.approval',
    title: "An outside calendar's approval screen",
    description:
      "The address of an outside calendar or video provider's approval screen for the caller's own account, and the state it carries (made for this Sub-account, provider and User, working an hour). The screen sends the person back to our page, which hands the code and state to the page that asked; calendars.connections.connect then connects with both.",
    input: z.object({ provider: z.string().min(1).max(100), kind: z.enum(['calendar', 'video']) }),
    output: z.object({ provider: z.string(), url: z.url(), state: z.string(), callbackOrigin: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'calendars', action: 'edit' },
    examples: [{ provider: 'fake-calendar', kind: 'calendar' }],
    handler: async (input, context) => {
      const userId = me(context);
      const provider = providers[input.provider];
      if (!provider || provider.kind !== input.kind) throw invalid('provider', `This server has no ${input.kind} provider called ${input.provider}.`);
      if (signIn === null || provider.approvalUrl === undefined) throw invalid('provider', `${input.provider} has no approval screen set up on this server.`);
      const { rows } = await dbOf(context).query<{ host: string | null }>("SELECT current_setting('mados.request_host', true) AS host");
      const host = rows[0]?.host;
      const state = signIn.state({ ...placeOf(context.tenant), startedBy: userId }, input.provider, host ? `https://${host}` : null, userId);
      const redirectUri = signIn.redirectUri(input.provider);
      const place = placeOf(context.tenant);
      return { provider: input.provider, url: await provider.approvalUrl(state, redirectUri, userId, { accountId: place.accountId, subAccountId: place.subAccountId }), state, callbackOrigin: new URL(redirectUri).origin };
    },
  });

  const connect = recordTool({
    name: 'calendars.connections.connect',
    title: 'Connect an outside calendar or video account',
    description:
      "Connects the caller's own outside calendar (its busy events block their time, and appointments are pushed to it) or video account (each appointment gets its own meeting link), with the code the provider's approval screen gave and the state calendars.connections.approval made (for this Sub-account, provider and User, and unexpired; any other is refused). A Google service can also use googleMailboxId for the caller's own connected Gmail mailbox with the required permissions. Nobody connects another User's account.",
    input: z.object({
      provider: z.string().min(1).max(100), kind: z.enum(['calendar', 'video']), userId: Id.optional(),
      code: z.string().min(1).max(2000).optional(), state: z.string().min(1).max(2000).optional(), googleMailboxId: Id.optional(),
    }),
    output: Connection,
    tables: ['calendar_objects', 'bookings'],
    actionClass: 'reversible',
    permission: { module: 'calendars', action: 'edit' },
    sensitive: { kind: 'keys-permissions-payments' },
    copy: CONFIGURATION,
    examples: [{ provider: 'fake-calendar', kind: 'calendar', code: 'code-1', state: 'the-state-calendars.connections.approval-answered' }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const userId = me(context);
      if (input.userId !== undefined && input.userId !== userId) throw forbidden('Only that User can connect their own outside account.');
      const provider = providers[input.provider];
      if (!provider || provider.kind !== input.kind) throw invalid('provider', `This server has no ${input.kind} provider called ${input.provider}.`);
      const { googleMailboxId, code, state } = input;
      const mailbox = googleMailboxId !== undefined;
      if (mailbox ? (code !== undefined || state !== undefined) : (!code || !state)) throw invalid('state', 'Supply either a Google mailbox or an approval code and state.');
      if (mailbox && (context.tenant.principal.kind !== 'user' || context.tenant.principal.onBehalfOf !== undefined || !provider.connectMailbox)) {
        throw forbidden('Only the mailbox owner can link their Google services.');
      }
      if (!mailbox && (signIn === null || !signIn.check(state ?? '', place, input.provider, userId))) {
        const spend = provider.spend?.bind(provider);
        if (spend && code) await context.outside(() => spend(code), { again: 'checks-first' });
        throw invalid('state', 'This approval was not started here for this account, or it expired. Start connecting again from Calendar sync.');
      }
      const sign = !mailbox && state && signIn ? { state, redirectUri: signIn.redirectUri(input.provider), place } : undefined;
      const held = await listObjects<ConnectionData>(dbOf(context), place, KINDS.connection, { trash: false });
      const brokenOf = (answer: ConnectedAccount) => held.find((c) => c.data.userId === userId && c.data.provider === input.provider && c.data.status === 'broken' && sameAccount(c.data, answer));
      let account: ConnectedAccount;
      let given: Released | null = null;
      try {
        account = await context.outside(
          async () => {
            let answer: ConnectedAccount;
            if (googleMailboxId !== undefined) {
              if (!provider.connectMailbox) throw new Error('Google Workspace connections are unavailable.');
              answer = await provider.connectMailbox(googleMailboxId, userId, place);
            } else {
              if (!code) throw invalid('code', 'An approval code is required.');
              answer = await provider.connect(code, userId, sign);
            }
            const again = brokenOf(answer);
            if (again && again.data.account !== answer.account && !usedElsewhere(held, again)) given = await released(provider, again.data.account);
            return answer;
          },
          { again: 'checks-first' },
        );
      } catch (error) {
        if (error instanceof RelayRefusal) throw invalid('code', `The relay refused this sign-in: ${error.message}`);
        if (error instanceof RelayUncertain) throw invalid('code', 'The relay did not answer, so nothing was connected; try connecting again.');
        if (mailbox) throw invalid('googleMailboxId', 'Could not link this service. Check the permissions granted to this Google mailbox and try again.');
        throw invalid('code', 'The provider did not accept this sign-in code. Sign in with it again.');
      }
      const db = dbOf(context);
      await releaseUntold(context, input.provider, given);
      async function storeConnection(name: string, kind: 'video' | 'calendar', answer: ConnectedAccount) {
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([place.subAccountId, userId, name, answer.account])]);
        const rows = await listObjects<ConnectionData>(db, place, KINDS.connection, { trash: false });
        const matches = rows.filter(c => c.data.userId === userId && c.data.provider === name);
        const active = matches.find(c => c.data.status === 'connected' && c.data.account === answer.account);
        if (active) return { row: active, changed: false };
        const known = matches.find(c => c.data.status === 'broken' && sameAccount(c.data, answer));
        let row;
        if (known) {
          const before = await getObject<ConnectionData>(db, place, KINDS.connection, known.id, { lock: true });
          row = await saveConnection(db, place, before, { ...before.data, account: answer.account, status: 'connected', withoutLink: [] });
          logObject(context, before, row);
          await unpark(db, place.subAccountId, userId);
        } else {
          const calendars = answer.calendars.map((c, i) => ({ ...c, blocks: true, receivesBookings: i === 0 }));
          row = await insertObject<ConnectionData>(db, place, KINDS.connection, uuidv7(), {
            userId, provider: name, kind, account: answer.account, status: 'connected', calendars, lastSyncedAt: null,
          });
          logObject(context, null, row);
        }
        if (answer.direction) directionRecorded(context, row.id, name, answer.direction, userId);
        return { row, changed: true };
      }
      const main = await storeConnection(input.provider, input.kind, account);
      const video = account.meetAccount && input.provider === 'google'
        ? await storeConnection('google-meet', 'video', { account: account.meetAccount, calendars: [] }) : null;
      const result = connectionOut(main.row);
      return main.changed || video?.changed ? result : kept(context, result);
    },
  });

  const update = recordTool({
    name: 'calendars.connections.update',
    title: 'Change an outside calendar connection',
    description: 'Picks which outside calendars block the User\'s time and the one that receives appointments.',
    input: z.object({ id: Id, calendars: z.array(z.object({ id: z.string().min(1).max(500), blocks: z.boolean(), receivesBookings: z.boolean() })).max(100) }),
    output: Connection,
    tables: ['calendar_objects', 'bookings'],
    actionClass: 'reversible',
    permission: { module: 'calendars', action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, calendars: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await ownConnection(context, input.id);
      const next = setChoices(current.data, input.calendars);
      if ([input.calendars, next.calendars].some(calendars => calendars.filter(c => c.receivesBookings).length > 1)) {
        throw invalid('calendars', 'Only one outside calendar can receive bookings.');
      }
      for (const [i, c] of input.calendars.entries()) if (!current.data.calendars.some((x) => x.id === c.id)) throw invalid(`calendars.${i}.id`, 'No such calendar in this account.');
      if (sameValue(next, current.data)) return kept(context, connectionOut(current));
      const saved = await saveConnection(db, place, current, next);
      if (receives(next) !== receives(current.data)) await unparkUncopied(db, place.subAccountId, current.data.userId);
      context.activity.change({
        recordKind: CONNECTION_CHOICES, recordId: current.id,
        before: json(choices(current.data)), after: json(choices(saved.data)),
        versionBefore: current.data.choicesVersion ?? current.version, versionAfter: saved.version,
      });
      return connectionOut(saved);
    },
  });

  const disconnect = recordTool({
    name: 'calendars.connections.disconnect',
    title: 'Disconnect an outside calendar',
    description: 'Disconnects an outside calendar or video account: its events stop blocking time and appointments are no longer pushed to it.',
    input: z.object({ id: Id }),
    output: Connection,
    tables: ['calendar_objects', 'bookings'],
    actionClass: 'reversible',
    permission: { module: 'calendars', action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const before = await ownConnection(context, input.id);
      if (before.data.status === 'disconnected') return kept(context, connectionOut(before));
      const provider = providers[before.data.provider];
      const held = await listObjects<ConnectionData>(dbOf(context), place, KINDS.connection, { trash: false });
      if (provider?.release && !usedElsewhere(held, before)) {
        const given = await context.outside(() => released(provider, before.data.account), { again: 'checks-first' });
        await releaseUntold(context, before.data.provider, given);
      }
      const db = dbOf(context);
      const current = await ownConnection(context, input.id);
      if (current.data.status === 'disconnected') return kept(context, connectionOut(current));
      const account = handleOf(current.data.account) === null ? current.data.account : '';
      const saved = await saveConnection(db, place, current, { ...current.data, account, status: 'disconnected' });
      logObject(context, current, saved);
      await unpark(db, place.subAccountId, current.data.userId);
      const freed = freedBusy(current.data, context.now());
      if (freed) await recheckElsewhere(db, [current.data.userId], freed.from, freed.to);
      return connectionOut(saved);
    },
  });

  const list = recordTool({
    name: 'calendars.connections.list',
    title: 'List my outside calendar connections',
    description:
      "The caller's own outside calendar and video connections, each with its status: a broken one lost its access at the provider and needs signing in again; and the providers this server has, each with whether its approval screen can start a connection (calendars.connections.approval).",
    input: z.object({}),
    output: z.object({ connections: z.array(Connection), providers: z.array(z.object({ name: z.string(), kind: z.enum(['calendar', 'video']), approval: z.boolean(), includesGoogleMeet: z.boolean().optional() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'calendars', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const user = actingUser(context.tenant);
      const found = await listObjects<ConnectionData>(dbOf(context), placeOf(context.tenant), KINDS.connection, { trash: false });
      return {
        connections: found.filter((c) => c.data.userId === user && c.data.status !== 'disconnected').map(connectionOut),
        providers: Object.entries(providers).map(([name, p]) => ({ name, kind: p.kind, ...(p.includesGoogleMeet ? { includesGoogleMeet: true } : {}), approval: signIn !== null && p.approvalUrl !== undefined })),
      };
    },
  });

  const clashes = recordTool({
    name: 'calendars.clashes.list',
    title: 'List clashes',
    description: "The caller's own clashes a sync found between an appointment and an outside event, each with its fixes. Nothing is changed for them until they act.",
    input: z.object({ status: z.enum(['open', 'resolved']).optional() }),
    output: z.object({ clashes: z.array(Clash) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'calendars', action: 'view' },
    examples: [{}, { status: 'open' }],
    handler: async (input, context) => {
      const user = actingUser(context.tenant);
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = (await listObjects<ClashData>(db, place, KINDS.clash, { trash: false })).filter((c) => c.data.userId === user && (input.status === undefined || c.data.status === input.status));
      const deleted = found.filter((c) => c.data.kind === 'deleted').map((c) => c.data.bookingId);
      const contactOf = new Map(
        deleted.length === 0
          ? []
          : (await db.query<{ id: string; contact_id: string }>('SELECT id, contact_id FROM bookings WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', [place.subAccountId, place.accountId, deleted])).rows.map((b) => [b.id, b.contact_id]),
      );
      const hidden = await unseenIds(context, place, contactOf.values());
      const names = await recordNames(db, place.subAccountId, [...new Set(contactOf.values())].filter((id) => !hidden.has(id)), context.visibility);
      return { clashes: found.map((c) => clashOut(c, names.get(contactOf.get(c.data.bookingId) ?? ''))) };
    },
  });

  const resolve = recordTool({
    name: 'calendars.clashes.resolve',
    title: 'Resolve a clash',
    description: 'Acts on one of the caller\'s clashes: moves the appointment to a free time, cancels it, or keeps both. When the new time is taken, the clash stays open.',
    input: z.object({
      id: Id,
      fix: z.enum(['reschedule', 'cancel', 'keep-both']),
      start: Instant.optional(),
      local: LocalWhen.optional(),
      timeZone: TimeZone.optional().describe("The zone `local` is in (the person's own, as their screen shows it); the booking's own zone when absent. The booking keeps its zone either way."),
    }),
    output: Clash,
    tables: ['calendar_objects', 'bookings', 'records'],
    actionClass: 'compensatable',
    permission: { module: 'calendars', action: 'edit' },
    copy: CONFIGURATION,
    examples: [{ id: EXAMPLE_ID, fix: 'keep-both' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const current = await getObject<ClashData>(db, place, KINDS.clash, input.id, { lock: true });
      if (current.data.userId !== actingUser(context.tenant)) throw notFound();
      if (current.data.status === 'resolved' && current.data.fix === input.fix && (input.fix !== 'reschedule' || (await movedTo(context, current.data, input)))) return kept(context, clashOut(current));
      if (current.data.status === 'resolved') throw invalid('id', 'This clash is already resolved.');
      if (input.fix === 'reschedule' && current.data.kind === 'deleted') throw invalid('fix', 'Its copy outside was deleted, so it names no time to move to: keep the appointment (keep-both), cancel it, or move it as any appointment is moved.');
      if (input.fix === 'reschedule') {
        if (input.start === undefined && input.local === undefined) throw invalid('start', 'Give the new start.');
        const at = input.start === undefined && input.local !== undefined && input.timeZone !== undefined ? new Date(startOf(input, input.timeZone).at).toISOString() : input.start;
        const moved = await context.tools.call('calendars.bookings.reschedule', { id: current.data.bookingId, ...occurrenceOf(current.data), ...(at === undefined ? (input.local === undefined ? {} : { local: input.local }) : { start: at }) });
        if (!moved.ok) throw passOn(moved.error);
      }
      if (input.fix === 'cancel') {
        const cancelled = await context.tools.call('calendars.bookings.cancel', { id: current.data.bookingId, ...occurrenceOf(current.data), reason: 'It clashed with an outside event.' });
        if (!cancelled.ok) throw passOn(cancelled.error);
      }
      const saved = await saveObject(db, place, current, { ...current.data, status: 'resolved', fix: input.fix });
      logObject(context, current, saved);
      return clashOut(saved);
    },
  });

  return [approval, connect, update, disconnect, list, clashes, resolve];
}
