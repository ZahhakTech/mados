// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from '@mados/shared';
import type { RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import { hiddenKeys, loadFields } from './fields.ts';
import type { Place } from './util.ts';

export interface KindSpec {
  module: string;
  word: string;
  words: string;
  table?: string;
  columns?: Readonly<Record<string, string>>;
  readable?: Readonly<Record<string, string>>;
  name?: string;
  nameParts?: readonly (readonly string[])[];
  dateColumns?: readonly string[];
  listColumns?: Readonly<Record<string, string>>;
  folded?: Readonly<Record<string, string>>;
  valueTables?: Readonly<Record<string, { table: string; record: string; value: string; kind?: string }>>;
  searched?: readonly string[];
  numberColumns?: readonly string[];
  moneyColumns?: readonly string[];
  booleanColumns?: readonly string[];
  timeColumns?: readonly string[];
  arrayColumns?: readonly string[];
  stateName?: string;
  nameFieldId?: string;
  key?: string;
  references?: Readonly<Record<string, string>>;
  noCustomFields?: true;
  figures?: Readonly<Record<string, { column: string; money?: true }>>;
  logged?: Readonly<Record<string, readonly string[]>>;
  beside?: Readonly<Record<string, BesideField>>;
}

export interface BesideField {
  table: string;
  record: string;
  value: string;
  missing: number;
  lines: string;
}

const CONTACT: KindSpec = {
  module: 'contacts',
  word: 'contact',
  words: 'contacts',
  table: 'contacts',
  columns: {
    firstName: 'first_name',
    lastName: 'last_name',
    email: 'email',
    phone: 'phone',
    city: 'city',
    type: 'type',
    companyName: 'company_name',
    dateOfBirth: 'date_of_birth',
    source: 'source',
    timeZone: 'time_zone',
    lastActivityAt: 'last_activity_at',
    emailStatus: 'email_status',
    emailCheckedAt: 'email_checked_at',
    engagementScore: "(coalesce((SELECT cs.score FROM contact_scores cs WHERE cs.sub_account_id = tt.sub_account_id AND cs.account_id = tt.account_id AND cs.contact_id = tt.id), 0))",
  },
  readable: { address: 'address' },
  name: "coalesce(nullif(btrim(coalesce(t.first_name, '') || ' ' || coalesce(t.last_name, '')), ''), t.email, t.phone)",
  nameParts: [['firstName', 'lastName'], ['email'], ['phone']],
  dateColumns: ['dateOfBirth'],
  timeColumns: ['lastActivityAt', 'emailCheckedAt'],
  numberColumns: ['engagementScore'],
  beside: { engagementScore: { table: 'contact_scores', record: 'contact_id', value: 'score', missing: 0, lines: 'contact-score' } },
  listColumns: { email: 'emails', phone: 'phones' },
  folded: { firstName: 'first_name_folded', lastName: 'last_name_folded', city: 'city_folded', companyName: 'company_name_folded' },
  valueTables: {
    email: { table: 'contact_values', record: 'contact_id', value: 'value', kind: 'email' },
    phone: { table: 'contact_values', record: 'contact_id', value: 'value', kind: 'phone' },
  },
  searched: ['firstName', 'lastName', 'city', 'companyName', 'email', 'phone'],
};

const OPPORTUNITY_PROBABILITY = `(SELECT coalesce(CASE WHEN p.own_probability THEN tt.probability END,
  (SELECT (s.st ->> 'probability')::numeric FROM jsonb_array_elements(p.stages) s(st) WHERE s.st ->> 'id' = tt.stage_id::text LIMIT 1), 0)
  FROM pipelines p WHERE p.sub_account_id = tt.sub_account_id AND p.account_id = tt.account_id AND p.id = tt.pipeline_id)`;
const OPPORTUNITY_WEIGHTED = `(floor((tt.amount_micros::numeric * ${OPPORTUNITY_PROBABILITY} + 50) / 100))`;
const daysSince = (column: string) => `(greatest(0, (now() AT TIME ZONE 'UTC')::date - (tt.${column} AT TIME ZONE 'UTC')::date))`;
const OPPORTUNITY_DAYS_TO_WIN = `(CASE WHEN tt.status = 'won' AND tt.closed_on IS NOT NULL THEN greatest(0, tt.closed_on - (SELECT (r2.created_at AT TIME ZONE 'UTC')::date
  FROM records r2 WHERE r2.sub_account_id = tt.sub_account_id AND r2.account_id = tt.account_id AND r2.id = tt.id)) END)`;
const OPPORTUNITY_STAGES_ENTERED = `(SELECT string_agg(DISTINCT h.e ->> 'stageId', ',' ORDER BY h.e ->> 'stageId') FROM jsonb_array_elements(tt.stage_history) h(e))`;

const OPPORTUNITY: KindSpec = {
  module: 'opportunities',
  word: 'opportunity',
  words: 'opportunities',
  table: 'opportunities',
  logged: { value: ['amountMicros'], stageEnteredAt: ['stageHistory'] },
  columns: {
    name: 'name',
    pipelineId: 'pipeline_id',
    stageId: 'stage_id',
    status: 'status',
    lostReason: 'lost_reason',
    value: 'amount_micros',
    contactId: 'contact_id',
    companyId: 'company_id',
    expectedCloseDate: 'expected_close_date',
    closedOn: 'closed_on',
    source: 'source',
    probability: 'probability',
    stageEnteredAt: 'stage_entered_at',
    statusChangedAt: 'status_changed_at',
    updatedAt: 'updated_at',
    closeDateSlips: 'close_date_slips',
    closeDateSlipDays: 'close_date_slip_days',
    forecastProbability: `(${OPPORTUNITY_PROBABILITY}::float8)`,
    daysSinceStageChange: daysSince('stage_entered_at'),
    daysSinceStatusChange: daysSince('status_changed_at'),
    daysSinceUpdate: daysSince('updated_at'),
  },
  figures: {
    weightedValue: { column: OPPORTUNITY_WEIGHTED, money: true },
    daysToWin: { column: OPPORTUNITY_DAYS_TO_WIN },
    stagesEntered: { column: OPPORTUNITY_STAGES_ENTERED },
  },
  name: 't.name',
  nameParts: [['name']],
  numberColumns: ['value', 'probability', 'closeDateSlips', 'closeDateSlipDays', 'forecastProbability', 'daysSinceStageChange', 'daysSinceStatusChange', 'daysSinceUpdate'],
  moneyColumns: ['value'],
  timeColumns: ['expectedCloseDate', 'closedOn', 'stageEnteredAt', 'statusChangedAt', 'updatedAt'],
  references: { contact: 'contact_id', company: 'company_id' },
};

const TASK: KindSpec = {
  module: 'tasks',
  word: 'task',
  words: 'tasks',
  table: 'tasks',
  columns: {
    title: 'title',
    statusId: 'status_id',
    done: 'done',
    overdue: '(tt.due_at < now() AND NOT tt.done)',
    priority: 'priority',
    dueAt: 'due_at',
    projectId: 'project_id',
    parentId: 'parent_id',
    assigneeIds: 'assignee_ids',
    recordIds: 'record_ids',
  },
  name: 't.title',
  nameParts: [['title']],
  booleanColumns: ['done', 'overdue'],
  timeColumns: ['dueAt'],
  arrayColumns: ['assigneeIds', 'recordIds'],
};

const PROJECT: KindSpec = {
  module: 'projects',
  word: 'project',
  words: 'projects',
  table: 'projects',
  columns: { name: 'name', recordId: 'record_id', private: 'private', folderId: 'folder_id', startOn: 'start_on', dueOn: 'due_on', memberIds: 'member_ids' },
  name: 't.name',
  nameParts: [['name']],
  booleanColumns: ['private'],
  timeColumns: ['startOn', 'dueOn'],
  arrayColumns: ['memberIds'],
};

export const KINDS: Readonly<Record<string, KindSpec>> = {
  contact: CONTACT,
  company: {
    module: 'companies',
    word: 'company',
    words: 'companies',
    table: 'companies',
    columns: { name: 'name', domain: 'domain', phone: 'phone', email: 'email', city: 'city' },
    folded: { name: 'name_folded', city: 'city_folded', domain: 'domain', email: 'email', phone: 'phone' },
    searched: ['name', 'city', 'domain', 'email', 'phone'],
    name: 't.name',
    nameParts: [['name']],
  },
  opportunity: OPPORTUNITY,
  task: TASK,
  project: PROJECT,
  ticket: { module: 'tickets', word: 'ticket', words: 'tickets', table: 'tickets', columns: { subject: 'subject' }, name: 't.subject', nameParts: [['subject']] },
  booking: { module: 'calendars', word: 'booking', words: 'bookings', table: 'bookings', columns: { status: 'status' }, noCustomFields: true },
  product: {
    module: 'payments',
    word: 'product',
    words: 'products',
    table: 'payments.products',
    columns: {
      name: 'name',
      description: 'description',
      price:
        '(SELECT min(pp.amount_micros) FROM payments.prices pp WHERE pp.sub_account_id = tt.sub_account_id AND pp.account_id = tt.account_id AND pp.product_id = tt.id AND pp.active AND pp.deleted_at IS NULL)',
    },
    name: 't.name',
    nameParts: [['name']],
    numberColumns: ['price'],
    moneyColumns: ['price'],
  },
  prospect: {
    module: 'marketing',
    word: 'prospect',
    words: 'prospects',
    table: 'prospects',
    columns: { name: 'name', category: 'category', city: 'city', address: 'address', phone: 'phone', email: 'email', website: 'website' },
    folded: { name: 'name_folded', city: 'city_folded', category: 'category_folded' },
    name: 't.name',
    nameParts: [['name']],
  },
  affiliate: {
    module: 'marketing',
    word: 'affiliate',
    words: 'affiliates',
    table: 'affiliates',
    columns: { programId: 'program_id', contactId: 'contact_id', status: 'status', coupon: 'coupon' },
    name: '(SELECT p.name FROM affiliate_programs p WHERE p.sub_account_id = t.sub_account_id AND p.account_id = t.account_id AND p.id = t.program_id)',
  },
};

const CUSTOM: KindSpec = { module: 'custom-objects', word: 'record', words: 'records' };

export function kindSpec(kind: string): KindSpec {
  return KINDS[kind] ?? CUSTOM;
}

export type KindResolver = (db: ClientBase, place: Place, kind: string) => Promise<KindSpec | null>;

const resolvers = new Map<string, KindResolver>();

export function registerKinds(prefix: string, resolve: KindResolver): void {
  resolvers.set(prefix, resolve);
}

export async function resolveKind(db: ClientBase, place: Place, kind: string): Promise<KindSpec> {
  return (await kindIn(db, place, kind)) ?? CUSTOM;
}

export async function kindIn(db: ClientBase, place: Place, kind: string): Promise<KindSpec | null> {
  const known = own(KINDS, kind);
  if (known) return known;
  for (const [prefix, resolve] of resolvers) {
    if (!kind.startsWith(prefix)) continue;
    const found = await resolve(db, place, kind);
    if (found) return found;
  }
  return null;
}

export function isRecordKind(kind: string): boolean {
  return own(KINDS, kind) !== undefined || [...resolvers.keys()].some((prefix) => kind.startsWith(prefix));
}

const LOGGED_KEPT: ReadonlySet<string> = new Set(['id', 'version', 'kind', 'objectId', 'ownerId', 'followerIds', 'tagIds', 'tags', 'fields', 'attached', 'createdAt', 'deletedAt', 'sharedState']);

export function loggedSeen<T>(kind: string | null, snapshot: T, hidden: ReadonlySet<string>, hiddenIds: ReadonlySet<string> = new Set()): T {
  if (hidden.size === 0 && hiddenIds.size === 0) return snapshot;
  const gone = new Set<string>();
  const carried = kind === null ? undefined : own(KINDS, kind)?.logged;
  for (const key of hidden) {
    gone.add(key);
    for (const other of (carried === undefined ? undefined : own(carried, key)) ?? []) gone.add(other);
  }
  for (const key of LOGGED_KEPT) gone.delete(key);
  const walk = (value: unknown, top: boolean): unknown => {
    if (Array.isArray(value)) return value.map((item) => walk(item, false));
    if (typeof value !== 'object' || value === null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (gone.has(key)) continue;
      if (top && key === 'fields' && typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
        out[key] = Object.fromEntries(Object.entries(inner as Record<string, unknown>).filter(([id]) => !hiddenIds.has(id) && !hidden.has(id)));
        continue;
      }
      out[key] = walk(inner, false);
    }
    return out;
  };
  return walk(snapshot, true) as T;
}

export const SHARED_FIELDS = ['ownerId', 'followerIds', 'tags', 'createdAt'] as const;

export function standardFields(kind: string): string[] {
  return [...SHARED_FIELDS, ...Object.keys(kindSpec(kind).columns ?? {})];
}

const tables = new WeakMap<ClientBase, Map<string, boolean>>();

export async function typedTable(db: ClientBase, kind: string): Promise<string | null> {
  const table = kindSpec(kind).table;
  if (table === undefined) return null;
  let known = tables.get(db);
  if (!known) tables.set(db, (known = new Map<string, boolean>()));
  let exists = known.get(table);
  if (exists === undefined) {
    const { rows } = await db.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [table.includes('.') ? table : `public.${table}`]);
    exists = rows[0]?.found ?? false;
    known.set(table, exists);
  }
  return exists ? table : null;
}

