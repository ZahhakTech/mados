// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { own } from '@mados/shared';
import { MoneyError, microsOfAmount } from '@mados/shared/money';
import { ToolError, modelCall, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { hiddenKeys, indexTypeOf, loadFields, type FieldDef, type IndexType } from './fields.ts';
import type { ListAfter, ListPosition } from './cursor.ts';
import { hooksOf, kindSightOf, type DefinedField, type KindSight } from './hooks.ts';
import { KINDS, recordNames, resolveKind, SHARED_FIELDS, typedTable, type BesideField, type KindSpec } from './kinds.ts';
import { escapeLike, invalid, rows, type Place } from './util.ts';

export const OPERATORS = ['is', 'is_not', 'contains', 'starts_with', 'empty', 'not_empty', 'more_than', 'less_than', 'between', 'before', 'after', 'in_last_days'] as const;
export type Operator = (typeof OPERATORS)[number];

export interface Condition {
  field: string;
  op: Operator;
  value?: unknown;
}
export type Filter = Condition | { all: Filter[] } | { any: Filter[] };

export interface Sort {
  field: string;
  direction: 'asc' | 'desc';
}

export interface FilterEnv {
  place: Place;
  kind: string;
  defs: readonly FieldDef[];
  hidden: ReadonlySet<string>;
  table: string | null;
  spec: KindSpec;
  visibility: RecordVisibility;
  sight?: KindSight;
  linked?: ReadonlyMap<string, LinkedTarget>;
  labelKinds?: readonly { id: string; from: string; to: string }[];
  byModel?: true;
  self?: true;
  defined?: readonly DefinedFor[];
}

export interface DefinedFor extends DefinedField {
  usable: ReadonlyMap<string, Filter>;
  unread: ReadonlySet<string>;
}

export interface LinkedTarget {
  name: string;
  env: FilterEnv;
  labels: { id: string; side: 'from' | 'to' | 'either' }[] | null;
  primary?: true;
}

interface LabelRow {
  id: string;
  name: string;
  other_name: string;
  from_kind: string;
  to_kind: string;
}

async function plainEnv(db: ClientBase, place: Place, kind: string, visibility: RecordVisibility, defs: FieldDef[], context: ToolContext | null): Promise<FilterEnv> {
  const live = defs.filter((d) => d.deletedAt === null);
  const env: FilterEnv = { place, kind, defs, hidden: hiddenKeys(live, visibility), table: await typedTable(db, kind), spec: await resolveKind(db, place, kind), visibility };
  if (context !== null) {
    env.sight = await kindSightOf(context, place, kind);
    if (modelCall(context.surface, context.tenant.principal.kind)) env.byModel = true;
  }
  return env;
}

export function savedFilterEnv(env: FilterEnv): FilterEnv {
  const saved = { ...env };
  delete saved.byModel;
  return saved;
}

export async function filterEnv(db: ClientBase, place: Place, kind: string, reader: RecordVisibility | ToolContext, options: { linked?: boolean } = {}): Promise<FilterEnv> {
  const context = 'tenant' in reader ? reader : null;
  const visibility = context === null ? (reader as RecordVisibility) : context.visibility;
  const all = await loadFields(db, place, null, { deleted: true });
  const defsOf = (k: string) => all.filter((d) => d.kind === k);
  const env = await plainEnv(db, place, kind, visibility, defsOf(kind), context);
  if (options.linked === false) return withDefined(db, env);
  const every = await rows<LabelRow & { deleted: boolean }>(
    db,
    `SELECT id, name, other_name, from_kind, to_kind, deleted_at IS NOT NULL AS deleted FROM link_labels
     WHERE sub_account_id = $1 AND account_id = $2 AND (from_kind = $3 OR to_kind = $3) ORDER BY id`,
    [place.subAccountId, place.accountId, kind],
  );
  const labels = every.filter((label) => !label.deleted);
  const envs = new Map<string, FilterEnv>();
  const envOf = async (k: string) => {
    let found = envs.get(k);
    if (!found) envs.set(k, (found = await plainEnv(db, place, k, visibility, defsOf(k), context)));
    return found;
  };
  const linked = new Map<string, LinkedTarget>();
  for (const k of Object.keys(KINDS)) linked.set(k, { name: k, env: await envOf(k), labels: null });
  for (const k of Object.keys(KINDS)) linked.set(`primary-${k}`, { name: `primary-${k}`, env: await envOf(k), labels: null, primary: true });
  for (const label of labels) {
    for (const side of ['from', 'to'] as const) {
      if ((side === 'from' ? label.from_kind : label.to_kind) !== kind) continue;
      const other = side === 'from' ? label.to_kind : label.from_kind;
      const otherEnv = await envOf(other);
      const key = otherEnv.spec.key;
      if (key !== undefined && !linked.has(key)) linked.set(key, { name: key, env: otherEnv, labels: null });
      const seen = (side === 'from' ? label.other_name : label.name).toLowerCase();
      const both = label.from_kind === label.to_kind;
      const target = linked.get(seen);
      if (target && target.labels !== null && target.env.kind === other) target.labels.push({ id: label.id, side: both ? 'either' : side });
      else if (!target) linked.set(seen, { name: seen, env: otherEnv, labels: [{ id: label.id, side: both ? 'either' : side }] });
    }
  }
  return withDefined(db, { ...env, linked, labelKinds: every.map((label) => ({ id: label.id, from: label.from_kind, to: label.to_kind })) });
}

function ruleEnv(env: FilterEnv): FilterEnv {
  const plain = savedFilterEnv(env);
  delete plain.defined;
  return plain;
}

async function withDefined(db: ClientBase, env: FilterEnv): Promise<FilterEnv> {
  const fields = (await hooksOf(env.kind)?.defined?.(db, env.place)) ?? [];
  if (fields.length === 0) return env;
  const inner = ruleEnv(env);
  const defined = fields.map((field): DefinedFor => {
    const usable = new Map<string, Filter>();
    const unread = new Set<string>();
    for (const [id, rule] of field.rules) {
      try {
        if (checkFields(inner, rule, [], []).length === 0) usable.set(id, rule);
        else unread.add(id);
      } catch {
        unread.add(id);
      }
    }
    return { ...field, usable, unread };
  });
  return { ...env, defined };
}

function definedField(env: FilterEnv, name: string): DefinedFor | undefined {
  return env.defined?.find((d) => d.field === name);
}

function definedIds(condition: Condition): string[] {
  const value = condition.value;
  return (Array.isArray(value) ? value : [value]).map((v) => (typeof v === 'string' ? v : ''));
}

function definedKnown(field: DefinedFor, condition: Condition): boolean {
  if (condition.op === 'empty' || condition.op === 'not_empty') return true;
  return definedIds(condition).every((id) => field.usable.has(id) || field.unread.has(id));
}

type FieldRef =
  | { type: 'owner' }
  | { type: 'followers' }
  | { type: 'tags' }
  | { type: 'created' }
  | { type: 'typed'; column: string; list?: string }
  | { type: 'custom'; def: FieldDef }
  | { type: 'broken' }
  | { type: 'linked'; target: LinkedTarget; field: string; inner: FieldRef | null };

const LINKED = /^linked\.([^.]+)\.(.+)$/;

export function isLinkedField(name: string): boolean {
  return LINKED.test(name);
}

export function resolveField(env: FilterEnv, name: string, path: string): FieldRef {
  if (env.hidden.has(name)) throw noSuchField(env, name, path);
  const defined = env.defined?.find((d) => d.field === name || d.column === name);
  if (defined) {
    throw invalid(
      path,
      defined.field === name
        ? `${name} only filters: a condition on it names a ${defined.noun} by id.${defined.column === undefined ? '' : ` Ask for the column ${defined.column} to read each Record's.`}`
        : `${name} is a column only. Filter with { "field": "${defined.field}", "op": "is", "value": "<id>" }.`,
    );
  }
  const linked = LINKED.exec(name);
  if (linked && env.linked) {
    const [, via = '', field = ''] = linked;
    const target = env.linked.get(via.toLowerCase());
    if (!target) throw invalid(path, `There is no linked kind or link label "${via}".`);
    if (field === 'name') {
      try {
        return { type: 'linked', target, field, inner: resolveField(target.env, field, path) };
      } catch {
        return { type: 'linked', target, field, inner: null };
      }
    }
    return { type: 'linked', target, field, inner: resolveField(target.env, field, path) };
  }
  switch (name) {
    case 'ownerId':
      return { type: 'owner' };
    case 'followerIds':
      return { type: 'followers' };
    case 'tags':
      return { type: 'tags' };
    case 'createdAt':
      return { type: 'created' };
  }
  const column = own(env.spec.columns, name);
  const list = own(env.spec.listColumns, name);
  if (column !== undefined) return list === undefined ? { type: 'typed', column } : { type: 'typed', column, list };
  const live = env.defs.find((d) => d.key === name && d.deletedAt === null);
  if (live) return { type: 'custom', def: live };
  if (env.defs.some((d) => d.key === name)) return { type: 'broken' };
  throw noSuchField(env, name, path);
}

const FIELDS_NAMED = 40;

function noSuchField(env: FilterEnv, name: string, path: string): ToolError {
  const fields = [
    ...Object.keys(env.spec.columns ?? {}),
    ...SHARED_FIELDS,
    ...env.defs.filter((d) => d.deletedAt === null).map((d) => d.key),
    ...(env.defined ?? []).map((d) => d.field),
  ].filter((key, i, all) => !env.hidden.has(key) && all.indexOf(key) === i);
  const named = fields.slice(0, FIELDS_NAMED).join(', ');
  const more = fields.length > FIELDS_NAMED ? ` and ${fields.length - FIELDS_NAMED} more` : '';
  const linked = env.linked ? ', or linked.<kind>.<field> for a linked Record' : '';
  return invalid(path, `There is no field "${name}". The fields are: ${named}${more}${linked}.`);
}

export function checkFields(env: FilterEnv, filter: Filter | null, columns: readonly string[], sort: readonly Sort[], path = 'filter'): string[] {
  const broken: string[] = [];
  const visit = (f: Filter, path: string) => {
    if ('all' in f) f.all.forEach((g, i) => visit(g, `${path}.all.${i}`));
    else if ('any' in f) f.any.forEach((g, i) => visit(g, `${path}.any.${i}`));
    else {
      const defined = definedField(env, f.field);
      if (defined) {
        if (!definedKnown(defined, f)) broken.push(f.field);
      } else if (isBroken(resolveField(env, f.field, `${path}.field`))) broken.push(f.field);
      else refuseBareMoney(env, f, path);
    }
  };
  if (filter) visit(filter, path);
  columns.forEach((c, i) => {
    if (env.defined?.some((d) => d.column === c)) return;
    if (isBroken(resolveField(env, c, `columns.${i}`))) broken.push(c);
  });
  sort.forEach((s, i) => {
    if (isBroken(resolveField(env, s.field, `sort.${i}.field`))) broken.push(s.field);
  });
  return [...new Set(broken)];
}

function isBroken(ref: FieldRef): boolean {
  return ref.type === 'broken' || (ref.type === 'linked' && ref.inner?.type === 'broken');
}

const TEXT_OPS: readonly Operator[] = ['is', 'is_not', 'contains', 'starts_with', 'empty', 'not_empty'];
const NUMBER_OPS: readonly Operator[] = ['is', 'is_not', 'more_than', 'less_than', 'between', 'empty', 'not_empty'];
const DATE_OPS: readonly Operator[] = ['is', 'before', 'after', 'between', 'in_last_days', 'empty', 'not_empty'];
const BOOLEAN_OPS: readonly Operator[] = ['is', 'is_not', 'empty', 'not_empty'];
const ID_OPS: readonly Operator[] = ['is', 'is_not', 'empty', 'not_empty'];
const INDEX_OPS: Readonly<Record<IndexType, readonly Operator[]>> = { text: TEXT_OPS, number: NUMBER_OPS, date: DATE_OPS, boolean: BOOLEAN_OPS };

export function operatorsFor(env: FilterEnv, name: string, path = 'filter.field'): readonly Operator[] {
  if (definedField(env, name)) return ID_OPS;
  const ref = resolveField(env, name, path);
  switch (ref.type) {
    case 'owner':
    case 'followers':
      return ID_OPS;
    case 'tags':
      return TEXT_OPS;
    case 'created':
      return DATE_OPS;
    case 'typed': {
      const spec = env.spec;
      if ((spec.numberColumns ?? []).includes(name)) return NUMBER_OPS;
      if ((spec.booleanColumns ?? []).includes(name)) return BOOLEAN_OPS;
      if ((spec.arrayColumns ?? []).includes(name)) return ID_OPS;
      return (spec.dateColumns ?? []).includes(name) || (spec.timeColumns ?? []).includes(name) ? DATE_OPS : TEXT_OPS;
    }
    case 'custom':
      return INDEX_OPS[indexTypeOf(ref.def.type)];
    case 'broken':
      return OPERATORS;
    case 'linked':
      if (ref.inner === null) {
        if (linkedNameExpression(ref.target.env) !== null) return TEXT_OPS;
        throw invalid(path, `Filters cannot use ${name}; it is a column only. Filter on one of the linked Record's fields instead.`);
      }
      return operatorsFor(ref.target.env, ref.field, path);
  }
}

export function checkOperators(env: FilterEnv, filter: Filter | null, path = 'filter'): void {
  if (!filter) return;
  if ('all' in filter) {
    filter.all.forEach((f, i) => checkOperators(env, f, `${path}.all.${i}`));
    return;
  }
  if ('any' in filter) {
    filter.any.forEach((f, i) => checkOperators(env, f, `${path}.any.${i}`));
    return;
  }
  const allowed = operatorsFor(env, filter.field, `${path}.field`);
  if (!allowed.includes(filter.op)) {
    throw invalid(`${path}.op`, `The field ${filter.field} does not allow "${filter.op}". Its operators are: ${allowed.join(', ')}.`);
  }
  if (filter.op === 'empty' || filter.op === 'not_empty') return;
  const value = filter.value;
  const blank = value === undefined || value === null || (typeof value === 'string' && value.trim() === '') || (Array.isArray(value) && value.length === 0);
  if (blank) throw invalid(`${path}.value`, `"${filter.op}" on ${filter.field} needs a value to compare with.`);
  const defined = definedField(env, filter.field);
  if (defined) {
    const unknown = definedIds(filter).find((id) => !defined.usable.has(id) && !defined.unread.has(id) && defined.gone?.has(id) !== true);
    if (unknown === undefined) return;
    const message = `There is no ${defined.noun} ${unknown === '' ? 'by that value: name one by its id' : unknown}.`;
    throw new ToolError({ code: 'invalid_input', message, fields: [{ path: `${path}.value`, message }], next: defined.next });
  }
  refuseBareMoney(env, filter, path);
}

function isMoneyField(env: FilterEnv, name: string, path: string): boolean {
  const ref = resolveField(env, name, path);
  if (ref.type === 'typed') return (env.spec.moneyColumns ?? []).includes(name);
  return ref.type === 'linked' && ref.inner?.type === 'typed' && (ref.target.env.spec.moneyColumns ?? []).includes(ref.field);
}

function bareNumber(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(bareNumber);
  return typeof value === 'number' || (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)));
}

