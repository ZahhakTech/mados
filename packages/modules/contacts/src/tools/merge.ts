// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { boundedScore, lockScores, moveScoreEvents, writeScore } from '../score.ts';
import {
  carryVisitorFields,
  EXAMPLE_ID,
  Id,
  RecordId,
  attachedAcross,
  attachmentsOf,
  bumpVersions,
  canSee,
  checkMerge,
  dbOf,
  derivedId,
  findRecords,
  followMerge,
  invalid,
  json,
  loadFields,
  hiddenKeys,
  lockOwnerChange,
  jsonParam,
  moveAttachments,
  notFound,
  one,
  placeOf,
  recordTool,
  rows,
  recordFollowOns,
  saveStates,
  stateOf,
  tagsByIds,
  valuesByKey,
  type FieldDef,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type SharedState,
} from '@mados/record-core';
import { ToolError, uuidv7, type AnyTool, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { replayedContact, visibleContact } from '../contact.ts';
import { limitAgentDeletes } from '../rules.ts';
import { Contact, DuplicatePair } from '../schemas.ts';
import { KIND, hiddenOwn, logContact, nameOf, readContact, typedOf, withoutHidden, writeTyped, type ContactRow, type Typed } from '../store.ts';
import type { ContactValue } from '../values.ts';
import { databaseNow } from '@mados/db';

export const PAIR_KIND = 'contact-duplicate-pair';

function pairId(place: Place, a: string, b: string): string {
  const [first, second] = a < b ? [a, b] : [b, a];
  return derivedId('contact-duplicate-pair', place.accountId, place.subAccountId, first, second);
}

interface Candidate {
  first: string;
  second: string;
  shared: { field: string; value: string }[];
  sameName: boolean;
  newest: Date;
}

async function candidates(db: ClientBase, place: Place, visibility: RecordVisibility): Promise<Candidate[]> {
  const viewer = visibility.onlyAssigned ? visibility.viewerId : null;
  if (visibility.onlyAssigned && viewer === null) return [];
  const found = await rows<{ first: string; second: string; shared: { field: string; value: string }[] | null; same_name: boolean; newest: Date }>(
    db,
    `WITH live AS (
       SELECT r.id, r.created_at FROM records r WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.kind = 'contact' AND r.deleted_at IS NULL
         AND ($3::uuid IS NULL
              OR EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = $3::uuid)
              OR EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id AND f.user_id = $3::uuid))
     ), v AS (
       SELECT cv.kind, cv.value, cv.contact_id FROM contact_values cv JOIN live ON live.id = cv.contact_id
       WHERE cv.sub_account_id = $1 AND cv.account_id = $2
     ), by_value AS (
       SELECT a.contact_id AS first, b.contact_id AS second, json_agg(json_build_object('field', a.kind, 'value', a.value) ORDER BY a.kind, a.value) AS shared
       FROM v a JOIN v b ON b.kind = a.kind AND b.value = a.value AND a.contact_id < b.contact_id
       GROUP BY 1, 2
     ), named AS (
       SELECT c.id, nullif(lower(btrim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))), '') AS name FROM contacts c JOIN live ON live.id = c.id
       WHERE c.sub_account_id = $1 AND c.account_id = $2 AND c.erased_at IS NULL
     ), by_name AS (
       SELECT a.id AS first, b.id AS second FROM named a JOIN named b ON b.name = a.name AND a.id < b.id
     ), pairs AS (
       SELECT coalesce(v.first, n.first) AS first, coalesce(v.second, n.second) AS second, v.shared, n.first IS NOT NULL AS same_name
       FROM by_value v FULL JOIN by_name n ON n.first = v.first AND n.second = v.second
     )
     SELECT p.first, p.second, p.shared, p.same_name, greatest(a.created_at, b.created_at) AS newest
     FROM pairs p JOIN live a ON a.id = p.first JOIN live b ON b.id = p.second
     WHERE NOT EXISTS (SELECT 1 FROM contact_duplicate_dismissals d WHERE d.sub_account_id = $1 AND d.account_id = $2
                         AND d.first_id = p.first AND d.second_id = p.second AND d.deleted_at IS NULL)
     ORDER BY least(1, coalesce(json_array_length(p.shared), 0) * 0.45 + CASE WHEN p.same_name THEN 0.4 ELSE 0 END) DESC,
              greatest(a.created_at, b.created_at) DESC, least(a.created_at, b.created_at) DESC
     LIMIT 1000`,
    [place.subAccountId, place.accountId, viewer],
  );
  return found.map((r) => ({ first: r.first, second: r.second, shared: r.shared ?? [], sameName: r.same_name, newest: r.newest }));
}

function scoreOf(c: Candidate): number {
  return Math.min(1, c.shared.length * 0.45 + (c.sameName ? 0.4 : 0));
}

async function visiblePairs(context: ToolContext, db: ClientBase, place: Place) {
  const found = await candidates(db, place, context.visibility);
  const records = await findRecords(db, place, [...new Set(found.flatMap((c) => [c.first, c.second]))]);
  const seen = (id: string) => {
    const r = records.get(id);
    return r !== undefined && canSee(context, r);
  };
  const unseen = hiddenOwn(new Set(context.visibility.hiddenFields));
  return found
    .filter((c) => seen(c.first) && seen(c.second))
    .map((c) => ({
      id: pairId(place, c.first, c.second),
      contactIds: [c.first, c.second] as [string, string],
      shared: c.shared.filter((v) => !unseen.has(v.field)),
      score: scoreOf(c),
      newest: c.newest.getTime(),
    }))
    .sort((a, b) => b.score - a.score || b.newest - a.newest)
    .map((pair) => ({ id: pair.id, contactIds: pair.contactIds, shared: pair.shared, score: pair.score }));
}

async function dismissalVersion(db: ClientBase, place: Place, id: string): Promise<{ version: number; live: boolean } | null> {
  const row = await one<{ version: string; deleted_at: Date | null }>(
    db,
    'SELECT version, deleted_at FROM contact_duplicate_dismissals WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE',
    [place.subAccountId, place.accountId, id],
  );
  return row ? { version: Number(row.version), live: row.deleted_at === null } : null;
}

async function setDismissed(db: ClientBase, place: Place, id: string, dismissed: boolean): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE contact_duplicate_dismissals SET deleted_at = ${dismissed ? 'NULL' : 'now()'}, version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version`,
    [place.subAccountId, place.accountId, id],
  );
  return Number(row?.version ?? 0);
}

export const pairUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    return (await dismissalVersion(db, place, id))?.version ?? null;
  },
  async restore(db, place, id, state) {
    return { version: await setDismissed(db, place, id, state !== null && (state as { dismissed?: unknown }).dismissed === true) };
  },
};

type Pick = Record<string, 'keep' | 'merge'>;

const STANDARD = ['firstName', 'lastName', 'email', 'phone', 'type', 'city', 'companyName', 'dateOfBirth', 'photoFileId', 'address', 'timeZone', 'source'] as const;
type Standard = (typeof STANDARD)[number];

const empty = (value: unknown) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

function union(first: readonly ContactValue[], second: readonly ContactValue[], primary: string | null): ContactValue[] {
  const out: ContactValue[] = first.map((v) => ({ ...v, primary: false }));
  for (const v of second) if (!out.some((o) => o.value === v.value)) out.push({ ...v, primary: false });
  const chosen = out.find((v) => v.value === primary) ?? out[0];
  if (chosen) chosen.primary = true;
  return out;
}

interface Merged {
  typed: Typed;
  shared: SharedState;
  score: number;
}

function mergeValues(keep: { record: RecordInfo; row: ContactRow }, other: { record: RecordInfo; row: ContactRow }, pick: Pick, defs: readonly FieldDef[]): Merged {
  const k = typedOf(keep.row);
  const o = typedOf(other.row);
  const choose = <K extends Standard>(field: K): Typed[K] => (pick[field] === 'merge' ? (empty(o[field]) ? k[field] : o[field]) : empty(k[field]) ? o[field] : k[field]);
  const typed: Typed = { ...k };
  for (const field of STANDARD) (typed as unknown as Record<string, unknown>)[field] = choose(field);
  typed.emails = union(k.emails, o.emails, typed.email);
  typed.phones = union(k.phones, o.phones, typed.phone);
  typed.handles = [...k.handles, ...o.handles.filter((h) => !k.handles.some((x) => x.channel === h.channel && x.value === h.value))];
  typed.email = typed.emails.find((v) => v.primary)?.value ?? null;
  typed.phone = typed.phones.find((v) => v.primary)?.value ?? null;
  typed.dnd = [...new Set([...k.dnd, ...o.dnd])].sort();
  const fields: Record<string, unknown> = { ...keep.record.fields };
  for (const def of defs) {
    if (def.type === 'calculated') continue;
    const mine = keep.record.fields[def.id];
    const theirs = other.record.fields[def.id];
    const value = pick[def.key] === 'merge' ? (empty(theirs) ? mine : theirs) : empty(mine) ? theirs : mine;
    if (empty(value)) delete fields[def.id];
    else fields[def.id] = value;
  }
  const shared: SharedState = {
    ownerId: keep.record.ownerId ?? other.record.ownerId,
    followerIds: [...new Set([...keep.record.followerIds, ...other.record.followerIds])].sort(),
    tagIds: [...new Set([...keep.record.tagIds, ...other.record.tagIds])].sort(),
    fields,
    deletedAt: null,
  };
  return { typed, shared, score: boundedScore(keep.row.engagementScore + other.row.engagementScore) };
}

function valuesOut(merged: Merged, defs: readonly FieldDef[], hidden: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...withoutHidden({ ...merged.typed, engagementScore: merged.score }, hidden), ownerId: merged.shared.ownerId, followerIds: merged.shared.followerIds };
  for (const def of defs) if (!hidden.has(def.key) && def.deletedAt === null) out[def.key] = merged.shared.fields[def.id] ?? null;
  return out;
}

const BLOCKER_READS = ['memberships.members.get'] as const;

async function isMember(context: ToolContext, contactId: string): Promise<boolean> {
  const got = await context.tools.call('memberships.members.get', { contactId });
  if (got.ok) return true;
  if (['not_found', 'unknown_tool', 'forbidden'].includes(got.error.code)) return false;
  throw new ToolError(got.error);
}

async function mergeBlockers(context: ToolContext, place: Place, keep: { row: ContactRow }, other: { row: ContactRow }): Promise<{ blockers: string[]; moves: Record<string, number> }> {
  const blockers: string[] = [];
  const keepMember = await isMember(context, keep.row.id);
  const otherMember = await isMember(context, other.row.id);
  if (keepMember && otherMember) {
    blockers.push(`${nameOf(keep.row)} and ${nameOf(other.row)} are both Members of the Client Portal, and portal sign-ins are never combined: remove one of them from the portal first.`);
  } else if (otherMember) {
    blockers.push(`${nameOf(other.row)} is a Member of the Client Portal and would lose it: keep ${nameOf(other.row)} instead (swap which Contact stays).`);
  }
  const checked = await checkMerge(context, place, { kind: KIND, keptId: keep.row.id, mergedId: other.row.id });
  return { blockers: [...blockers, ...checked.blockers], moves: checked.moves };
}

const LOGGED = { trashedNotes: true } as const;

async function moveCounts(db: ClientBase, place: Place, keep: { record: RecordInfo }, other: { record: RecordInfo }, moved: Readonly<Record<string, number>>) {
  const [mine, theirs] = [await attachmentsOf(db, place, keep.record.id), await attachmentsOf(db, place, other.record.id)];
  const linkIds = new Set(mine.links.map((l) => l.id));
  return {
    notes: theirs.notes.filter((n) => !mine.notes.includes(n)).length,
    tags: (await tagsByIds(db, place, other.record.tagIds.filter((t) => !keep.record.tagIds.includes(t)))).filter((t) => t.deletedAt === null).length,
    links: theirs.links.filter((l) => !linkIds.has(l.id)).length,
    files: theirs.files.length,
    tasks: moved['tasks'] ?? 0,
    channels: moved['channels'] ?? 0,
    submissions: moved['submissions'] ?? 0,
    checkouts: moved['checkouts'] ?? 0,
    registrations: moved['registrations'] ?? 0,
    affiliates: moved['affiliates'] ?? 0,
    referrals: moved['referrals'] ?? 0,
    commissions: moved['commissions'] ?? 0,
  };
}

function checkedPick(given: Readonly<Record<string, 'keep' | 'merge'>> | undefined, defs: readonly FieldDef[], hidden: ReadonlySet<string>): Pick {
  const pick: Pick = {};
  for (const [field, side] of Object.entries(given ?? {})) {
    const known = (STANDARD as readonly string[]).includes(field) || defs.some((d) => d.key === field);
    if (!known || hidden.has(field) || hiddenOwn(hidden).has(field)) throw invalid(`pick.${field}`, `There is no field "${field}".`);
    pick[field] = side;
  }
  return pick;
}

const SAME_CONTACT = 'A merge needs two different Contacts; mergeId is the same Contact as keepId.';

const PickInput = jsonParam(z.record(z.string(), z.enum(['keep', 'merge']))).optional().describe('Per field (standard name or custom key), whose value to keep.');

export function mergeTools(): AnyTool[] {
  const list = recordTool({
    name: 'contacts.duplicates.list',
    title: 'List likely duplicates',
    description: 'Pairs of Contacts that share an email or phone, or have the same name, most likely first. Only pairs of Contacts you may both see; dismissed pairs are left out.',
    input: z.object({}),
    output: z.object({ pairs: z.array(DuplicatePair) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const pairs = await visiblePairs(context, dbOf(context), placeOf(context.tenant));
      return { pairs: pairs.slice(0, 200) };
    },
  });

  const dismiss = recordTool({
    name: 'contacts.duplicates.dismiss',
    title: 'Mark a pair as not duplicates',
    description: 'Takes a pair off the likely duplicates, for everyone in the Sub-account.',
    input: z.object({ id: Id }),
    output: DuplicatePair,
    tables: ['contact_duplicate_dismissals'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const pair = (await visiblePairs(context, db, place)).find((p) => p.id === input.id);
      if (!pair) throw notFound();
      const [first, second] = [...pair.contactIds].sort() as [string, string];
      await db.query(
        `INSERT INTO contact_duplicate_dismissals (sub_account_id, account_id, id, first_id, second_id, dismissed_by_kind, dismissed_by_id, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now()) ON CONFLICT DO NOTHING`,
        [place.subAccountId, place.accountId, pair.id, first, second, context.tenant.principal.kind, context.tenant.principal.id],
      );
      const before = await dismissalVersion(db, place, pair.id);
      const version = await setDismissed(db, place, pair.id, true);
      const snap = { contactIds: [first, second], dismissed: true };
      context.activity.change({
        recordKind: PAIR_KIND,
        recordId: pair.id,
        before: before && before.version > 1 ? json({ ...snap, dismissed: false }) : null,
        after: json(snap),
        versionBefore: before?.version ?? null,
        versionAfter: version,
      });
      return pair;
    },
  });

  const preview = recordTool({
    name: 'contacts.merge.preview',
    title: 'Preview a merge',
    description:
      "Shows what merging mergeId into keepId gives: the kept Contact's values (pick switches a field to the other's), and how many notes, tags, links, files, Tasks, community channels, form submissions, form checkouts (answers waiting for or past their payment), webinar registrations and affiliate enrolments, referrals and commissions move over, and what blocks the merge (blockers: two Members of the Client Portal, whose sign-ins are never combined; what another module keeps for the other Contact that cannot move, such as a card link still waiting for its card). Fields your Role hides keep the kept Contact's value, or the other's when that is empty. Apply it with contacts.merge.apply.",
    input: z.object({ keepId: Id, mergeId: Id, pick: PickInput }),
    output: z.object({
      id: Id,
      keepId: Id,
      mergeId: Id,
      values: z.record(z.string(), z.unknown()),
      moves: z.object({
        notes: z.number().int(),
        tags: z.number().int(),
        links: z.number().int(),
        files: z.number().int(),
        tasks: z.number().int(),
        channels: z.number().int(),
        submissions: z.number().int().describe("The other Contact's form submissions, live and in the trash."),
        checkouts: z.number().int().describe("Its form answers kept for a payment, waiting or paid."),
        registrations: z.number().int().describe('Its webinar registrations.'),
        affiliates: z.number().int().describe('Its enrolments as an affiliate of a program, in the trash or not.'),
        referrals: z.number().int().describe('The affiliate referrals naming it as the customer, those of its affiliates the merge closes into the kept Contact\'s affiliate of the same program, and those of its affiliates naming the kept Contact as the customer, which the merge only marks as self-referrals (a mark alone counts).'),
        commissions: z.number().int().describe('The affiliate commissions naming it as the customer, and those of its closed affiliates in no payout still waiting on the provider.'),
      }),
      blockers: z.array(z.string()),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'delete' },
    includes: [...BLOCKER_READS],
    examples: [{ keepId: EXAMPLE_ID, mergeId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.keepId === input.mergeId) throw invalid('mergeId', SAME_CONTACT);
      const keep = await visibleContact(context, place, input.keepId);
      const other = await visibleContact(context, place, input.mergeId);
      const defs = await loadFields(db, place, KIND);
      const hidden = hiddenKeys(defs, context.visibility);
      const pick = checkedPick(input.pick, defs, hidden);
      const merged = mergeValues(keep, other, pick, defs);
      const { blockers, moves: moved } = await mergeBlockers(context, place, keep, other);
      const moves = await moveCounts(db, place, keep, other, moved);
      const id = uuidv7();
      context.keep(async (tx) => {
        await tx.query(
          `INSERT INTO contact_merge_previews (sub_account_id, account_id, id, keep_id, merge_id, keep_version, merge_version, pick)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [place.subAccountId, place.accountId, id, keep.record.id, other.record.id, keep.record.version, other.record.version, JSON.stringify(pick)],
        );
      });
      return { id, keepId: keep.record.id, mergeId: other.record.id, values: valuesOut(merged, defs, hidden), moves, blockers };
    },
  });

  const apply = recordTool({
    name: 'contacts.merge.apply',
    title: 'Merge two Contacts',
    description:
      'Applies a merge preview in one change, or merges mergeId into keepId at once (with pick) as their preview would show them now: notes, links, files and tags, and what other modules keep for the other Contact (its conversations, Opportunities, appointments, Tasks, invoices and payments, form submissions, reviews, workflow Enrollments), move to the kept Contact and the other is removed. Consent and opt-outs stay with each phone and email. Refused when either Contact changed since the preview, or while what blocks the merge still holds. It can be undone.',
    input: z.object({
      previewId: Id.optional().describe('A preview from contacts.merge.preview, applied as it showed. Or give keepId and mergeId instead.'),
      keepId: RecordId.optional().describe('Without a preview: the Contact that stays.'),
      mergeId: RecordId.optional().describe('Without a preview: the Contact merged into keepId and removed.'),
      pick: PickInput,
    }),
    output: Contact,
    answerReplay: (saved, context) => replayedContact(context, saved),
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'record_tags', 'record_followers', 'record_note_records', 'record_links', 'record_files', 'custom_field_index', 'contact_scores', 'contact_score_events'],
    actionClass: 'reversible',
    permission: { module: 'contacts', action: 'delete' },
    includes: [...BLOCKER_READS],
    examples: [{ previewId: EXAMPLE_ID }, { keepId: EXAMPLE_ID, mergeId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      let target: { keepId: string; mergeId: string; versions: { keep: number; merge: number } | null; pick: Pick | null };
      if (input.previewId !== undefined) {
        if (input.keepId !== undefined || input.mergeId !== undefined || input.pick !== undefined) {
          throw invalid('previewId', 'Give a preview (previewId), or the two Contacts to merge (keepId, mergeId, pick), not both.');
        }
        const saved = await one<{ keep_id: string; merge_id: string; keep_version: string; merge_version: string; pick: Pick }>(
          db,
          'SELECT keep_id, merge_id, keep_version, merge_version, pick FROM contact_merge_previews WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
          [place.subAccountId, place.accountId, input.previewId],
        );
        if (!saved) throw notFound();
        target = { keepId: saved.keep_id, mergeId: saved.merge_id, versions: { keep: Number(saved.keep_version), merge: Number(saved.merge_version) }, pick: saved.pick };
      } else {
        if (input.keepId === undefined) throw invalid('keepId', 'Name the Contact that stays (keepId) and the one merged into it (mergeId), or give a preview (previewId).');
        if (input.mergeId === undefined) throw invalid('mergeId', 'Name the Contact merged into keepId (mergeId), or give a preview (previewId).');
        if (input.keepId === input.mergeId) throw invalid('mergeId', SAME_CONTACT);
        target = { keepId: input.keepId, mergeId: input.mergeId, versions: null, pick: null };
      }
      const refusedAt = target.versions === null ? 'mergeId' : 'previewId';
      await lockOwnerChange(db, place, [target.keepId, target.mergeId]);
      await limitAgentDeletes(context, db, place);
      const keep = await visibleContact(context, place, target.keepId, { lock: true });
      const other = await visibleContact(context, place, target.mergeId, { lock: true });
      if (target.versions !== null) {
        for (const [side, expected] of [
          [keep, target.versions.keep],
          [other, target.versions.merge],
        ] as const) {
          if (side.record.version !== expected) {
            throw invalid('previewId', `${nameOf(side.row)} changed since the preview (version ${side.record.version}, not ${expected}). Preview the merge again.`);
          }
        }
      }
      const defs = await loadFields(db, place, KIND);
      const pick = target.pick ?? checkedPick(input.pick, defs, hiddenKeys(defs, context.visibility));
      const [blocked] = (await mergeBlockers(context, place, keep, other)).blockers;
      if (blocked !== undefined) throw invalid(refusedAt, blocked);
      const merged = mergeValues(keep, other, pick, defs);
      const keepBefore = await attachmentsOf(db, place, keep.record.id, LOGGED);
      const otherBefore = await attachmentsOf(db, place, other.record.id, LOGGED);
      await moveAttachments(db, place, other.record.id, keep.record.id);
      const keepSides = attachedAcross(keepBefore, await attachmentsOf(db, place, keep.record.id, LOGGED));
      const otherSides = attachedAcross(otherBefore, await attachmentsOf(db, place, other.record.id, LOGGED));

      await followMerge(context, place, { kind: KIND, keptId: keep.record.id, mergedId: other.record.id, keptOwnerId: merged.shared.ownerId });
      const scores = await lockScores(db, place, [keep.record.id, other.record.id]);
      const keptScore = scores.get(keep.record.id)?.score ?? 0;
      const score = boundedScore(keptScore + (scores.get(other.record.id)?.score ?? 0));
      if (score !== keptScore) await writeScore(db, place, keep.record.id, score);
      await moveScoreEvents(db, place, other.record.id, keep.record.id);
      const otherShared = { ...stateOf(other.record), deletedAt: (await databaseNow(db)).toISOString() };
      const lines = await saveStates(
        db,
        place,
        [
          { record: keep.record, next: merged.shared },
          { record: other.record, next: otherShared },
        ],
        () => Promise.resolve(defs),
      );
      const versions = new Map(lines.map((l) => [l.recordId, l.versionAfter]));
      recordFollowOns(context, lines, [keep.record.id, other.record.id]);
      if (!versions.has(keep.record.id)) versions.set(keep.record.id, (await bumpVersions(db, place, [keep.record.id])).get(keep.record.id) ?? keep.record.version + 1);
      await writeTyped(db, place, keep.record.id, merged.typed);
      logContact(
        context,
        keep.record.id,
        { typed: typedOf(keep.row), shared: stateOf(keep.record), version: keep.record.version, attached: keepSides.before, score: keptScore },
        { typed: merged.typed, shared: merged.shared, version: versions.get(keep.record.id) ?? keep.record.version + 1, attached: keepSides.after, score },
      );
      logContact(
        context,
        other.record.id,
        { typed: typedOf(other.row), shared: stateOf(other.record), version: other.record.version, attached: otherSides.before },
        { typed: typedOf(other.row), shared: otherShared, version: versions.get(other.record.id) ?? other.record.version + 1, attached: otherSides.after },
      );
      context.activity.event({ type: 'contacts.merged', schemaVersion: 1, recordKind: KIND, recordId: keep.record.id, data: { keptId: keep.record.id, mergedId: other.record.id } });
      const source = { id: other.record.id, ...typedOf(other.row), fields: valuesByKey(defs, other.record.fields, new Set()) };
      const destination = { id: keep.record.id, ...merged.typed, fields: valuesByKey(defs, merged.shared.fields, new Set()) };
      await carryVisitorFields(db, place, source, place, destination);
      return await readContact(db, place, keep.record.id, context.visibility);
    },
  });

  return [list, dismiss, preview, apply];
}
