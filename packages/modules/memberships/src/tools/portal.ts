// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, invalid, kept, notFound, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { PORTAL_PARTS_READ, ToolError, sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere, openedFor, opens, type Opened } from '../access.ts';
import { communityData, inGroup, joinQuestions, JoinQuestionOut, type CommunityData, type GroupStatus } from '../community.ts';
import { courseData, lessonStates, outlineOf, progressOf } from '../courses.ts';
import { liveMember, logMember, memberName, putMember, type MemberRow } from '../members.ts';
import { PARTS, PORTAL_TOKEN, PORTAL_URL_CALLS, Settings, brandPortalHost, domainVerified, logPortal, partOn, portalBySlug, portalOfPlace, portalUrl, writePortal, type Part, type Portal, type PortalSettings } from '../portal.ts';
import { PAGE_LINK, pageHolders, publishedPageLink, type PageData } from '../pages.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, findObject, getObject, listObjects, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER, TimeZone, requireContacts } from './common.ts';

const Parts = z.object(Object.fromEntries(PARTS.map((p) => [p, z.boolean()])) as Record<Part, z.ZodBoolean>);
const Email = z.object({ subject: z.string(), body: z.string() });

export const PortalOut = z.object({
  portalId: Id,
  slug: z.string(),
  url: z.string().nullable(),
  enabled: z.boolean(),
  published: z.boolean(),
  publishedAt: Instant.nullable(),
  name: z.string().nullable(),
  parts: Parts,
  emails: z.object({ invite: Email, signIn: Email }),
  domain: z.string().nullable(),
  membersMayCancel: z.boolean(),
  uploads: z.object({ folderId: Id.nullable(), limitMb: z.number().int() }),
  calendarIds: z.array(Id),
  assistantAgentId: Id.nullable(),
  assistantWidgetKey: z.string().nullable(),
  homePageId: Id.nullable(),
  version: z.number().int(),
});

export async function portalOut(context: ToolContext, p: Portal) {
  return {
    portalId: p.id,
    slug: p.slug,
    url: await portalUrl(context, p),
    enabled: p.settings.enabled,
    published: p.published,
    publishedAt: p.publishedAt === null ? null : p.publishedAt.toISOString(),
    name: p.settings.name,
    parts: p.settings.parts,
    emails: p.settings.emails,
    domain: p.settings.domain,
    membersMayCancel: p.settings.membersMayCancel,
    uploads: p.settings.uploads,
    calendarIds: p.settings.calendarIds,
    assistantAgentId: p.settings.assistantAgentId,
    assistantWidgetKey: assistantKey(p),
    homePageId: p.settings.homePageId,
    version: p.version,
  };
}