export const MONEY_FILTER_VALUE = 'Money (an Opportunity\'s value, a Product\'s price) is { "amount": 5000 }, never a bare number.';

function refuseBareMoney(env: FilterEnv, condition: Condition, path: string): void {
  if (env.byModel !== true || condition.op === 'empty' || condition.op === 'not_empty' || !bareNumber(condition.value)) return;
  if (definedField(env, condition.field)) return;
  if (!isMoneyField(env, condition.field, `${path}.field`)) return;
  const range = condition.op === 'between';
  const value = range ? '[{ "amount": 1000 }, { "amount": 10000 }]' : '{ "amount": 5000 }';
  const message = range
    ? `${condition.field} is money, so bare numbers are not taken: send the two ends as ${value} for 1,000 to 10,000 in the currency's own unit, or each as { "amountMicros": ... }.`
    : `${condition.field} is money, so a bare number is not taken: send ${value} for 5,000 in the currency's own unit, or { "amountMicros": 5000000000 }.`;
  throw new ToolError({ code: 'invalid_input', message, fields: [{ path: `${path}.value`, message }], next: `Send the value as { "amount": <number> } in the currency's own unit${range ? ', one for each end' : ''}, e.g. { "field": "${condition.field}", "op": "${condition.op}", "value": ${value} }.` });
}

export function filterFields(filter: Filter | null): string[] {
  if (!filter) return [];
  if ('all' in filter) return filter.all.flatMap(filterFields);
  if ('any' in filter) return filter.any.flatMap(filterFields);
  return [filter.field];
}

class Sql {
  readonly params: unknown[];
  constructor(params: unknown[]) {
    this.params = params;
  }
  p(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }
}

const hasRun = (text: string) => /[\p{L}\p{N}]{3}/u.test(text);

type ValueKind = 'text' | 'number' | 'date' | 'boolean' | 'uuid';

function moneyFilterValue(value: unknown, path: string): unknown {
  if (Array.isArray(value)) return value.map((item) => moneyFilterValue(item, path));
  const units = (amount: number, currency: string | null): number => {
    try {
      return microsOfAmount(amount, currency, path);
    } catch (error) {
      if (error instanceof MoneyError) throw invalid(path, error.message);
      throw error;
    }
  };
  if (value !== null && typeof value === 'object') {
    const money = value as { amountMicros?: unknown; amount?: unknown; currency?: unknown };
    if (typeof money.amountMicros === 'number') return money.amountMicros;
    if (typeof money.amount === 'number') return units(money.amount, typeof money.currency === 'string' ? money.currency : null);
  }
  return value;
}

function valueOf(kind: ValueKind, value: unknown, path: string): unknown {
  const bad = () => invalid(path, `This condition needs ${kind === 'number' ? 'a number' : kind === 'date' ? 'a date' : kind === 'boolean' ? 'true or false' : kind === 'uuid' ? 'an id' : 'a value'}.`);
  switch (kind) {
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
      if (!Number.isFinite(n)) throw bad();
      return n;
    }
    case 'date':
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw bad();
      return value;
    case 'boolean':
      if (typeof value !== 'boolean') throw bad();
      return value;
    case 'uuid':
      if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw bad();
      return value;
    case 'text':
      if (typeof value !== 'string' && typeof value !== 'number') throw bad();
      return String(value);
  }
}

const CAST: Record<ValueKind, string> = { text: 'text', number: 'numeric', date: 'date', boolean: 'boolean', uuid: 'uuid' };

function compare(sql: Sql, c: string, kind: ValueKind, condition: Condition, path: string): string {
  const v = (value: unknown = condition.value) => `${sql.p(valueOf(kind, value, `${path}.value`))}::${CAST[kind]}`;
  switch (condition.op) {
    case 'is':
    case 'is_not':
      if (Array.isArray(condition.value)) {
        const list = condition.value.map((x) => valueOf(kind, x, `${path}.value`));
        return kind === 'text' ? `lower(${c}) = ANY (${sql.p(list.map((x) => String(x).toLowerCase()))}::text[])` : `${c} = ANY (${sql.p(list)}::${CAST[kind]}[])`;
      }
      return kind === 'text' ? `lower(${c}) = lower(${v()})` : `${c} = ${v()}`;
    case 'contains': {
      const t = kind === 'text' ? c : `(${c})::text`;
      const text = String(valueOf('text', condition.value, `${path}.value`));
      return hasRun(text) ? `${t} ILIKE ${sql.p(`%${escapeLike(text)}%`)} ESCAPE '\\'` : `strpos(lower(${t}), lower(${sql.p(text)})) > 0`;
    }
    case 'starts_with':
      return `lower(${kind === 'text' ? c : `(${c})::text`}) ^@ lower(${sql.p(String(valueOf('text', condition.value, `${path}.value`)))})`;
    case 'more_than':
    case 'after':
      return `${c} > ${v()}`;
    case 'less_than':
    case 'before':
      return `${c} < ${v()}`;
    case 'between': {
      const range = condition.value;
      if (!Array.isArray(range) || range.length !== 2) throw invalid(`${path}.value`, 'Between needs two values, such as [10, 20].');
      return `${c} BETWEEN ${v(range[0])} AND ${v(range[1])}`;
    }
    case 'in_last_days': {
      const days = valueOf('number', condition.value, `${path}.value`);
      return `${c} >= now() - make_interval(days => ${sql.p(Math.ceil(days as number))}::int)`;
    }
    case 'empty':
    case 'not_empty':
      return 'true';
  }
}

