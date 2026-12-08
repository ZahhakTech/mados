// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  attachedAcross,
  attachmentsOf,
  bumpVersions,
  canSee,
  dbOf,
  derivedId,
  findRecords,
  followMerge,
  hiddenKeys,
  invalid,
  json,
  jsonParam,
  loadFields,
  lockOwnerChange,
  moveAttachments,
  notFound,
  one,
  placeOf,
  recordTool,
  rows,
  saveStates,
  stateOf,
  tagsByIds,
  type FieldDef,
  type Place,
  type RecordInfo,
  type RecordUndoTarget,
  type SharedState,
} from '@mados/record-core';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callOrFail } from '../call.ts';
import { refuseDomainClash, replayedCompany, visibleCompany } from '../company.ts';
import { Company, CompanyPair } from '../schemas.ts';
import { KIND, hiddenOwn, logCompany, readCompany, typedOf, withoutHidden, writeTyped, type CompanyRow, type Typed } from '../store.ts';
import { WEBMAIL } from '../values.ts';
import { databaseNow } from '@mados/db';

export const PAIR_KIND = 'company-duplicate-pair';

function pairId(place: Place, a: string, b: string): string {
  const [first, second] = a < b ? [a, b] : [b, a];
  return derivedId('company-duplicate-pair', place.accountId, place.subAccountId, first, second);
}

type Reason = { field: 'phone' | 'email-domain' | 'name'; value: string };

interface Candidate {
  first: string;
  second: string;
  reasons: Reason[];
  newest: Date;
}

async function candidates(db: ClientBase, place: Place): Promise<Candidate[]> {
  const found = await rows<{ first: string; second: string; reasons: Reason[]; newest: Date }>(
    db,
    `WITH live AS (
       SELECT c.id, r.created_at, c.phone, nullif(split_part(c.email, '@', 2), '') AS email_domain,
              -- The name in one Unicode form (NFKC) and lower case, with ASCII signs and spaces
              -- read as one space and a legal suffix dropped; letters of any script are kept as
              -- written. A name of signs alone is matched as written.
              coalesce(nullif(btrim(regexp_replace(regexp_replace(lower(normalize(c.name, NFKC)), '[\\x01-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7f]+', ' ', 'g'),
                '\\s(ltd|limited|inc|incorporated|llc|gmbh|sa|sas|sarl|corp|corporation|co|company|plc|bv|ag)\\s*$', '')), ''), lower(btrim(normalize(c.name, NFKC)))) AS name_key
       FROM companies c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.account_id = c.account_id AND r.id = c.id AND r.deleted_at IS NULL
       WHERE c.sub_account_id = $1 AND c.account_id = $2
     ), matches AS (
       SELECT a.id AS first, b.id AS second, 'phone' AS field, a.phone AS value FROM live a JOIN live b ON b.phone = a.phone AND a.id < b.id
       UNION ALL
       SELECT a.id, b.id, 'email-domain', a.email_domain FROM live a JOIN live b ON b.email_domain = a.email_domain AND a.id < b.id
         WHERE NOT (a.email_domain = ANY ($3::text[]))
       UNION ALL
       SELECT a.id, b.id, 'name', a.name_key FROM live a JOIN live b ON b.name_key = a.name_key AND a.id < b.id WHERE a.name_key <> ''
     )
     SELECT m.first, m.second, json_agg(json_build_object('field', m.field, 'value', m.value) ORDER BY m.field) AS reasons,
            greatest(a.created_at, b.created_at) AS newest
     FROM matches m JOIN live a ON a.id = m.first JOIN live b ON b.id = m.second
     WHERE NOT EXISTS (SELECT 1 FROM company_duplicate_dismissals d WHERE d.sub_account_id = $1 AND d.account_id = $2
                         AND d.first_id = m.first AND d.second_id = m.second AND d.deleted_at IS NULL)
     GROUP BY m.first, m.second, a.created_at, b.created_at
     ORDER BY greatest(a.created_at, b.created_at) DESC
     LIMIT 2000`,
    [place.subAccountId, place.accountId, WEBMAIL],
  );
  return found;
}

const WEIGHT: Record<Reason['field'], number> = { phone: 0.5, 'email-domain': 0.3, name: 0.4 };