export function assistantKey(p: Portal): string | null {
  return p.settings.assistantAgentId === null ? null : p.settings.assistantWidgetKey;
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const HomeCourse = z.object({ id: Id, name: z.string(), description: z.string(), lessons: z.number().int(), completed: z.number().int(), nextLessonId: Id.nullable() });
const HomeItem = z.object({ id: Id, name: z.string() });
const HomeEvent = z.object({ id: Id, name: z.string(), startsAt: Instant.nullable() });

export const Home = z.object({
  portal: z.object({ id: Id, name: z.string(), url: z.string().nullable() }),
  member: z.object({ contactId: Id, name: z.string().nullable() }),
  parts: z.array(z.enum(PARTS)),
  courses: z.array(HomeCourse),
  communities: z.array(HomeItem),
  groupsToJoin: z.array(HomeItem.extend({ description: z.string(), joinPolicy: z.enum(['invite', 'request', 'open']), joinsAtOnce: z.boolean(), questions: z.array(z.string()), fields: z.array(JoinQuestionOut), requested: z.boolean() })),
  pages: z.array(HomeItem),
  events: z.array(HomeEvent),
  offers: z.array(HomeItem),
  assistant: z.object({ widgetKey: z.string() }).nullable(),
  homePage: z.object({ id: Id, name: z.string(), url: z.string(), expiresAt: Instant }).nullable(),
  readOnly: z.boolean(),
});

async function groupRowsOf(db: ClientBase, place: Place, contactId: string): Promise<Map<string, { community_id: string; status: GroupStatus }>> {
  const joined = await rows<{ community_id: string; status: GroupStatus }>(
    db,
    "SELECT community_id, status FROM membership_group_members WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3",
    [place.subAccountId, place.accountId, contactId],
  );
  return new Map(joined.map((j) => [j.community_id, j]));
}

export async function communitiesFor(db: ClientBase, place: Place, contactId: string, opened: Opened): Promise<ObjectRow[]> {
  const all = await listObjects(db, place, 'community');
  const row = await groupRowsOf(db, place, contactId);
  return all.filter((c) => inGroup(row.get(c.id) ?? null, opened, c.id));
}

async function groupsToJoinFor(db: ClientBase, place: Place, contactId: string, opened: Opened) {
  const all = await listObjects<Partial<CommunityData>>(db, place, 'community');
  const row = await groupRowsOf(db, place, contactId);
  const out = [];
  for (const c of all) {
    const mine = row.get(c.id) ?? null;
    if (inGroup(mine, opened, c.id) || mine?.status === 'banned') continue;
    const d = communityData(c);
    const requested = mine?.status === 'requested';
    if (!(d.listed || opens(opened, 'community', c.id) || requested)) continue;
    const fields = joinQuestions(d.questions);
    out.push({ id: c.id, name: c.name, description: d.description, joinPolicy: d.joinPolicy, joinsAtOnce: d.joinPolicy === 'open' || opens(opened, 'community', c.id), questions: fields.map((q) => q.label), fields, requested });
  }
  return out;
}

export async function homeOf(context: ToolContext, db: ClientBase, place: Place, portal: Portal, contactId: string, readOnly: boolean) {
  const at = context.now();
  const opened = await openedFor(db, place, contactId, at);
  const parts = PARTS.filter((p) => portal.settings.parts[p]);
  const courses = parts.includes('courses') ? (await listObjects(db, place, 'course', { status: 'published' })).filter((c) => opens(opened, 'course', c.id)) : [];
  const progress = await progressOf(db, place, contactId, courses.map((c) => c.id));
  const homeCourses = [];
  for (const course of courses) {
    const outline = await outlineOf(db, place, course);
    const states = lessonStates(outline, progress, at, opened.since.get(course.id) ?? null);
    const completed = outline.lessons.filter((l) => progress.completed.has(l.id)).length;
    const next = outline.lessons.find((l) => !progress.completed.has(l.id) && states.get(l.id)?.open === true);
    homeCourses.push({ id: course.id, name: course.name, description: courseData(course).description, lessons: outline.lessons.length, completed, nextLessonId: next?.id ?? null });
  }
  const communities = parts.includes('communities') ? await communitiesFor(db, place, contactId, opened) : [];
  const groupsToJoin = parts.includes('communities') ? await groupsToJoinFor(db, place, contactId, opened) : [];
  const pages = parts.includes('pages') ? (await listObjects(db, place, 'page', { status: 'published' })).filter((p) => opens(opened, 'page', p.id)) : [];
  const events = parts.includes('events')
    ? (await listObjects<{ startsAt?: string; communityId?: string | null; offerId?: string | null }>(db, place, 'event', { status: 'scheduled' })).filter(
        (e) => opens(opened, 'event', e.id) || (e.data.communityId != null && communities.some((c) => c.id === e.data.communityId)) || (e.data.offerId != null && opened.offers.has(e.data.offerId)),
      )
    : [];
  const offers = opened.offers.size ? await listObjects(db, place, 'offer', { ids: [...opened.offers] }) : [];
  const widgetKey = assistantKey(portal);
  const homePage = await homePageOf(context, db, place, portal, opened);
  return {
    portal: { id: portal.id, name: portal.settings.name ?? (await brandName(context)) ?? 'Client portal', url: await portalUrl(context, portal) },
    member: { contactId, name: await memberName(db, place, contactId) },
    parts,
    courses: homeCourses,
    communities: communities.map((c) => ({ id: c.id, name: c.name })),
    groupsToJoin,
    pages: pages.map((p) => ({ id: p.id, name: p.name })),
    events: events.map((e) => ({ id: e.id, name: e.name, startsAt: e.data.startsAt ?? null })),
    offers: offers.map((o) => ({ id: o.id, name: o.name })),
    assistant: widgetKey === null ? null : { widgetKey },
    homePage,
    readOnly,
  };
}

async function homePageOf(context: ToolContext, db: ClientBase, place: Place, portal: Portal, opened: Opened) {
  const id = portal.settings.homePageId;
  if (id === null) return null;
  const row = await findObject<Partial<PageData>>(db, place, 'page', id);
  if (!row || row.status !== 'published') return null;
  const held = (await pageHolders(db, place, [row.id])).get(row.id) ?? [];
  if (held.length > 0 && !opens(opened, 'page', row.id)) return null;
  const link = await publishedPageLink(context, row);
  return link === null ? null : { id: row.id, name: row.name, url: link.url, expiresAt: link.expiresAt };
}

export async function businessName(context: ToolContext, portal: Portal): Promise<string> {
  return portal.settings.name ?? (await brandName(context)) ?? 'The business';
}

async function brandName(context: ToolContext): Promise<string | null> {
  const theme = await context.tools.call('brands.theme.get', {});
  return theme.ok ? ((theme.data as { name?: string }).name ?? null) : null;
}

export async function memberPortal(db: ClientBase, place: Place): Promise<Portal> {
  const portal = await portalOfPlace(db, place);
  if (!portal.settings.enabled || !portal.published) throw notFound();
  return portal;
}

export async function memberPart(db: ClientBase, place: Place, part: Part): Promise<Portal> {
  const portal = await memberPortal(db, place);
  if (!partOn(portal, part)) throw notFound();
  return portal;
}

const AGENT_GET = 'live-ai-agents.get';
const AGENT_CHANNELS = 'live-ai-agents.channels.set';
const CHANNEL_CONNECT = 'channel-accounts.connect';
const WIDGET_CONFIGURE = 'live-chat.widgets.configure';

async function agentChannels(context: ToolContext, agentId: string, required: boolean): Promise<string[] | null> {
  const found = await context.tools.call(AGENT_GET, { id: agentId });
  if (found.ok) return (found.data as { channelAccountIds: string[] }).channelAccountIds;
  if (!required) return null;
  throw found.error.code === 'not_found' || found.error.code === 'forbidden' ? notFound() : new ToolError(found.error);
}

async function placeOn(context: ToolContext, agentId: string, channelAccountId: string, on: boolean): Promise<void> {
  const current = await agentChannels(context, agentId, on);
  if (current === null) return;
  const next = on ? [...new Set([...current, channelAccountId])] : current.filter((id) => id !== channelAccountId);
  if (next.length === current.length && next.every((id) => current.includes(id))) return;
  const set = await context.tools.call(AGENT_CHANNELS, { id: agentId, channelAccountIds: next });
  if (!set.ok) throw set.error.code === 'invalid_input' ? invalid('agentId', set.error.message) : new ToolError(set.error);
}

export const Profile = z.object({ timeZone: TimeZone.nullable(), showMature: z.boolean() });

function profileOut(m: MemberRow): z.output<typeof Profile> {
  const zone = m.profile['timeZone'];
  return { timeZone: typeof zone === 'string' ? zone : null, showMature: m.profile['showMature'] === true };
}

export function portalTools(): AnyTool[] {
  const get = recordTool({
    name: 'memberships.portal.get',
    title: 'Read the Client Portal settings',
    description: "The Sub-account's Client Portal: whether it is on and published, its address (the Brand's portal domain, or a verified custom domain), the parts Members see, its invite and sign-in emails, and what Members may do themselves.",
    input: z.object({}),
    output: PortalOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS],
    examples: [{}],
    handler: async (_input, context) => portalOut(context, await portalOfPlace(dbOf(context), placeOf(context.tenant))),
  });

  const update = recordTool({
    name: 'memberships.portal.update',
    title: 'Change the Client Portal settings',
    description:
      "Turns the portal on or off and changes its settings: its name, which parts Members see (courses, communities, member pages, events, invoices, files, appointments, Tickets and the catalogue), its invite and sign-in emails, its custom domain (only one Sites has verified), whether Members may cancel their own subscriptions, the folder and size limit for their uploads, the Calendars they book on and its home page. Members see a change at once; a hidden part's addresses answer not found.",
    input: z.object({
      enabled: z.boolean().optional(),
      name: z.string().max(120).nullable().optional(),
      parts: Parts.partial().optional(),
      emails: z.object({ invite: Email.partial().optional(), signIn: Email.partial().optional() }).optional(),
      domain: z.string().max(253).nullable().optional(),
      membersMayCancel: z.boolean().optional(),
      uploads: z.object({ folderId: Id.nullable().optional(), limitMb: z.number().int().min(1).max(500).optional() }).optional(),
      calendarIds: z.array(Id).max(50).optional(),
      homePageId: Id.nullable().optional(),
    }),
    output: PortalOut,
    tables: ['membership_portals'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'manage-settings' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS],
    examples: [{ enabled: true, parts: { bookings: false } }, { emails: { invite: { subject: 'Welcome to Acme' } } }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await portalOfPlace(db, place, true);
      const s = before.settings;
      const next: PortalSettings = Settings.parse({
        ...s,
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.name === undefined ? {} : { name: input.name === null || input.name.trim() === '' ? null : input.name.trim() }),
        parts: { ...s.parts, ...(input.parts ?? {}) },
        emails: { invite: { ...s.emails.invite, ...(input.emails?.invite ?? {}) }, signIn: { ...s.emails.signIn, ...(input.emails?.signIn ?? {}) } },
        ...(input.domain === undefined ? {} : { domain: input.domain === null ? null : input.domain.trim().toLowerCase().replace(/\.$/, '') }),
        ...(input.membersMayCancel === undefined ? {} : { membersMayCancel: input.membersMayCancel }),
        uploads: { ...s.uploads, ...(input.uploads?.folderId === undefined ? {} : { folderId: input.uploads.folderId }), ...(input.uploads?.limitMb === undefined ? {} : { limitMb: input.uploads.limitMb }) },
        ...(input.calendarIds === undefined ? {} : { calendarIds: [...new Set(input.calendarIds)] }),
        ...(input.homePageId === undefined ? {} : { homePageId: input.homePageId }),
      });
      if (input.homePageId != null && input.homePageId !== s.homePageId) await getObject(db, place, 'page', input.homePageId);
      if (next.domain !== null && next.domain !== s.domain) {
        if (!HOSTNAME.test(next.domain)) throw invalid('domain', `${next.domain} is not a domain name.`);
        if (!(await domainVerified(context, next.domain))) {
          throw invalid('domain', `${next.domain} must be verified first as the portal's domain: connect it in Sites for the Client portal and prove you own it, then move the portal to it. The portal keeps answering where it is.`);
        }
      }
      for (const field of ['invite', 'signIn'] as const) {
        if (next.emails[field].subject.trim() === '') throw invalid(`emails.${field}.subject`, 'The email needs a subject.');
        if (!next.emails[field].body.includes('{{ link }}')) throw invalid(`emails.${field}.body`, 'The email must hold {{ link }}, where the sign-in link goes.');
      }
      if (sameValue(next, s)) return kept(context, await portalOut(context, before));
      const after = await writePortal(db, place, before.id, { settings: next, published: before.published, publishedAt: before.publishedAt });
      logPortal(context, before, after);
      return portalOut(context, after);
    },
  });

  const publish = recordTool({
    name: 'memberships.portal.publish',
    title: 'Publish the Client Portal',
    description: 'Publishes the portal (turning it on), so Members can sign in and see the parts shown; or unpublishes it (published: false), so Members see nothing until it is published again.',
    input: z.object({ published: z.boolean().optional() }),
    output: PortalOut,
    tables: ['membership_portals'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'manage-settings' },
    copy: CONFIG_COPY,
    includes: [...PORTAL_URL_CALLS],
    examples: [{}, { published: false }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await portalOfPlace(db, place, true);
      const published = input.published !== false;
      const enabled = published ? true : before.settings.enabled;
      if (before.published === published && before.settings.enabled === enabled) return kept(context, await portalOut(context, before));
      const after = await writePortal(db, place, before.id, {
        settings: { ...before.settings, enabled },
        published,
        publishedAt: published ? new Date(context.now()) : before.publishedAt,
      });
      logPortal(context, before, after);
      return portalOut(context, after);
    },
  });

  const parts = recordTool({
    name: PORTAL_PARTS_READ,
    title: 'Read which parts the Client portal shows',
    description:
      "For a signed-in Member: which parts of the Client portal the business shows (courses, communities, pages, events, invoices, files, bookings, tickets, catalogue), each on or off. The tool layer asks it before a Member's call of any tool that belongs to a part, and a hidden part's tools are not found.",
    input: z.object({}),
    output: z.object({ parts: Parts }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (_input, context) => ({ parts: (await portalOfPlace(dbOf(context), placeOf(context.tenant))).settings.parts }),
  });

  const home = recordTool({
    name: 'memberships.portal.home',
    title: "Open a Member's portal home",
    description:
      "A signed-in Member's home: the parts the business shows, their courses with progress, their communities, member pages and upcoming events, and the Offers they hold, only as far as their entitlements open. Nothing of another Member, Sub-account or portal.",
    input: z.object({}),
    output: Home,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    includes: [...PORTAL_URL_CALLS, PAGE_LINK],
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      return homeOf(context, db, place, await memberPortal(db, place), contactId, false);
    },
  });

  const viewAs = recordTool({
    name: 'memberships.portal.view-as',
    title: 'View the portal as a Member',
    description:
      "Shows the portal exactly as one Member sees it, inside the main app, read-only: it cannot post, buy, mark progress or download as them. Opening it is logged. Only Members whose Contact the caller's Role shows them.",
    input: z.object({ contactId: Id }),
    output: Home,
    tables: ['membership_objects'],
    actionClass: 'irreversible',
    undo: { none: 'A view is a record that someone looked; there is nothing to put back.' },
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    includes: [...PORTAL_URL_CALLS, PAGE_LINK],
    examples: [{ contactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await requireContacts(context, db, place, [input.contactId]);
      await liveMember(db, place, input.contactId);
      const portal = await portalOfPlace(db, place);
      const view = await homeOf(context, db, place, portal, input.contactId, true);
      const id = uuidv7();
      const at = new Date(context.now());
      const made = await one<{ version: string }>(
        db,
        `INSERT INTO membership_objects (sub_account_id, account_id, id, kind, status, name, data, created_at, updated_at, deleted_at)
         VALUES ($1, $2, $3, 'view', 'logged', 'View as member', $4::jsonb, $5, $5, $5) RETURNING version`,
        [place.subAccountId, place.accountId, id, JSON.stringify({ contactId: input.contactId }), at],
      );
      context.activity.change({
        recordKind: 'membership-view',
        recordId: id,
        before: null,
        after: { contactId: input.contactId, at: at.toISOString() },
        versionBefore: null,
        versionAfter: Number(made?.version ?? 1),
      });
      return view;
    },
  });

  const assistant = recordTool({
    name: 'memberships.portal.assistant.update',
    title: "Put an AI agent in the portal",
    description:
      "Puts one of the Sub-account's AI agents in the Client Portal (it answers from the knowledge base and, for a signed-in Member, from that Member's own Records only, paid from the Wallet as Live AI), or takes it out (agentId null). The portal's chat is a live-chat Channel account of its own, made the first time, which the agent answers always; a visitor who is not signed in gets nothing private. Members see the change at once.",
    input: z.object({ agentId: Id.nullable() }),
    output: PortalOut,
    tables: ['membership_portals'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'manage-settings' },
    copy: CONFIG_COPY,
    includes: [AGENT_GET, AGENT_CHANNELS, CHANNEL_CONNECT, WIDGET_CONFIGURE, ...PORTAL_URL_CALLS],
    examples: [{ agentId: EXAMPLE_ID }, { agentId: null }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await portalOfPlace(db, place, true);
      const s = before.settings;
      if (s.assistantAgentId === input.agentId) return kept(context, await portalOut(context, before));
      let channelAccountId = s.assistantChannelAccountId;
      let widgetKey = s.assistantWidgetKey;
      if (input.agentId !== null) {
        await agentChannels(context, input.agentId, true);
        if (channelAccountId === null || widgetKey === null) {
          const connected = await context.tools.call(CHANNEL_CONNECT, { channel: 'live-chat', name: `${await businessName(context, before)} portal assistant`, credentials: {} });
          if (!connected.ok) throw new ToolError(connected.error);
          const account = (connected.data as { connected: { id: string; address: string | null }[] }).connected[0];
          if (!account?.address) throw new Error('the live-chat Channel account came back without its key');
          channelAccountId = account.id;
          widgetKey = account.address;
        }
      }
      if (channelAccountId !== null) {
        if (s.assistantAgentId !== null) await placeOn(context, s.assistantAgentId, channelAccountId, false);
        if (input.agentId !== null) await placeOn(context, input.agentId, channelAccountId, true);
        const configured = await context.tools.call(WIDGET_CONFIGURE, { channelAccountId, agentMode: input.agentId === null ? 'off' : 'always' });
        if (!configured.ok) throw new ToolError(configured.error);
      }
      const after = await writePortal(db, place, before.id, {
        settings: { ...s, assistantAgentId: input.agentId, assistantChannelAccountId: channelAccountId, assistantWidgetKey: widgetKey },
        published: before.published,
        publishedAt: before.publishedAt,
      });
      logPortal(context, before, after);
      return portalOut(context, after);
    },
  });

  const assistantGet = recordTool({
    name: 'memberships.portal.assistant.get',
    title: "Open the portal's assistant chat",
    description:
      "The key of the portal's chat with its AI agent, for the portal's pages: a visitor who is not signed in chats through live-chat.visitor.open, .write and .read with it, as an unverified sender who gets nothing private (sign-in, or a one-time code to the email on file, comes first); a signed-in Member through live-chat.member.write and .read. Not found while the portal is unpublished or has no assistant.",
    input: z.object({ portal: z.string().min(1).max(100).optional() }),
    output: z.object({ widgetKey: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, ...MEMBER, 'visitor'],
    visitor: { token: (input) => (input.portal === undefined ? null : { kind: PORTAL_TOKEN, value: input.portal }) },
    copy: MEMBER_DATA,
    examples: [{}, { portal: 'a5e7905efe404975a8dddcd4' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (context.tenant.principal.kind === 'member') await memberHere(context, db, place);
      const portal = input.portal === undefined ? await memberPortal(db, place) : await portalBySlug(db, place, input.portal).catch(() => null);
      if (portal === null || !portal.settings.enabled || !portal.published) throw notFound();
      const widgetKey = assistantKey(portal);
      if (widgetKey === null) throw notFound();
      return { widgetKey };
    },
  });

  const profileGet = recordTool({
    name: 'memberships.portal.profile.get',
    title: 'Read my portal profile',
    description: "A signed-in Member's own portal profile: the time zone events show in (null: each event's own) and whether posts marked mature show to them.",
    input: z.object({}),
    output: Profile,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPortal(db, place);
      return profileOut(await liveMember(db, place, contactId));
    },
  });

  const profileUpdate = recordTool({
    name: 'memberships.portal.profile.update',
    title: 'Change my portal profile',
    description:
      "A signed-in Member changes their own portal profile: the time zone events show in (a named IANA zone such as Europe/Paris; null shows each event in its own) and whether posts marked mature show to them. Only their own; undo puts it back.",
    input: z.object({ timeZone: TimeZone.nullable().optional(), showMature: z.boolean().optional() }),
    output: Profile,
    tables: ['membership_members'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ timeZone: 'Europe/Paris' }, { showMature: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = await memberHere(context, db, place);
      await memberPortal(db, place);
      const before = await liveMember(db, place, contactId, true);
      const was = profileOut(before);
      const next = { timeZone: input.timeZone === undefined ? was.timeZone : input.timeZone, showMature: input.showMature ?? was.showMature };
      if (sameValue(next, was)) return kept(context, was);
      const after = await putMember(db, place, contactId, context.now(), {
        status: before.status,
        invitedAt: before.invited_at,
        invitedBy: before.invited_by,
        joinedAt: before.joined_at,
        removedAt: before.removed_at,
        profile: { ...before.profile, timeZone: next.timeZone, showMature: next.showMature },
      });
      logMember(context, before, after);
      return profileOut(after);
    },
  });

  return [get, update, publish, parts, home, viewAs, assistant, assistantGet, profileGet, profileUpdate];
}

export { brandPortalHost };