function foldedMatch(sql: Sql, c: string, condition: Condition, path: string): string {
  const text = (value: unknown) => String(valueOf('text', value, `${path}.value`));
  switch (condition.op) {
    case 'is':
    case 'is_not':
      if (Array.isArray(condition.value)) return `${c} = ANY (ARRAY(SELECT lower(x) FROM unnest(${sql.p(condition.value.map(text))}::text[]) x))`;
      return `${c} = lower(${sql.p(text(condition.value))}::text)`;
    case 'starts_with':
      return `${c} ^@ lower(${sql.p(text(condition.value))}::text)`;
    case 'contains': {
      const value = text(condition.value);
      return hasRun(value) ? `${c} LIKE ('%' || lower(${sql.p(escapeLike(value))}::text) || '%') ESCAPE '\\'` : `strpos(${c}, lower(${sql.p(value)}::text)) > 0`;
    }
    default:
      return compare(sql, c, 'text', condition, path);
  }
}

function existence(condition: Condition, exists: (match: string) => string, match: string): string {
  switch (condition.op) {
    case 'empty':
      return `NOT ${exists('true')}`;
    case 'not_empty':
      return exists('true');
    case 'is_not':
      return `NOT ${exists(match)}`;
    default:
      return exists(match);
  }
}

function negatable(condition: Condition): Condition {
  return condition.op === 'is_not' ? { ...condition, op: 'is' } : condition;
}

function wholeMatch(sql: Sql, c: string, condition: Condition, missing: number, path: string): { match: string; holds: boolean } | null {
  const n = (value: unknown) => valueOf('number', value, `${path}.value`) as number;
  const whole = (value: number) => `${sql.p(String(Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, value))))}::bigint`;
  switch (condition.op) {
    case 'is': {
      const given = (Array.isArray(condition.value) ? condition.value : [condition.value]).map(n);
      const wholes = given.filter((v) => Number.isSafeInteger(v));
      const match = wholes.length === 0 ? 'false' : Array.isArray(condition.value) ? `${c} = ANY (${sql.p(wholes.map(String))}::bigint[])` : `${c} = ${whole(wholes[0] ?? 0)}`;
      return { match, holds: given.includes(missing) };
    }
    case 'more_than': {
      const v = n(condition.value);
      return { match: `${c} > ${whole(Math.floor(v))}`, holds: missing > v };
    }
    case 'less_than': {
      const v = n(condition.value);
      return { match: `${c} < ${whole(Math.ceil(v))}`, holds: missing < v };
    }
    case 'between': {
      const range = condition.value;
      if (!Array.isArray(range) || range.length !== 2) throw invalid(`${path}.value`, 'Between needs two values, such as [10, 20].');
      const [from, to] = [n(range[0]), n(range[1])];
      return { match: `${c} BETWEEN ${whole(Math.ceil(from))} AND ${whole(Math.floor(to))}`, holds: from <= missing && missing <= to };
    }
    default:
      return null;
  }
}

function besideCondition(sql: Sql, beside: BesideField, condition: Condition, path: string): string | null {
  if (condition.op === 'empty') return 'false';
  if (condition.op === 'not_empty') return 'true';
  const found = wholeMatch(sql, `b.${beside.value}`, negatable(condition), beside.missing, path);
  if (found === null) return null;
  const rows = (match: string) =>
    `EXISTS (SELECT 1 FROM ${beside.table} b WHERE b.sub_account_id = r.sub_account_id AND b.account_id = r.account_id AND b.${beside.record} = r.id AND ${match})`;
  const matched = found.holds ? `NOT ${rows(`NOT (${found.match})`)}` : rows(found.match);
  return condition.op === 'is_not' ? `NOT ${matched}` : matched;
}

type LinkedPlan = { ids: string[] } | { many: true };

interface ContainsPlan {
  search: string;
  ids: string[] | null;
}

interface LinkedPlans {
  map: ReadonlyMap<Condition, LinkedPlan | ContainsPlan>;
  readsAll: boolean;
}

const FEW_SEARCHED = 10_000;

const FEW_LINKED = 1_000;

function compileDefined(env: FilterEnv, sql: Sql, field: DefinedFor, condition: Condition, path: string, broken: string[]): string {
  if (!definedKnown(field, condition)) {
    broken.push(condition.field);
    return 'false';
  }
  const every = condition.op === 'empty' || condition.op === 'not_empty';
  const rules = every ? [...field.usable.values()] : definedIds(condition).flatMap((id) => field.usable.get(id) ?? []);
  const inner = ruleEnv(env);
  const any = rules.length === 0 ? 'false' : `(${rules.map((rule) => `coalesce(${compileFilter(inner, sql, rule, `${path}.value`, broken)}, false)`).join(' OR ')})`;
  return condition.op === 'is_not' || condition.op === 'empty' ? `NOT ${any}` : any;
}

function compileCondition(env: FilterEnv, sql: Sql, condition: Condition, path: string, broken: string[], plans?: LinkedPlans): string {
  const defined = definedField(env, condition.field);
  if (defined) return compileDefined(env, sql, defined, condition, path, broken);
  const ref = resolveField(env, condition.field, `${path}.field`);
  const tenant = (alias: string) => `${alias}.sub_account_id = r.sub_account_id AND ${alias}.account_id = r.account_id`;
  const positive = negatable(condition);
  switch (ref.type) {
    case 'broken':
      broken.push(condition.field);
      return 'false';
    case 'owner': {
      const owner = `(SELECT s.owner_id FROM record_state s WHERE ${tenant('s')} AND s.record_id = r.id)`;
      if (condition.op === 'empty') return `${owner} IS NULL`;
      if (condition.op === 'not_empty') return `${owner} IS NOT NULL`;
      if (condition.op === 'is_not') return `${owner} IS DISTINCT FROM ${sql.p(valueOf('uuid', condition.value, `${path}.value`))}::uuid`;
      return compare(sql, owner, 'uuid', condition, path);
    }
    case 'followers': {
      const exists = (match: string) => `EXISTS (SELECT 1 FROM record_followers f WHERE ${tenant('f')} AND f.record_id = r.id AND ${match})`;
      return existence(condition, exists, compare(sql, 'f.user_id', 'uuid', positive, path));
    }
    case 'tags': {
      const tagged = (match: string) =>
        `SELECT rt.record_id FROM record_tags rt JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.account_id = rt.account_id AND t.id = rt.tag_id
         WHERE rt.sub_account_id = $1 AND rt.account_id = $2 AND t.deleted_at IS NULL AND ${match}`;
      const match = condition.op === 'empty' || condition.op === 'not_empty' ? 'true' : compare(sql, 't.name', 'text', positive, path);
      return condition.op === 'is_not' || condition.op === 'empty' ? `NOT (r.id IN (${tagged(match)}))` : `r.id = ANY (ARRAY(${tagged(match)}))`;
    }
    case 'created':
      if (condition.op === 'empty') return 'false';
      if (condition.op === 'not_empty') return 'true';
      return compare(sql, 'r.created_at', 'date', condition, path);
    case 'typed': {
      if (env.table === null) throw invalid(`${path}.field`, `Filtering on ${condition.field} needs ${env.spec.words}, which are not built yet.`);
      const searched = plans?.map.get(condition);
      if (searched !== undefined && 'search' in searched && (searched.ids !== null || plans?.readsAll === true)) {
        const args = containsArgs(env, searched.search, String(condition.value));
        const ids =
          searched.ids !== null
            ? `${sql.p(searched.ids)}::uuid[]`
            : `ARRAY(SELECT x FROM search_contains($1::uuid, ${sql.p(args[0])}, ${sql.p(args[1])}, ${sql.p(args[2])}::uuid, ${sql.p(args[3])}::text[], NULL) x)`;
        return `r.id = ANY (${ids})`;
      }
      const beside = own(env.spec.beside, condition.field);
      const besides = beside === undefined ? null : besideCondition(sql, beside, condition, path);
      if (besides !== null) return besides;
      const column = typedColumn(ref.column);
      const exists = env.self ? (match: string) => `(${match})` : (match: string) => `EXISTS (SELECT 1 FROM ${env.table} tt WHERE ${tenant('tt')} AND tt.id = r.id AND ${match})`;
      const spec = env.spec;
      const typedKind: ValueKind | null = (spec.numberColumns ?? []).includes(condition.field)
        ? 'number'
        : (spec.booleanColumns ?? []).includes(condition.field)
          ? 'boolean'
          : (spec.timeColumns ?? []).includes(condition.field)
            ? 'date'
            : null;
      if ((spec.arrayColumns ?? []).includes(condition.field)) {
        const any = (match: string) => exists(`EXISTS (SELECT 1 FROM unnest(${column}) AS a(v) WHERE ${match})`);
        if (condition.op === 'empty') return `NOT ${any('true')}`;
        if (condition.op === 'not_empty') return any('true');
        const match = compare(sql, 'a.v', 'uuid', positive, path);
        return condition.op === 'is_not' ? `NOT ${any(match)}` : any(match);
      }
      if (typedKind !== null) {
        if (condition.op === 'empty') return `NOT ${exists(`${column} IS NOT NULL`)}`;
        if (condition.op === 'not_empty') return exists(`${column} IS NOT NULL`);
        const asked = (spec.moneyColumns ?? []).includes(condition.field) ? { ...positive, value: moneyFilterValue(positive.value, `${path}.value`) } : positive;
        const match = compare(sql, column, typedKind, asked, path);
        return condition.op === 'is_not' ? `NOT ${exists(match)}` : exists(match);
      }
      const filled = `${column} IS NOT NULL AND ${column}::text <> ''`;
      if (condition.op === 'empty') return `NOT ${exists(filled)}`;
      if (condition.op === 'not_empty') return exists(filled);
      const values = own(spec.valueTables, condition.field);
      if (values !== undefined) {
        const kind = values.kind === undefined ? '' : ` AND v.kind = ${sql.p(values.kind)}`;
        const any = (m: string) =>
          `EXISTS (SELECT 1 FROM ${values.table} v WHERE v.sub_account_id = r.sub_account_id AND v.account_id = r.account_id AND v.${values.record} = r.id${kind} AND ${m})`;
        const match = foldedMatch(sql, `(v.${values.value} COLLATE "C")`, positive, path);
        return condition.op === 'is_not' ? `NOT ${any(match)}` : any(match);
      }
      const folded = own(spec.folded, condition.field);
      if (folded !== undefined) {
        const match = foldedMatch(sql, `tt.${folded}`, positive, path);
        return condition.op === 'is_not' ? `NOT ${exists(match)}` : exists(match);
      }
      if (ref.list !== undefined) {
        const any = env.self
          ? (m: string) => `EXISTS (SELECT 1 FROM jsonb_to_recordset(tt.${ref.list}) AS lv(value text) WHERE ${m})`
          : (m: string) => `EXISTS (SELECT 1 FROM ${env.table} tt, jsonb_to_recordset(tt.${ref.list}) AS lv(value text) WHERE ${tenant('tt')} AND tt.id = r.id AND ${m})`;
        const match = compare(sql, 'lv.value', 'text', positive, path);
        return condition.op === 'is_not' ? `NOT ${any(match)}` : any(match);
      }
      const match = compare(sql, `${column}::text`, 'text', positive, path);
      return condition.op === 'is_not' ? `NOT ${exists(match)}` : exists(match);
    }
    case 'custom': {
      const def = ref.def;
      const type = indexTypeOf(def.type);
      const column = `i.value_${type}`;
      const field = sql.p(def.id);
      const exists = (match: string) =>
        `EXISTS (SELECT 1 FROM custom_field_index i WHERE i.sub_account_id = r.sub_account_id AND i.account_id = r.account_id
                 AND i.field_id = ${field}::uuid AND i.record_id = r.id AND ${match})`;
      const match = type === 'text' && condition.op !== 'empty' && condition.op !== 'not_empty' ? foldedMatch(sql, 'i.value_folded', positive, path) : compare(sql, column, type, positive, path);
      return existence(condition, exists, match);
    }
    case 'linked': {
      if (ref.inner === null && linkedNameExpression(ref.target.env) === null) throw invalid(`${path}.field`, `Filters cannot use ${condition.field}; it is a column only. Filter on one of the linked Record's fields instead.`);
      const plan = plans?.map.get(condition);
      if (plan && !('search' in plan)) return `r.id = ANY (${linkedArray(env, sql, ref.target, plan, () => linkedInner(sql, condition, ref, path, broken))})`;
      let others: string | null = null;
      const parts = linkedParts(env, sql, ref.target, (expr) => `${expr} IN (${(others ??= linkedTargets(sql, ref.target, env.visibility, linkedInner(sql, condition, ref, path, broken)))})`);
      const linked = parts.length === 0 ? 'false' : `r.id IN (${parts.join(' UNION ALL ')})`;
      return condition.op === 'is_not' || condition.op === 'empty' ? `NOT ${linked}` : linked;
    }
  }
}