export async function recordNames(db: ClientBase, subAccountId: string, ids: readonly string[], seenBy?: RecordVisibility): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (ids.length === 0) return names;
  const { rows } = await db.query<{ id: string; kind: string; account_id: string }>(
    'SELECT id, kind, account_id FROM records WHERE sub_account_id = $1 AND id = ANY ($2::uuid[])',
    [subAccountId, ids],
  );
  const byKind = new Map<string, string[]>();
  for (const row of rows) byKind.set(row.kind, [...(byKind.get(row.kind) ?? []), row.id]);
  const accountId = rows[0]?.account_id;
  for (const [kind, kindIds] of byKind) {
    const place = accountId === undefined ? null : { subAccountId, accountId };
    const spec = place === null ? kindSpec(kind) : await resolveKind(db, place, kind);
    const defs = seenBy === undefined || place === null ? [] : await loadFields(db, place, kind);
    const hidden = seenBy === undefined ? null : place === null ? 'all' : hiddenKeys(defs, seenBy);
    const hides = (field: string | undefined) => hidden === 'all' || (hidden !== null && field !== undefined && hidden.has(field));
    const nameField = spec.nameFieldId === undefined ? undefined : defs.find((d) => d.id === spec.nameFieldId)?.key;
    const nameHidden = hidden === 'all' || hides(nameField);
    if (spec.stateName !== undefined && !nameHidden) {
      const named = await db.query<{ id: string; name: string | null }>(
        `SELECT s.record_id AS id, ${spec.stateName} AS name FROM record_state s WHERE s.sub_account_id = $1 AND s.record_id = ANY ($2::uuid[])`,
        [subAccountId, kindIds],
      );
      for (const row of named.rows) if (row.name) names.set(row.id, row.name);
    }
    const table = await typedTable(db, kind);
    if (table !== null && spec.name !== undefined) {
      const parts = spec.nameParts;
      if (parts !== undefined && parts.some((part) => part.some((field) => hides(field)))) {
        for (const [id, name] of await visibleNames(db, table, spec, subAccountId, kindIds, parts, hides)) names.set(id, name);
      } else {
        const named = await db.query<{ id: string; name: string | null }>(
          `SELECT t.id, ${spec.name} AS name FROM ${table} t WHERE t.sub_account_id = $1 AND t.id = ANY ($2::uuid[])`,
          [subAccountId, kindIds],
        );
        for (const row of named.rows) if (row.name) names.set(row.id, row.name);
      }
    }
    for (const id of kindIds) if (!names.has(id)) names.set(id, `this ${spec.word}`);
  }
  return names;
}