async function visiblePairs(context: ToolContext, db: ClientBase, place: Place) {
  const found = await candidates(db, place);
  const records = await findRecords(db, place, [...new Set(found.flatMap((c) => [c.first, c.second]))]);
  const seen = (id: string) => {
    const r = records.get(id);
    return r !== undefined && canSee(context, r);
  };
  const unseen = hiddenOwn(new Set(context.visibility.hiddenFields));
  const shownReason = (r: Reason) => !unseen.has(r.field === 'email-domain' ? 'email' : r.field);
  return found
    .filter((c) => seen(c.first) && seen(c.second))
    .map((c) => ({
      id: pairId(place, c.first, c.second),
      companyIds: [c.first, c.second] as [string, string],
      reasons: c.reasons.filter(shownReason),
      score: Math.min(1, Math.round(c.reasons.reduce((s, r) => s + WEIGHT[r.field], 0) * 100) / 100),
      newest: c.newest.getTime(),
    }))
    .sort((a, b) => b.score - a.score || b.newest - a.newest)
    .map((pair) => ({ id: pair.id, companyIds: pair.companyIds, reasons: pair.reasons, score: pair.score }));
}

async function dismissalVersion(db: ClientBase, place: Place, id: string): Promise<{ version: number; live: boolean } | null> {
  const row = await one<{ version: string; deleted_at: Date | null }>(
    db,
    'SELECT version, deleted_at FROM company_duplicate_dismissals WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE',
    [place.subAccountId, place.accountId, id],
  );
  return row ? { version: Number(row.version), live: row.deleted_at === null } : null;
}

async function setDismissed(db: ClientBase, place: Place, id: string, dismissed: boolean): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE company_duplicate_dismissals SET deleted_at = ${dismissed ? 'NULL' : 'now()'}, version = version + 1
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

const STANDARD = ['name', 'domain', 'phone', 'email', 'city', 'address'] as const;

const empty = (value: unknown) => value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

interface Merged {
  typed: Typed;
  shared: SharedState;
}

const LOGGED = { trashedNotes: true } as const;

function mergeValues(keep: { record: RecordInfo; row: CompanyRow }, other: { record: RecordInfo; row: CompanyRow }, pick: Pick, defs: readonly FieldDef[]): Merged {
  const k = typedOf(keep.row);
  const o = typedOf(other.row);
  const typed: Typed = { ...k };
  for (const field of STANDARD) {
    const value = pick[field] === 'merge' ? (empty(o[field]) ? k[field] : o[field]) : empty(k[field]) ? o[field] : k[field];
    (typed as unknown as Record<string, unknown>)[field] = value;
  }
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
  return { typed, shared };
}

function valuesOut(merged: Merged, defs: readonly FieldDef[], hidden: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...withoutHidden(merged.typed, hidden), ownerId: merged.shared.ownerId, followerIds: merged.shared.followerIds };
  delete out['autoCreated'];
  for (const def of defs) if (!hidden.has(def.key) && def.deletedAt === null) out[def.key] = merged.shared.fields[def.id] ?? null;
  return out;
}

async function opportunitiesOf(context: ToolContext, companyId: string): Promise<{ id: string }[]> {
  const found = await callOrFail<{ opportunities: { id: string }[] }>(context, 'opportunities.list', { filter: { field: 'companyId', op: 'is', value: companyId }, limit: 500 }, [
    'unknown_tool',
  ]);
  return found?.opportunities ?? [];
}

async function moveCounts(context: ToolContext, db: ClientBase, place: Place, keep: { record: RecordInfo }, other: { record: RecordInfo }) {
  const [mine, theirs] = [await attachmentsOf(db, place, keep.record.id), await attachmentsOf(db, place, other.record.id)];
  const linkIds = new Set(mine.links.map((l) => l.id));
  const tasks = await rows<{ n: string }>(
    db,
    `SELECT count(*) AS n FROM record_links l JOIN records r ON r.sub_account_id = l.sub_account_id AND r.account_id = l.account_id
       AND r.id = CASE WHEN l.from_id = $3 THEN l.to_id ELSE l.from_id END AND r.kind = 'task' AND r.deleted_at IS NULL
     WHERE l.sub_account_id = $1 AND l.account_id = $2 AND (l.from_id = $3 OR l.to_id = $3) AND l.deleted_at IS NULL`,
    [place.subAccountId, place.accountId, other.record.id],
  );
  const conversations = await rows<{ n: string }>(
    db,
    'SELECT count(*) AS n FROM conversation_links WHERE sub_account_id = $1 AND account_id = $2 AND record_id = $3 AND deleted_at IS NULL',
    [place.subAccountId, place.accountId, other.record.id],
  );
  return {
    links: theirs.links.filter((l) => !linkIds.has(l.id)).length,
    notes: theirs.notes.filter((n) => !mine.notes.includes(n)).length,
    files: theirs.files.length,
    tags: (await tagsByIds(db, place, other.record.tagIds.filter((t) => !keep.record.tagIds.includes(t)))).filter((t) => t.deletedAt === null).length,
    tasks: Number(tasks[0]?.n ?? 0),
    opportunities: (await opportunitiesOf(context, other.record.id)).length,
    conversations: Number(conversations[0]?.n ?? 0),
  };
}

