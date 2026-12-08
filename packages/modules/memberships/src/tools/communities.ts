// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DueEvent, scheduleEvent, takeDue } from '@mados/engine';
import { answerProblems } from '@mados/shared/form-fields';
import { EXAMPLE_ID, actingUser, dbOf, forbidden, holdRecords, invalid, isAdmin, kept, notFound, one, placeOf, recordTool, requireStaff, standardValues, type Place } from '@mados/record-core';
import { ToolError, sameValue, setupProblem, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { memberHere, openedFor, opens } from '../access.ts';
import {
  DEFAULT_CHANNEL,
  DEFAULT_COMMUNITY,
  JoinQuestion,
  JoinQuestionOut,
  MAX_JOIN_QUESTIONS,
  Rule,
  Step,
  channelData,
  channelListedTo,
  channelOpenTo,
  channelsOf,
  answerRows,
  askedQuestions,
  communityData,
  groupMember,
  groupMembers,
  inGroup,
  inGroupNow,
  joinQuestionProblems,
  joinQuestions,
  joinedAs,
  logGroupMember,
  membersIn,
  putGroupMember,
  raiseChannelAccess,
  type ChannelData,
  type CommunityData,
  type GroupMemberRow,
  type StoredJoinQuestion,
} from '../community.ts';
import { contactName, isMember, liveMember, memberName, memberRow } from '../members.ts';
import { portalOfPlace, PORTAL_URL_CALLS, portalUrl } from '../portal.ts';
import { CONFIG_COPY, MEMBERSHIPS, MEMBER_DATA, findObject, getObject, insertObject, listObjects, logObject, patchHolds, updateObject, type ObjectPatch, type ObjectRow } from '../store.ts';
import { Id, Instant, MEMBER, nameOf, requireContacts, unique, visibleContacts, heldContacts } from './common.ts';
import { welcome } from './dms.ts';
import { LiveNow, liveNow } from './events.ts';
import { businessName, memberPart } from './portal.ts';

const JOIN_TOLD = 'memberships.join-request.told';
const JOIN_TELL_TOOL = 'memberships.join-requests.tell';
export const JOIN_REQUESTED = 'memberships.join-request.made';
const GROUPS_PURPOSE = 'informational:portal-groups';
import { awardByRule } from '../points.ts';

export const GROUP_JOINED = 'memberships.group.joined';
export const JOIN_DECLINED = 'memberships.join-request.declined';

const ChannelOut = z.object({ id: Id, communityId: Id, name: z.string(), description: z.string(), kind: z.enum(['open', 'private', 'announcement']), premium: z.boolean(), memberIds: z.array(Id), position: z.number().int() });

const ChannelAccessOut = z.object({ channelId: Id, groupId: Id, contactId: Id, hasAccess: z.boolean(), message: z.string() });

export const CommunityOut = z.object({
  id: Id,
  name: z.string(),
  description: z.string(),
  joinPolicy: z.enum(['invite', 'request', 'open']),
  questions: z.array(z.string()),
  fields: z.array(JoinQuestionOut),
  listed: z.boolean(),
  allowDms: z.boolean(),
  terms: z.string(),
  ownerId: Id.nullable(),
  hostIds: z.array(Id),
  mature: z.boolean(),
  rules: z.array(Rule),
  welcome: z.object({ on: z.boolean(), message: z.string(), hostId: Id.nullable(), steps: z.array(Step) }),
  channels: z.array(ChannelOut),
  version: z.number().int(),
});

export function channelOut(c: ObjectRow<Partial<ChannelData>>) {
  const d = channelData(c);
  return { id: c.id, communityId: c.parent_id ?? '', name: c.name, description: d.description, kind: d.kind, premium: d.premium, memberIds: d.memberIds, position: c.position };
}

export async function communityOut(db: ClientBase, place: Place, c: ObjectRow<Partial<CommunityData>>) {
  const d = communityData(c);
  const fields = joinQuestions(d.questions);
  return {
    id: c.id,
    name: c.name,
    description: d.description,
    joinPolicy: d.joinPolicy,
    questions: fields.map((q) => q.label),
    fields,
    listed: d.listed,
    allowDms: d.allowDms,
    terms: d.terms,
    ownerId: d.ownerId,
    hostIds: d.hostIds,
    mature: d.mature,
    rules: d.rules,
    welcome: d.welcome,
    channels: (await channelsOf(db, place, c.id)).map(channelOut),
    version: Number(c.version),
  };
}

function nameTaken(name: string): ToolError {
  return invalid('name', `"${name}" is taken: another community in this portal has that name. Pick another.`);
}

async function nameFree(db: ClientBase, place: Place, name: string, except: string | null): Promise<void> {
  const clash = await one<{ id: string }>(
    db,
    "SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'community' AND deleted_at IS NULL AND lower(name) = lower($3) AND id IS DISTINCT FROM $4",
    [place.subAccountId, place.accountId, name, except],
  );
  if (clash) throw nameTaken(name);
}

async function staffHere(db: ClientBase, place: Place, userId: string, path: string): Promise<void> {
  await requireStaff(db, place, userId, path);
}

export async function joinGroup(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  community: ObjectRow<Partial<CommunityData>>,
  contactId: string,
  before: GroupMemberRow | null,
  answers: GroupMemberRow['answers'],
  status: 'active' | 'offer',
) {
  const at = context.now();
  const after = await putGroupMember(db, place, at, community.id, contactId, {
    status,
    answers: answers.length ? answers : (before?.answers ?? []),
    termsAcceptedAt: before?.terms_accepted_at ?? null,
    joinedAt: new Date(at),
    leftAt: null,
    welcomedAt: before?.welcomed_at ?? null,
  });
  logGroupMember(context, before, after);
  context.activity.event({ type: GROUP_JOINED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, groupId: community.id, communityId: community.id } });
  await welcome(context, db, place, community, after);
  await awardByRule(context, db, place, contactId, { on: 'group-joined', communityId: community.id });
  return after;
}

