// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { dbOf, json, notFound, one, rows, type MergeCheck, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import { own } from '@mados/shared';
import { fieldsFor, sameAnswer } from '@mados/shared/form-fields';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { openedFor, openedForEach, opens, type Opened } from './access.ts';
import { isMember, memberRow } from './members.ts';
import { getObject, listObjects, logObject, updateObject, type ObjectRow } from './store.ts';

export const GROUP_MEMBER_LINE = 'membership-group-member';

export const Rule = z.discriminatedUnion('kind', [
  z.object({ id: z.string().min(1).max(40), kind: z.literal('words'), words: z.array(z.string().min(1).max(100)).min(1).max(500), on: z.boolean().default(false) }),
  z.object({ id: z.string().min(1).max(40), kind: z.literal('links-from-new-members'), days: z.number().int().min(1).max(365), on: z.boolean().default(false) }),
]);
export type ModerationRule = z.output<typeof Rule>;

export const Step = z.object({ id: z.string().min(1).max(40), label: z.string().min(1).max(200), kind: z.enum(['introduce', 'post', 'lesson', 'event', 'custom']), lessonId: z.uuid().nullable().default(null) });

export const JOIN_TYPES = ['text', 'choice', 'checkbox'] as const;
export const MAX_JOIN_QUESTIONS = 10;
const JOIN_FIELD = fieldsFor(JOIN_TYPES);

export const JoinQuestion = JOIN_FIELD.pick({ key: true, type: true, required: true, multiline: true }).extend({
  label: z.string().trim().min(1).max(500),
  options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
});
export type JoinQuestion = z.output<typeof JoinQuestion>;
export const JoinQuestionOut = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(JOIN_TYPES),
  required: z.boolean().optional(),
  multiline: z.boolean().optional(),
  options: z.array(z.string()).optional(),
});

export type StoredJoinQuestion = string | JoinQuestion;

function freeKey(taken: Set<string>): string {
  for (let n = 1; ; n++) {
    if (!taken.has(`q${n}`)) {
      taken.add(`q${n}`);
      return `q${n}`;
    }
  }
}

export function joinQuestions(stored: readonly unknown[] | undefined): JoinQuestion[] {
  const list = Array.isArray(stored) ? stored : [];
  const taken = new Set<string>();
  for (const q of list) if (q !== null && typeof q === 'object' && typeof (q as { key?: unknown }).key === 'string') taken.add((q as { key: string }).key);
  const out: JoinQuestion[] = [];
  for (const q of list) {
    if (typeof q === 'string') {
      if (q.trim() !== '') out.push({ key: freeKey(taken), label: q, type: 'text', required: true, multiline: true });
      continue;
    }
    if (q === null || typeof q !== 'object') continue;
    const r = q as Record<string, unknown>;
    if (typeof r['key'] !== 'string' || typeof r['label'] !== 'string') continue;
    const type = (JOIN_TYPES as readonly unknown[]).includes(r['type']) ? (r['type'] as JoinQuestion['type']) : 'text';
    const field: JoinQuestion = { key: r['key'], label: r['label'], type };
    if (typeof r['required'] === 'boolean') field.required = r['required'];
    if (typeof r['multiline'] === 'boolean') field.multiline = r['multiline'];
    if (Array.isArray(r['options'])) field.options = r['options'].filter((o): o is string => typeof o === 'string');
    out.push(field);
  }
  return out;
}

export function askedQuestions(sent: readonly (string | JoinQuestion)[], was: readonly JoinQuestion[]): JoinQuestion[] {
  const taken = new Set<string>(sent.flatMap((q) => (typeof q === 'string' ? [] : [q.key])));
  const kept = sent.map((q) => {
    if (typeof q !== 'string') return q;
    const same = was.find((w) => w.label === q && !taken.has(w.key));
    if (same) taken.add(same.key);
    return same ?? q;
  });
  return kept.map((q) => (typeof q === 'string' ? { key: freeKey(taken), label: q, type: 'text', required: true, multiline: true } : q));
}