const PickInput = jsonParam(z.record(z.string(), z.enum(['keep', 'merge'])))
  .default({})
  .describe("Per field (standard name or custom key), whose value to keep; the rest follow the kept Company, or the other's when the kept one is empty.");

export function mergeTools(): AnyTool[] {
  const list = recordTool({
    name: 'companies.duplicates.list',
    title: 'List likely duplicate Companies',
    description:
      'Pairs of Companies that share a phone, have emails on the same domain, or have the same name, most likely first, with the reasons. Only pairs of Companies you may both see; dismissed pairs are left out.',
    input: z.object({}),
    output: z.object({ pairs: z.array(CompanyPair) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const pairs = await visiblePairs(context, dbOf(context), placeOf(context.tenant));
      return { pairs: pairs.slice(0, 200) };
    },
  });

  const dismiss = recordTool({
    name: 'companies.duplicates.dismiss',
    title: 'Mark a pair of Companies as not duplicates',
    description: 'Takes a pair off the likely duplicates, for everyone in the Sub-account. It is not suggested again.',
    input: z.object({ id: Id }),
    output: CompanyPair,
    tables: ['company_duplicate_dismissals'],
    actionClass: 'reversible',
    permission: { module: 'companies', action: 'edit' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const pair = (await visiblePairs(context, db, place)).find((p) => p.id === input.id);
      if (!pair) throw notFound();
      const [first, second] = [...pair.companyIds].sort() as [string, string];
      await db.query(
        `INSERT INTO company_duplicate_dismissals (sub_account_id, account_id, id, first_id, second_id, dismissed_by_kind, dismissed_by_id, deleted_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now()) ON CONFLICT DO NOTHING`,
        [place.subAccountId, place.accountId, pair.id, first, second, context.tenant.principal.kind, context.tenant.principal.id],
      );
      const before = await dismissalVersion(db, place, pair.id);
      const version = await setDismissed(db, place, pair.id, true);
      const snap = { companyIds: [first, second], dismissed: true };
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
    name: 'companies.merge.preview',
    title: 'Preview a merge of two Companies',
    description:
      "Shows what merging mergeId into keepId gives: the kept Company's values (pick switches a field to the other's), and how many links, notes, files, tags, Tasks, Opportunities and conversations move over. Fields your Role hides keep the kept Company's value, or the other's when that is empty. Apply it with companies.merge.apply.",
    input: z.object({ keepId: Id, mergeId: Id, pick: PickInput }),
    output: z.object({
      id: Id,
      keepId: Id,
      mergeId: Id,
      values: z.record(z.string(), z.unknown()),
      moves: z.object({
        links: z.number().int(),
        notes: z.number().int(),
        files: z.number().int(),
        tags: z.number().int(),
        tasks: z.number().int(),
        opportunities: z.number().int(),
        conversations: z.number().int(),
      }),
      blockers: z.array(z.string()),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'companies', action: 'delete' },
    examples: [{ keepId: EXAMPLE_ID, mergeId: '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1c' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      if (input.keepId === input.mergeId) throw invalid('mergeId', 'A merge needs two different Companies; mergeId is the same Company as keepId.');
      const keep = await visibleCompany(context, place, input.keepId);
      const other = await visibleCompany(context, place, input.mergeId);
      const defs = await loadFields(db, place, KIND);
      const hidden = hiddenKeys(defs, context.visibility);
      const pick: Pick = {};
      for (const [field, side] of Object.entries(input.pick)) {
        const known = (STANDARD as readonly string[]).includes(field) || defs.some((d) => d.key === field);
        if (!known || hidden.has(field)) throw invalid(`pick.${field}`, `There is no field "${field}".`);
        pick[field] = side;
      }
      const merged = mergeValues(keep, other, pick, defs);
      const moves = await moveCounts(context, db, place, keep, other);
      const id = uuidv7();
      context.keep(async (tx) => {
        await tx.query(
          `INSERT INTO company_merge_previews (sub_account_id, account_id, id, keep_id, merge_id, keep_version, merge_version, pick)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [place.subAccountId, place.accountId, id, keep.record.id, other.record.id, keep.record.version, other.record.version, JSON.stringify(pick)],
        );
      });
      return { id, keepId: keep.record.id, mergeId: other.record.id, values: valuesOut(merged, defs, hidden), moves, blockers: [] };
    },
  });

  const apply = recordTool({
    name: 'companies.merge.apply',
    title: 'Merge two Companies',
    description:
      'Applies a merge preview in one change: links, notes, files, tags and Opportunities move to the kept Company and the other is removed. Refused when either Company changed since the preview. It can be undone.',
    input: z.object({ previewId: Id }),
    output: Company,
    answerReplay: (saved, context) => replayedCompany(context, saved),
    tables: ['records', 'companies', 'record_state', 'record_tags', 'record_followers', 'record_note_records', 'record_links', 'record_files', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: 'companies', action: 'delete' },
    examples: [{ previewId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const saved = await one<{ keep_id: string; merge_id: string; keep_version: string; merge_version: string; pick: Pick }>(
        db,
        'SELECT keep_id, merge_id, keep_version, merge_version, pick FROM company_merge_previews WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
        [place.subAccountId, place.accountId, input.previewId],
      );
      if (!saved) throw notFound();
      await lockOwnerChange(db, place, [saved.keep_id, saved.merge_id]);
      const keep = await visibleCompany(context, place, saved.keep_id, { lock: true });
      const other = await visibleCompany(context, place, saved.merge_id, { lock: true });
      for (const [side, expected] of [
        [keep, Number(saved.keep_version)],
        [other, Number(saved.merge_version)],
      ] as const) {
        if (side.record.version !== expected) {
          throw invalid('previewId', `${side.row.name} changed since the preview (version ${side.record.version}, not ${expected}). Preview the merge again.`);
        }
      }
      const defs = await loadFields(db, place, KIND);
      const merged = mergeValues(keep, other, saved.pick, defs);
      if (merged.typed.domain !== keep.row.domain) await refuseDomainClash(context, place, merged.typed.domain, [keep.record.id, other.record.id], 'previewId');
      const keepBefore = await attachmentsOf(db, place, keep.record.id, LOGGED);
      const otherBefore = await attachmentsOf(db, place, other.record.id, LOGGED);
      await moveAttachments(db, place, other.record.id, keep.record.id);
      const keepSides = attachedAcross(keepBefore, await attachmentsOf(db, place, keep.record.id, LOGGED));
      const otherSides = attachedAcross(otherBefore, await attachmentsOf(db, place, other.record.id, LOGGED));

      await followMerge(context, place, { kind: KIND, keptId: keep.record.id, mergedId: other.record.id });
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
      if (!versions.has(keep.record.id)) versions.set(keep.record.id, (await bumpVersions(db, place, [keep.record.id])).get(keep.record.id) ?? keep.record.version + 1);
      await writeTyped(db, place, keep.record.id, merged.typed);
      logCompany(
        context,
        keep.record.id,
        { typed: typedOf(keep.row), shared: stateOf(keep.record), version: keep.record.version, attached: keepSides.before },
        { typed: merged.typed, shared: merged.shared, version: versions.get(keep.record.id) ?? keep.record.version + 1, attached: keepSides.after },
      );
      logCompany(
        context,
        other.record.id,
        { typed: typedOf(other.row), shared: stateOf(other.record), version: other.record.version, attached: otherSides.before },
        { typed: typedOf(other.row), shared: otherShared, version: versions.get(other.record.id) ?? other.record.version + 1, attached: otherSides.after },
      );
      for (const opportunity of await opportunitiesOf(context, other.record.id)) {
        await callOrFail(context, 'opportunities.update', { id: opportunity.id, companyId: keep.record.id }, [], opportunity.id);
      }
      context.activity.event({ type: 'companies.merged', schemaVersion: 1, recordKind: KIND, recordId: keep.record.id, data: { keptId: keep.record.id, mergedId: other.record.id } });
      return readCompany(db, place, keep.record.id, context.visibility);
    },
  });

  return [list, dismiss, preview, apply];
}
