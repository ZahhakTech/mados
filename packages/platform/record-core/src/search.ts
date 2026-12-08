// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from '@mados/shared';
import type { RecordVisibility } from '@mados/tools';
import type { ClientBase } from 'pg';
import { indexTypeOf } from './fields.ts';
import { filterEnv, queryRecords, type FilterEnv } from './filter.ts';
import { rows, type Place } from './util.ts';

export interface RecordDocument {
  id: string;
  kind: string;
  sub: string;
  acct: string;
  seers: string[];
  [attribute: string]: unknown;
}

interface Searched {
  field: string;
  attribute: string;
  column?: string;
  list?: string;
  customId?: string;
  phone: boolean;
  starts: boolean;
}

function searched(env: FilterEnv): Searched[] {
  const spec = env.spec;
  const notText = new Set([...(spec.numberColumns ?? []), ...(spec.booleanColumns ?? []), ...(spec.timeColumns ?? []), ...(spec.dateColumns ?? []), ...(spec.arrayColumns ?? [])]);
  const out: Searched[] = [];
  if (env.table !== null) {
    for (const [field, column] of Object.entries(spec.columns ?? {})) {
      if (notText.has(field) || env.hidden.has(field) || field === 'type' || field.endsWith('Id') || column.startsWith('(')) continue;
      const list = own(spec.listColumns, field);
      out.push({ field, attribute: `f_${field}`, column: `tt.${column}`, ...(list === undefined ? {} : { list: `tt.${list}` }), phone: field === 'phone', starts: own(spec.folded, field) !== undefined });
    }
  }
  for (const def of env.defs) {
    if (def.deletedAt !== null || env.hidden.has(def.key) || indexTypeOf(def.type) !== 'text') continue;
    out.push({ field: def.key, attribute: `c_${def.id.replaceAll('-', '')}`, customId: def.id, phone: def.type === 'phone', starts: false });
  }
  return out;
}

export function searchAttributes(env: FilterEnv): string[] {
  return searched(env).flatMap((s) => (s.starts ? [s.attribute, `p_${s.field}`] : [s.attribute]));
}

async function valuesOf(db: ClientBase, env: FilterEnv, ids: readonly string[], fields: readonly Searched[]): Promise<Map<string, Map<string, string[]>>> {
  const out = new Map<string, Map<string, string[]>>(ids.map((id) => [id, new Map()]));
  const add = (id: string, attribute: string, value: unknown) => {
    if (typeof value !== 'string' || value === '') return;
    const byAttribute = out.get(id);
    const list = byAttribute?.get(attribute) ?? [];
    if (!list.includes(value)) list.push(value);
    byAttribute?.set(attribute, list);
  };
  if (ids.length === 0) return out;
  const base = [env.place.subAccountId, env.place.accountId, [...ids]];
  const typed = fields.filter((s) => s.column !== undefined);
  if (typed.length > 0 && env.table !== null) {
    const columns = typed.map((s, i) => `${s.column}::text AS c${i}, ${s.list ?? 'NULL::jsonb'} AS l${i}`).join(', ');
    const found = await rows<Record<string, unknown>>(db, `SELECT tt.id, ${columns} FROM ${env.table} tt WHERE tt.sub_account_id = $1 AND tt.account_id = $2 AND tt.id = ANY ($3::uuid[])`, base);
    for (const row of found) {
      const id = String(row['id']);
      typed.forEach((s, i) => {
        add(id, s.attribute, row[`c${i}`]);
        const list = row[`l${i}`];
        if (Array.isArray(list)) for (const item of list) add(id, s.attribute, (item as { value?: unknown } | null)?.value);
      });
    }
  }
  const custom = fields.filter((s) => s.customId !== undefined);
  if (custom.length > 0) {
    const attributeOf = new Map(custom.map((s) => [s.customId, s.attribute]));
    const found = await rows<{ id: string; field: string; v: string | null }>(
      db,
      `SELECT record_id AS id, field_id AS field, value_text AS v FROM custom_field_index
       WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) AND field_id = ANY ($4::uuid[]) ORDER BY record_id, position`,
      [...base, custom.map((s) => s.customId)],
    );
    for (const row of found) add(row.id, attributeOf.get(row.field) ?? '', row.v);
  }
  return out;
}

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const wordsOf = (text: string) => fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const digitsOf = (text: string) => text.replace(/\D/g, '');

function phoneTokens(value: string): string[] {
  const digits = digitsOf(value);
  const out = [digits];
  for (let i = 1; digits.length - i >= 7; i++) out.push(digits.slice(i));
  return out;
}

function startsOf(values: readonly string[]): string[] {
  const out = new Set<string>();
  for (const word of values.flatMap(wordsOf)) for (let n = 3; n < word.length; n++) out.add(word.slice(0, n));
  return [...out];
}