export function joinQuestionProblems(questions: readonly JoinQuestion[], at: string): { path: string; message: string } | null {
  const keys = new Set<string>();
  for (const [i, q] of questions.entries()) {
    if (keys.has(q.key)) return { path: `${at}.${i}.key`, message: `Another question already has the key "${q.key}": give each question its own key.` };
    keys.add(q.key);
    if (q.type !== 'text' && (q.options ?? []).length === 0) return { path: `${at}.${i}.options`, message: `"${q.label}" needs at least one option to pick.` };
  }
  return null;
}

function answerWords(q: JoinQuestion, value: unknown): string {
  const spelled = (v: unknown) => (typeof v === 'string' ? ((q.options ?? []).find((o) => sameAnswer(o, v)) ?? v.trim()) : '');
  if (Array.isArray(value)) return value.map(spelled).filter(Boolean).join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : '';
  return spelled(value);
}

export function answerRows(questions: readonly JoinQuestion[], answers: Readonly<Record<string, unknown>>): GroupMemberRow['answers'] {
  return questions.map((q) => ({ question: q.label, answer: answerWords(q, own(answers, q.key)) }));
}

export interface CommunityData {
  description: string;
  joinPolicy: 'invite' | 'request' | 'open';
  questions: StoredJoinQuestion[];
  listed: boolean;
  allowDms: boolean;
  terms: string;
  ownerId: string | null;
  hostIds: string[];
  rules: ModerationRule[];
  welcome: { on: boolean; message: string; hostId: string | null; steps: z.output<typeof Step>[] };
  mature: boolean;
}

export interface ChannelData {
  description: string;
  kind: 'open' | 'private' | 'announcement';
  memberIds: string[];
  premium: boolean;
}

export const DEFAULT_COMMUNITY: CommunityData = {
  description: '',
  joinPolicy: 'invite',
  questions: [],
  listed: false,
  allowDms: true,
  terms: '',
  ownerId: null,
  hostIds: [],
  rules: [],
  welcome: { on: false, message: '', hostId: null, steps: [] },
  mature: false,
};
export const DEFAULT_CHANNEL: ChannelData = { description: '', kind: 'open', memberIds: [], premium: false };

export const communityData = (row: ObjectRow<Partial<CommunityData>>): CommunityData => ({ ...DEFAULT_COMMUNITY, ...row.data, welcome: { ...DEFAULT_COMMUNITY.welcome, ...(row.data.welcome ?? {}) } });
export const channelData = (row: ObjectRow<Partial<ChannelData>>): ChannelData => ({ ...DEFAULT_CHANNEL, ...row.data });

export type GroupStatus = 'requested' | 'active' | 'offer' | 'left' | 'banned' | 'declined';

export interface GroupMemberRow {
  community_id: string;
  contact_id: string;
  status: GroupStatus;
  answers: { question: string; answer: string }[];
  terms_accepted_at: Date | null;
  joined_at: Date | null;
  left_at: Date | null;
  welcomed_at: Date | null;
  version: string;
}

const GM_COLUMNS = 'g.community_id, g.contact_id, g.status, g.answers, g.terms_accepted_at, g.joined_at, g.left_at, g.welcomed_at, g.version';