function linkedInner(sql: Sql, condition: Condition, ref: Extract<FieldRef, { type: 'linked' }>, path: string, broken: string[]): string {
  const op: Operator = condition.op === 'is_not' ? 'is' : condition.op === 'empty' ? 'not_empty' : condition.op;
  const named = ref.inner === null ? linkedNameExpression(ref.target.env) : null;
  if (named !== null) {
    const target = ref.target.env;
    const match = op === 'not_empty' ? `${named} <> ''` : compare(sql, named, 'text', { ...condition, op }, path);
    return `EXISTS (SELECT 1 FROM ${target.table} t WHERE t.sub_account_id = r.sub_account_id AND t.account_id = r.account_id AND t.id = r.id AND ${match})`;
  }
  return compileCondition(ref.target.env, sql, { ...condition, field: ref.field, op }, path, broken);
}

function linkedNameExpression(env: FilterEnv): string | null {
  const parts = env.spec.nameParts?.[0];
  if (env.table === null || parts === undefined || parts.length === 0) return null;
  const columns: string[] = [];
  for (const part of parts) {
    const column = own(env.spec.columns, part);
    if (column === undefined || column.startsWith('(') || env.hidden.has(part)) return null;
    columns.push(`t.${column}`);
  }
  return `btrim(concat_ws(' ', ${columns.join(', ')}))`;
}

function linkedSides(env: FilterEnv, target: LinkedTarget): { id: string | null; side: 'from' | 'to' | 'either' }[] {
  if (target.labels !== null) return target.labels;
  if (env.labelKinds === undefined) return [{ id: null, side: 'either' }];
  const other = target.env.kind;
  const out: { id: string; side: 'from' | 'to' | 'either' }[] = [];
  for (const label of env.labelKinds) {
    if (label.from === env.kind && label.to === other) out.push({ id: label.id, side: label.from === label.to ? 'either' : 'from' });
    else if (label.to === env.kind && label.from === other) out.push({ id: label.id, side: 'to' });
  }
  return out;
}

function linkedParts(env: FilterEnv, sql: Sql, target: LinkedTarget, other: (expr: string) => string): string[] {
  const live = 'l.sub_account_id = $1 AND l.account_id = $2 AND l.deleted_at IS NULL';
  const links = linkedSides(env, target).flatMap((label) => {
    const named = label.id === null ? '' : ` AND l.label_id = ${sql.p(label.id)}::uuid`;
    const primary = (side: 'from' | 'to') => (target.primary ? ` AND l.primary_${side}` : '');
    const fromThis = () => `SELECT l.from_id FROM record_links l WHERE ${live}${named}${primary('from')} AND ${other('l.to_id')}`;
    const toThis = () => `SELECT l.to_id FROM record_links l WHERE ${live}${named}${primary('to')} AND ${other('l.from_id')}`;
    return label.side === 'from' ? [fromThis()] : label.side === 'to' ? [toThis()] : [fromThis(), toThis()];
  });
  return [...links, ...referenceParts(env, target, other)];
}

function referencesBetween(env: FilterEnv, target: LinkedTarget): { mine?: string; theirs?: string } {
  if (target.labels !== null || target.primary) return {};
  const mine = env.table === null ? undefined : own(env.spec.references, target.env.kind);
  const theirs = target.env.table === null ? undefined : own(target.env.spec.references, env.kind);
  return { ...(mine === undefined ? {} : { mine }), ...(theirs === undefined ? {} : { theirs }) };
}

function referenceParts(env: FilterEnv, target: LinkedTarget, other: (expr: string) => string): string[] {
  const { mine, theirs } = referencesBetween(env, target);
  const out: string[] = [];
  if (mine !== undefined) out.push(`SELECT t.id FROM ${env.table} t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND ${other(`t.${mine}`)}`);
  if (theirs !== undefined) out.push(`SELECT t.${theirs} FROM ${target.env.table} t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.${theirs} IS NOT NULL AND ${other('t.id')}`);
  return out;
}

function linkedArray(env: FilterEnv, sql: Sql, target: LinkedTarget, plan: LinkedPlan, inner: () => string): string {
  let read: string | null = null;
  const other: (expr: string) => string =
    'ids' in plan
      ? (expr) => `${expr} = ANY (${(read ??= `${sql.p(plan.ids)}::uuid[]`)})`
      : (expr) => `(${expr} IN (${(read ??= linkedTargets(sql, target, env.visibility, inner()))})) IS TRUE`;
  const parts = linkedParts(env, sql, target, other);
  return parts.length === 0 ? `'{}'::uuid[]` : `ARRAY(SELECT x.id FROM (${parts.join(' UNION ALL ')}) x(id) ORDER BY 1)`;
}

function linkedWalk(env: FilterEnv, sql: Sql, target: LinkedTarget, inner: string, pool: number, bounds: { asOf: string | null; after: ListAfter | undefined }): string | null {
  const sides = linkedSides(env, target);
  if (sides.some((label) => label.id === null) || Object.keys(referencesBetween(env, target)).length > 0) return null;
  if (sides.length === 0) return `'{}'::uuid[]`;
  const others = linkedTargets(sql, target, env.visibility, inner);
  const asOf = bounds.asOf === null ? null : `${sql.p(bounds.asOf)}::timestamptz`;
  const after = bounds.after ? { at: `${sql.p(bounds.after.at)}::timestamptz`, id: `${sql.p(bounds.after.id)}::uuid` } : null;
  const part = (mine: 'from' | 'to', label: string) => {
    const other = mine === 'from' ? 'to' : 'from';
    const at = `l.${mine}_added_at`;
    const id = `l.${mine}_id`;
    const where = ['l.sub_account_id = $1', 'l.account_id = $2', 'l.deleted_at IS NULL', `l.label_id = ${label}`, `(l.${other}_id IN (${others})) IS TRUE`];
    if (target.primary) where.push(`l.primary_${mine}`);
    if (asOf !== null) where.push(`${at} <= ${asOf}`);
    if (after !== null) where.push(`${at} <= ${after.at}`, `(${at}, ${id}) < (${after.at}, ${after.id})`);
    return `SELECT ${id} AS id, ${at} AS at FROM record_links l WHERE ${where.join(' AND ')}`;
  };
  const parts = sides.flatMap((side) => {
    const label = `${sql.p(side.id)}::uuid`;
    return side.side === 'from' ? [part('from', label)] : side.side === 'to' ? [part('to', label)] : [part('from', label), part('to', label)];
  });
  return `ARRAY(SELECT x.id FROM (SELECT DISTINCT ON (x.at, x.id) x.at, x.id FROM (${parts.join(' UNION ALL ')}) x ORDER BY x.at DESC, x.id DESC LIMIT ${sql.p(pool)}) x ORDER BY x.at DESC, x.id DESC)`;
}

function plannable(env: FilterEnv, f: Filter): f is Condition {
  if ('all' in f || 'any' in f || !env.linked || env.self || f.op === 'is_not' || f.op === 'empty' || !isLinkedField(f.field)) return false;
  return true;
}

function rootConditions(filter: Filter, path: string): { f: Filter; path: string }[] {
  if (!('all' in filter)) return [{ f: filter, path }];
  return filter.all.flatMap((f, i) => rootConditions(f, `${path}.all.${i}`));
}

async function planRoot(db: ClientBase, env: FilterEnv, filter: Filter | null, path: string): Promise<Map<Condition, LinkedPlan | ContainsPlan>> {
  const plans = new Map<Condition, LinkedPlan | ContainsPlan>();
  if (!filter) return plans;
  for (const { f, path: at } of rootConditions(filter, path)) {
    if ('all' in f || 'any' in f) continue;
    if (searchable(env, f)) {
      const search = `${env.kind}:${f.field}`;
      const found = await rows<{ id: string }>(db, `SELECT x AS id FROM search_contains($1::uuid, $2, $3, $4::uuid, $5::text[], ${FEW_SEARCHED + 1}) x`, [
        env.place.subAccountId,
        ...containsArgs(env, search, String(f.value)),
      ]);
      plans.set(f, { search, ids: found.length <= FEW_SEARCHED ? found.map((row) => row.id) : null });
      continue;
    }
    if (!plannable(env, f)) continue;
    const ref = resolveField(env, f.field, `${at}.field`);
    if (ref.type !== 'linked' || ref.inner === null) continue;
    const sql = new Sql([env.place.subAccountId, env.place.accountId]);
    const broken: string[] = [];
    const others = linkedTargets(sql, ref.target, env.visibility, linkedInner(sql, f, ref, at, broken));
    if (broken.length) continue;
    const found = await rows<{ id: string }>(db, `SELECT x.id FROM (${others}) x LIMIT ${FEW_LINKED + 1}`, sql.params);
    plans.set(f, found.length <= FEW_LINKED ? { ids: found.map((row) => row.id) } : { many: true });
  }
  return plans;
}

