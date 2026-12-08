// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { lockKey } from '@mados/record-core';
import { findRole } from '@mados/roles';
import { kept, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { create, find, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, Instant, PEOPLE, derivedId, dbOf, forbidden, invalid, isHttps, notFound, platformTool, requireUser, roleHere, rows, txOf } from '../util.ts';
import { reachesWholeAccount } from './access.ts';

export const ANNOUNCEMENT = 'announcement';
export const ANNOUNCEMENT_DISMISSALS = 'announcement-dismissals';

const PRIORITIES = ['critical', 'warning', 'general'] as const;
const FREQUENCIES = ['once', 'daily', 'always'] as const;
type Priority = (typeof PRIORITIES)[number];
type Frequency = (typeof FREQUENCIES)[number];
const BODY_MAX = 150;
const DAY_MS = 24 * 60 * 60 * 1000;

const Priority = z.enum(PRIORITIES);
const Frequency = z.enum(FREQUENCIES);
const Body = z.string().trim().min(1).max(BODY_MAX);
const RoleRef = z.union([z.object({ builtIn: z.enum(['owner', 'admin', 'user']) }), z.object({ roleId: Id })]);
type RoleRefT = z.infer<typeof RoleRef>;

const ButtonIn = z.object({
  text: z.string().trim().min(1).max(30),
  link: z.string().trim().min(1).max(2000),
});
const ButtonOut = z.object({ text: z.string(), link: z.string(), opens: z.enum(['inside', 'outside']) });
type ButtonT = z.infer<typeof ButtonOut>;

const AudienceShape = z.object({
  accountStaff: z.boolean(),
  subAccountUsers: z.boolean(),
  subAccountIds: z.array(Id).min(1).max(1000).nullable(),
  roles: z.array(RoleRef).min(1).max(50).nullable(),
});
type Audience = z.infer<typeof AudienceShape>;

interface AnnouncementData {
  body: string;
  priority: Priority;
  button: ButtonT | null;
  audience: Audience;
  startAt: string | null;
  endAt: string | null;
  frequency: Frequency;
  status: 'draft' | 'published';
  publishedAt: string | null;
}

interface DismissalsData {
  dismissed: Record<string, string>;
}

const STATES = ['draft', 'scheduled', 'live', 'ended'] as const;
type State = (typeof STATES)[number];

const AudienceOut = AudienceShape.extend({ subAccountIds: z.array(Id).nullable() });

const Announcement = z.object({
  id: Id,
  body: z.string(),
  priority: Priority,
  button: ButtonOut.nullable(),
  audience: AudienceOut,
  subAccountsOutOfReach: z.number().int(),
  startAt: z.string().nullable(),
  endAt: z.string().nullable(),
  frequency: Frequency,
  status: z.enum(['draft', 'published']),
  state: z.enum(STATES),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
});
type AnnouncementOut = z.infer<typeof Announcement>;

const Banner = z.object({ id: Id, body: z.string(), priority: Priority, button: ButtonOut.nullable(), frequency: Frequency });

function stateOf(data: AnnouncementData, now: number): State {
  if (data.status === 'draft') return 'draft';
  if (data.endAt !== null && Date.parse(data.endAt) <= now) return 'ended';
  if (data.startAt !== null && Date.parse(data.startAt) > now) return 'scheduled';
  return 'live';
}

type Sight = (subAccountId: string) => boolean;

async function sightOf(context: ToolContext, objects: readonly PlatformObject<AnnouncementData>[]): Promise<Sight> {
  const named = [...new Set(objects.flatMap((o) => o.data.audience.subAccountIds ?? []))];
  if (named.length === 0 || (await reachesWholeAccount(context))) return () => true;
  const reached = await rows<{ id: string }>(dbOf(context), 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[])', [named]);
  const seen = new Set(reached.map((r) => r.id));
  return (id) => seen.has(id);
}

const out = (o: PlatformObject<AnnouncementData>, now: number, seen: Sight): AnnouncementOut => ({
  id: o.id,
  body: o.data.body,
  priority: o.data.priority,
  button: o.data.button,
  audience: { ...o.data.audience, subAccountIds: o.data.audience.subAccountIds === null ? null : o.data.audience.subAccountIds.filter(seen) },
  subAccountsOutOfReach: (o.data.audience.subAccountIds ?? []).filter((id) => !seen(id)).length,
  startAt: o.data.startAt,
  endAt: o.data.endAt,
  frequency: o.data.frequency,
  status: o.data.status,
  state: stateOf(o.data, now),
  publishedAt: o.data.publishedAt,
  createdAt: o.createdAt,
  updatedAt: o.updatedAt,
  version: o.version,
});

export async function announcementLoggedAs(context: ToolContext, snapshot: unknown): Promise<unknown> {
  const audience = (snapshot as { audience?: { subAccountIds?: unknown } } | null)?.audience;
  if (!audience || !Array.isArray(audience.subAccountIds) || audience.subAccountIds.length === 0 || (await reachesWholeAccount(context))) return snapshot;
  const named = audience.subAccountIds.filter((id): id is string => typeof id === 'string');
  const reached = new Set((await rows<{ id: string }>(dbOf(context), 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[])', [named])).map((r) => r.id));
  return { ...(snapshot as object), audience: { ...audience, subAccountIds: named.filter((id) => reached.has(id)) } };
}

const shownAs = async (context: ToolContext, o: PlatformObject<AnnouncementData>, now: number): Promise<AnnouncementOut> => out(o, now, await sightOf(context, [o]));

function requireAccount(context: ToolContext): void {
  if (context.tenant.subAccountId !== null) throw forbidden("Announcements are the Account's: manage them from the agency view.");
}

async function liveAnnouncement(context: ToolContext, id: string, lock = false): Promise<PlatformObject<AnnouncementData>> {
  const found = await find<AnnouncementData>(dbOf(context), ANNOUNCEMENT, id, { lock });
  if (!found || found.subAccountId !== null) throw notFound();
  return found;
}

function buttonOf(input: z.infer<typeof ButtonIn>, path: string): ButtonT {
  const link = input.link;
  const control = [...link].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f);
  if (control || /[\s\\]/.test(link)) throw invalid(`${path}.link`, 'A link holds no spaces or backslashes.');
  if (link.startsWith('/')) {
    if (link.startsWith('//')) throw invalid(`${path}.link`, 'An address in the app starts with a single /, such as /contacts.');
    return { text: input.text, link, opens: 'inside' };
  }
  if (!isHttps(link)) throw invalid(`${path}.link`, 'An outside link starts with https://; an address in the app starts with /.');
  const url = new URL(link);
  if (url.username !== '' || url.password !== '') throw invalid(`${path}.link`, 'An outside link holds no name or password.');
  return { text: input.text, link, opens: 'outside' };
}

async function reachedLive(context: ToolContext, ids: readonly string[]): Promise<Set<string>> {
  const found = await rows<{ id: string }>(
    dbOf(context),
    'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[]) AND tenancy.sub_account_live(account_id, id)',
    [[...ids]],
  );
  return new Set(found.map((r) => r.id));
}

async function refuseBeyondReach(context: ToolContext, audience: Audience): Promise<void> {
  if (!audience.subAccountUsers) return;
  if (await reachesWholeAccount(context)) return;
  if (audience.subAccountIds === null) throw forbidden('You reach only some Sub-accounts, so an announcement of yours names the Sub-accounts it shows in.');
  const reached = await rows<{ id: string }>(dbOf(context), 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY($1::uuid[])', [audience.subAccountIds]);
  if (reached.length !== new Set(audience.subAccountIds).size) throw forbidden('This announcement shows in Sub-accounts you do not reach.');
}

async function audienceOf(context: ToolContext, asked: Audience): Promise<Audience> {
  if (!asked.accountStaff && !asked.subAccountUsers) throw invalid('audience', 'Show it to the Account staff, to Sub-account Users, or both.');
  if (!asked.subAccountUsers && asked.subAccountIds !== null) throw invalid('audience.subAccountIds', 'Choose Sub-accounts only for an announcement shown to Sub-account Users.');
  const subAccountIds = asked.subAccountIds === null ? null : [...new Set(asked.subAccountIds)];
  if (subAccountIds !== null) {
    const ours = await reachedLive(context, subAccountIds);
    const missing = asked.subAccountIds?.findIndex((id) => !ours.has(id)) ?? -1;
    if (missing !== -1) throw invalid(`audience.subAccountIds.${missing}`, 'That is not a Sub-account of this Account you reach.');
  }
  let roles: RoleRefT[] | null = null;
  if (asked.roles !== null) {
    roles = [];
    const seen = new Set<string>();
    for (const [n, ref] of asked.roles.entries()) {
      const key = 'builtIn' in ref ? `built-in:${ref.builtIn}` : ref.roleId;
      if (seen.has(key)) continue;
      seen.add(key);
      if ('roleId' in ref) {
        const role = await findRole(txOf(context), { roleId: ref.roleId });
        if (!role || role.deleted) throw invalid(`audience.roles.${n}`, 'That Role does not exist here.');
      }
      roles.push(ref);
    }
  }
  const audience = { accountStaff: asked.accountStaff, subAccountUsers: asked.subAccountUsers, subAccountIds, roles };
  await refuseBeyondReach(context, audience);
  return audience;
}

function refuseSchedule(data: Pick<AnnouncementData, 'startAt' | 'endAt' | 'status'>, now: number, endChecked = true): void {
  if (data.startAt !== null && data.endAt !== null && Date.parse(data.endAt) <= Date.parse(data.startAt)) throw invalid('endAt', 'The end must come after the start.');
  if (endChecked && data.status === 'published' && data.endAt !== null && Date.parse(data.endAt) <= now) throw invalid('endAt', 'The end time has passed: choose a later one, or none.');
}

const iso = (value: string | null): string | null => (value === null ? null : new Date(value).toISOString());

const dismissalsId = (accountId: string, userId: string) => derivedId(ANNOUNCEMENT_DISMISSALS, accountId, userId);
const dismissalsOf = (context: ToolContext, userId: string, lock = false) =>
  find<DismissalsData>(dbOf(context), ANNOUNCEMENT_DISMISSALS, dismissalsId(context.tenant.accountId, userId), { lock, deleted: true });

async function showingTo(context: ToolContext, now: number): Promise<PlatformObject<AnnouncementData>[]> {
  const here = context.tenant.subAccountId;
  const role = await roleHere(context);
  if (role === null) return [];
  const published = await list<AnnouncementData>(dbOf(context), ANNOUNCEMENT, "o.sub_account_id IS NULL AND o.data->>'status' = 'published'");
  return published.filter((a) => {
    if (stateOf(a.data, now) !== 'live') return false;
    const audience = a.data.audience;
    if (here === null ? !audience.accountStaff : !audience.subAccountUsers || (audience.subAccountIds !== null && !audience.subAccountIds.includes(here))) return false;
    if (audience.roles === null) return true;
    return audience.roles.some((ref) => ('builtIn' in ref ? role.builtIn === ref.builtIn : role.id === ref.roleId));
  });
}

function hidden(frequency: Frequency, dismissedAt: string | undefined, now: number): boolean {
  if (dismissedAt === undefined) return false;
  if (frequency === 'once') return true;
  if (frequency === 'daily') return now < Date.parse(dismissedAt) + DAY_MS;
  return false;
}

const PRIORITY_ORDER: Record<Priority, number> = { critical: 0, warning: 1, general: 2 };

const ButtonInput = ButtonIn.nullable();
const ScheduleAt = Instant.nullable();

export function announcementTools(): AnyTool[] {
  const listTool = platformTool({
    name: 'announcements.list',
    forAgencies: true,
    title: 'List announcements',
    description:
      "The Account's announcements, the banners it shows inside the app to its staff and its Sub-accounts' Users, newest first: each one's text, priority, button, audience, schedule, frequency, whether it is published, and where it stands now (draft, scheduled, live, ended). Filter by priority or text.",
    input: z.object({ priority: Priority.optional(), search: z.string().trim().max(150).optional() }),
    output: z.object({ announcements: z.array(Announcement) }),
    tables: [],
    actionClass: 'read',
    scope: 'account',
    permission: { module: 'settings', action: 'view' },
    examples: [{}, { priority: 'critical' }, { search: 'maintenance' }],
    handler: async (input, context) => {
      const now = context.now();
      const needle = input.search?.toLowerCase() ?? '';
      const all = await list<AnnouncementData>(dbOf(context), ANNOUNCEMENT, 'o.sub_account_id IS NULL');
      const shown = all.filter((a) => (input.priority === undefined || a.data.priority === input.priority) && (needle === '' || a.data.body.toLowerCase().includes(needle)));
      const seen = await sightOf(context, shown);
      return { announcements: shown.reverse().map((a) => out(a, now, seen)) };
    },
  });

  const getTool = platformTool({
    name: 'announcements.get',
    forAgencies: true,
    title: 'Read an announcement',
    description: 'One of the Account\'s announcements by id: its text, priority, button, audience, schedule, frequency, status and where it stands now.',
    input: z.object({ id: Id }),
    output: Announcement,
    tables: [],
    actionClass: 'read',
    scope: 'account',
    permission: { module: 'settings', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => shownAs(context, await liveAnnouncement(context, input.id), context.now()),
  });

  const createTool = platformTool({
    name: 'announcements.create',
    forAgencies: true,
    title: 'Add an announcement',
    description: `Adds a banner shown at the top of the app: plain text of at most ${BODY_MAX} characters, a priority (critical, warning or general), an optional button (text and a link: an address in the app starting with /, or an https address opened in a new tab), an audience (the Account's staff, Sub-account Users, or both; optionally only chosen Sub-accounts and Roles), a schedule (startAt, endAt: null for as soon as published, and never) and a frequency after someone dismisses it (once: never again; daily: again a day later; always: again on their next page). It stays a draft until published (publish: true, or announcements.publish).`,
    input: z.object({
      body: Body,
      priority: Priority.default('general'),
      button: ButtonInput.default(null),
      audience: AudienceShape,
      startAt: ScheduleAt.default(null),
      endAt: ScheduleAt.default(null),
      frequency: Frequency.default('once'),
      publish: z.boolean().default(false),
    }),
    output: Announcement,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [
      {
        body: 'Scheduled maintenance on Sunday from 02:00 to 03:00 UTC.',
        priority: 'warning',
        button: { text: 'Read more', link: 'https://status.example.com' },
        audience: { accountStaff: true, subAccountUsers: true, subAccountIds: null, roles: null },
        frequency: 'daily',
        publish: true,
      },
      { body: 'New: send invoices from Conversations.', audience: { accountStaff: false, subAccountUsers: true, subAccountIds: null, roles: [{ builtIn: 'admin' }] } },
    ],
    handler: async (input, context) => {
      requireAccount(context);
      const now = context.now();
      const data: AnnouncementData = {
        body: input.body,
        priority: input.priority,
        button: input.button === null ? null : buttonOf(input.button, 'button'),
        audience: await audienceOf(context, input.audience),
        startAt: iso(input.startAt),
        endAt: iso(input.endAt),
        frequency: input.frequency,
        status: input.publish ? 'published' : 'draft',
        publishedAt: input.publish ? new Date(now).toISOString() : null,
      };
      refuseSchedule(data, now);
      return shownAs(context, await create<AnnouncementData>(context, { kind: ANNOUNCEMENT, subAccountId: null, data }), now);
    },
  });

  const updateTool = platformTool({
    name: 'announcements.update',
    forAgencies: true,
    title: 'Change an announcement',
    description:
      'Changes an announcement\'s text, priority, button (null: none), audience, schedule or frequency, published or not. A live one shows the change on its readers\' next page; whoever the new audience leaves out stops seeing it. Those who dismissed it stay dismissed.',
    input: z.object({
      id: Id,
      body: Body.optional(),
      priority: Priority.optional(),
      button: ButtonInput.optional(),
      audience: AudienceShape.optional(),
      startAt: ScheduleAt.optional(),
      endAt: ScheduleAt.optional(),
      frequency: Frequency.optional(),
    }),
    output: Announcement,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, body: 'Scheduled maintenance moved to Monday 02:00 UTC.', priority: 'critical' }, { id: EXAMPLE_ID, button: null, endAt: null }],
    handler: async (input, context) => {
      requireAccount(context);
      const now = context.now();
      const found = await liveAnnouncement(context, input.id, true);
      await refuseBeyondReach(context, found.data.audience);
      const data: AnnouncementData = {
        ...found.data,
        body: input.body ?? found.data.body,
        priority: input.priority ?? found.data.priority,
        button: input.button === undefined ? found.data.button : input.button === null ? null : buttonOf(input.button, 'button'),
        audience: input.audience === undefined ? found.data.audience : await audienceOf(context, input.audience),
        startAt: input.startAt === undefined ? found.data.startAt : iso(input.startAt),
        endAt: input.endAt === undefined ? found.data.endAt : iso(input.endAt),
        frequency: input.frequency ?? found.data.frequency,
      };
      refuseSchedule(data, now, data.endAt !== found.data.endAt);
      const saved = await save(context, found, data);
      return saved === found ? kept(context, await shownAs(context, saved, now)) : shownAs(context, saved, now);
    },
  });

  const publishTool = platformTool({
    name: 'announcements.publish',
    forAgencies: true,
    title: 'Publish an announcement',
    description: 'Publishes a draft announcement: it shows to its audience from its start (at once when it has none) until its end. Refused when its end has passed.',
    input: z.object({ id: Id }),
    output: Announcement,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccount(context);
      const now = context.now();
      const found = await liveAnnouncement(context, input.id, true);
      await refuseBeyondReach(context, found.data.audience);
      if (found.data.status === 'published') return kept(context, await shownAs(context, found, now));
      const data: AnnouncementData = { ...found.data, status: 'published', publishedAt: new Date(now).toISOString() };
      refuseSchedule(data, now);
      return shownAs(context, await save(context, found, data), now);
    },
  });

  const unpublishTool = platformTool({
    name: 'announcements.unpublish',
    forAgencies: true,
    title: 'Unpublish an announcement',
    description: 'Makes a published announcement a draft again: it stops showing at once, and shows again when published.',
    input: z.object({ id: Id }),
    output: Announcement,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccount(context);
      const now = context.now();
      const found = await liveAnnouncement(context, input.id, true);
      await refuseBeyondReach(context, found.data.audience);
      if (found.data.status === 'draft') return kept(context, await shownAs(context, found, now));
      return shownAs(context, await save(context, found, { ...found.data, status: 'draft' }), now);
    },
  });

  const deleteTool = platformTool({
    name: 'announcements.delete',
    forAgencies: true,
    title: 'Delete an announcement',
    description: 'Deletes an announcement: it stops showing at once. Undo brings it back as it was, published or not.',
    input: z.object({ id: Id }),
    output: Announcement,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    scope: 'account',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      requireAccount(context);
      const found = await liveAnnouncement(context, input.id, true);
      await refuseBeyondReach(context, found.data.audience);
      return shownAs(context, await save(context, found, found.data, { deleted: true }), context.now());
    },
  });

  const feedTool = platformTool({
    name: 'announcements.feed',
    title: 'Read your announcements',
    description:
      "The announcements showing to you where you are now (the Account's view, or this Sub-account), most urgent first: each one's text, priority, button and frequency. Those you dismissed stay away as their frequency says (once: for good; daily: for a day; always: until your next page).",
    input: z.object({}),
    output: z.object({ announcements: z.array(Banner) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    callerOwn: true,
    examples: [{}],
    handler: async (_input, context) => {
      const me = requireUser(context.tenant);
      const now = context.now();
      const showing = await showingTo(context, now);
      const dismissed = (await dismissalsOf(context, me))?.data.dismissed ?? {};
      const banners = showing
        .filter((a) => !hidden(a.data.frequency, dismissed[a.id], now))
        .sort((a, b) => PRIORITY_ORDER[a.data.priority] - PRIORITY_ORDER[b.data.priority] || (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
        .map((a) => ({ id: a.id, body: a.data.body, priority: a.data.priority, button: a.data.button, frequency: a.data.frequency }));
      return { announcements: banners };
    },
  });

  const dismissTool = platformTool({
    name: 'announcements.dismiss',
    title: 'Dismiss an announcement',
    description:
      "Dismisses an announcement showing to you, for you alone: one shown once never shows to you again, a daily one shows again a day later, and one shown always shows again on your next page (nothing is kept for it). Only one showing to you where you are can be dismissed.",
    input: z.object({ id: Id }),
    output: z.object({ id: Id, again: z.enum(['never', 'next-day', 'next-page']), againAt: z.string().nullable() }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    principals: PEOPLE,
    permission: { module: 'settings', action: 'view' },
    callerOwn: true,
    accountShared: ['id'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const now = context.now();
      const announcement = (await showingTo(context, now)).find((a) => a.id === input.id);
      if (!announcement) throw notFound();
      const frequency = announcement.data.frequency;
      if (frequency === 'always') return kept(context, { id: input.id, again: 'next-page' as const, againAt: null });
      await lockKey(dbOf(context), ANNOUNCEMENT_DISMISSALS, context.tenant.accountId, me);
      const found = await dismissalsOf(context, me, true);
      const was = found?.deletedAt === null ? found.data.dismissed : {};
      const answer = (at: string) =>
        frequency === 'once' ? { id: input.id, again: 'never' as const, againAt: null } : { id: input.id, again: 'next-day' as const, againAt: new Date(Date.parse(at) + DAY_MS).toISOString() };
      const before = was[input.id];
      if (before !== undefined && hidden(frequency, before, now)) return kept(context, answer(before));
      const at = new Date(now).toISOString();
      const dismissed = { ...was, [input.id]: at };
      if (!found) await create<DismissalsData>(context, { kind: ANNOUNCEMENT_DISMISSALS, id: dismissalsId(context.tenant.accountId, me), subAccountId: null, userId: me, data: { dismissed } });
      else await save(context, found, { dismissed }, { deleted: false });
      return answer(at);
    },
  });

  return [listTool, getTool, createTool, updateTool, publishTool, unpublishTool, deleteTool, feedTool, dismissTool];
}