export async function groupMember(db: ClientBase, place: Place, communityId: string, contactId: string, lock = false): Promise<GroupMemberRow | null> {
  const row = await one<GroupMemberRow>(
    db,
    `SELECT ${GM_COLUMNS} FROM membership_group_members g WHERE g.sub_account_id = $1 AND g.account_id = $2 AND g.community_id = $3 AND g.contact_id = $4 ${lock ? 'FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, communityId, contactId],
  );
  return row ?? null;
}

export async function groupMembers(db: ClientBase, place: Place, communityId: string, status?: GroupStatus): Promise<GroupMemberRow[]> {
  return rows<GroupMemberRow>(
    db,
    `SELECT ${GM_COLUMNS} FROM membership_group_members g WHERE g.sub_account_id = $1 AND g.account_id = $2 AND g.community_id = $3 ${status ? 'AND g.status = $4' : ''} ORDER BY g.created_at, g.contact_id`,
    status ? [place.subAccountId, place.accountId, communityId, status] : [place.subAccountId, place.accountId, communityId],
  );
}

export async function putGroupMember(
  db: ClientBase,
  place: Place,
  at: number,
  communityId: string,
  contactId: string,
  next: { status: GroupStatus; answers: GroupMemberRow['answers']; termsAcceptedAt: Date | null; joinedAt: Date | null; leftAt: Date | null; welcomedAt: Date | null },
): Promise<GroupMemberRow> {
  const row = await one<GroupMemberRow>(
    db,
    `INSERT INTO membership_group_members AS g (sub_account_id, account_id, community_id, contact_id, status, answers, terms_accepted_at, joined_at, left_at, welcomed_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $11)
     ON CONFLICT (sub_account_id, account_id, community_id, contact_id) DO UPDATE SET status = EXCLUDED.status, answers = EXCLUDED.answers,
       terms_accepted_at = EXCLUDED.terms_accepted_at, joined_at = EXCLUDED.joined_at, left_at = EXCLUDED.left_at, welcomed_at = EXCLUDED.welcomed_at,
       updated_at = EXCLUDED.updated_at, version = g.version + 1
     RETURNING ${GM_COLUMNS}`,
    [place.subAccountId, place.accountId, communityId, contactId, next.status, JSON.stringify(next.answers), next.termsAcceptedAt, next.joinedAt, next.leftAt, next.welcomedAt, new Date(at)],
  );
  if (!row) throw new Error('a group member row came back empty');
  return row;
}

export function groupMemberLineId(communityId: string, contactId: string): string {
  const hex = createHash('md5').update(`${communityId}:${contactId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const gmState = (g: GroupMemberRow) => ({
  communityId: g.community_id,
  contactId: g.contact_id,
  status: g.status,
  answers: g.answers as never,
  termsAcceptedAt: g.terms_accepted_at === null ? null : g.terms_accepted_at.toISOString(),
  joinedAt: g.joined_at === null ? null : g.joined_at.toISOString(),
  leftAt: g.left_at === null ? null : g.left_at.toISOString(),
  welcomedAt: g.welcomed_at === null ? null : g.welcomed_at.toISOString(),
});

export function logGroupMember(context: ToolContext, before: GroupMemberRow | null, after: GroupMemberRow): void {
  context.activity.change({
    recordKind: GROUP_MEMBER_LINE,
    recordId: groupMemberLineId(after.community_id, after.contact_id),
    before: before === null ? null : json(gmState(before)),
    after: json(gmState(after)),
    versionBefore: before === null ? null : Number(before.version),
    versionAfter: Number(after.version),
  });
}

export const groupMemberUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await one<{ version: string }>(
      db,
      "SELECT version FROM membership_group_members WHERE sub_account_id = $1 AND account_id = $2 AND (md5(community_id::text || ':' || contact_id::text))::uuid = $3 FOR UPDATE",
      [place.subAccountId, place.accountId, id],
    );
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const s = state as ReturnType<typeof gmState> | null;
    const date = (v: string | null | undefined) => (v ? new Date(v) : null);
    if (s === null) {
      const gone = await one<{ version: string }>(
        db,
        "DELETE FROM membership_group_members WHERE sub_account_id = $1 AND account_id = $2 AND (md5(community_id::text || ':' || contact_id::text))::uuid = $3 RETURNING version",
        [place.subAccountId, place.accountId, id],
      );
      if (!gone) throw notFound();
      return { version: Number(gone.version) + 1 };
    }
    const row = await one<{ version: string }>(
      db,
      `UPDATE membership_group_members SET status = $4, answers = $5::jsonb, terms_accepted_at = $6, joined_at = $7, left_at = $8, welcomed_at = coalesce($9, welcomed_at), updated_at = now(), version = version + 1
        WHERE sub_account_id = $1 AND account_id = $2 AND (md5(community_id::text || ':' || contact_id::text))::uuid = $3 RETURNING version`,
      [place.subAccountId, place.accountId, id, s.status, JSON.stringify(s.answers ?? []), date(s.termsAcceptedAt), date(s.joinedAt), date(s.leftAt), date(s.welcomedAt)],
    );
    if (!row) throw notFound();
    return { version: Number(row.version) };
  },
};

export function inGroup(row: Pick<GroupMemberRow, 'status'> | null, opened: Opened, communityId: string): boolean {
  if (row?.status === 'banned' || row?.status === 'left') return false;
  return row?.status === 'active' || opens(opened, 'community', communityId);
}

export const joinedAs = (data: Pick<CommunityData, 'joinPolicy'>): 'active' | 'offer' => (data.joinPolicy === 'open' ? 'active' : 'offer');

export const joined = (row: Pick<GroupMemberRow, 'status'>): boolean => row.status === 'active' || row.status === 'offer';

export async function membersIn(db: ClientBase, place: Place, communityId: string, at: number): Promise<{ contactId: string; opened: Opened; row: GroupMemberRow | null }[]> {
  const byContact = new Map((await groupMembers(db, place, communityId)).map((r) => [r.contact_id, r]));
  const live = await rows<{ contact_id: string }>(
    db,
    "SELECT contact_id FROM membership_members WHERE sub_account_id = $1 AND account_id = $2 AND status IN ('invited', 'active') ORDER BY contact_id",
    [place.subAccountId, place.accountId],
  );
  const ids = live.map((m) => m.contact_id);
  const openedBy = await openedForEach(db, place, ids, at);
  const out = [];
  for (const contactId of ids) {
    const opened = openedBy.get(contactId);
    const row = byContact.get(contactId) ?? null;
    if (opened !== undefined && inGroup(row, opened, communityId)) out.push({ contactId, opened, row });
  }
  return out;
}

export async function groupsOf(db: ClientBase, place: Place, contactId: string, at: number): Promise<string[]> {
  const live = await one<{ contact_id: string }>(
    db,
    "SELECT contact_id FROM membership_members WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND status IN ('invited', 'active')",
    [place.subAccountId, place.accountId, contactId],
  );
  if (!live) return [];
  const communities = await listObjects(db, place, 'community');
  if (communities.length === 0) return [];
  const opened = (await openedForEach(db, place, [contactId], at)).get(contactId);
  if (opened === undefined) return [];
  const mine = new Map(
    (await rows<GroupMemberRow>(db, `SELECT ${GM_COLUMNS} FROM membership_group_members g WHERE g.sub_account_id = $1 AND g.account_id = $2 AND g.contact_id = $3`, [place.subAccountId, place.accountId, contactId])).map((r) => [r.community_id, r]),
  );
  return communities.filter((c) => inGroup(mine.get(c.id) ?? null, opened, c.id)).map((c) => c.id);
}

export async function inGroupNow(db: ClientBase, place: Place, communityId: string, contactId: string, at: number): Promise<boolean> {
  if (!isMember(await memberRow(db, place, contactId))) return false;
  return inGroup(await groupMember(db, place, communityId, contactId), await openedFor(db, place, contactId, at), communityId);
}

export function channelOpenTo(channel: ObjectRow<Partial<ChannelData>>, contactId: string, opened: Opened): boolean {
  const d = channelData(channel);
  if (d.premium && !opens(opened, 'channel', channel.id)) return false;
  if (d.kind === 'private') return d.memberIds.includes(contactId);
  return true;
}

export function channelListedTo(channel: ObjectRow<Partial<ChannelData>>, contactId: string, opened: Opened): boolean {
  const d = channelData(channel);
  if (d.kind === 'private') return d.memberIds.includes(contactId);
  return d.premium || channelOpenTo(channel, contactId, opened);
}

export async function channelsOf(db: ClientBase, place: Place, communityId: string): Promise<ObjectRow<Partial<ChannelData>>[]> {
  return listObjects<Partial<ChannelData>>(db, place, 'channel', { parentIds: [communityId] });
}

export const CHANNEL_ACCESS_GRANTED = 'memberships.channel.access-granted';
export const CHANNEL_ACCESS_REVOKED = 'memberships.channel.access-revoked';

export function raiseChannelAccess(context: ToolContext, channel: ObjectRow<Partial<ChannelData>>, before: ChannelData | null, after: ChannelData): void {
  if (after.kind !== 'private') return;
  const had = before?.kind === 'private' ? before.memberIds : [];
  const groupId = channel.parent_id;
  const raise = (type: string, contactId: string) =>
    context.activity.event({ type, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, channelId: channel.id, groupId, communityId: groupId } });
  for (const contactId of after.memberIds) if (!had.includes(contactId)) raise(CHANNEL_ACCESS_GRANTED, contactId);
  for (const contactId of had) if (!after.memberIds.includes(contactId)) raise(CHANNEL_ACCESS_REVOKED, contactId);
}