function containsArgs(env: FilterEnv, search: string, text: string): [string, string, string | null, string[]] {
  const visibility = env.visibility;
  const viewer = visibility.onlyAssigned && env.sight?.owned === undefined ? (visibility.viewerId ?? NOBODY) : null;
  return [search, text, viewer, [...env.hidden]];
}

const NOBODY = '00000000-0000-0000-0000-000000000000';

function searchable(env: FilterEnv, f: Condition): boolean {
  if (f.op !== 'contains' || env.self || env.table === null || env.hidden.has(f.field)) return false;
  if (!(env.spec.searched ?? []).includes(f.field)) return false;
  return (typeof f.value === 'string' || typeof f.value === 'number') && hasRun(String(f.value));
}

function compileRoot(
  env: FilterEnv,
  sql: Sql,
  filter: Filter,
  path: string,
  broken: string[],
  plans: LinkedPlans,
  newest: { pool: number; asOf: string | null; after: ListAfter | undefined } | null = null,
): { where: string; walk: string | null } {
  const root = rootConditions(filter, path);
  const linked = root.find((c) => {
    if ('all' in c.f || 'any' in c.f) return false;
    const plan = plans.map.get(c.f);
    return plan !== undefined && !('search' in plan);
  });
  const plain = () => ({ where: compileFilter(env, sql, filter, path, broken, plans), walk: null });
  if (!linked) return plain();
  const condition = linked.f as Condition;
  const ref = resolveField(env, condition.field, `${linked.path}.field`);
  if (ref.type !== 'linked') return plain();
  const plan = plans.map.get(condition) as LinkedPlan;
  const others = root.filter((c) => c !== linked);
  if (newest !== null) {
    if ('ids' in plan || env.self) return plain();
    const walk = linkedWalk(env, sql, ref.target, linkedInner(sql, condition, ref, linked.path, broken), newest.pool, newest);
    if (walk === null) return plain();
    return { where: ['r.id = ANY ((SELECT w.ids FROM w)::uuid[])', ...others.map((c) => compileFilter(env, sql, c.f, c.path, broken, plans))].join(' AND '), walk };
  }
  const typedOf = (c: { f: Filter; path: string }) => {
    if ('all' in c.f || 'any' in c.f || isLinkedField(c.f.field)) return false;
    try {
      return resolveField(env, c.f.field, `${c.path}.field`).type === 'typed';
    } catch {
      return false;
    }
  };
  const own = env.table === null || env.self ? [] : others.filter(typedOf);
  if (own.length === 0) return plain();
  const ids = linkedArray(env, sql, ref.target, plan, () => linkedInner(sql, condition, ref, linked.path, broken));
  const self: FilterEnv = { ...env, self: true };
  const matches = own.map((c) => compileFilter(self, sql, c.f, c.path, broken, plans));
  const rest = others.filter((c) => !own.includes(c)).map((c) => compileFilter(env, sql, c.f, c.path, broken, plans));
  const set = `ARRAY(SELECT tt.id FROM ${env.table} tt CROSS JOIN LATERAL (SELECT tt.sub_account_id, tt.account_id, tt.id) r
                     WHERE tt.sub_account_id = $1 AND tt.account_id = $2 AND tt.id = ANY (${ids}) AND ${matches.join(' AND ')} ORDER BY tt.id)`;
  return { where: [`r.id = ANY (${set})`, ...rest].join(' AND '), walk: null };
}

function linkedTargets(sql: Sql, target: LinkedTarget, visibility: RecordVisibility, inner: string): string {
  const sight = target.env.sight;
  let seen = 'true';
  if (sight?.none) seen = 'false';
  else if (visibility.onlyAssigned) {
    if (visibility.viewerId === null) seen = 'false';
    else {
      const viewer = `${sql.p(visibility.viewerId)}::uuid`;
      const owned = sight?.owned
        ? `(${sight.owned(viewer)})`
        : `EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = ${viewer})`;
      seen = `(${owned}
               OR EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id AND f.user_id = ${viewer}))`;
    }
  }
  if (seen !== 'false' && sight?.where) seen = `${seen} AND (${sight.where((value) => sql.p(value))})`;
  return `SELECT r.id FROM records r WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.kind = ${sql.p(target.env.kind)} AND r.deleted_at IS NULL AND ${seen} AND ${inner}`;
}

function typedColumn(column: string): string {
  return column.startsWith('(') ? column : `tt.${column}`;
}

function linkedSeen(sql: Sql, target: LinkedTarget, visibility: RecordVisibility): string {
  const asRecord = (condition: string) => `EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = o.sub_account_id AND r.account_id = o.account_id AND r.id = o.id AND (${condition}))`;
  const sight = target.env.sight;
  let seen = 'true';
  if (sight?.none) seen = 'false';
  else if (visibility.onlyAssigned) {
    if (visibility.viewerId === null) seen = 'false';
    else {
      const viewer = `${sql.p(visibility.viewerId)}::uuid`;
      const owned = sight?.owned
        ? asRecord(sight.owned(viewer))
        : `EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = o.sub_account_id AND s.account_id = o.account_id AND s.record_id = o.id AND s.owner_id = ${viewer})`;
      seen = `(${owned}
               OR EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = o.sub_account_id AND f.account_id = o.account_id AND f.record_id = o.id AND f.user_id = ${viewer}))`;
    }
  }
  if (seen !== 'false' && sight?.where) seen = `${seen} AND ${asRecord(sight.where((value) => sql.p(value)))}`;
  return seen;
}

function linkedJoin(sql: Sql, target: LinkedTarget, visibility: RecordVisibility, select = '1'): string {
  const sides = target.primary
    ? '((l.from_id = r.id AND l.primary_from) OR (l.to_id = r.id AND l.primary_to))'
    : target.labels === null
      ? '(l.from_id = r.id OR l.to_id = r.id)'
      : `(${target.labels
          .map((label) => {
            const id = `${sql.p(label.id)}::uuid`;
            const side = label.side === 'from' ? 'l.from_id = r.id' : label.side === 'to' ? 'l.to_id = r.id' : '(l.from_id = r.id OR l.to_id = r.id)';
            return `(l.label_id = ${id} AND ${side})`;
          })
          .join(' OR ')})`;
  const seen = linkedSeen(sql, target, visibility);
  return `SELECT ${select} FROM record_links l
     JOIN records o ON o.sub_account_id = l.sub_account_id AND o.account_id = l.account_id
       AND o.id = CASE WHEN l.from_id = r.id THEN l.to_id ELSE l.from_id END AND o.kind = ${sql.p(target.env.kind)} AND o.deleted_at IS NULL
     WHERE l.sub_account_id = r.sub_account_id AND l.account_id = r.account_id AND l.deleted_at IS NULL AND ${sides} AND ${seen}`;
}

export async function linkedColumns(db: ClientBase, env: FilterEnv, ids: readonly string[], columns: readonly string[]): Promise<Map<string, Record<string, unknown[]>>> {
  const out = new Map<string, Record<string, unknown[]>>();
  if (ids.length === 0) return out;
  for (const column of columns) {
    const ref = resolveField(env, column, 'columns');
    if (ref.type !== 'linked') continue;
    const sql = new Sql([env.place.subAccountId, env.place.accountId, [...ids]]);
    const through = linkedJoin(sql, ref.target, env.visibility, 'o.id, l.created_at');
    const { mine, theirs } = referencesBetween(env, ref.target);
    const seen = mine !== undefined || theirs !== undefined ? linkedSeen(sql, ref.target, env.visibility) : 'true';
    const joined = (on: string) => `JOIN records o ON o.sub_account_id = t.sub_account_id AND o.account_id = t.account_id AND o.id = ${on} AND o.kind = ${sql.p(ref.target.env.kind)} AND o.deleted_at IS NULL`;
    const parts = [`SELECT r.id AS record_id, x.id AS other_id, x.created_at FROM records r CROSS JOIN LATERAL (${through}) x WHERE r.sub_account_id = $1 AND r.account_id = $2 AND r.id = ANY ($3::uuid[])`];
    if (mine !== undefined) parts.push(`SELECT t.id, o.id, o.created_at FROM ${env.table} t ${joined(`t.${mine}`)} WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = ANY ($3::uuid[]) AND ${seen}`);
    if (theirs !== undefined) parts.push(`SELECT t.${theirs}, o.id, o.created_at FROM ${ref.target.env.table} t ${joined('t.id')} WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.${theirs} = ANY ($3::uuid[]) AND ${seen}`);
    const pairs = await rows<{ record_id: string; other_id: string }>(
      db,
      `SELECT record_id, other_id FROM (
         SELECT DISTINCT ON (record_id, other_id) record_id, other_id, created_at FROM (${parts.join(' UNION ALL ')}) p(record_id, other_id, created_at)
         ORDER BY record_id, other_id, created_at
       ) d ORDER BY record_id, created_at, other_id`,
      sql.params,
    );
    const others = [...new Set(pairs.map((p) => p.other_id))];
    const values = new Map<string, unknown>();
    const target = ref.target.env;
    const args = [env.place.subAccountId, env.place.accountId, others];
    if (ref.inner === null || ref.field === 'name') {
      for (const [id, name] of await namesOf(db, target, others)) values.set(id, name);
    } else if (ref.inner.type === 'custom') {
      const found = await rows<{ record_id: string; value: unknown }>(
        db,
        `SELECT record_id, fields -> $4::text AS value FROM record_state WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[])`,
        [...args, ref.inner.def.id],
      );
      for (const row of found) values.set(row.record_id, row.value);
    } else if (ref.inner.type === 'typed' && target.table !== null) {
      const found = await rows<{ id: string; value: unknown }>(
        db,
        `SELECT t.id, t.${ref.inner.column} AS value FROM ${target.table} t WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.id = ANY ($3::uuid[])`,
        args,
      );
      for (const row of found) values.set(row.id, row.value);
    } else if (ref.inner.type === 'tags') {
      const found = await rows<{ record_id: string; names: string[] }>(
        db,
        `SELECT rt.record_id, array_agg(t.name ORDER BY t.name) AS names FROM record_tags rt
         JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.account_id = rt.account_id AND t.id = rt.tag_id AND t.deleted_at IS NULL
         WHERE rt.sub_account_id = $1 AND rt.account_id = $2 AND rt.record_id = ANY ($3::uuid[]) GROUP BY rt.record_id`,
        args,
      );
      for (const row of found) values.set(row.record_id, row.names);
    }
    for (const id of ids) {
      const row = out.get(id) ?? {};
      row[column] = pairs.filter((p) => p.record_id === id).map((p) => values.get(p.other_id) ?? null);
      out.set(id, row);
    }
  }
  return out;
}