async function visibleNames(
  db: ClientBase,
  table: string,
  spec: KindSpec,
  subAccountId: string,
  ids: readonly string[],
  parts: readonly (readonly string[])[],
  hides: (field: string) => boolean,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const fields = [...new Set(parts.flat())].filter((field) => !hides(field) && /^[a-z_][a-z0-9_]*$/.test(own(spec.columns, field) ?? ''));
  if (fields.length === 0) return out;
  const { rows } = await db.query<Record<string, unknown> & { id: string }>(
    `SELECT t.id${fields.map((field, i) => `, t.${own(spec.columns, field) ?? ''} AS f${i}`).join('')} FROM ${table} t WHERE t.sub_account_id = $1 AND t.id = ANY ($2::uuid[])`,
    [subAccountId, [...ids]],
  );
  for (const row of rows) {
    const value = (field: string): string => {
      const at = fields.indexOf(field);
      const found = at < 0 ? undefined : row[`f${at}`];
      return typeof found === 'string' ? found : '';
    };
    for (const part of parts) {
      const name = part.map(value).join(' ').trim();
      if (name !== '') {
        out.set(row.id, name);
        break;
      }
    }
  }
  return out;
}

export async function standardValues(
  db: ClientBase,
  place: { subAccountId: string; accountId: string },
  kind: string,
  ids: readonly string[],
  fields: readonly string[],
  options: { trash?: boolean } = {},
): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  const spec = kindSpec(kind);
  const columns = { ...spec.readable, ...spec.columns };
  const table = await typedTable(db, kind);
  if (ids.length === 0 || table === null) return out;
  const wanted = fields.filter((field) => own(columns, field) !== undefined);
  const select = wanted
    .map((field, i) => {
      const column = own(columns, field) ?? '';
      return `, ${column.startsWith('(') ? column : `tt.${column}`} AS f${i}`;
    })
    .join('');
  const { rows } = await db.query<Record<string, unknown> & { id: string }>(
    `SELECT tt.id${select}
       FROM ${table} tt JOIN records r ON r.sub_account_id = tt.sub_account_id AND r.account_id = tt.account_id AND r.id = tt.id
      WHERE tt.sub_account_id = $1 AND tt.account_id = $2 AND tt.id = ANY ($3::uuid[]) AND r.kind = $4${options.trash === true ? '' : ' AND r.deleted_at IS NULL'}`,
    [place.subAccountId, place.accountId, [...ids], kind],
  );
  for (const row of rows) out.set(row.id, Object.fromEntries(wanted.map((field, i) => [field, row[`f${i}`] ?? null])));
  return out;
}

export async function recordsWith(
  db: ClientBase,
  place: { subAccountId: string; accountId: string },
  kind: string,
  field: string,
  value: string,
): Promise<string[]> {
  const column = own(kindSpec(kind).columns, field);
  const table = await typedTable(db, kind);
  if (column === undefined || table === null) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT tt.id FROM ${table} tt JOIN records r ON r.sub_account_id = tt.sub_account_id AND r.account_id = tt.account_id AND r.id = tt.id
      WHERE tt.sub_account_id = $1 AND tt.account_id = $2 AND r.kind = $3 AND r.deleted_at IS NULL AND ${column.startsWith('(') ? `(${column})::text` : `tt.${column}`} = $4
      ORDER BY r.created_at, tt.id`,
    [place.subAccountId, place.accountId, kind, value],
  );
  return rows.map((row) => row.id);
}