const Questions = z.array(z.union([z.string().trim().min(1).max(500), JoinQuestion])).max(MAX_JOIN_QUESTIONS);

function asked(sent: readonly (string | JoinQuestion)[] | undefined, was: readonly JoinQuestion[]): JoinQuestion[] {
  const out = askedQuestions(sent ?? [], was);
  const problem = joinQuestionProblems(out, 'questions');
  if (problem) throw invalid(problem.path, problem.message);
  return out;
}

function keptOr(was: StoredJoinQuestion[], next: JoinQuestion[]): StoredJoinQuestion[] {
  return sameValue(joinQuestions(was), next) ? was : next;
}

const AnswerValue = z.union([z.string().max(2000), z.array(z.string().max(200)).max(50), z.boolean()]);

function answersByKey(questions: readonly JoinQuestion[], given: readonly string[] | Readonly<Record<string, z.output<typeof AnswerValue>>> | undefined, required: boolean): Record<string, unknown> {
  const answers: Record<string, unknown> = {};
  if (Array.isArray(given)) {
    for (const [i, q] of questions.entries()) if (given[i] !== undefined) answers[q.key] = given[i];
  } else if (given) {
    for (const [key, value] of Object.entries(given)) {
      if (!questions.some((q) => q.key === key)) throw invalid(`answers.${key}`, 'This group asks no question with that key: answer its questions by their keys.');
      answers[key] = value;
    }
  }
  const [problem] = answerProblems(questions, answers, { required });
  if (problem) throw invalid(`answers.${problem.key}`, problem.message);
  return answers;
}

