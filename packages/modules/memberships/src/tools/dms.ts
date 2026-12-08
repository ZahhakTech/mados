// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, PRINCIPALS, dbOf, forbidden, invalid, kept, notFound, one, placeOf, recordTool, requireStaff, rows, userInSubAccount, type Place } from '@mados/record-core';
import { fixPage, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { heldMemberHere, memberHere, openedFor } from '../access.ts';
import { Step, blockedBy, communityData, groupMember, inGroup, joined, logGroupMember, membersIn, putGroupMember, type CommunityData, type GroupMemberRow } from '../community.ts';
import { contactName, shownKey, shownNames } from '../members.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, getObject, listObjects, logObject, patchHolds, updateObject, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER, requireContacts, visibleContacts } from './common.ts';
import { memberPart } from './portal.ts';

const DmOut = z.object({ id: Id, from: z.object({ kind: z.enum(['member', 'user']), id: Id, name: z.string().nullable() }), to: Id, toName: z.string().nullable(), body: z.string(), at: Instant });

interface DmRow {
  id: string;
  from_kind: 'member' | 'user';
  from_contact_id: string;
  to_contact_id: string;
  body: string;
  delivered: boolean;
  created_at: Date;
}

async function dmsOut(db: ClientBase, place: Place, found: readonly DmRow[]) {
  const names = await shownNames(db, place, found.flatMap((d) => [{ kind: d.from_kind, id: d.from_contact_id }, { kind: 'member' as const, id: d.to_contact_id }]));
  return found.map((d) => ({
    id: d.id,
    from: { kind: d.from_kind, id: d.from_contact_id, name: names.get(shownKey({ kind: d.from_kind, id: d.from_contact_id })) ?? null },
    to: d.to_contact_id,
    toName: names.get(shownKey({ kind: 'member', id: d.to_contact_id })) ?? null,
    body: d.body,
    at: d.created_at.toISOString(),
  }));
}

async function sharedGroups(db: ClientBase, place: Place, me: string, other: string, at: number): Promise<{ any: boolean; open: ObjectRow<Partial<CommunityData>>[]; banned: boolean }> {
  const mine = await openedFor(db, place, me, at);
  const theirs = await openedFor(db, place, other, at);
  const groups = await listObjects<Partial<CommunityData>>(db, place, 'community');
  const shared: ObjectRow<Partial<CommunityData>>[] = [];
  let banned = false;
  for (const g of groups) {
    const a = await groupMember(db, place, g.id, me);
    const b = await groupMember(db, place, g.id, other);
    if (a?.status === 'banned') banned = true;
    if (inGroup(a, mine, g.id) && inGroup(b, theirs, g.id)) shared.push(g);
  }
  return { any: shared.length > 0, open: shared.filter((g) => communityData(g).allowDms), banned };
}

const welcomeHostKey = (communityId: string) => `memberships.welcome-host:${communityId}`;

export async function welcome(context: ToolContext, db: ClientBase, place: Place, community: ObjectRow<Partial<CommunityData>>, row: GroupMemberRow): Promise<void> {
  const d = communityData(community);
  if (!d.welcome.on || d.welcome.message.trim() === '' || row.welcomed_at !== null || !joined(row)) return;
  let host = d.welcome.hostId;
  if (host !== null && !(await userInSubAccount(db, place, host)).ok) {
    context.activity.event({
      type: 'memberships.welcome.host-gone',
      schemaVersion: 1,
      data: {
        communityId: community.id,
        attention: {
          key: welcomeHostKey(community.id),
          kind: 'memberships-welcome-host',
          title: `Pick a new welcome host for ${community.name}`,
          detail: 'Its welcome host no longer works here, so its owner sends the welcome.',
          about: { kind: 'membership-community', id: community.id },
          fix: { label: 'Choose a new welcome host', tool: 'memberships.welcome.update', input: { communityId: community.id }, url: fixPage(context.tenant.subAccountId, `memberships/communities/${community.id}?section=welcome`) },
          deadline: null,
          right: { module: MEMBERSHIPS, action: 'edit' },
        },
      },
    });
    host = d.ownerId;
  }
  host ??= d.ownerId;
  if (host === null) return;
  const id = uuidv7();
  await db.query(
    `INSERT INTO membership_dms (sub_account_id, account_id, id, from_kind, from_contact_id, to_contact_id, community_id, body, created_at) VALUES ($1, $2, $3, 'user', $4, $5, $6, $7, $8)`,
    [place.subAccountId, place.accountId, id, host, row.contact_id, community.id, d.welcome.message, new Date(context.now())],
  );
  const after = await putGroupMember(db, place, context.now(), community.id, row.contact_id, {
    status: row.status,
    answers: row.answers,
    termsAcceptedAt: row.terms_accepted_at,
    joinedAt: row.joined_at,
    leftAt: row.left_at,
    welcomedAt: new Date(context.now()),
  });
  logGroupMember(context, row, after);
}

async function stepsDone(db: ClientBase, place: Place, community: ObjectRow<Partial<CommunityData>>, contactId: string): Promise<Record<string, boolean>> {
  const steps = communityData(community).welcome.steps;
  const posted = await one<{ n: string }>(
    db,
    "SELECT count(*)::text AS n FROM membership_posts WHERE sub_account_id = $1 AND account_id = $2 AND community_id = $3 AND author_kind = 'member' AND author_id = $4 AND kind = 'post' AND status = 'visible' AND deleted_at IS NULL",
    [place.subAccountId, place.accountId, community.id, contactId],
  );
  const done: Record<string, boolean> = {};
  for (const step of steps) {
    if (step.kind === 'introduce' || step.kind === 'post') done[step.id] = Number(posted?.n ?? 0) > 0;
    else if (step.kind === 'lesson' && step.lessonId !== null) {
      const p = await one<{ completed_at: Date | null }>(db, 'SELECT completed_at FROM membership_progress WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND lesson_id = $4', [
        place.subAccountId,
        place.accountId,
        contactId,
        step.lessonId,
      ]);
      done[step.id] = p?.completed_at != null;
    } else if (step.kind === 'event') {
      const r = await one<{ n: string }>(db, "SELECT count(*)::text AS n FROM membership_rsvps WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND answer = 'going'", [place.subAccountId, place.accountId, contactId]);
      done[step.id] = Number(r?.n ?? 0) > 0;
    } else done[step.id] = false;
  }
  return done;
}

export function dmTools(): AnyTool[] {
  const send = recordTool({
    name: 'memberships.dms.send',
    title: 'Message another Member',
    description:
      "A Member messages a Member of a group they share, where the group allows messages, with text and attachments. A Member who blocked the sender gets nothing, and the sender is not told; a banned Member cannot message; a Member they share no group with is refused.",
    input: z.object({ toContactId: Id, body: z.string().max(10_000), attachments: z.array(z.object({ kind: z.enum(['image', 'voice', 'file']), fileId: Id })).max(10).optional() }),
    output: DmOut,
    tables: ['membership_dms'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent stays sent.' },
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ toContactId: EXAMPLE_ID, body: 'Hi Bob' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const me = await heldMemberHere(context, db, place, [input.toContactId]);
      const body = input.body.trim();
      if (body === '') throw invalid('body', 'The message needs text.');
      const [to] = await requireContacts(context, db, place, [input.toContactId]);
      if (to === undefined || to === me) throw invalid('toContactId', 'Message another Member.');
      const shared = await sharedGroups(db, place, me, to, context.now());
      if (!shared.any) throw forbidden(shared.banned ? 'You cannot send messages from a group you are banned from.' : 'You can message only Members of a group you share.');
      if (shared.open.length === 0) throw forbidden('Messages are off in this group; nothing was sent.');
      const blocked = (await blockedBy(db, place, to)).has(me);
      const row = await one<DmRow>(
        db,
        `INSERT INTO membership_dms (sub_account_id, account_id, id, from_kind, from_contact_id, to_contact_id, community_id, body, attachments, delivered, created_at)
         VALUES ($1, $2, $3, 'member', $4, $5, $6, $7, $8::jsonb, $9, $10) RETURNING id, from_kind, from_contact_id, to_contact_id, body, delivered, created_at`,
        [place.subAccountId, place.accountId, uuidv7(), me, to, shared.open[0]?.id ?? null, body, JSON.stringify(input.attachments ?? []), !blocked, new Date(context.now())],
      );
      if (!row) throw new Error('a new message came back empty');
      context.activity.change({ recordKind: 'membership-dm', recordId: row.id, before: null, after: { from: me, to }, versionBefore: null, versionAfter: 1 });
      const [out] = await dmsOut(db, place, [row]);
      if (!out) throw new Error('a new message read back empty');
      return out;
    },
  });

  const list = recordTool({
    name: 'memberships.dms.list',
    title: "List a Member's messages",
    description: "A Member's own messages: with one other Member (withContactId), newest last, or the latest of each thread. Messages from Members they blocked, and ones held back from them, never show. Staff cannot read them.",
    input: z.object({ withContactId: Id.optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ messages: z.array(DmOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{}, { withContactId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const me = await memberHere(context, db, place);
      const blocked = await blockedBy(db, place, me);
      const limit = input.limit ?? 100;
      const found =
        input.withContactId !== undefined
          ? await rows<DmRow>(
              db,
              `SELECT id, from_kind, from_contact_id, to_contact_id, body, delivered, created_at FROM membership_dms WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL
                 AND ((from_contact_id = $3 AND to_contact_id = $4) OR (from_contact_id = $4 AND to_contact_id = $3)) ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
              [place.subAccountId, place.accountId, me, input.withContactId],
            )
          : await rows<DmRow>(
              db,
              `SELECT DISTINCT ON (least(from_contact_id, to_contact_id), greatest(from_contact_id, to_contact_id)) id, from_kind, from_contact_id, to_contact_id, body, delivered, created_at
                 FROM membership_dms WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND (from_contact_id = $3 OR to_contact_id = $3)
                ORDER BY least(from_contact_id, to_contact_id), greatest(from_contact_id, to_contact_id), created_at DESC LIMIT ${limit}`,
              [place.subAccountId, place.accountId, me],
            );
      const shown = found.filter((d) => (d.to_contact_id === me ? d.delivered && !(d.from_kind === 'member' && blocked.has(d.from_contact_id)) : true));
      return { messages: await dmsOut(db, place, shown.sort((a, b) => a.created_at.getTime() - b.created_at.getTime())) };
    },
  });

  const welcomeUpdate = recordTool({
    name: 'memberships.welcome.update',
    title: "Set a group's welcome",
    description: "Sets a group's welcome: a direct message from a host to each new Member, once per Member, and a short list of onboarding steps (introduce yourself, post, a lesson, an event, or your own) that tick off as they are done. A welcome turned on needs text.",
    input: z.object({ communityId: Id, on: z.boolean().optional(), message: z.string().max(5000).optional(), hostId: Id.nullable().optional(), steps: z.array(Step).max(20).optional() }),
    output: z.object({ communityId: Id, on: z.boolean(), message: z.string(), hostId: Id.nullable(), steps: z.array(Step) }),
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ communityId: EXAMPLE_ID, on: true, message: 'Welcome to Studio!' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<CommunityData>>(db, place, 'community', input.communityId, { lock: true });
      const d = communityData(before);
      const next = {
        on: input.on ?? d.welcome.on,
        message: input.message === undefined ? d.welcome.message : input.message.trim(),
        hostId: input.hostId === undefined ? d.welcome.hostId : input.hostId,
        steps: input.steps ?? d.welcome.steps,
      };
      if (next.on && next.message === '') throw invalid('message', 'The welcome message is empty; write what new Members get.');
      if (next.hostId !== null && next.hostId !== d.welcome.hostId) await requireStaff(db, place, next.hostId, 'hostId');
      const patch = { data: { ...d, welcome: next } };
      if (patchHolds(before, patch)) return kept(context, { communityId: before.id, ...next });
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      if (next.hostId !== d.welcome.hostId) context.activity.event({ type: 'memberships.welcome.host-set', schemaVersion: 1, data: { communityId: after.id, attentionResolved: welcomeHostKey(after.id) } });
      return { communityId: after.id, ...next };
    },
  });

  const onboarding = recordTool({
    name: 'memberships.onboarding.get',
    title: "Read a group's onboarding steps",
    description: "A group's onboarding steps: for a Member, their own with each ticked or not; for staff, who finished all of them and who has steps left.",
    input: z.object({ communityId: Id }),
    output: z.object({
      steps: z.array(z.object({ id: z.string(), label: z.string(), done: z.boolean() })),
      members: z.array(z.object({ contactId: Id, name: z.string().nullable(), done: z.number().int(), finished: z.boolean() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: [...PRINCIPALS, 'member'],
    copy: MEMBER_DATA,
    examples: [{ communityId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const community = await getObject<Partial<CommunityData>>(db, place, 'community', input.communityId);
      const steps = communityData(community).welcome.steps;
      if (context.tenant.principal.kind === 'member') {
        await memberPart(db, place, 'communities');
        const me = await memberHere(context, db, place);
        const row = await groupMember(db, place, community.id, me);
        if (!inGroup(row, await openedFor(db, place, me, context.now()), community.id)) throw notFound();
        const done = await stepsDone(db, place, community, me);
        return { steps: steps.map((s) => ({ id: s.id, label: s.label, done: done[s.id] === true })), members: [] };
      }
      const inNow = (await membersIn(db, place, community.id, context.now())).map((m) => m.contactId);
      const seen = await visibleContacts(context, db, place, inNow);
      const members = [];
      for (const contactId of inNow.filter((id) => seen.has(id))) {
        const done = await stepsDone(db, place, community, contactId);
        const count = steps.filter((s) => done[s.id] === true).length;
        members.push({ contactId, name: await contactName(context, place, contactId), done: count, finished: steps.length > 0 && count === steps.length });
      }
      return { steps: steps.map((s) => ({ id: s.id, label: s.label, done: false })), members };
    },
  });

  return [send, list, welcomeUpdate, onboarding];
}