async function channelsNaming(db: ClientBase, place: Place, contactId: string, lock: boolean): Promise<string[]> {
  const found = await rows<{ id: string }>(
    db,
    `SELECT id FROM membership_objects WHERE sub_account_id = $1 AND account_id = $2 AND kind = 'channel' AND data->'memberIds' @> jsonb_build_array($3::text)
      ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
    [place.subAccountId, place.accountId, contactId],
  );
  return found.map((r) => r.id);
}

export async function followChannelMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  for (const id of await channelsNaming(db, place, merge.mergedId, true)) {
    const before = await getObject<Partial<ChannelData>>(db, place, 'channel', id, { trash: true });
    const was = channelData(before);
    if (!was.memberIds.includes(merge.mergedId)) continue;
    const memberIds = [...new Set(was.memberIds.map((m) => (m === merge.mergedId ? merge.keptId : m)))];
    const after = await updateObject(db, place, before, context.now(), { data: { ...was, memberIds } });
    logObject(context, before, after);
  }
}

export async function channelMergeCheck(context: ToolContext, place: Place, merge: RecordMerge): Promise<MergeCheck> {
  if (merge.kind !== 'contact') return {};
  const named = await channelsNaming(dbOf(context), place, merge.mergedId, false);
  return named.length === 0 ? {} : { moves: { channels: named.length } };
}

export async function blockedBy(db: ClientBase, place: Place, contactId: string): Promise<Set<string>> {
  const found = await rows<{ blocked_id: string }>(db, 'SELECT blocked_id FROM membership_blocks WHERE sub_account_id = $1 AND account_id = $2 AND blocker_id = $3', [place.subAccountId, place.accountId, contactId]);
  return new Set(found.map((b) => b.blocked_id));
}

export function hosts(data: CommunityData, userId: string | null): boolean {
  return userId !== null && (data.ownerId === userId || data.hostIds.includes(userId));
}

export function heldBy(rules: readonly ModerationRule[], text: string, joinedAt: Date | null, at: number, onlyOn = true): { rule: string; reason: string } | null {
  const lower = text.toLowerCase();
  for (const rule of rules) {
    if (onlyOn && !rule.on) continue;
    if (rule.kind === 'words') {
      const hit = rule.words.find((w) => new RegExp(`(^|[^\\p{L}\\p{N}])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(lower));
      if (hit !== undefined) return { rule: rule.id, reason: 'It contains words this group does not allow. Edit it to post.' };
    }
    if (rule.kind === 'links-from-new-members') {
      const recent = joinedAt === null || at - joinedAt.getTime() < rule.days * 86_400_000;
      if (recent && /(https?:\/\/|www\.|[a-z0-9-]+\.(com|net|org|io|co|app|dev|me|info|biz)\b)/i.test(text)) {
        return { rule: rule.id, reason: `Links from Members who joined in the last ${rule.days} days wait for a moderator.` };
      }
    }
  }
  return null;
}