async function namesOf(db: ClientBase, env: FilterEnv, ids: readonly string[]): Promise<Map<string, string>> {
  return recordNames(db, env.place.subAccountId, ids, env.visibility);
}

function compileFilter(env: FilterEnv, sql: Sql, filter: Filter, path: string, broken: string[], plans?: LinkedPlans): string {
  if ('all' in filter) {
    if (filter.all.length === 0) return 'true';
    return `(${filter.all.map((f, i) => compileFilter(env, sql, f, `${path}.all.${i}`, broken, plans)).join(' AND ')})`;
  }
  if ('any' in filter) {
    if (filter.any.length === 0) return 'false';
    return `(${filter.any.map((f, i) => compileFilter(env, sql, f, `${path}.any.${i}`, broken)).join(' OR ')})`;
  }
  return compileCondition(env, sql, filter, path, broken, plans);
}

export interface QueryOptions {
  filter?: Filter | null;
  ids?: readonly string[];
  exclude?: readonly string[];
  sort?: readonly Sort[];
  limit?: number;
  offset?: number;
  trash?: boolean;
  path?: string;
  createdFrom?: string;
  createdTo?: string;
  asOf?: string | null;
  where?: (param: (value: unknown) => string) => string;
  owned?: (viewer: string) => string;
  position?: ListPosition;
  uncounted?: true;
}

function readsField(env: FilterEnv, filter: Filter | null, name: string): boolean {
  if (!filter) return false;
  if ('all' in filter) return filter.all.some((f) => readsField(env, f, name));
  if ('any' in filter) return filter.any.some((f) => readsField(env, f, name));
  const defined = definedField(env, filter.field);
  if (defined) return [...defined.usable.values()].some((rule) => readsField(ruleEnv(env), rule, name));
  return filter.field === name;
}

function unordered(env: FilterEnv, filter: Filter | null): boolean {
  if (!filter) return false;
  if ('all' in filter) return filter.all.some((f) => unordered(env, f));
  if ('any' in filter) return filter.any.some((f) => unordered(env, f));
  const defined = definedField(env, filter.field);
  if (defined) return [...defined.usable.values()].some((rule) => unordered(ruleEnv(env), rule));
  return filter.op === 'contains' || isLinkedField(filter.field);
}

export interface QueryResult {
  ids: string[];
  count: number;
  asOf?: string;
  broken: string[];
  next?: ListPosition | null;
}

export async function liveCount(db: ClientBase, place: Place, kind: string): Promise<number> {
  const found = await rows<{ n: string | null }>(db, 'SELECT sum(live) AS n FROM record_counts WHERE sub_account_id = $1 AND account_id = $2 AND kind = $3', [
    place.subAccountId,
    place.accountId,
    kind,
  ]);
  return Number(found[0]?.n ?? 0);
}

export async function liveKinds(db: ClientBase, place: Place): Promise<Map<string, number>> {
  const found = await rows<{ kind: string; n: string }>(
    db,
    'SELECT kind, sum(live) AS n FROM record_counts WHERE sub_account_id = $1 AND account_id = $2 GROUP BY kind HAVING sum(live) > 0 ORDER BY kind',
    [place.subAccountId, place.accountId],
  );
  return new Map(found.map((row) => [row.kind, Number(row.n)]));
}