export async function hiddenAnywhere(db: ClientBase, place: Place): Promise<string[]> {
  const found = await rows<{ key: string }>(
    db,
    `SELECT DISTINCT unnest(hidden_fields) AS key FROM roles
     WHERE account_id = $1 AND (sub_account_id IS NULL OR sub_account_id = $2) AND deleted_at IS NULL ORDER BY 1`,
    [place.accountId, place.subAccountId],
  );
  return found.map((r) => r.key);
}

export async function recordDocuments(db: ClientBase, place: Place, kind: string, ids: readonly string[], hidden: readonly string[] = []): Promise<RecordDocument[]> {
  const live = (
    await rows<{ id: string }>(db, 'SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3 AND id = ANY ($4::uuid[]) AND deleted_at IS NULL', [
      place.subAccountId,
      place.accountId,
      kind,
      [...ids],
    ])
  ).map((r) => r.id);
  if (live.length === 0) return [];
  const env = await filterEnv(db, place, kind, { viewerId: null, onlyAssigned: false, hiddenFields: hidden }, { linked: false });
  const fields = searched(env);
  const values = await valuesOf(db, env, live, fields);
  const seers = new Map<string, string[]>(live.map((id) => [id, []]));
  const base = [place.subAccountId, place.accountId, live];
  for (const row of await rows<{ id: string; u: string }>(
    db,
    `SELECT record_id AS id, owner_id AS u FROM record_state WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) AND owner_id IS NOT NULL
     UNION ALL SELECT record_id, user_id FROM record_followers WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[])`,
    base,
  )) {
    seers.get(row.id)?.push(row.u);
  }
  return live.map((id) => {
    const doc: RecordDocument = { id, kind, sub: place.subAccountId, acct: place.accountId, seers: seers.get(id) ?? [] };
    const byAttribute = values.get(id);
    for (const s of fields) {
      const found = byAttribute?.get(s.attribute) ?? [];
      if (found.length === 0) continue;
      doc[s.attribute] = s.phone ? found.flatMap(phoneTokens) : found;
      if (s.starts) doc[`p_${s.field}`] = startsOf(found);
    }
    return doc;
  });
}

export function phoneQuery(q: string): string | null {
  if (!/^[\d\s\-().+/]+$/.test(q)) return null;
  const digits = digitsOf(q).replace(/^0+/, '');
  return digits.length >= 3 ? digits : null;
}

const typosFor = (word: string) => (word.length >= 9 ? 2 : word.length >= 5 ? 1 : 0);

function within(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost);
      current.push(value);
      best = Math.min(best, value);
    }
    if (best > max) return false;
    previous = current;
  }
  return (previous[b.length] ?? max + 1) <= max;
}

function wordMatches(query: string, word: string): boolean {
  if (word.startsWith(query)) return true;
  const typos = typosFor(query);
  return typos > 0 && (within(query, word, typos) || within(query, word.slice(0, query.length), typos));
}

export function valuesMatch(q: string, values: readonly string[]): boolean {
  const phone = phoneQuery(q);
  if (phone !== null && values.some((v) => digitsOf(v).includes(phone))) return true;
  const words = values.flatMap(wordsOf);
  return wordsOf(q).every((query) => words.some((word) => wordMatches(query, word)));
}

export async function recheckRecords(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, q: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const seen = new Set((await queryRecords(db, env, visibility, { ids, limit: ids.length, uncounted: true })).ids);
  const open = ids.filter((id) => seen.has(id));
  const fields = searched(env);
  const values = await valuesOf(db, env, open, fields);
  return open.filter((id) => valuesMatch(q, [...(values.get(id)?.values() ?? [])].flat()));
}

export async function hiddenFieldMatches(db: ClientBase, env: FilterEnv, q: string, hidden: ReadonlySet<string>, limit: number): Promise<string[]> {
  const spec = env.spec;
  const names = searched(env)
    .filter((s) => hidden.has(s.field))
    .flatMap((s) => (s.customId !== undefined ? [{ name: `field:${s.customId}`, phone: s.phone }] : (spec.searched ?? []).includes(s.field) ? [{ name: `${env.kind}:${s.field}`, phone: s.phone }] : []));
  if (names.length === 0) return [];
  const visibility = env.visibility;
  const viewer = visibility.onlyAssigned && env.sight?.owned === undefined ? (visibility.viewerId ?? '00000000-0000-0000-0000-000000000000') : null;
  const out = new Set<string>();
  for (const { name, phone } of names) {
    const text = phone ? (phoneQuery(q) ?? q) : q;
    const found = await rows<{ id: string }>(db, 'SELECT x AS id FROM search_contains($1::uuid, $2, $3, $4::uuid, $5::text[], $6) x', [
      env.place.subAccountId,
      name,
      text,
      viewer,
      [...env.hidden],
      limit,
    ]);
    for (const row of found) out.add(row.id);
  }
  return [...out];
}