export function communityTools(): AnyTool[] {
  const create = recordTool({
    name: 'memberships.communities.create',
    title: 'Create a community group',
    description:
      "Creates a community group with one open channel, 'General'. It starts private: not listed in the portal, and no Member can see or join it until invited, approved or granted it through an Offer. It can let Members ask to join (joinPolicy request, with questions) or join freely (open). Names are unique within the portal.",
    input: z.object({
      name: z.string().max(120),
      description: z.string().max(5000).optional(),
      joinPolicy: z.enum(['invite', 'request', 'open']).optional(),
      questions: Questions.optional(),
      allowDms: z.boolean().optional(),
      terms: z.string().max(20_000).optional(),
    }),
    output: CommunityOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    copy: CONFIG_COPY,
    examples: [
      { name: 'Studio' },
      { name: 'Studio', joinPolicy: 'request', questions: ['Why do you want to join?'] },
      {
        name: 'Studio',
        joinPolicy: 'request',
        questions: [
          { key: 'why', label: 'Why do you want to join?', type: 'text', required: true, multiline: true },
          { key: 'level', label: 'How long have you practised?', type: 'choice', required: true, options: ['Under a year', 'One to five years', 'Longer'] },
        ],
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const name = nameOf(input.name);
      await nameFree(db, place, name, null);
      const owner = actingUser(context.tenant);
      const data: CommunityData = {
        ...DEFAULT_COMMUNITY,
        description: input.description ?? '',
        joinPolicy: input.joinPolicy ?? 'invite',
        questions: asked(input.questions, []),
        allowDms: input.allowDms ?? true,
        terms: input.terms ?? '',
        ownerId: owner,
        hostIds: owner === null ? [] : [owner],
      };
      const community = await insertObject(db, place, context.now(), { kind: 'community', name, status: 'live', data });
      logObject(context, null, community);
      const general = await insertObject<ChannelData>(db, place, context.now(), { kind: 'channel', parentId: community.id, name: 'General', status: 'live', data: DEFAULT_CHANNEL });
      logObject(context, null, general);
      return communityOut(db, place, community);
    },
  });

  const update = recordTool({
    name: 'memberships.communities.update',
    title: 'Change a community group',
    description:
      "Changes a group's name, description, whether it is listed in the portal, how Members join (invite only, ask with questions, or open), direct messages between Members, its terms, its hosts and whether it is marked mature. Only its owner or an Admin transfers ownership (ownerId).",
    input: z.object({
      id: Id,
      name: z.string().max(120).optional(),
      description: z.string().max(5000).optional(),
      listed: z.boolean().optional(),
      joinPolicy: z.enum(['invite', 'request', 'open']).optional(),
      questions: Questions.optional(),
      allowDms: z.boolean().optional(),
      terms: z.string().max(20_000).optional(),
      ownerId: Id.optional(),
      hostIds: z.array(Id).max(50).optional(),
      mature: z.boolean().optional(),
    }),
    output: CommunityOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, listed: true }, { id: EXAMPLE_ID, joinPolicy: 'request', questions: ['Why do you want to join?'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<CommunityData>>(db, place, 'community', input.id, { lock: true });
      const was = communityData(before);
      if (input.ownerId !== undefined && input.ownerId !== was.ownerId) {
        const me = actingUser(context.tenant);
        if (!(me !== null && me === was.ownerId) && !(await isAdmin(context, place, MEMBERSHIPS))) {
          throw forbidden("Only the group's owner or an Admin can transfer its ownership.");
        }
        await staffHere(db, place, input.ownerId, 'ownerId');
      }
      for (const id of input.hostIds ?? []) await staffHere(db, place, id, 'hostIds');
      const next: CommunityData = {
        ...was,
        description: input.description ?? was.description,
        listed: input.listed ?? was.listed,
        joinPolicy: input.joinPolicy ?? was.joinPolicy,
        questions: input.questions === undefined ? was.questions : keptOr(was.questions, asked(input.questions, joinQuestions(was.questions))),
        allowDms: input.allowDms ?? was.allowDms,
        terms: input.terms ?? was.terms,
        ownerId: input.ownerId ?? was.ownerId,
        hostIds: input.hostIds === undefined ? was.hostIds : unique(input.hostIds),
        mature: input.mature ?? was.mature,
      };
      const patch: ObjectPatch<Partial<CommunityData>> = { data: next };
      if (input.name !== undefined) {
        patch.name = nameOf(input.name);
        if (patch.name.toLowerCase() !== before.name.toLowerCase()) await nameFree(db, place, patch.name, before.id);
      }
      if (patchHolds(before, patch)) return kept(context, await communityOut(db, place, before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      return communityOut(db, place, after);
    },
  });

  const get = recordTool({
    name: 'memberships.communities.get',
    title: 'Read a community group',
    description: 'A group with its settings (its moderation rules and welcome too) and channels, as staff manage it.',
    input: z.object({ id: Id }),
    output: CommunityOut,
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return communityOut(db, place, await getObject<Partial<CommunityData>>(db, place, 'community', input.id));
    },
  });

  const list = recordTool({
    name: 'memberships.communities.list',
    title: 'List community groups',
    description: "The Sub-account's community groups with their channels, as staff manage them.",
    input: z.object({}),
    output: z.object({ communities: z.array(CommunityOut) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: CONFIG_COPY,
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      return { communities: await Promise.all((await listObjects<Partial<CommunityData>>(db, place, 'community')).map((c) => communityOut(db, place, c))) };
    },
  });

  const membersOf = recordTool({
    name: 'memberships.communities.members',
    title: "List a group's Members and join requests",
    description:
      "Who is in a group now (active: admitted by the group, or through an Offer that opens it now), who asked to join (with their answers), who left and who is banned.",
    input: z.object({ id: Id, status: z.enum(['requested', 'active', 'left', 'banned', 'declined']).optional() }),
    output: z.object({ members: z.array(z.object({ contactId: Id, name: z.string().nullable(), status: z.string(), answers: z.array(z.object({ question: z.string(), answer: z.string() })), joinedAt: Instant.nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }, { id: EXAMPLE_ID, status: 'requested' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await getObject(db, place, 'community', input.id);
      const inNow = await membersIn(db, place, input.id, context.now());
      const inIds = new Set(inNow.map((m) => m.contactId));
      const others = (await groupMembers(db, place, input.id)).filter((r) => !inIds.has(r.contact_id) && r.status !== 'active' && r.status !== 'offer');
      const listed = [...inNow.map((m) => ({ contactId: m.contactId, status: 'active', row: m.row })), ...others.map((r) => ({ contactId: r.contact_id, status: r.status, row: r }))].filter(
        (m) => input.status === undefined || m.status === input.status,
      );
      const seen = await visibleContacts(context, db, place, listed.map((m) => m.contactId));
      const out = [];
      for (const m of listed.filter((m) => seen.has(m.contactId))) {
        out.push({ contactId: m.contactId, name: await contactName(context, place, m.contactId), status: m.status, answers: m.row?.answers ?? [], joinedAt: m.row?.joined_at ? m.row.joined_at.toISOString() : null });
      }
      return { members: out };
    },
  });

  const join = recordTool({
    name: 'memberships.communities.join',
    title: 'Join a community group',
    description:
      "A Member joins a group they can see: an open one, or one their Offer opens, at once; a group that takes requests records their request and answers for staff to review, and they see no posts until approved. A private group they were not asked to is not found; a ban stops them asking again.",
    input: z.object({
      id: Id,
      answers: z.union([z.array(z.string().max(2000)).max(MAX_JOIN_QUESTIONS), z.record(z.string().max(64), AnswerValue)]).optional(),
    }),
    output: z.object({ communityId: Id, status: z.enum(['requested', 'active']) }),
    tables: ['membership_group_members'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'create' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID, answers: { q1: 'To practise every day' } }, { id: EXAMPLE_ID, answers: ['To practise every day'] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const contactId = await memberHere(context, db, place);
      const community = await getObject<Partial<CommunityData>>(db, place, 'community', input.id);
      const d = communityData(community);
      const opened = await openedFor(db, place, contactId, context.now());
      const before = await groupMember(db, place, community.id, contactId, true);
      if (before?.status === 'banned') throw notFound();
      const visible = d.listed || d.joinPolicy === 'open' || opens(opened, 'community', community.id) || before !== null;
      if (!visible) throw notFound();
      if (inGroup(before, opened, community.id)) return kept(context, { communityId: community.id, status: 'active' as const });
      const questions = joinQuestions(d.questions);
      if (d.joinPolicy === 'open' || opens(opened, 'community', community.id)) {
        const answers = answerRows(questions, answersByKey(questions, input.answers, false));
        await joinGroup(context, db, place, community, contactId, before, answers, joinedAs(d));
        return { communityId: community.id, status: 'active' as const };
      }
      if (d.joinPolicy === 'invite') throw forbidden('This group takes new Members by invitation only.');
      const answers = answerRows(questions, answersByKey(questions, input.answers, true));
      if (before?.status === 'requested' && sameValue(before.answers, answers)) return kept(context, { communityId: community.id, status: 'requested' as const });
      const after = await putGroupMember(db, place, context.now(), community.id, contactId, {
        status: 'requested',
        answers,
        termsAcceptedAt: before?.terms_accepted_at ?? null,
        joinedAt: null,
        leftAt: before?.left_at ?? null,
        welcomedAt: before?.welcomed_at ?? null,
      });
      logGroupMember(context, before, after);
      if (before?.status !== 'requested') context.activity.event({ type: JOIN_REQUESTED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, groupId: community.id, communityId: community.id } });
      return { communityId: community.id, status: 'requested' as const };
    },
  });

  const decide = recordTool({
    name: 'memberships.join-requests.decide',
    title: 'Approve or decline a request to join',
    description: "Approves a Member's request to join a group (they see it at once, get one email about it and the group's welcome) or declines it. Staff may also add a Member to a group directly by approving with no request.",
    input: z.object({ communityId: Id, contactId: Id, approve: z.boolean() }),
    output: z.object({ communityId: Id, contactId: Id, status: z.enum(['active', 'declined']) }),
    tables: ['membership_group_members'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: MEMBER_DATA,
    examples: [{ communityId: EXAMPLE_ID, contactId: EXAMPLE_ID, approve: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const community = await getObject<Partial<CommunityData>>(db, place, 'community', input.communityId);
      await requireContacts(context, db, place, [input.contactId]);
      await liveMember(db, place, input.contactId);
      const before = await groupMember(db, place, community.id, input.contactId, true);
      if (input.approve) {
        if (before?.status === 'active') return kept(context, { communityId: community.id, contactId: input.contactId, status: 'active' as const });
        await joinGroup(context, db, place, community, input.contactId, before, [], 'active');
        context.activity.event({ type: 'memberships.join-request.approved', schemaVersion: 1, recordKind: 'contact', recordId: input.contactId, data: { contactId: input.contactId, communityId: community.id } });
        await scheduleEvent(db, { key: `${JOIN_TOLD}:${community.id}:${input.contactId}`, type: JOIN_TOLD, recordKind: 'contact', recordId: input.contactId, data: { communityId: community.id }, at: new Date(context.now()), now: context.now(), tool: JOIN_TELL_TOOL });
        return { communityId: community.id, contactId: input.contactId, status: 'active' as const };
      }
      if (before?.status !== 'requested') {
        if (before?.status === 'declined') return kept(context, { communityId: community.id, contactId: input.contactId, status: 'declined' as const });
        throw notFound();
      }
      const after = await putGroupMember(db, place, context.now(), community.id, input.contactId, { status: 'declined', answers: before.answers, termsAcceptedAt: before.terms_accepted_at, joinedAt: null, leftAt: before.left_at, welcomedAt: before.welcomed_at });
      logGroupMember(context, before, after);
      context.activity.event({ type: JOIN_DECLINED, schemaVersion: 1, recordKind: 'contact', recordId: input.contactId, data: { contactId: input.contactId, groupId: community.id, communityId: community.id } });
      return { communityId: community.id, contactId: input.contactId, status: 'declined' as const };
    },
  });

  const leave = recordTool({
    name: 'memberships.communities.leave',
    title: 'Leave a community group',
    description: 'A Member leaves a group: they lose access at once, their posts stay under their name, and they can ask to join again.',
    input: z.object({ id: Id }),
    output: z.object({ communityId: Id, status: z.literal('left') }),
    tables: ['membership_group_members'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const contactId = await memberHere(context, db, place);
      const community = await getObject(db, place, 'community', input.id);
      const opened = await openedFor(db, place, contactId, context.now());
      const before = await groupMember(db, place, community.id, contactId, true);
      if (!inGroup(before, opened, community.id)) throw notFound();
      const after = await putGroupMember(db, place, context.now(), community.id, contactId, {
        status: 'left',
        answers: before?.answers ?? [],
        termsAcceptedAt: before?.terms_accepted_at ?? null,
        joinedAt: before?.joined_at ?? null,
        leftAt: new Date(context.now()),
        welcomedAt: before?.welcomed_at ?? null,
      });
      logGroupMember(context, before, after);
      return { communityId: community.id, status: 'left' as const };
    },
  });

  const open = recordTool({
    name: 'memberships.communities.open',
    title: 'Open a community group',
    description:
      "A group as a Member sees it: its name, description, terms, the channels they may see (a premium channel they do not hold shows its name and description, locked, and none of its posts), and the group's live session running now (join it with memberships.live.join). A group they are not in is not found, exactly as one that never existed.",
    input: z.object({ id: Id }),
    output: z.object({
      id: Id,
      name: z.string(),
      description: z.string(),
      terms: z.string(),
      termsAccepted: z.boolean(),
      allowDms: z.boolean(),
      channels: z.array(z.object({ id: Id, name: z.string(), description: z.string(), kind: z.enum(['open', 'private', 'announcement']), locked: z.boolean() })),
      liveSession: LiveNow.nullable(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MEMBERSHIPS, action: 'view' },
    principals: MEMBER,
    copy: MEMBER_DATA,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await memberPart(db, place, 'communities');
      const contactId = await memberHere(context, db, place);
      const community = await getObject<Partial<CommunityData>>(db, place, 'community', input.id);
      const opened = await openedFor(db, place, contactId, context.now());
      const row = await groupMember(db, place, community.id, contactId);
      if (!inGroup(row, opened, community.id)) throw notFound();
      const d = communityData(community);
      const channels = (await channelsOf(db, place, community.id)).filter((c) => channelListedTo(c, contactId, opened));
      return {
        id: community.id,
        name: community.name,
        description: d.description,
        terms: d.terms,
        termsAccepted: d.terms === '' || row?.terms_accepted_at != null,
        allowDms: d.allowDms,
        channels: channels.map((c) => ({ id: c.id, name: c.name, description: channelData(c).description, kind: channelData(c).kind, locked: !channelOpenTo(c, contactId, opened) })),
        liveSession: (await liveNow(db, place, { communityIds: [community.id] })).get(community.id) ?? null,
      };
    },
  });

  const channelCreate = recordTool({
    name: 'memberships.channels.create',
    title: 'Add a channel to a group',
    description: "Adds a channel to a group: open to every group Member, private to chosen Members (memberIds, each raising memberships.channel.access-granted), or announcements, where only hosts post and Members comment and react. A premium channel is made premium with memberships.channels.update once an Offer includes it.",
    input: z.object({ communityId: Id, name: z.string().max(80), description: z.string().max(2000).optional(), kind: z.enum(['open', 'private', 'announcement']).optional(), memberIds: z.array(Id).max(5000).optional() }),
    output: ChannelOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ communityId: EXAMPLE_ID, name: 'Coaches', kind: 'private', memberIds: [EXAMPLE_ID] }, { communityId: EXAMPLE_ID, name: 'News', kind: 'announcement' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const community = await getObject(db, place, 'community', input.communityId, { lock: true });
      const memberIds = input.memberIds === undefined ? [] : await heldContacts(context, db, place, input.memberIds);
      const siblings = await channelsOf(db, place, community.id);
      const made = await insertObject<ChannelData>(db, place, context.now(), {
        kind: 'channel',
        parentId: community.id,
        position: siblings.length,
        name: nameOf(input.name),
        status: 'live',
        data: { description: input.description ?? '', kind: input.kind ?? 'open', memberIds, premium: false },
      });
      logObject(context, null, made);
      raiseChannelAccess(context, made, null, channelData(made));
      return channelOut(made);
    },
  });

  const channelUpdate = recordTool({
    name: 'memberships.channels.update',
    title: 'Change a channel',
    description:
      "Changes a channel's name, description and kind, who is in a private one (the whole list, or Members to add and remove: one removed loses its posts at once), and whether it is premium: a premium channel opens only to Members whose Offer includes it, so it must be in a published Offer first. In a private channel each Contact added (all it names when it is set private) raises memberships.channel.access-granted, and each removed while it stays private memberships.channel.access-revoked.",
    input: z.object({
      id: Id,
      name: z.string().max(80).optional(),
      description: z.string().max(2000).optional(),
      kind: z.enum(['open', 'private', 'announcement']).optional(),
      memberIds: z.array(Id).max(5000).optional(),
      addMemberIds: z.array(Id).max(5000).optional(),
      removeMemberIds: z.array(Id).max(5000).optional(),
      premium: z.boolean().optional(),
    }),
    output: ChannelOut,
    tables: ['membership_objects'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID, premium: true }, { id: EXAMPLE_ID, removeMemberIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await holdRecords(db, place, unique([...(input.memberIds ?? []), ...(input.addMemberIds ?? [])]));
      const before = await getObject<Partial<ChannelData>>(db, place, 'channel', input.id, { lock: true });
      const was = channelData(before);
      let memberIds = input.memberIds ?? was.memberIds;
      if (input.addMemberIds) memberIds = [...memberIds, ...input.addMemberIds];
      if (input.removeMemberIds) memberIds = memberIds.filter((m) => !input.removeMemberIds?.includes(m));
      memberIds = unique(memberIds);
      const added = memberIds.filter((m) => !was.memberIds.includes(m));
      if (added.length) await requireContacts(context, db, place, added);
      if (input.premium === true && !was.premium) {
        const inOffer = await one<{ id: string }>(
          db,
          `SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'offer' AND status = 'published' AND deleted_at IS NULL
             AND data->'items' @> jsonb_build_array(jsonb_build_object('kind', 'channel', 'id', $3::text)) LIMIT 1`,
          [place.subAccountId, place.accountId, before.id],
        );
        if (!inOffer) throw invalid('premium', 'A premium channel must be in a published Offer first, or nobody could open it. Add it to an Offer, then make it premium.');
      }
      const patch: ObjectPatch<Partial<ChannelData>> = { data: { ...was, description: input.description ?? was.description, kind: input.kind ?? was.kind, memberIds, premium: input.premium ?? was.premium } };
      if (input.name !== undefined) patch.name = nameOf(input.name);
      if (patchHolds(before, patch)) return kept(context, channelOut(before));
      const after = await updateObject(db, place, before, context.now(), patch);
      logObject(context, before, after);
      raiseChannelAccess(context, after, was, channelData(after));
      return channelOut(after);
    },
  });

  const channelAccess = (action: 'grant' | 'revoke') =>
    recordTool({
      name: action === 'grant' ? 'memberships.channels.access.grant' : 'memberships.channels.access.revoke',
      title: action === 'grant' ? 'Give a Member a private channel' : 'Take a Member out of a private channel',
      description:
        action === 'grant'
          ? "Gives one Contact a group's private channel, by hand or from a workflow, raising memberships.channel.access-granted. The Contact must be a Member of the channel's group now; one the channel names already is kept, and nothing changes. Undo takes them out again."
          : "Takes one Contact out of a group's private channel, by hand or from a workflow, raising memberships.channel.access-revoked; their posts there stop showing to them at once. One the channel does not name is kept, and nothing changes. Undo puts them back.",
      input: z.object({ channelId: Id, contactId: Id }),
      output: ChannelAccessOut,
      tables: ['membership_objects'],
      actionClass: 'reversible',
      permission: { module: MEMBERSHIPS, action: 'edit' },
      copy: CONFIG_COPY,
      examples: [{ channelId: EXAMPLE_ID, contactId: EXAMPLE_ID }],
      handler: async (input, context) => {
        const db = dbOf(context);
        const place = placeOf(context.tenant);
        await holdRecords(db, place, [input.contactId]);
        if (!(await visibleContacts(context, db, place, [input.contactId])).has(input.contactId)) {
          throw new ToolError({ code: 'not_found', message: 'The Contact was deleted or merged into another, or is not in this Sub-account, so no channel access changed.' });
        }
        const before = await findObject<Partial<ChannelData>>(db, place, 'channel', input.channelId, { lock: true });
        if (!before) {
          throw setupProblem(new ToolError({ code: 'not_found', message: 'The channel was deleted, or is not in this Sub-account; choose another private channel.' }));
        }
        const group = before.parent_id === null ? null : await findObject(db, place, 'community', before.parent_id);
        const where = `"${before.name}"${group ? ` in the group "${group.name}"` : ''}`;
        const was = channelData(before);
        if (was.kind !== 'private') {
          const message = `${where} is not a private channel: everyone in the group sees it, so there is no access to ${action === 'grant' ? 'give' : 'take away'}. Choose a private channel.`;
          throw setupProblem(invalid('channelId', message));
        }
        const named = was.memberIds.includes(input.contactId);
        const out = (hasAccess: boolean, message: string) => ({ channelId: before.id, groupId: before.parent_id ?? '', contactId: input.contactId, hasAccess, message });
        if (action === 'grant' && named) return kept(context, out(true, `The Contact was in the private channel ${where} already; nothing changed.`));
        if (action === 'grant' || !named) {
          const member = group !== null && (await inGroupNow(db, place, group.id, input.contactId, context.now()));
          if (!member) {
            const message =
              action === 'grant'
                ? `The Contact is not a Member of the group${group ? ` "${group.name}"` : ''}, so they cannot be given its private channel "${before.name}". Add them to the group first.`
                : `The Contact is not a Member of the group${group ? ` "${group.name}"` : ''}, and its private channel "${before.name}" does not name them; there is no access to take away.`;
            throw invalid('contactId', message);
          }
          if (action === 'revoke') return kept(context, out(false, `The Contact was not in the private channel ${where}; nothing changed.`));
        }
        const memberIds = action === 'grant' ? [...was.memberIds, input.contactId] : was.memberIds.filter((m) => m !== input.contactId);
        const after = await updateObject(db, place, before, context.now(), { data: { ...was, memberIds } });
        logObject(context, before, after);
        raiseChannelAccess(context, after, was, channelData(after));
        return action === 'grant' ? out(true, `The Contact can now see the private channel ${where}.`) : out(false, `The Contact no longer sees the private channel ${where}.`);
      },
    });

  const channelDelete = recordTool({
    name: 'memberships.channels.delete',
    title: 'Delete a channel',
    description: "Sends a channel and its posts to the trash. A group keeps at least one channel. Undo brings the channel and its posts back.",
    input: z.object({ id: Id }),
    output: ChannelOut,
    tables: ['membership_objects', 'membership_posts'],
    actionClass: 'reversible',
    permission: { module: MEMBERSHIPS, action: 'edit' },
    copy: CONFIG_COPY,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const before = await getObject<Partial<ChannelData>>(db, place, 'channel', input.id, { lock: true });
      const siblings = await channelsOf(db, place, before.parent_id ?? '');
      if (siblings.length <= 1) throw invalid('id', `"${before.name}" is the group's only channel: a group needs at least one channel.`);
      const after = await updateObject(db, place, before, context.now(), { deletedAt: new Date(context.now()) });
      logObject(context, before, after);
      return channelOut(after);
    },
  });

  const told = recordTool({
    name: JOIN_TELL_TOOL,
    title: 'Tell a Member their request to join a group was approved',
    description:
      "The platform's own job: once staff approve a Member's request to join a group, emails them that they are in, with a link to their portal, in its own informational category (portal groups) they can turn off; once per approval. A Member who left the group or the portal since, or has no email, gets none.",
    input: DueEvent,
    output: z.object({ sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['messages'],
    actionClass: 'irreversible',
    undo: { none: 'A message sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MEMBERSHIPS, action: 'view' },
    copy: MEMBER_DATA,
    platformCalls: ['conversations.send', ...PORTAL_URL_CALLS],
    examples: [{ eventId: EXAMPLE_ID, type: JOIN_TOLD, recordKind: 'contact', recordId: EXAMPLE_ID, data: { communityId: EXAMPLE_ID }, activityId: null, occurredAt: '2026-11-09T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { sent: false, skipped });
      const communityId = typeof input.data['communityId'] === 'string' ? input.data['communityId'] : null;
      const contactId = input.recordKind === 'contact' ? input.recordId : null;
      if (contactId !== null && communityId !== null) await holdRecords(db, place, [contactId]);
      if (!(await takeDue(db, input.eventId))) return nothing('Not due, or taken already.');
      if (contactId === null || communityId === null) return nothing('The event names no Member and group.');
      if (!isMember(await memberRow(db, place, contactId))) return nothing('They are no longer a Member.');
      const row = await groupMember(db, place, communityId, contactId);
      if (row?.status !== 'active') return nothing('They are not in the group now.');
      const portal = await portalOfPlace(db, place);
      if (!portal.settings.enabled || !portal.published) return nothing('The portal is off.');
      const reach = (await standardValues(db, place, 'contact', [contactId], ['email'])).get(contactId) ?? {};
      if (typeof reach['email'] !== 'string' || reach['email'] === '') return nothing('They have no email.');
      const community = await getObject(db, place, 'community', communityId);
      const name = await businessName(context, portal);
      const first = (await memberName(db, place, contactId))?.split(' ')[0] ?? '';
      const base = ((await portalUrl(context, portal)) ?? '').replace(/\/$/, '');
      const body = `${first ? `Hi ${first},\n\n` : ''}${name} approved your request to join "${community.name}". You can open it in your portal now:\n\n${base}`;
      const sent = await context.tools.call('conversations.send', { contactId, channel: 'email', subject: `You're in: ${community.name}`, body, purpose: GROUPS_PURPOSE, system: {} }, { key: `join-approved-${input.eventId}` });
      if (!sent.ok) return { sent: false, skipped: sent.error.message };
      return { sent: true, skipped: null };
    },
  });

  return [create, update, get, list, membersOf, join, decide, leave, open, channelCreate, channelUpdate, channelAccess('grant'), channelAccess('revoke'), channelDelete, told];
}