const AT = `to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function matchConditions(
  env: FilterEnv,
  sql: Sql,
  options: QueryOptions,
  asOf: string | null | undefined,
  plans: LinkedPlans,
  broken: string[],
  newest: { pool: number; asOf: string | null; after: ListAfter | undefined } | null,
): { conditions: string[]; walk: string | null } {
  const conditions = [
    'r.sub_account_id = $1',
    'r.account_id = $2',
    'r.kind = $3',
    options.trash ? 'r.deleted_at IS NOT NULL' : 'r.deleted_at IS NULL',
  ];
  if (options.ids) conditions.push(`r.id = ANY (${sql.p([...options.ids])}::uuid[])`);
  if (options.exclude?.length) conditions.push(`NOT (r.id = ANY (${sql.p([...options.exclude])}::uuid[]))`);
  if (options.createdFrom !== undefined) conditions.push(`r.created_at >= ${sql.p(options.createdFrom)}::timestamptz`);
  if (options.createdTo !== undefined) conditions.push(`r.created_at < ${sql.p(options.createdTo)}::timestamptz`);
  if (asOf !== undefined && asOf !== null) conditions.push(`r.created_at <= ${sql.p(asOf)}::timestamptz`);
  let walk: string | null = null;
  if (options.filter) {
    const root = compileRoot(env, sql, options.filter, options.path ?? 'filter', broken, plans, newest);
    conditions.push(root.where);
    walk = root.walk;
  }
  if (options.where) conditions.push(`(${options.where((value) => sql.p(value))})`);
  const sight = env.sight;
  if (sight?.where && sight.where !== options.where) conditions.push(`(${sight.where((value) => sql.p(value))})`);
  return { conditions, walk };
}

function seenRows(env: FilterEnv, visibility: RecordVisibility, options: QueryOptions, where: string, param: (value: unknown) => string): string {
  if (!visibility.onlyAssigned) return `SELECT r.* FROM records r WHERE ${where}`;
  const viewer = param(visibility.viewerId);
  const ownedBy = options.owned ?? env.sight?.owned;
  const owned = ownedBy
    ? `(${ownedBy(`${viewer}::uuid`)})`
    : `EXISTS (SELECT 1 FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id AND s.owner_id = ${viewer}::uuid)`;
  const followed = `EXISTS (SELECT 1 FROM record_followers f WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id AND f.user_id = ${viewer}::uuid)`;
  return `SELECT r.* FROM records r WHERE ${where} AND ${owned} UNION ALL SELECT r.* FROM records r WHERE ${where} AND ${followed} AND NOT ${owned}`;
}

export async function queryRecords(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, options: QueryOptions = {}): Promise<QueryResult> {
  if (env.sight?.none) return { ids: [], count: 0, broken: [], next: null };
  await db.query('SET LOCAL jit = off');
  const plans = await planRoot(db, env, options.filter ?? null, options.path ?? 'filter');
  const newest = options.uncounted === true && (options.sort ?? []).length === 0 && options.limit !== undefined && (options.position?.after !== undefined || (options.position?.offset ?? options.offset ?? 0) === 0);
  if (newest) {
    const found = await pageOf(db, env, visibility, options, plans, true);
    if (found !== null) return found;
  }
  return (await pageOf(db, env, visibility, options, plans, false)) as QueryResult;
}

const NEWEST = 1_000;

async function pageOf(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, options: QueryOptions, planned: ReadonlyMap<Condition, LinkedPlan | ContainsPlan>, newest: boolean): Promise<QueryResult | null> {
  const sql = new Sql([env.place.subAccountId, env.place.accountId, env.kind]);
  const broken: string[] = [];
  const position = options.position;
  const asOf = position ? position.asOf : options.asOf;
  const sorted = (options.sort ?? []).length > 0;
  const after = !sorted ? position?.after : undefined;
  const offset = after ? 0 : (position?.offset ?? options.offset ?? 0);
  const readsAll = options.limit === undefined || sorted || (!options.uncounted && position?.count === undefined && offset === 0 && !after);
  const plans: LinkedPlans = { map: planned, readsAll };
  const pool = Math.max(NEWEST, 20 * ((options.limit ?? 0) + 1));
  const { conditions, walk } = matchConditions(env, sql, options, asOf, plans, broken, newest ? { pool, asOf: asOf ?? null, after } : null);
  if (newest && walk === null) return null;
  const sight = env.sight;
  if (broken.length) return { ids: [], count: 0, broken: [...new Set(broken)], next: null };

  const paths: string[][] = [];
  const lineKinds = new Set<string>([env.kind]);
  const joins: string[] = [];
  const changedOf = '(SELECT m FROM changed)';
  const asOfValue = (current: string, path: string[]) => {
    paths.push(path);
    const was = `${changedOf} -> r.id::text -> ${paths.length - 1}`;
    return `CASE WHEN jsonb_typeof(${was}) = 'array' THEN NULLIF(${was} -> 0, 'null'::jsonb) ELSE ${current} END`;
  };
  const sortsOf = () => (options.sort ?? []).map((s, i) => {
    const ref = resolveField(env, s.field, `sort.${i}.field`);
    const dir = s.direction === 'desc' ? 'DESC' : 'ASC';
    switch (ref.type) {
      case 'custom':
        return `${asOfValue(
          `(SELECT to_jsonb(i.value_${indexTypeOf(ref.def.type)}) FROM custom_field_index i WHERE i.sub_account_id = r.sub_account_id
                 AND i.account_id = r.account_id AND i.field_id = ${sql.p(ref.def.id)}::uuid AND i.record_id = r.id
                 ORDER BY i.position LIMIT 1)`,
          ['fields', ref.def.id],
        )} ${dir} NULLS LAST`;
      case 'created':
        return `r.created_at ${dir}`;
      case 'owner':
        return `${asOfValue(`(SELECT to_jsonb(s.owner_id) FROM record_state s WHERE s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id)`, ['ownerId'])} ${dir} NULLS LAST`;
      case 'typed': {
        if (env.table === null) throw invalid(`sort.${i}.field`, `Sorting on ${s.field} needs ${env.spec.words}, which are not built yet.`);
        const beside = own(env.spec.beside, s.field);
        if (beside !== undefined) {
          const alias = `sb${joins.length}`;
          joins.push(`LEFT JOIN ${beside.table} ${alias} ON ${alias}.sub_account_id = r.sub_account_id AND ${alias}.account_id = r.account_id AND ${alias}.${beside.record} = r.id`);
          lineKinds.add(beside.lines);
          return `${asOfValue(`to_jsonb(coalesce(${alias}.${beside.value}, ${Math.trunc(beside.missing)}))`, [s.field])} ${dir} NULLS LAST`;
        }
        return `${asOfValue(`(SELECT to_jsonb(${typedColumn(ref.column)}) FROM ${env.table} tt WHERE tt.sub_account_id = r.sub_account_id AND tt.account_id = r.account_id AND tt.id = r.id)`, [s.field])} ${dir} NULLS LAST`;
      }
      default:
        throw invalid(`sort.${i}.field`, `Records cannot be sorted by ${s.field}.`);
    }
  });

  const whole =
    !options.filter && !options.ids && !options.exclude?.length && options.createdFrom === undefined && options.createdTo === undefined &&
    (asOf === undefined || asOf === null) && !options.where && !sight?.where && !options.owned && !options.trash && !visibility.onlyAssigned;
  const typed =
    env.table !== null && !!options.filter && !options.trash && options.createdFrom === undefined && options.createdTo === undefined &&
    (asOf === undefined || asOf === null) && !options.where && !sight?.where && !options.owned && !visibility.onlyAssigned && !readsField(env, options.filter ?? null, 'createdAt');
  const base = conditions.join(' AND ');
  const countParams = [...sql.params];
  const paged = after
    ? `${base} AND r.created_at <= ${sql.p(after.at)}::timestamptz AND (r.created_at < ${sql.p(after.at)}::timestamptz OR r.id < ${sql.p(after.id)}::uuid)`
    : base;
  const fromOf = (where: string, param: (value: unknown) => string) => seenRows(env, visibility, options, where, param);
  if (visibility.onlyAssigned && visibility.viewerId === null) return { ids: [], count: 0, broken: [], next: null };

  let count: number;
  const now = asOf ?? (await rows<{ at: string }>(db, `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`))[0]?.at;
  if (now === undefined) throw new Error('the database gave no time');
  const at = now;
  const together = !options.uncounted && position?.count === undefined && !whole && offset === 0 && !after && unordered(env, options.filter ?? null);
  if (options.uncounted || together) count = -1;
  else if (position?.count !== undefined) count = position.count;
  else if (whole) count = await liveCount(db, env.place, env.kind);
  else if (typed) {
    const self = new Sql([env.place.subAccountId, env.place.accountId]);
    const own = ['tt.sub_account_id = $1', 'tt.account_id = $2'];
    if (options.ids) own.push(`tt.id = ANY (${self.p([...options.ids])}::uuid[])`);
    if (options.exclude?.length) own.push(`NOT (tt.id = ANY (${self.p([...options.exclude])}::uuid[]))`);
    if (options.filter) own.push(compileFilter({ ...env, self: true }, self, options.filter, options.path ?? 'filter', [], { map: planned, readsAll: true }));
    const all = await rows<{ n: string }>(
      db,
      `SELECT count(*) AS n FROM ${env.table} tt CROSS JOIN LATERAL (SELECT tt.sub_account_id, tt.account_id, tt.id) r WHERE ${own.join(' AND ')}`,
      self.params,
    );
    const trashed = await rows<{ n: string }>(db, `SELECT count(*) AS n FROM records r WHERE ${[...conditions.slice(0, 3), 'r.deleted_at IS NOT NULL', ...conditions.slice(4)].join(' AND ')}`, countParams);
    count = Number(all[0]?.n ?? 0) - Number(trashed[0]?.n ?? 0);
  } else {
    const counter = new Sql([...countParams]);
    const counted = await rows<{ n: string }>(db, `SELECT count(*) AS n FROM (${fromOf(base, (v) => counter.p(v))}) r`, counter.params);
    count = Number(counted[0]?.n ?? 0);
  }
  const order = [...sortsOf(), 'r.created_at DESC', 'r.id DESC'].join(', ');
  const limit = options.limit ?? null;
  const from = fromOf(paged, (v) => sql.p(v));
  const keys = paths
    .map((path) => `(array_agg(jsonb_build_array(l.before #> ${sql.p(path)}::text[]) ORDER BY e.at, l.entry_id, l.line) FILTER (WHERE l.before ? ${sql.p(path[0] ?? '')}::text))[1]`)
    .join(', ');
  const changed = sorted
    ? `WITH changed AS MATERIALIZED (
         SELECT coalesce(jsonb_object_agg(x.record_id::text, x.keys), '{}'::jsonb) AS m FROM (
           SELECT l.record_id, jsonb_build_array(${keys}) AS keys FROM activity_log e
           JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id AND l.sub_account_id = e.sub_account_id
           WHERE e.account_id = $2 AND e.sub_account_id = $1 AND e.at > ${sql.p(at)}::timestamptz AND l.record_kind = ANY (${sql.p([...lineKinds])}::text[])
             AND l.before ?| ${sql.p([...new Set(paths.map((path) => path[0] ?? ''))])}::text[]
           GROUP BY l.record_id) x) `
    : '';
  const besides = joins.join(' ');
  const fetch = limit === null ? null : options.uncounted ? limit + 1 : limit;
  let found: { id: string; at: string; total?: string; pool?: string }[];
  if (walk !== null && fetch !== null) {
    found = await rows(
      db,
      `WITH w AS MATERIALIZED (SELECT ${walk} AS ids)
       SELECT r.id, ${AT} AS at, (SELECT cardinality(w.ids) FROM w) AS pool FROM (
         SELECT r.id, r.created_at FROM (${from}) r ${besides} ORDER BY ${order} LIMIT ${sql.p(fetch)}) r`,
      sql.params,
    );
    if (found.length < fetch && Number(found[0]?.pool ?? pool) >= pool) return null;
  } else {
    found = await rows<{ id: string; at: string; total?: string }>(
      db,
      `${changed}SELECT r.id, ${AT} AS at${together ? ', r.total' : ''} FROM (
         SELECT r.id, r.created_at${together ? ', count(*) OVER () AS total' : ''} FROM (${from}) r ${besides}
         ORDER BY ${order} ${fetch === null ? '' : `LIMIT ${sql.p(fetch)}`} OFFSET ${sql.p(offset)}) r`,
      sql.params,
    );
  }
  const more = limit !== null && found.length > limit;
  const page = more ? found.slice(0, limit) : found;
  const ids = page.map((row) => row.id);
  if (together) count = Number(page[0]?.total ?? 0);
  if (count < 0) count = ids.length;
  const result: QueryResult = { ids, count, broken: [], asOf: at };
  if (limit !== null) {
    const seen = (position?.offset ?? options.offset ?? 0) + ids.length;
    const last = page[page.length - 1];
    const after = !sorted && last ? { after: { at: last.at, id: last.id } satisfies ListAfter } : {};
    if (options.uncounted) result.next = more ? { offset: seen, asOf: at, ...after } : null;
    else result.next = ids.length > 0 && seen < count ? { offset: seen, asOf: at, count, ...after } : null;
  }
  return result;
}

export async function definedMatches(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, field: string, ids: readonly string[], options: { trash?: boolean } = {}): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  const defined = definedField(env, field);
  if (!defined || defined.usable.size === 0 || ids.length === 0 || env.sight?.none) return out;
  if (visibility.onlyAssigned && visibility.viewerId === null) return out;
  await db.query('SET LOCAL jit = off');
  const sql = new Sql([env.place.subAccountId, env.place.accountId, env.kind]);
  const broken: string[] = [];
  const query: QueryOptions = { ids, ...(options.trash ? { trash: true } : {}) };
  const { conditions } = matchConditions(env, sql, query, undefined, { map: new Map(), readsAll: true }, broken, null);
  const inner = ruleEnv(env);
  const rules = [...defined.usable];
  const flags = rules.map(([, rule], i) => `coalesce(${compileFilter(inner, sql, rule, 'filter', broken)}, false) AS m${i}`);
  const from = seenRows(env, visibility, query, conditions.join(' AND '), (v) => sql.p(v));
  const found = await rows<Record<string, unknown>>(db, `SELECT r.id, ${flags.join(', ')} FROM (${from}) r`, sql.params);
  for (const row of found) {
    const matched = out.get(String(row['id']));
    if (!matched) continue;
    for (const [i, [id]] of rules.entries()) if (row[`m${i}`] === true) matched.push(id);
  }
  return out;
}

export interface AggregateOptions extends Pick<QueryOptions, 'filter' | 'ids' | 'exclude' | 'trash' | 'path' | 'createdFrom' | 'createdTo' | 'where' | 'owned'> {
  groupBy?: readonly string[];
  groupPath?: string;
  sum?: string;
  sumPath?: string;
  sumScale?: number;
  dayIn?: string;
}

export interface AggregateGroup {
  keys: (string | null)[];
  day: string | null;
  count: number;
  sum: string | null;
  subAccountId?: string;
}

export async function aggregateRecords(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, options: AggregateOptions = {}): Promise<{ groups: AggregateGroup[]; broken: string[] }> {
  return aggregate(db, env, visibility, options, null);
}

export async function aggregateAcross(db: ClientBase, env: FilterEnv, seen: ReadonlyMap<string, RecordVisibility>, options: Omit<AggregateOptions, 'filter' | 'ids' | 'exclude' | 'where' | 'owned'> = {}): Promise<AggregateGroup[]> {
  if (seen.size === 0) return [];
  if (env.sight) throw new Error(`aggregateAcross cannot apply the sight rule of ${env.kind}; count each Sub-account with aggregateRecords`);
  const fields = [...(options.groupBy ?? []), ...(options.sum === undefined ? [] : [options.sum])];
  for (const field of fields) {
    const ref = resolveField(env, field, 'field');
    if (ref.type !== 'owner' && ref.type !== 'created' && ref.type !== 'typed') throw new Error(`aggregateAcross reads only built-in fields, not "${field}"`);
  }
  const live = env.defs.filter((d) => d.deletedAt === null);
  for (const [subAccountId, visibility] of seen) {
    const hidden = hiddenKeys(live, visibility);
    if (visibility.onlyAssigned || (visibility.recordIds?.length ?? 0) > 0 || visibility.modulesOff?.includes(env.spec.module) === true || fields.some((field) => hidden.has(field))) {
      throw new Error(`aggregateAcross counts only for a reader who sees every Record of ${env.kind} and the fields it reads; in ${subAccountId} it does not, so count that one with aggregateRecords`);
    }
  }
  return (await aggregate(db, env, SEES_ALL, options, [...seen.keys()])).groups;
}

const SEES_ALL: RecordVisibility = { viewerId: null, onlyAssigned: false, hiddenFields: [] };

function aggregatedField(env: FilterEnv, field: string, at: string): ReturnType<typeof resolveField> {
  const figure = own(env.spec.figures, field);
  if (figure !== undefined && !env.hidden.has(field)) return { type: 'typed', column: figure.column };
  return resolveField(env, field, at);
}

export function isFigure(spec: KindSpec | undefined, field: string): boolean {
  return own(spec?.figures, field) !== undefined;
}

export function figureKeyWhere(env: FilterEnv, key: Readonly<Record<string, string | null>>, path: string): ((param: (value: unknown) => string) => string) | undefined {
  const entries = Object.entries(key);
  if (entries.length === 0) return undefined;
  if (env.table === null) throw invalid(path, `${env.spec.words} have no figures to list by.`);
  const table = env.table;
  const compared = entries.map(([field, value]) => {
    if (!isFigure(env.spec, field)) throw invalid(`${path}.${field}`, `"${field}" is no figure of ${env.spec.words}.`);
    const ref = aggregatedField(env, field, `${path}.${field}`);
    if (ref.type !== 'typed') throw invalid(`${path}.${field}`, `"${field}" is no figure of ${env.spec.words}.`);
    return { column: typedColumn(ref.column), value };
  });
  return (param) =>
    `EXISTS (SELECT 1 FROM ${table} tt WHERE tt.sub_account_id = r.sub_account_id AND tt.account_id = r.account_id AND tt.id = r.id AND ${compared
      .map((c) => (c.value === null ? `(${c.column}) IS NULL` : `(${c.column})::text = ${param(c.value)}::text`))
      .join(' AND ')})`;
}

async function aggregate(db: ClientBase, env: FilterEnv, visibility: RecordVisibility, options: AggregateOptions, across: string[] | null): Promise<{ groups: AggregateGroup[]; broken: string[] }> {
  if (env.sight?.none || (visibility.onlyAssigned && visibility.viewerId === null)) return { groups: [], broken: [] };
  const path = options.path ?? 'filter';
  const planned = await planRoot(db, env, options.filter ?? null, path);
  const sql = new Sql([across ?? env.place.subAccountId, env.place.accountId, env.kind]);
  const broken: string[] = [];
  const query: QueryOptions = { ...options, filter: options.filter ?? null, path };
  const { conditions } = matchConditions(env, sql, query, undefined, { map: planned, readsAll: true }, broken, null);
  if (broken.length) return { groups: [], broken: [...new Set(broken)] };
  if (across !== null) conditions[0] = 'r.sub_account_id = ANY ($1::uuid[])';

  const joins = new Map<string, string>();
  const join = (alias: string, text: () => string) => {
    if (!joins.has(alias)) joins.set(alias, text());
    return alias;
  };
  const state = () => join('gs', () => 'LEFT JOIN record_state gs ON gs.sub_account_id = r.sub_account_id AND gs.account_id = r.account_id AND gs.record_id = r.id');
  const typed = () => join('tt', () => `LEFT JOIN ${env.table} tt ON tt.sub_account_id = r.sub_account_id AND tt.account_id = r.account_id AND tt.id = r.id`);
  const custom = (def: FieldDef) =>
    join(`gc_${def.id.replace(/-/g, '')}`, () => {
      const alias = `gc_${def.id.replace(/-/g, '')}`;
      return `LEFT JOIN (SELECT DISTINCT ON (i.record_id) i.record_id, i.value_${indexTypeOf(def.type)} AS v FROM custom_field_index i
                 WHERE i.sub_account_id = $1 AND i.account_id = $2 AND i.field_id = ${sql.p(def.id)}::uuid ORDER BY i.record_id, i.position) ${alias}
               ON ${alias}.record_id = r.id`;
    });
  const keys: string[] = [];
  const numbers: boolean[] = [];
  (options.groupBy ?? []).forEach((field, i) => {
    const at = `${options.groupPath ?? 'groupBy'}.${i}`;
    const ref = aggregatedField(env, field, at);
    numbers.push(ref.type === 'custom' && indexTypeOf(ref.def.type) === 'number');
    switch (ref.type) {
      case 'broken':
        keys.push('NULL::text');
        return;
      case 'owner':
        keys.push(`${state()}.owner_id::text`);
        return;
      case 'created':
        keys.push(`to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
        return;
      case 'typed':
        if (env.table === null) keys.push('NULL::text');
        else {
          typed();
          keys.push(`${typedColumn(ref.column)}::text`);
        }
        return;
      case 'custom':
        keys.push(`${custom(ref.def)}.v::text`);
        return;
      case 'tags':
        keys.push(
          `${join(`gl${i}`, () => `LEFT JOIN LATERAL (SELECT t.name AS v FROM record_tags rt JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.account_id = rt.account_id AND t.id = rt.tag_id
                 WHERE rt.sub_account_id = r.sub_account_id AND rt.account_id = r.account_id AND rt.record_id = r.id AND t.deleted_at IS NULL) gl${i} ON true`)}.v`,
        );
        return;
      case 'followers':
        keys.push(
          `${join(`gl${i}`, () => `LEFT JOIN LATERAL (SELECT f.user_id::text AS v FROM record_followers f
                 WHERE f.sub_account_id = r.sub_account_id AND f.account_id = r.account_id AND f.record_id = r.id) gl${i} ON true`)}.v`,
        );
        return;
      case 'linked':
        throw invalid(at, `Records cannot be grouped by "${field}".`);
    }
  });
  let summed = 'NULL::text';
  if (options.sum !== undefined) {
    const ref = aggregatedField(env, options.sum, options.sumPath ?? 'sum');
    const number = (text: string) => `CASE WHEN (${text}) ~ '^\\s*-?[0-9]+(\\.[0-9]+)?\\s*$' THEN (${text})::numeric END`;
    let value = 'NULL::numeric';
    if (ref.type === 'custom') value = indexTypeOf(ref.def.type) === 'number' ? `${custom(ref.def)}.v` : number(`${custom(ref.def)}.v::text`);
    else if (ref.type === 'typed' && env.table !== null) {
      typed();
      value = number(`${typedColumn(ref.column)}::text`);
    } else if (ref.type === 'linked') throw invalid(options.sumPath ?? 'sum', `Records cannot be summed by "${options.sum}".`);
    const scale = options.sumScale;
    summed = scale === undefined ? `coalesce(sum(${value}), 0)::text` : `coalesce(sum(round(${value} * ${sql.p(10 ** scale)}::numeric)), 0)::text`;
  }
  const day = options.dayIn === undefined ? 'NULL::text' : `(r.created_at AT TIME ZONE ${sql.p(options.dayIn)})::date::text`;
  const columns = [day, ...keys, ...(across === null ? [] : ['r.sub_account_id::text'])];
  const grouped = options.dayIn !== undefined || columns.length > 1;
  const from = seenRows(env, visibility, query, conditions.join(' AND '), (v) => sql.p(v));
  const found = await rows<Record<string, string | null>>(
    db,
    `SELECT ${columns.map((c, i) => `${c} AS k${i}`).join(', ')}, count(*) AS n, ${summed} AS s
       FROM (${from}) r ${[...joins.values()].join(' ')}
       ${grouped ? `GROUP BY ${columns.map((_, i) => i + 1).join(', ')}` : ''}`,
    sql.params,
  );
  const groups = found.map((row): AggregateGroup => ({
    day: row['k0'] ?? null,
    keys: keys.map((_, i) => {
      const v = row[`k${i + 1}`] ?? null;
      return v !== null && numbers[i] ? String(Number(v)) : v;
    }),
    count: Number(row['n'] ?? 0),
    sum: options.sum === undefined ? null : (row['s'] ?? '0'),
    ...(across === null ? {} : { subAccountId: row[`k${keys.length + 1}`] ?? '' }),
  }));
  return { groups, broken: [] };
}

export async function liveCounts(db: ClientBase, accountId: string, subAccountIds: readonly string[], kind: string): Promise<Map<string, number>> {
  const out = new Map<string, number>(subAccountIds.map((id) => [id, 0]));
  if (subAccountIds.length === 0) return out;
  const found = await rows<{ sub_account_id: string; n: string | null }>(
    db,
    'SELECT sub_account_id, sum(live) AS n FROM record_counts WHERE sub_account_id = ANY ($1::uuid[]) AND account_id = $2 AND kind = $3 GROUP BY sub_account_id',
    [[...subAccountIds], accountId, kind],
  );
  for (const row of found) out.set(row.sub_account_id, Number(row.n ?? 0));
  return out;
}

export async function recordValues(db: ClientBase, env: FilterEnv, ids: readonly string[], field: string, path = 'field'): Promise<Map<string, unknown>> {
  const ref = resolveField(env, field, path);
  const out = new Map<string, unknown>(ids.map((id) => [id, ref.type === 'tags' || ref.type === 'followers' ? [] : null]));
  if (ids.length === 0 || ref.type === 'broken') return out;
  const base = [env.place.subAccountId, env.place.accountId, [...ids]];
  switch (ref.type) {
    case 'owner':
      for (const row of await rows<{ id: string; v: string | null }>(db, 'SELECT record_id AS id, owner_id AS v FROM record_state WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[])', base)) out.set(row.id, row.v);
      return out;
    case 'followers':
    case 'tags': {
      const text =
        ref.type === 'tags'
          ? `SELECT rt.record_id AS id, t.name AS v FROM record_tags rt JOIN tags t ON t.sub_account_id = rt.sub_account_id AND t.account_id = rt.account_id AND t.id = rt.tag_id
             WHERE rt.sub_account_id = $1 AND rt.account_id = $2 AND rt.record_id = ANY ($3::uuid[]) AND t.deleted_at IS NULL ORDER BY t.name`
          : 'SELECT record_id AS id, user_id::text AS v FROM record_followers WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) ORDER BY user_id';
      for (const row of await rows<{ id: string; v: string }>(db, text, base)) (out.get(row.id) as string[]).push(row.v);
      return out;
    }
    case 'created':
      for (const row of await rows<{ id: string; v: Date }>(db, 'SELECT id, created_at AS v FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[])', base)) out.set(row.id, row.v.toISOString());
      return out;
    case 'typed': {
      if (env.table === null) return out;
      for (const row of await rows<{ id: string; v: string | null }>(db, `SELECT tt.id, ${typedColumn(ref.column)}::text AS v FROM ${env.table} tt WHERE tt.sub_account_id = $1 AND tt.account_id = $2 AND tt.id = ANY ($3::uuid[])`, base)) out.set(row.id, row.v);
      return out;
    }
    case 'custom': {
      const type = indexTypeOf(ref.def.type);
      const found = await rows<{ id: string; v: unknown }>(
        db,
        `SELECT DISTINCT ON (record_id) record_id AS id, value_${type} AS v FROM custom_field_index
         WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) AND field_id = $4 ORDER BY record_id, position`,
        [...base, ref.def.id],
      );
      for (const row of found) {
        const v = row.v;
        out.set(row.id, type === 'number' && v !== null ? Number(v) : v instanceof Date ? v.toISOString().slice(0, 10) : v);
      }
      return out;
    }
    case 'linked': {
      const linked = await linkedColumns(db, env, ids, [field]);
      for (const id of ids) out.set(id, own(linked.get(id), field) ?? []);
      return out;
    }
  }
}

export { SHARED_FIELDS };
